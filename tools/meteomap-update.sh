#!/bin/bash
#
# meteomap-update — smart deploy script for the app host.
#
# Detects which parts of the repo changed since last pull and only runs
# the steps that are actually needed. Reduces typical deploy from
# ~60-90s to ~5-15s when only the ingestor changed (no rebuild, no npm
# install). Always safe — when in doubt it does the heavier path.
#
# Install (one-time, on the app host): SYMLINK this file from the repo
# checkout into a directory on root's PATH, never copy it. git pull then
# keeps it current (the pull swaps the file by atomic rename, so the run in
# progress finishes on the old inode and the next deploy uses the new one).
#
# Usage:
#     meteomap-update            # smart deploy: git pull + build only what changed
#     meteomap-update --force    # rebuild + redeploy the current frontend even if
#                                # git is already up to date (use after a manual
#                                # pull left "nothing to deploy", or to re-push)
#
# What it does NOT handle (manual, on the DB host / nginx):
#   - schema.sql changes      → run psql on the DB host
#   - nginx.conf changes      → cp + nginx -t + RESTART, manually (reload
#                               leaves the tunnel's keep-alive worker on the old config)
# It WARNS at the end if either of those changed.

set -euo pipefail

REPO=/opt/MeteoMapGal
WWW=/var/www/meteomapgal

cd "$REPO"

# ── Parse args ────────────────────────────────────────
FORCE=false
for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=true ;;
  esac
done

# ── Save current state ────────────────────────────────
OLD_HEAD=$(git rev-parse HEAD)
OLD_VERSION=$(grep -oE '"version": "[^"]+"' package.json | head -1 | cut -d'"' -f4)

# ── Discard local lockfile drift before pull ──────────
# server regenerates lockfiles on npm install — they always diverge from
# what CI / dev produces, but the content is equivalent. Discarding
# avoids "local changes would be overwritten by merge".
git checkout -- package-lock.json ingestor/package-lock.json ingestor/package.json 2>/dev/null || true

# ── Pull ──────────────────────────────────────────────
echo "🔽 git pull origin master..."
git pull origin master --quiet

NEW_HEAD=$(git rev-parse HEAD)
NEW_VERSION=$(grep -oE '"version": "[^"]+"' package.json | head -1 | cut -d'"' -f4)

if [ "$OLD_HEAD" = "$NEW_HEAD" ]; then
    if [ "$FORCE" = false ]; then
        echo "✅ Already up to date (HEAD $OLD_HEAD). Nothing to deploy."
        echo "   (meteomap-update --force → rebuild + redeploy the current frontend anyway)"
        exit 0
    fi
    echo "⚙️  Up to date, but --force given → rebuilding + redeploying frontend."
fi

# ── Detect what changed ───────────────────────────────
CHANGED=$(git diff --name-only "$OLD_HEAD" "$NEW_HEAD")
echo "── Changed files ──"
echo "$CHANGED" | sed 's/^/  /'
echo

# Here-string, not `echo | grep -q`: under pipefail an early-exiting grep -q
# can SIGPIPE the echo on a large diff and report a match as a miss.
has_change() {
    grep -qE "$1" <<< "$CHANGED"
}

# Collapse "a/./b/../c" to "a/c" into NORMALIZED (pure bash, no realpath;
# results go through variables, not $(...), so tracing forks once per file,
# not twice per import).
normalize_path() {
    local part
    local -a parts out=()
    IFS=/ read -r -a parts <<< "$1"
    for part in "${parts[@]}"; do
        case "$part" in
            ''|.) ;;
            ..) if [ ${#out[@]} -gt 0 ]; then unset "out[$(( ${#out[@]} - 1 ))]"; fi ;;
            *) out+=("$part") ;;
        esac
    done
    local IFS=/
    NORMALIZED="${out[*]}"
}

# Repo file a relative import specifier points at, into RESOLVED, or empty
# (bare package, unresolvable path). Mirrors how tsx resolves the ingestor's
# ESM imports: "./x.js" is the TS source "./x.ts", and extensionless or
# directory specifiers are accepted too.
resolve_import() {
    local dir base stem cand
    RESOLVED=""
    dir=${1%/*}
    if [ "$dir" = "$1" ]; then dir=.; fi
    normalize_path "$dir/$2"
    base=$NORMALIZED
    case "$base" in
        *.js|*.jsx|*.mjs) stem=${base%.*} ;;
        *) stem=$base ;;
    esac
    for cand in "$base" "$stem.ts" "$stem.tsx" "$base.ts" "$base.tsx" "$base/index.ts" "$base/index.tsx"; do
        if [ -f "$cand" ]; then
            RESOLVED=$cand
            return 0
        fi
    done
    return 0
}

# Every repo file OUTSIDE ingestor/ that the ingestor loads. It imports
# modules from ../src/ (spot scoring, detectors, spots config, types...) and
# node loads them ONCE at process start, so a deploy touching only those files
# rebuilds the frontend but leaves the 24/7 analyzer on the OLD code until a
# restart. Traced from the pulled tree on every run, never a hard-coded list:
# follow every relative import (static, dynamic, type-only) transitively from
# the ingestor's own .ts files. A directory rule such as ^src/services/ would
# restart on the ~80% of those files the ingestor never imports, and would
# silently miss the day a shared module starts importing from a new folder.
# Over-approximating is deliberate: a type-only import costs at worst one
# unneeded restart, a missed module is a stale analyzer.
ingestor_shared_deps() {
    local file spec dep seen="" queue=""
    local nl=$'\n'
    for file in ingestor/*.ts; do
        case "$file" in *.test.ts) continue ;; esac
        if [ -f "$file" ]; then
            queue+="$file$nl"
            seen+="$file$nl"
        fi
    done
    while [ -n "$queue" ]; do
        file=${queue%%"$nl"*}
        queue=${queue#*"$nl"}
        case "$file" in *.ts|*.tsx|*.js|*.mjs) ;; *) continue ;; esac
        while IFS= read -r spec; do
            if [ -z "$spec" ]; then continue; fi
            resolve_import "$file" "$spec"
            dep=$RESOLVED
            if [ -z "$dep" ]; then continue; fi
            case "$nl$seen" in *"$nl$dep$nl"*) continue ;; esac
            seen+="$dep$nl"
            queue+="$dep$nl"
        done < <(grep -oE "(from|import)[[:space:]]*\(?[[:space:]]*['\"]\.\.?/[^'\"]+['\"]" "$file" 2>/dev/null \
                   | sed -E "s/^.*['\"](\.[^'\"]+)['\"]$/\1/")
    done
    printf '%s' "$seen" | grep -v '^ingestor/' || true
}

# Sets every *_CHANGED flag, the restart decision and the files behind it from
# CHANGED, FORCE and the two versions.
classify_changes() {
    local candidates deps
    ROOT_PKG_CHANGED=false;     has_change '^package\.json$|^package-lock\.json$' && ROOT_PKG_CHANGED=true
    INGESTOR_PKG_CHANGED=false; has_change '^ingestor/package\.json$|^ingestor/package-lock\.json$' && INGESTOR_PKG_CHANGED=true
    FRONTEND_CHANGED=false;     has_change '^src/|^public/|^index\.html$|^widget\.html$|^vite\.config|^tailwind|^tsconfig|^postcss' && FRONTEND_CHANGED=true
    SCHEMA_CHANGED=false;       has_change '^ingestor/schema\.sql$' && SCHEMA_CHANGED=true
    NGINX_CHANGED=false;        has_change '^nginx\.conf$' && NGINX_CHANGED=true
    VERSION_BUMPED=false
    if [ "$OLD_VERSION" != "$NEW_VERSION" ]; then VERSION_BUMPED=true; fi

    # Tests never run in production, so they never restart anything.
    INGESTOR_TRIGGERS=$(grep -E '^ingestor/' <<< "$CHANGED" | grep -vE '\.test\.tsx?$' || true)
    SHARED_TRIGGERS=""
    candidates=$(grep -vE '^ingestor/' <<< "$CHANGED" | grep -vE '\.test\.tsx?$' | grep -v '^$' || true)
    if [ -n "$candidates" ]; then
        deps=$(ingestor_shared_deps)
        if [ -n "$deps" ]; then
            SHARED_TRIGGERS=$(grep -xF -f <(printf '%s\n' "$deps") <<< "$candidates" || true)
        else
            # Tracing found nothing although the ingestor does import src/:
            # fail towards a needless restart, never towards a stale analyzer.
            echo "⚠️  Could not trace the ingestor's imports into src/ — treating every src/ change as shared."
            SHARED_TRIGGERS=$(grep -E '^src/' <<< "$candidates" || true)
        fi
    fi
    INGESTOR_CHANGED=false;   if [ -n "$INGESTOR_TRIGGERS" ]; then INGESTOR_CHANGED=true; fi
    SHARED_SRC_CHANGED=false; if [ -n "$SHARED_TRIGGERS" ]; then SHARED_SRC_CHANGED=true; fi
    RESTART_INGESTOR=false
    if [ "$INGESTOR_CHANGED" = true ] || [ "$INGESTOR_PKG_CHANGED" = true ] || [ "$SHARED_SRC_CHANGED" = true ]; then
        RESTART_INGESTOR=true
    fi

    # --force: rebuild + redeploy the frontend regardless of the git diff (covers
    # "a manual pull left nothing to deploy" + plain re-push of the current bundle).
    # Frontend-only: does NOT npm-install or restart services.
    if [ "$FORCE" = true ]; then FRONTEND_CHANGED=true; VERSION_BUMPED=true; fi
    return 0
}

classify_changes

echo "── Plan ──"
echo "  ROOT_PKG_CHANGED      = $ROOT_PKG_CHANGED"
echo "  INGESTOR_PKG_CHANGED  = $INGESTOR_PKG_CHANGED"
echo "  FRONTEND_CHANGED      = $FRONTEND_CHANGED"
echo "  INGESTOR_CHANGED      = $INGESTOR_CHANGED"
echo "  SHARED_SRC_CHANGED    = $SHARED_SRC_CHANGED"
echo "  RESTART_INGESTOR      = $RESTART_INGESTOR"
echo "  VERSION_BUMPED        = $VERSION_BUMPED ($OLD_VERSION → $NEW_VERSION)"
echo
if [ "$RESTART_INGESTOR" = true ]; then
    echo "── Ingestor restart triggered by ──"
    if [ -n "$INGESTOR_TRIGGERS" ]; then
        printf '%s\n' "$INGESTOR_TRIGGERS" | sed 's/^/  /'
    fi
    if [ -n "$SHARED_TRIGGERS" ]; then
        printf '%s\n' "$SHARED_TRIGGERS" | sed 's/^/  /; s/$/   (shared src, loaded by the ingestor)/'
    fi
    echo
fi

# ── npm install (only if package.json changed) ────────
# .npmrc enforces ignore-scripts=true (supply-chain hardening: a
# trojanized dep cannot run code via postinstall on this prod box).
# esbuild (postinstall: platform binary) + sharp (ingestor, install:
# libvips) are the ONLY legit script-needing deps — re-run explicitly
# with the override. Without this, npm run build fails after any bump
# that reinstalls esbuild ("installed esbuild for another platform").
if [ "$ROOT_PKG_CHANGED" = true ]; then
    echo "📦 npm install (root)..."
    npm install --no-audit --no-fund
    npm rebuild esbuild --foreground-scripts --ignore-scripts=false
fi
if [ "$INGESTOR_PKG_CHANGED" = true ]; then
    echo "📦 npm install (ingestor)..."
    (cd ingestor && npm install --no-audit --no-fund && npm rebuild esbuild sharp --foreground-scripts --ignore-scripts=false)
fi

# ── Build frontend (if frontend changed OR version bumped) ─
# Version bump matters because the badge in the UI is read from
# package.json at BUILD-TIME via src/config/version.ts. Without rebuild
# the user sees the old version.
# A root dependency change is a frontend change too: tailwind/postcss/vite
# are the build. Without this the bundle kept the OLD css toolchain after a
# batch of dependency merges until an unrelated version bump forced a build.
if [ "$FRONTEND_CHANGED" = true ] || [ "$VERSION_BUMPED" = true ] || [ "$ROOT_PKG_CHANGED" = true ]; then
    echo "🔨 Building frontend (Vite)..."
    rm -rf node_modules/.vite dist
    npm run build
    echo "📂 Copying dist → $WWW..."
    # dist/. and not dist/*: the glob skips dot folders, and /.well-known/security.txt lives in one.
    cp -r dist/. "$WWW/"
    # Source maps never go out: they rebuild the original code with its comments (security
    # audit 28-oct). They stay in dist/ for debugging. This also removes the ones earlier
    # deploys left; the web server answers 404 to any .map anyway.
    find "$WWW" -type f -name '*.map' -delete
    echo "🗺️  Source maps removed from the web root (kept in dist/)"
    # Purge orphaned hashed chunks from previous deploys, but only those no build has
    # shipped for 14 days. `cp` only ADDS files, so old assets/<name>-<hash>.js would
    # pile up forever. They are NOT harmless the moment they go: a page left open, or
    # an installed app resumed from memory, still asks for the chunks of the build it
    # started with, and stations and charts stay blank (8-oct: a visitor hit it three
    # times in two days). `cp` rewrites every file of the fresh build, so a file's date
    # is the last deploy that shipped it. Pure bash plus find (rsync is NOT installed
    # on the server). Scoped to assets/ only — index.html / sw.js / fonts / icons at the
    # root untouched. Guarded so an empty build can never wipe the live dir.
    if [ -d dist/assets ] && [ -n "$(ls -A dist/assets 2>/dev/null)" ]; then
      for f in "$WWW"/assets/*; do
        [ -e "$f" ] || continue
        [ -e "dist/assets/$(basename "$f")" ] && continue
        [ -n "$(find "$f" -mtime +14 2>/dev/null)" ] && rm -f "$f"
      done
      echo "🧹 Pruned asset chunks no build has shipped for 14 days"
    fi
    echo "✅ Frontend deployed"
fi

# ── Restart services ──────────────────────────────────
# Ingestor code, its dependencies, or shared src code it loads (the plan above
# lists which files). Anything else leaves the running processes alone.
if [ "$RESTART_INGESTOR" = true ]; then
    echo "🔄 Restarting meteo-ingestor + meteo-api..."
    sudo systemctl restart meteo-ingestor meteo-api
fi

# ── Manual steps reminders ────────────────────────────
echo
if [ "$SCHEMA_CHANGED" = true ]; then
    echo "⚠️  ingestor/schema.sql cambió. Ejecuta MANUALMENTE en el servidor de la base de datos:"
    echo "     cat $REPO/ingestor/schema.sql | ssh USUARIO@SERVIDOR 'sudo -u postgres psql -d meteomapgal'"
    echo "   Schema es idempotente — re-ejecutarlo es seguro."
    echo
fi
if [ "$NGINX_CHANGED" = true ]; then
    echo "⚠️  nginx.conf cambió. Aplica manualmente:"
    echo "     sudo cp $REPO/nginx.conf /etc/nginx/sites-available/meteomapgal"
    echo "     sudo nginx -t && sudo systemctl restart nginx"
    echo "   (restart, not reload: a reload keeps the tunnel's long-lived worker serving the OLD config)"
    echo
fi

# ── Installed web server config vs the repo ───────────
# Checked on EVERY deploy, not only when nginx.conf changed: the installed file
# drifted from the repo for a month (two removed relays still live) and nothing
# said so (external review, 27-nov). Line endings are ignored.
SITE_CONF=/etc/nginx/sites-available/meteomapgal
if [ -f "$SITE_CONF" ] && ! cmp -s <(tr -d '\r' < "$REPO/nginx.conf") <(tr -d '\r' < "$SITE_CONF"); then
    echo "AVISO: $SITE_CONF no es el nginx.conf del repositorio ($(diff <(tr -d '\r' < "$REPO/nginx.conf") <(tr -d '\r' < "$SITE_CONF") | grep -c '^[<>]') lineas distintas)."
    echo "   Ver: diff $REPO/nginx.conf $SITE_CONF"
    echo "   Si lo que sobra solo esta instalado, pasarlo antes al repo. Instalar: copia, nginx -t y restart."
    echo
fi

# ── Service hardening (ingestor/*.endurecido.conf) ────
# The installed drop-in must be the one in the repo, and the shared .env, once
# both services read their own file from /etc/meteomapgal, only serves the way
# back and only root may read it: a service user that could read it would get
# every key back through dotenv.
for svc in meteo-api meteo-ingestor; do
    installed="/etc/systemd/system/$svc.service.d/endurecido.conf"
    if [ -f "$installed" ] && ! cmp -s "$REPO/ingestor/$svc.endurecido.conf" "$installed"; then
        echo "AVISO: $installed no es el del repositorio. Copiarlo, systemctl daemon-reload y reiniciar $svc:"
        echo "     install -m 644 $REPO/ingestor/$svc.endurecido.conf $installed"
        echo
    fi
done
OLD_ENV="$REPO/ingestor/.env"
if [ -f "$OLD_ENV" ]; then
    if [ -n "$(find "$OLD_ENV" -perm /044 2>/dev/null)" ]; then
        echo "AVISO: $OLD_ENV lo pueden leer otros usuarios: chown root:root y chmod 600."
        echo
    fi
    if [ -f /etc/meteomapgal/api.env ] && [ -f /etc/meteomapgal/ingestor.env ]; then
        echo "Nota: los dos servicios leen /etc/meteomapgal/; $OLD_ENV solo sirve para volver atrás."
        echo "     Tras una semana sin problemas, se puede borrar."
        echo
    fi
fi

echo "✅ Deploy complete: $OLD_VERSION → $NEW_VERSION"
echo "   Frontend hash: $(curl -s https://meteomapgal.com/ 2>/dev/null | grep -oE 'main-[A-Za-z0-9_-]+\.js' || echo 'check manually')"
