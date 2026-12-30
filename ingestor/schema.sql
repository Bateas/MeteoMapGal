-- MeteoMapGal — TimescaleDB Schema (idempotent)
-- Run: psql -h REDACTED_DB_HOST -U meteomap_app -d meteomapgal -f schema.sql

-- ── Readings hypertable ──────────────────────────────
CREATE TABLE IF NOT EXISTS readings (
  time        TIMESTAMPTZ     NOT NULL,
  station_id  TEXT            NOT NULL,
  source      TEXT            NOT NULL,
  temperature DOUBLE PRECISION,
  humidity    DOUBLE PRECISION,
  wind_speed  DOUBLE PRECISION,
  wind_gust   DOUBLE PRECISION,
  wind_dir    DOUBLE PRECISION,
  pressure    DOUBLE PRECISION,
  dew_point   DOUBLE PRECISION,
  precip      DOUBLE PRECISION,
  solar_rad   DOUBLE PRECISION,
  visibility  DOUBLE PRECISION,  -- km, only ~8 AEMET airport stations report it
  -- QC archive (see ingestor/readingQuality.ts). Quality control MARKS, it
  -- never destroys: wind_speed/wind_gust stay clean for every consumer, and
  -- the value a check rejected is preserved here with the reason. Without this
  -- the 45kt threshold can never be re-tuned (re-tuning needs the population
  -- the threshold rejected) and a degrading anemometer is undetectable.
  wind_gust_raw  DOUBLE PRECISION, -- original gust, ONLY when rejected
  wind_speed_raw DOUBLE PRECISION, -- original speed, ONLY when rejected
  qc_flag        SMALLINT,         -- bitmask: 1 gust cap, 2 gust ratio, 4 speed cap,
                                   -- 8 stopped anemometer, 16 solar above the
                                   -- physical ceiling, 32 dew point over air
                                   -- temperature, 64 temperature out of range,
                                   -- 128 pressure outside 900-1100 hPa.
                                   -- 0 = checked and clean. NULL = row predates the check.
                                   -- Only wind archives its raw value: those caps are a
                                   -- judgement and judgements get re-tuned. 16/32/64/128 are
                                   -- physical impossibilities, so there is no threshold to
                                   -- revisit and nothing the archive could add.
  -- Sent by MeteoGalicia (10 min) and AEMET (1 h) only; NULL for every other source.
  -- Kept for analysis (gustiness, steadiness of direction, cloud cover, frost).
  wind_dir_sd    DOUBLE PRECISION, -- °, std deviation of direction over the period
  wind_speed_sd  DOUBLE PRECISION, -- m/s, std deviation of speed over the period
  sun_frac       DOUBLE PRECISION, -- 0..1, share of the period with sun
  temp_10cm      DOUBLE PRECISION, -- °C, air 10 cm above ground (MeteoGalicia only)
  soil_temp      DOUBLE PRECISION  -- °C, soil 10 cm deep (MeteoGalicia only)
);

SELECT create_hypertable('readings', 'time', if_not_exists => TRUE);

-- Idempotent column add for already-deployed databases (no-op if column exists)
ALTER TABLE readings ADD COLUMN IF NOT EXISTS visibility DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS wind_gust_raw DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS wind_speed_raw DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS qc_flag SMALLINT;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS wind_dir_sd DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS wind_speed_sd DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS sun_frac DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS temp_10cm DOUBLE PRECISION;
ALTER TABLE readings ADD COLUMN IF NOT EXISTS soil_temp DOUBLE PRECISION;

-- First time the ingestor stored the reading: publication lag per source
-- (ingested_at - time). Same two steps as buoy_readings, so older rows stay
-- NULL ("we don't know") instead of getting an invented ingest time. The
-- default works on the compressed hypertable (checked on the live database).
ALTER TABLE readings ADD COLUMN IF NOT EXISTS ingested_at TIMESTAMPTZ;
ALTER TABLE readings ALTER COLUMN ingested_at SET DEFAULT NOW();

-- Unique constraint for dedup (ON CONFLICT DO NOTHING)
CREATE UNIQUE INDEX IF NOT EXISTS readings_time_station_idx
  ON readings (time, station_id);

-- Source index for per-source queries
CREATE INDEX IF NOT EXISTS readings_source_idx
  ON readings (source, time DESC);

-- Station index for per-station history
CREATE INDEX IF NOT EXISTS readings_station_idx
  ON readings (station_id, time DESC);

-- ── Station metadata (coordinates, source, altitude) ─
-- Updated on each discovery cycle (upsert).
CREATE TABLE IF NOT EXISTS stations (
  station_id  TEXT            PRIMARY KEY,
  source      TEXT            NOT NULL,
  name        TEXT,
  latitude    DOUBLE PRECISION NOT NULL,
  longitude   DOUBLE PRECISION NOT NULL,
  altitude    DOUBLE PRECISION,
  updated_at  TIMESTAMPTZ     NOT NULL DEFAULT NOW()
);

-- Which Galician province the station sits in. Stated by MeteoGalicia, AEMET
-- and the Meteoclimatic id; inherited from the nearest known station for
-- Wunderground and Netatmo, which carry no such field. For looking at
-- coverage — nothing scores or alerts on it.
ALTER TABLE stations ADD COLUMN IF NOT EXISTS province TEXT;

-- Ground altitude from a terrain model, for stations whose network reports none (Wunderground,
-- IPMA: their altitude column is 0, which means unknown). Filled by ingestor/demAltitudes.ts;
-- the network's own altitude stays untouched and readers prefer it when it is set.
ALTER TABLE stations ADD COLUMN IF NOT EXISTS altitude_dem DOUBLE PRECISION;

CREATE INDEX IF NOT EXISTS stations_source_idx
  ON stations (source);

-- Spatial-ish index for distance queries (lat/lon range)
CREATE INDEX IF NOT EXISTS stations_coords_idx
  ON stations (latitude, longitude);

-- ── Alerts hypertable ────────────────────────────────
-- ⚠️ RESERVED / NOT WIRED: no writer or reader anywhere
-- in ingestor or frontend. Designed for alert persistence but the pipeline
-- dispatches via webhook (alertDispatcher) without DB logging. Kept empty
-- intentionally — do NOT re-flag as "dead" without deciding to build the
-- alert-history feature. DROP only after confirming the feature is abandoned.
CREATE TABLE IF NOT EXISTS alerts (
  time      TIMESTAMPTZ NOT NULL,
  alert_id  TEXT        NOT NULL,
  category  TEXT        NOT NULL,
  severity  TEXT        NOT NULL,
  title     TEXT        NOT NULL,
  detail    TEXT,
  score     DOUBLE PRECISION,
  sector    TEXT
);

SELECT create_hypertable('alerts', 'time', if_not_exists => TRUE);

CREATE UNIQUE INDEX IF NOT EXISTS alerts_time_id_idx
  ON alerts (time, alert_id);

-- ── Hourly continuous aggregate ──────────────────────
-- Note: CREATE MATERIALIZED VIEW ... IF NOT EXISTS is supported in TS 2.x
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'readings_hourly'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW readings_hourly
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 hour'', time) AS bucket,
        station_id,
        source,
        AVG(temperature)  AS avg_temp,
        AVG(humidity)     AS avg_humidity,
        AVG(wind_speed)   AS avg_wind,
        MAX(wind_gust)    AS max_gust,
        AVG(pressure)     AS avg_pressure,
        SUM(precip)       AS total_precip
      FROM readings
      GROUP BY bucket, station_id, source
      WITH NO DATA
    ';
  END IF;
END $$;

-- ── Buoy readings hypertable ───────────────────────────
CREATE TABLE IF NOT EXISTS buoy_readings (
  time             TIMESTAMPTZ      NOT NULL,
  station_id       INTEGER          NOT NULL,
  station_name     TEXT             NOT NULL,
  source           TEXT             NOT NULL,  -- 'portus', 'obscosteiro' (Xunta platforms via MeteoGalicia) or 'intecmar' (same platforms via api.intecmar.gal)
  -- Wave
  wave_height      DOUBLE PRECISION,  -- Hm0 (m)
  wave_height_max  DOUBLE PRECISION,  -- Hmax (m)
  wave_period      DOUBLE PRECISION,  -- Tp (s)
  wave_period_mean DOUBLE PRECISION,  -- Tm02 (s)
  wave_dir         DOUBLE PRECISION,  -- MeanDir (deg)
  -- Wind
  wind_speed       DOUBLE PRECISION,  -- m/s
  wind_dir         DOUBLE PRECISION,  -- deg (from)
  wind_gust        DOUBLE PRECISION,  -- m/s
  -- Temperature
  water_temp       DOUBLE PRECISION,  -- °C
  air_temp         DOUBLE PRECISION,  -- °C
  -- Pressure
  air_pressure     DOUBLE PRECISION,  -- hPa
  -- Currents
  current_speed    DOUBLE PRECISION,  -- m/s
  current_dir      DOUBLE PRECISION,  -- deg
  -- Salinity
  salinity         DOUBLE PRECISION,  -- PSU
  -- Sea level
  sea_level        DOUBLE PRECISION,  -- m
  -- Observatorio Costeiro extras
  humidity         DOUBLE PRECISION,  -- %
  dew_point        DOUBLE PRECISION   -- °C
);

SELECT create_hypertable('buoy_readings', 'time', if_not_exists => TRUE);

-- Unique constraint for dedup
CREATE UNIQUE INDEX IF NOT EXISTS buoy_readings_time_station_idx
  ON buoy_readings (time, station_id);

-- Station index for per-station history
CREATE INDEX IF NOT EXISTS buoy_readings_station_idx
  ON buoy_readings (station_id, time DESC);

-- Source index
CREATE INDEX IF NOT EXISTS buoy_readings_source_idx
  ON buoy_readings (source, time DESC);

-- First time the ingestor stored the reading: lets us measure the publication
-- lag of each buoy (ingested_at - time). Same two steps as active_fires: added
-- without a default, so older rows stay NULL ("we don't know") instead of
-- getting an invented ingest time, then the default for every new row.
ALTER TABLE buoy_readings ADD COLUMN IF NOT EXISTS ingested_at TIMESTAMPTZ;
ALTER TABLE buoy_readings ALTER COLUMN ingested_at SET DEFAULT NOW();

-- ── Buoy hourly continuous aggregate ───────────────────
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'buoy_readings_hourly'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW buoy_readings_hourly
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 hour'', time) AS bucket,
        station_id,
        source,
        AVG(wave_height)   AS avg_wave_height,
        MAX(wave_height)   AS max_wave_height,
        AVG(wave_period)   AS avg_wave_period,
        AVG(wind_speed)    AS avg_wind,
        MAX(wind_gust)     AS max_gust,
        AVG(water_temp)    AS avg_water_temp,
        AVG(air_temp)      AS avg_air_temp,
        AVG(air_pressure)  AS avg_pressure,
        AVG(current_speed) AS avg_current,
        AVG(humidity)      AS avg_humidity,
        AVG(sea_level)     AS avg_sea_level
      FROM buoy_readings
      GROUP BY bucket, station_id, source
      WITH NO DATA
    ';
  END IF;
END $$;

-- ── Alert evaluation log (for validation & calibration) ──
-- ⚠️ RESERVED / NOT WIRED: no writer or reader yet. Designed
-- for the alert thumbs-up/down validation feature (analogous to
-- prediction_outcomes for storms) but never built. Kept empty intentionally.
-- Records every alert evaluation with input parameters so the user
-- can validate (thumbs up/down) and we can measure accuracy over time.
CREATE TABLE IF NOT EXISTS alert_log (
  time          TIMESTAMPTZ      NOT NULL,
  alert_type    TEXT             NOT NULL,  -- 'maritime-fog', 'radiative-fog', 'cross-sea', 'frost', 'inversion', 'storm', 'pressure-drop', 'thermal'
  sector        TEXT             NOT NULL,  -- 'embalse' or 'rias'
  level         TEXT             NOT NULL,  -- 'none', 'riesgo', 'alto', 'critico'
  score         DOUBLE PRECISION,           -- 0-100 confidence/score
  -- Key input parameters (JSONB for flexibility across alert types)
  params        JSONB,                      -- e.g. {"delta_t": 2.1, "humidity": 88, "wind_dir": 210, "solar_rad": 45}
  hypothesis    TEXT,                       -- Human-readable hypothesis text
  -- User validation (null = not yet validated)
  validated     BOOLEAN,                    -- true = correct alert, false = false positive/negative
  validated_at  TIMESTAMPTZ,                -- when the user validated
  user_notes    TEXT                        -- optional user feedback
);

SELECT create_hypertable('alert_log', 'time', if_not_exists => TRUE);
-- First writer (10-Nov-2026): lightningProbShadow.ts, alert_type 'lightning-prob-shadow', one row
-- per sector and lightning poll with the three inputs and both probabilities in params. Append-only.
GRANT SELECT, INSERT ON alert_log TO meteomap_app;

-- Index for querying by alert type + validation status
CREATE INDEX IF NOT EXISTS alert_log_type_idx
  ON alert_log (alert_type, time DESC);

-- Index for finding unvalidated alerts
CREATE INDEX IF NOT EXISTS alert_log_unvalidated_idx
  ON alert_log (validated, time DESC)
  WHERE validated IS NULL;

-- ── Compression of readings ──────────────────────────
-- As it runs in production (read there on 2026-12-02): by station, chunks older than 7 days.
-- This block was commented out here for months while production had it on, so a database built
-- from this file was not the one we run. Only when compression is not on yet: changing the
-- settings of a table that already has compressed chunks is not something to do from here.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.hypertables
    WHERE hypertable_name = 'readings' AND compression_enabled
  ) THEN
    ALTER TABLE readings SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'station_id'
    );
  END IF;
END $$;
SELECT add_compression_policy('readings', INTERVAL '7 days', if_not_exists => TRUE);

-- ── Webcam vision readings ──────────────────────────
CREATE TABLE IF NOT EXISTS webcam_readings (
  time        TIMESTAMPTZ     NOT NULL,
  webcam_id   TEXT            NOT NULL,
  spot_id     TEXT,
  beaufort    INTEGER,
  confidence  TEXT,
  fog         BOOLEAN         DEFAULT FALSE,
  visibility  TEXT,
  sky         TEXT,
  description TEXT,
  provider    TEXT,
  latency_ms  INTEGER,
  PRIMARY KEY (time, webcam_id)
);
SELECT create_hypertable('webcam_readings', 'time', if_not_exists => TRUE);

-- ── Storm predictions hypertable ────────────────────────
-- Frontend sends prediction snapshots every 5min when prob > 0 or lightning active.
-- Used for ML calibration of signal weights.
CREATE TABLE IF NOT EXISTS storm_predictions (
  time          TIMESTAMPTZ     NOT NULL,
  sector        TEXT            NOT NULL,
  probability   SMALLINT        NOT NULL,  -- 0-100
  horizon       TEXT,                      -- imminent/likely/possible/none
  severity      TEXT,                      -- extreme/severe/moderate/none
  has_lightning  BOOLEAN         NOT NULL DEFAULT FALSE,
  -- Signal weights (compact: 9 values matching stormPredictor signals order)
  signal_cape   REAL,
  signal_precip REAL,
  signal_cloud  REAL,
  signal_lightning REAL,
  signal_approach  REAL,
  signal_shadow    REAL,
  signal_gusts     REAL,
  signal_mg_warning REAL,
  signal_sky_state  REAL,
  PRIMARY KEY (time, sector)
);
SELECT create_hypertable('storm_predictions', 'time', if_not_exists => TRUE);

-- ── Spot scores (analyzer per-cycle verdict persistence) ────
-- Written by analyzer.ts persistSpotScores() every 5min poll.
-- Read by api.ts /api/v1/spots/scores → SpotHistoryChart (24h history).
-- NOTE: this table was created out-of-band on DB server before being added
-- here. The ALTER below adds the detector-boost columns
-- to pre-existing deployments idempotently.
CREATE TABLE IF NOT EXISTS spot_scores (
  time             TIMESTAMPTZ     NOT NULL,
  spot_id          TEXT            NOT NULL,
  sector           TEXT            NOT NULL,
  verdict          TEXT            NOT NULL,
  wind_kt          REAL,                       -- effective wind (post-boost)
  gust_kt          REAL,
  wind_dir         REAL,
  score            SMALLINT        DEFAULT 0,   -- reserved (analyzer emits verdict, not 0-100)
  station_count    SMALLINT,
  inferred_dir     TEXT,
  -- Detector boost provenance — enables auditing Cesantes
  -- canalization + Bocana terral activation against real conditions.
  raw_wind_kt      REAL,                        -- measured avg before any boost
  boosted_by       TEXT,                        -- 'cesantes-canalization' | 'bocana-terral' | NULL
  boost_confidence SMALLINT,                    -- 0-100 when boosted_by set
  -- The map's engine run on the same rows (ingestor/engineShadow.ts), to measure where the
  -- alert pipeline and the map disagree before switching alerts to the engine.
  engine_verdict   TEXT,                        -- as the popup would show it ('unknown' while provisional)
  engine_wind_kt   REAL,
  PRIMARY KEY (time, spot_id)
);
SELECT create_hypertable('spot_scores', 'time', if_not_exists => TRUE);
-- Idempotent column adds for the out-of-band prod table:
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS raw_wind_kt REAL;
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS boosted_by TEXT;
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS boost_confidence SMALLINT;
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS engine_verdict TEXT;
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS engine_wind_kt REAL;
-- What the map SHOWS (ingestor/shownVerdict.ts): engine_verdict after the map's own hold (the colour
-- changes only when the wind is 1 kt past the line) and the two levels the card names on a line
-- ('sailing-good'), NULL when the verdict is clear. Nothing reads them: they measure the flicker.
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS shown_verdict TEXT;
ALTER TABLE spot_scores ADD COLUMN IF NOT EXISTS doubt TEXT;

-- ── Lightning strikes (historical-data-vision Phase 1a) ────
-- Individual strikes from MeteoGalicia meteo2api raios/lenda.
-- Persisting raw strikes enables: (a) heatmap of where lightning hits most,
-- (b) cross-correlation with synoptic flow + fronts + station wind, (c)
-- calibration of stormPredictor weights from real ground truth.
-- Volume: ~500/day Galicia typical, ~5000/day extreme storm = ~7.5MB/year.
CREATE TABLE IF NOT EXISTS lightning_strikes (
  time           TIMESTAMPTZ     NOT NULL,
  lat            DOUBLE PRECISION NOT NULL,
  lon            DOUBLE PRECISION NOT NULL,
  peak_current   REAL,                       -- kA, signed (positive/negative polarity)
  cloud_to_cloud BOOLEAN         NOT NULL DEFAULT FALSE,
  multiplicity   SMALLINT        DEFAULT 1,
  -- TRUE if inside the Galicia-relevant bbox (N 44.5 / S 41.5 / W -10.5 /
  -- E -6.0). meteo2api returns the whole NW peninsula; ~32% (audited
  -- 2026-05-14) fall outside the area that affects Galician weather. Kept
  -- for storm-approach analysis but the predictor/analyzer should filter
  -- WHERE is_galicia = TRUE for clean calibration. DEFAULT TRUE so legacy
  -- rows before the backfill don't silently drop out of queries.
  is_galicia     BOOLEAN         NOT NULL DEFAULT TRUE,
  -- PK gives natural dedup across overlapping polls. lat/lon truncated to ~1m
  -- precision is more than enough — meteo2api itself emits 5-decimal coords.
  PRIMARY KEY (time, lat, lon)
);
SELECT create_hypertable('lightning_strikes', 'time', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS idx_strikes_loc ON lightning_strikes (lat, lon);
-- Idempotent add for existing deployments (CREATE TABLE IF NOT EXISTS skips
-- the new column on an already-existing table — this ALTER applies it).
ALTER TABLE lightning_strikes ADD COLUMN IF NOT EXISTS is_galicia BOOLEAN NOT NULL DEFAULT TRUE;
CREATE INDEX IF NOT EXISTS idx_strikes_galicia ON lightning_strikes (is_galicia, time DESC);

-- ── Active fires (historical-data-vision Phase 1a) ─────────
-- NASA FIRMS VIIRS hotspots, written 24/7 by firmsFetcher.ts (its own NASA
-- call — the /api/v1/firms proxy only caches for the browser, it never writes).
-- Keys include satellite + acq time so the same physical fire seen by S-NPP
-- and NOAA-20 doesn't get deduped (we want both observations for accuracy).
--
-- RAW ARCHIVE (2026-07-27): the fetcher used to apply the display filter
-- BEFORE inserting, so everything it rejected was lost forever. That filter is
-- a heuristic that gets retuned as we learn — back then a flat
-- `confidence != 'low' AND bright_ti4 >= 320K`, which on the live feed that
-- day kept 88% of daytime detections but only 48% of night ones (night median
-- bright_ti4 = 315.8K): a nocturnal blind spot, not the "industrial heat"
-- discriminator it claimed to be. FIRMS also defines confidence='low' as sun
-- glint / sub-15K anomaly, not "not a fire".
--
-- Every detection inside the bbox is now stored. `passes_display_filter`
-- records whether the filter AS IT STOOD AT INGEST TIME accepted the row, so
-- "what the user saw" stays reproducible while the rest survives. Because the
-- heuristic is retuned over time this flag is a historical record, NOT a
-- stable definition — recompute from the raw columns if you need one rule
-- applied uniformly across the archive. Consumers wanting the conservative
-- view must add `WHERE passes_display_filter` themselves.
CREATE TABLE IF NOT EXISTS active_fires (
  time           TIMESTAMPTZ     NOT NULL,
  lat            DOUBLE PRECISION NOT NULL,
  lon            DOUBLE PRECISION NOT NULL,
  satellite      TEXT            NOT NULL,
  brightness     REAL,                        -- bright_ti4, Kelvin
  frp            REAL,                        -- Fire Radiative Power, MW
  confidence     TEXT,                        -- 'low' | 'nominal' | 'high'
  daynight       CHAR(1),
  -- Raw CSV context the display type drops. scan/track are the pixel ground
  -- footprint in km (VIIRS is 375m at nadir, wider at swath edge) — the only
  -- honest way to collapse "N contiguous pixels" into "1 fire" after the fact.
  -- bright_ti5 is the 11um channel: the ti4-ti5 spread is the real fire vs
  -- warm-ground discriminator and cannot be recomputed later. version is the
  -- FIRMS collection tag ('2.0NRT') — NASA reprocesses NRT into standard
  -- quality, so without it a historical row has no provenance.
  -- confidence_raw is the untouched token: the shared parser only understands
  -- the letters h/n/l and maps anything else to 'low', so a feed format change
  -- would degrade `confidence` while this column stays truthful.
  scan           REAL,
  track          REAL,
  bright_ti5     REAL,                        -- Kelvin, 11um channel
  version        TEXT,
  instrument     TEXT,                        -- 'VIIRS' today; MODIS possible later
  confidence_raw TEXT,
  passes_display_filter BOOLEAN,              -- NULL only on pre-migration rows
  ingested_at    TIMESTAMPTZ DEFAULT NOW(),   -- lets us measure FIRMS NRT publish lag
  PRIMARY KEY (time, lat, lon, satellite)
);
SELECT create_hypertable('active_fires', 'time', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS idx_fires_loc ON active_fires (lat, lon);

-- Idempotent adds for already-deployed databases (CREATE TABLE IF NOT EXISTS
-- skips new columns on an existing table — these ALTERs apply them).
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS scan           REAL;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS track          REAL;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS bright_ti5     REAL;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS version        TEXT;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS instrument     TEXT;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS confidence_raw TEXT;
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS passes_display_filter BOOLEAN;
-- Added without a default on purpose: back-filling legacy rows with NOW()
-- would invent an ingest time they never had. NULL = "we don't know".
ALTER TABLE active_fires ADD COLUMN IF NOT EXISTS ingested_at    TIMESTAMPTZ;
ALTER TABLE active_fires ALTER COLUMN ingested_at SET DEFAULT NOW();

-- Fast "only what the map would have shown" scans over the raw archive.
CREATE INDEX IF NOT EXISTS idx_fires_display
  ON active_fires (passes_display_filter, time DESC);

-- The fetcher upserts (DO UPDATE backfills the raw columns on legacy rows),
-- which needs UPDATE on top of INSERT — with only `ar` the write fails and
-- the error is swallowed by the fetcher's catch.
GRANT SELECT, INSERT, UPDATE ON active_fires TO meteomap_app;

-- ── EFFIS burnt-area events ────────────────────────────────
-- Copernicus EFFIS (European Forest Fire Information System) perimeters.
-- Complementary to `active_fires`, NOT a duplicate: FIRMS gives satellite
-- HOTSPOTS (one row per 375m pixel per overpass — a single fire produces
-- dozens), EFFIS gives the FIRE as an analysed event with an official name,
-- province and burnt area in hectares. One row here can correspond to a
-- hundred rows there, which is exactly why the fire count must never be
-- derived from raw hotspots.
--
-- Regular table, not a hypertable: the natural key is the EFFIS event id and
-- rows are MUTATED as the fire grows (area_ha and last_update change on every
-- refresh while it burns), which is the opposite of the append-only
-- time-series pattern the hypertables serve.
CREATE TABLE IF NOT EXISTS effis_fires (
  effis_id    TEXT PRIMARY KEY,
  fire_date   TIMESTAMPTZ,                    -- first detection / ignition estimate
  last_update TIMESTAMPTZ,                    -- EFFIS revision timestamp
  country     TEXT,
  province    TEXT,
  commune     TEXT,
  area_ha     REAL,                           -- burnt area, hectares
  lat         DOUBLE PRECISION,
  lon         DOUBLE PRECISION,
  class       TEXT,                           -- EFFIS size class
  pct_natura  REAL,                           -- % of burnt area inside Natura 2000
  fetched_at  TIMESTAMPTZ DEFAULT NOW()
);

-- Drives "what changed since the last poll" and the recency ordering.
CREATE INDEX IF NOT EXISTS idx_effis_last_update
  ON effis_fires (last_update DESC);
-- Proximity lookups (nearest event to a sector/spot), same pattern as the
-- other geo tables here.
CREATE INDEX IF NOT EXISTS idx_effis_loc ON effis_fires (lat, lon);

-- UPDATE for the upsert on refresh; DELETE so retired/merged EFFIS ids can be
-- pruned by the app instead of lingering as phantom fires.
GRANT SELECT, INSERT, UPDATE, DELETE ON effis_fires TO meteomap_app;

-- ── Upper-air sounding (Phase 1b TIER 1 — sinóptica) ────────
-- Wind + temperature at standard pressure levels (850/700/500 hPa) per
-- sector. Data from Open-Meteo `hourly=wind_speed_850hPa,...`. Hourly cadence
-- per sector × 3 levels = ~144 rows/day, ~5MB/year. Kept forever — this is
-- the synoptic spine of the historical dataset (without aloft wind we cannot
-- correlate "where lightning forms" with "what the atmosphere is doing").
CREATE TABLE IF NOT EXISTS upper_air_hourly (
  time            TIMESTAMPTZ      NOT NULL,
  sector          TEXT             NOT NULL,
  pressure_hpa    SMALLINT         NOT NULL,        -- 850 | 700 | 500
  wind_dir_deg    REAL,                             -- meteorological "from"
  wind_speed_ms   REAL,
  temperature_c   REAL,
  geopotential_m  REAL,                             -- height of the pressure level (m)
  PRIMARY KEY (time, sector, pressure_hpa)
);
SELECT create_hypertable('upper_air_hourly', 'time', if_not_exists => TRUE);

-- ON CONFLICT DO UPDATE needs UPDATE as well as INSERT: Open-Meteo refines past
-- hours as new model runs land, so these rows are rewritten, not appended.
-- Without it the writes fail on a permission the fetcher's catch swallows, and
-- the table looks merely empty rather than broken. Missing entirely until
-- 2026-08-04, when exposing the sounding over the API made it worth checking.
GRANT SELECT, INSERT, UPDATE ON upper_air_hourly TO meteomap_app;

-- ── ICA air quality (Phase 1b TIER 2) ──────────────────────
-- Official MeteoGalicia/Xunta network: ~30 stations reporting hourly.
-- Persists raw ICA decimal value + dominant pollutant per station so we
-- can later correlate poor-air episodes with calima fronts, traffic, fires.
-- Volume: ~30 stations × 24h = 720 rows/day ≈ 263K/year ≈ 25MB/year. Trivial.
CREATE TABLE IF NOT EXISTS ica_readings (
  time            TIMESTAMPTZ      NOT NULL,
  station         TEXT             NOT NULL,
  lat             DOUBLE PRECISION NOT NULL,
  lon             DOUBLE PRECISION NOT NULL,
  ica             REAL,                              -- decimal 1.0-5.0
  category_es     TEXT,                              -- "Adecuada", "Mala", etc
  dominant        TEXT,                              -- O3, NO2, PM10, PM25, SO2, CO, BEN
  PRIMARY KEY (time, station)
);
SELECT create_hypertable('ica_readings', 'time', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS idx_ica_loc ON ica_readings (lat, lon);

-- ── Convection indices per sector (Phase 1b TIER 1) ─────────
-- Persists the CAPE/CIN/LI/PWAT we already fetch for the storm predictor
-- but currently throw away after each cycle. Required for predictor
-- calibration: "when CAPE > X and LI < -Y, did lightning ACTUALLY occur?"
CREATE TABLE IF NOT EXISTS convection_hourly (
  time            TIMESTAMPTZ      NOT NULL,
  sector          TEXT             NOT NULL,
  cape            REAL,                             -- J/kg, surface-based
  cin             REAL,                             -- J/kg, convective inhibition
  lifted_index    REAL,                             -- LI dimensionless
  precipitable_water REAL,                          -- PWAT mm, total atmospheric column
  boundary_layer_m   REAL,                          -- BL height m
  PRIMARY KEY (time, sector)
);
SELECT create_hypertable('convection_hourly', 'time', if_not_exists => TRUE);

-- ════════════════════════════════════════════════════════════════
-- Phase 2 — Continuous aggregates
-- ════════════════════════════════════════════════════════════════
-- These materialized views pre-compute the rollups we'll hit on the analytics
-- tab + future ML feature engineering. TimescaleDB refreshes them on a policy
-- (every N minutes, covering the last X hours) so reads are fast and writes
-- pay only the marginal-bucket cost.
--
-- Naming convention: <source>_<bucket>_<dimension>
--   lightning_hourly_zone   → strikes per hour per ~5 km cell
--   convection_daily_sector → daily peak instability per sector
--   ica_daily_station       → daily AQ stats per station
--
-- All defined idempotently (DO blocks, IF NOT EXISTS guards) so applying the
-- schema repeatedly is a no-op.

-- ── lightning_hourly_zone ───────────────────────────────
-- "Where do storms hit most?" base layer. Buckets coords to 0.05 deg
-- (~5.5 km lat × ~4 km lon at 42°N) so the heatmap stays small while keeping
-- enough spatial resolution to distinguish ría from interior.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'lightning_hourly_zone'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW lightning_hourly_zone
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 hour'', time)               AS bucket,
        ROUND(lat::numeric, 2)                      AS lat_cell,
        ROUND(lon::numeric, 2)                      AS lon_cell,
        COUNT(*)                                    AS strike_count,
        AVG(ABS(peak_current))                      AS avg_peak_current,
        MAX(ABS(peak_current))                      AS max_peak_current,
        SUM(CASE WHEN cloud_to_cloud THEN 1 ELSE 0 END) AS cc_count
      FROM lightning_strikes
      GROUP BY bucket, lat_cell, lon_cell
      WITH NO DATA
    ';
  END IF;
END $$;

-- Refresh policy: every 5 min refresh the last 6 h (late strikes + dedup). These are the values
-- production runs with (read there on 2026-12-02); this file said every 30 min and 5 min of margin.
-- An existing policy is left as it is: the block only adds one where there is none.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_refresh_continuous_aggregate'
      AND hypertable_name = 'lightning_hourly_zone'
  ) THEN
    PERFORM add_continuous_aggregate_policy(
      'lightning_hourly_zone',
      start_offset => INTERVAL '6 hours',
      end_offset   => INTERVAL '30 seconds',
      schedule_interval => INTERVAL '5 minutes'
    );
  END IF;
END $$;

-- ── convection_daily_sector ─────────────────────────────
-- Daily peak instability per sector. Correlates with lightning_hourly_zone
-- to answer "did the predictor's CAPE ever materialise as strikes?"
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'convection_daily_sector'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW convection_daily_sector
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 day'', time, ''Europe/Madrid'')  AS bucket,
        sector,
        MAX(cape)                AS peak_cape,
        MIN(lifted_index)        AS min_lifted_index,
        AVG(cape)                AS avg_cape,
        AVG(cin)                 AS avg_cin,
        AVG(boundary_layer_m)    AS avg_blh
      FROM convection_hourly
      GROUP BY bucket, sector
      WITH NO DATA
    ';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_refresh_continuous_aggregate'
      AND hypertable_name = 'convection_daily_sector'
  ) THEN
    PERFORM add_continuous_aggregate_policy(
      'convection_daily_sector',
      start_offset => INTERVAL '3 days',
      end_offset   => INTERVAL '1 hour',
      schedule_interval => INTERVAL '1 hour'
    );
  END IF;
END $$;

-- ── ica_daily_station ───────────────────────────────────
-- Daily AQ rollup per station. Drives "bad-air episode" detection:
--   peak ICA + most-frequent dominant pollutant + hours over threshold.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'ica_daily_station'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW ica_daily_station
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 day'', time, ''Europe/Madrid'') AS bucket,
        station,
        AVG(lat)                                AS lat,
        AVG(lon)                                AS lon,
        AVG(ica)                                AS avg_ica,
        MAX(ica)                                AS peak_ica,
        SUM(CASE WHEN ica >= 4 THEN 1 ELSE 0 END) AS hours_unhealthy
      FROM ica_readings
      GROUP BY bucket, station
      WITH NO DATA
    ';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_refresh_continuous_aggregate'
      AND hypertable_name = 'ica_daily_station'
  ) THEN
    PERFORM add_continuous_aggregate_policy(
      'ica_daily_station',
      start_offset => INTERVAL '3 days',
      end_offset   => INTERVAL '1 hour',
      schedule_interval => INTERVAL '1 hour'
    );
  END IF;
END $$;

-- Refresh policies of the two hourly aggregates. Production has them (read there on 2026-12-02:
-- every hour, the last 31 days, up to one hour ago) and this file did not: a database built from
-- it had the two views and nothing filling them.
DO $$
DECLARE
  v TEXT;
BEGIN
  FOREACH v IN ARRAY ARRAY['readings_hourly', 'buoy_readings_hourly'] LOOP
    IF NOT EXISTS (
      SELECT 1 FROM timescaledb_information.jobs
      WHERE proc_name = 'policy_refresh_continuous_aggregate'
        AND hypertable_name = v
    ) THEN
      PERFORM add_continuous_aggregate_policy(
        v::regclass,
        start_offset => INTERVAL '31 days',
        end_offset   => INTERVAL '1 hour',
        schedule_interval => INTERVAL '1 hour'
      );
    END IF;
  END LOOP;
END $$;

-- Read-only access for the app role (continuous aggregates need explicit GRANT
-- — they do NOT inherit from the base table's permissions because the CAGG
-- is owned by `postgres`. Missing GRANT → endpoint returns
-- `permission denied for view X`, silent in the ingestor log).
GRANT SELECT ON readings_hourly         TO meteomap_app;
GRANT SELECT ON buoy_readings_hourly    TO meteomap_app;
GRANT SELECT ON lightning_hourly_zone   TO meteomap_app;
GRANT SELECT ON convection_daily_sector TO meteomap_app;
GRANT SELECT ON ica_daily_station       TO meteomap_app;

-- ── Spatial convection grid (5km Galicia) ──────
-- One row per (forecast_time, cell). The fetcher runs every 30min covering
-- t+0..t+5h. ON CONFLICT DO UPDATE so re-fetches refine the same cell with
-- a fresher model run. cell_i/cell_j are the grid indices from
-- spatialGridService.generateGridCells(GALICIA_GRID).
--
-- Volume estimate at 5km resolution:
--   ~2256 cells × 6 hours horizon × 48 runs/day = ~650K rows/day
--   With TimescaleDB compression (~3×) and 30d retention: ~1 GB total.
-- Starting at 10km (~640 cells) for first week, then promote to 5km.
CREATE TABLE IF NOT EXISTS convection_grid_hourly (
  time              TIMESTAMPTZ NOT NULL,        -- forecast_time (UTC hour)
  fetched_at        TIMESTAMPTZ NOT NULL,        -- when this row was ingested
  cell_i            SMALLINT    NOT NULL,
  cell_j            SMALLINT    NOT NULL,
  lat               REAL        NOT NULL,
  lon               REAL        NOT NULL,
  cape              REAL,                        -- J/kg
  lifted_index      REAL,                        -- °C (negative = unstable)
  cin               REAL,                        -- J/kg (positive value)
  boundary_layer_m  REAL,                        -- m
  precip_mm         REAL,                        -- mm/h, Open-Meteo `precipitation`
  risk              REAL        NOT NULL DEFAULT 0,  -- 0-100 (CAPE × -LI / 1000)
  PRIMARY KEY (time, cell_i, cell_j)
);

-- For existing deployments: add column if missing (non-breaking migration)
ALTER TABLE convection_grid_hourly ADD COLUMN IF NOT EXISTS precip_mm REAL;

SELECT create_hypertable(
  'convection_grid_hourly', 'time',
  chunk_time_interval => INTERVAL '7 days',
  if_not_exists => TRUE
);

CREATE INDEX IF NOT EXISTS idx_cgh_time_risk
  ON convection_grid_hourly (time DESC, risk DESC);

-- ON CONFLICT DO UPDATE requires UPDATE permission (not just INSERT)
GRANT SELECT, INSERT, UPDATE ON convection_grid_hourly TO meteomap_app;

-- Compression, as it runs in production (read there on 2026-12-02): by cell, newest first,
-- chunks older than 7 days. It was set by hand on the server and was never written here.
-- Only when compression is not on yet, like the readings block above.
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.hypertables
    WHERE hypertable_name = 'convection_grid_hourly' AND compression_enabled
  ) THEN
    ALTER TABLE convection_grid_hourly SET (
      timescaledb.compress,
      timescaledb.compress_segmentby = 'cell_i,cell_j',
      timescaledb.compress_orderby = 'time DESC'
    );
  END IF;
END $$;
SELECT add_compression_policy('convection_grid_hourly', INTERVAL '7 days', if_not_exists => TRUE);

-- ── convection_grid_daily_peak ──────────────────────────
-- Daily peak per cell. Powers the "Histórico de inestabilidad" tab on the
-- frontend (Phase 4) without scanning ~650K rows per query: each cell
-- collapses to one row per day with its peak CAPE/risk and total precip.
-- Useful queries:
--   SELECT * FROM convection_grid_daily_peak
--    WHERE bucket >= NOW() - INTERVAL '30 days'
--      AND peak_risk > 10                      -- 30d hotspot map
--   GROUP BY cell_i, cell_j;
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.continuous_aggregates
    WHERE view_name = 'convection_grid_daily_peak'
  ) THEN
    EXECUTE '
      CREATE MATERIALIZED VIEW convection_grid_daily_peak
      WITH (timescaledb.continuous) AS
      SELECT
        time_bucket(''1 day'', time, ''Europe/Madrid'') AS bucket,
        cell_i,
        cell_j,
        AVG(lat)              AS lat,
        AVG(lon)              AS lon,
        MAX(cape)             AS peak_cape,
        MIN(lifted_index)     AS min_lifted_index,
        MAX(risk)             AS peak_risk,
        AVG(cape)             AS avg_cape,
        AVG(cin)              AS avg_cin,
        SUM(precip_mm)        AS total_precip_mm,
        MAX(precip_mm)        AS peak_precip_mm,
        COUNT(*)              AS samples
      FROM convection_grid_hourly
      GROUP BY bucket, cell_i, cell_j
      WITH NO DATA
    ';
  END IF;
END $$;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM timescaledb_information.jobs
    WHERE proc_name = 'policy_refresh_continuous_aggregate'
      AND hypertable_name = 'convection_grid_daily_peak'
  ) THEN
    PERFORM add_continuous_aggregate_policy(
      'convection_grid_daily_peak',
      start_offset      => INTERVAL '3 days',
      end_offset        => INTERVAL '1 hour',
      schedule_interval => INTERVAL '1 hour'
    );
  END IF;
END $$;

GRANT SELECT ON convection_grid_daily_peak TO meteomap_app;

-- ── Prediction outcomes — measure storm_predictions accuracy ──
-- For each prediction made by the frontend stormPredictor, evaluate what
-- ACTUALLY happened in the next 6h. Enables measuring accuracy over time
-- and eventually re-calibrating signal weights from real outcomes.
--
-- Evaluation runs nightly (3 AM UTC) on predictions made >=6h ago that
-- don't have an outcome yet. See ingestor/outcomeEvaluator.ts.
CREATE TABLE IF NOT EXISTS prediction_outcomes (
  prediction_time TIMESTAMPTZ NOT NULL,    -- = storm_predictions.time
  sector          TEXT NOT NULL,            -- = storm_predictions.sector
  evaluated_at    TIMESTAMPTZ NOT NULL,
  -- Snapshot of what the prediction said (denormalized for ML training queries)
  predicted_probability SMALLINT,
  predicted_horizon     TEXT,
  predicted_severity    TEXT,
  -- Reality observed in the [prediction_time, prediction_time + 6h] window
  observed_lightning_count INT  DEFAULT 0,
  -- Open-Meteo grid (spatial coverage, model analysis ~10km interpolation)
  observed_max_rain_grid_mm     REAL,
  -- Real station readings (direct pluviometer measurements — ground truth where coverage exists)
  observed_max_rain_stations_mm REAL,
  -- Verdict uses MAX(grid, stations). NULL when prediction was in uncertain 30-60% band
  was_correct  BOOLEAN,
  notes        TEXT,
  PRIMARY KEY (prediction_time, sector)
);

CREATE INDEX IF NOT EXISTS idx_outcomes_eval_at
  ON prediction_outcomes (evaluated_at DESC);

GRANT SELECT, INSERT ON prediction_outcomes TO meteomap_app;

-- ── Magic Window detections ────────────────────────
-- One row per minute per sector when the magic-window detector fires.
-- Append-only; low volume (~1 row per hour at most).
--
-- The detector evaluates RARE alignments of SW synoptic + delta-T + thermal
-- hour + humid mouth — when active, multiple Rias Baixas spots become
-- favorable in the next 1-6h. Frontend may query the latest active row for
-- a banner.
CREATE TABLE IF NOT EXISTS magic_windows (
  time            TIMESTAMPTZ NOT NULL,
  sector          TEXT        NOT NULL,
  score           SMALLINT    NOT NULL,
  summary         TEXT        NOT NULL,
  estimated_hours SMALLINT    NOT NULL,
  PRIMARY KEY (time, sector)
);

CREATE INDEX IF NOT EXISTS idx_magic_windows_recent
  ON magic_windows (time DESC, sector);

GRANT SELECT, INSERT ON magic_windows TO meteomap_app;
GRANT SELECT, INSERT ON spot_scores TO meteomap_app;

-- ── Web Push subscriptions (lightning-safety channel) ──
-- One row per browser push subscription; spot_ids is the per-spot opt-in
-- list and the dispatcher fans out with `WHERE $1 = ANY(spot_ids)`.
-- Endpoint URLs are unguessable capability URLs minted by the browser push
-- service — the row stores exactly what PushManager handed the frontend,
-- nothing personal. Regular table (not a hypertable): tiny, mutable rows.
--
-- DELETE is granted on purpose: dead subscriptions (404/410 from the push
-- service, fail_count above threshold, or an explicit unsubscribe) are
-- pruned by the app itself.
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint    TEXT PRIMARY KEY,
  p256dh      TEXT NOT NULL,
  auth        TEXT NOT NULL,
  spot_ids    TEXT[] NOT NULL DEFAULT '{}',
  created_at  TIMESTAMPTZ DEFAULT NOW(),
  last_ok     TIMESTAMPTZ,
  fail_count  INT DEFAULT 0
);

GRANT SELECT, INSERT, UPDATE, DELETE ON push_subscriptions TO meteomap_app;

-- ── Retention: none. Our data is kept ─────────────────
-- Observations, field reports, predictions and scores are the history every check and every
-- model is built on, and they are worth more the more years they cover; the whole database is
-- 1,5 GB after eight months (30-oct-2026). So no table has a retention policy, and re-applying
-- this file removes any that was added by hand (five tables had one at 2 years).
SELECT remove_retention_policy('readings', if_exists => TRUE);
SELECT remove_retention_policy('convection_grid_hourly', if_exists => TRUE);
SELECT remove_retention_policy('storm_predictions', if_exists => TRUE);
SELECT remove_retention_policy('lightning_strikes', if_exists => TRUE);
SELECT remove_retention_policy('spot_scores', if_exists => TRUE);

-- ── Station calibration: the measured transfer function ────
-- How much of the free stream each land station actually sees, measured hour
-- by hour against a live buoy over a 90-day window, globally and per direction
-- sector. See ingestor/calibrationLogic.ts for the statistics and for why
-- "broken" and "sheltered" have to be told apart by response, not magnitude.
--
-- A snapshot per run rather than a mutable row: a station degrading over
-- months is exactly the thing this should be able to show, and an UPDATE would
-- erase it. Volume is trivial — a few hundred rows a day.
--
-- `buoy_id` is part of the measurement, not metadata. A reference that dies
-- invalidates every row that leaned on it, and without this column we could
-- not tell which ones those were.
CREATE TABLE IF NOT EXISTS station_calibration (
  computed_at     TIMESTAMPTZ      NOT NULL,
  station_id      TEXT             NOT NULL,
  buoy_id         INTEGER          NOT NULL,  -- reference: buoy station_id, or 0 = combined MeteoGalicia reference (Ons, Salvora, Cabo Udra, A Lanzada) since v2.160.0
  status          TEXT             NOT NULL,  -- exposed|sheltered|very_sheltered|unreferenced|dead|insufficient
  ratio           DOUBLE PRECISION,           -- station mean / reference mean, all directions
  hours           INTEGER          NOT NULL,
  days            INTEGER          NOT NULL DEFAULT 0,  -- days behind the correlation
  correlation     DOUBLE PRECISION,           -- Pearson vs the reference on DAILY means
  station_mean_ms DOUBLE PRECISION,
  buoy_mean_ms    DOUBLE PRECISION,
  window_days     INTEGER          NOT NULL,
  sectors         JSONB,                      -- [{sector,ratio,hours}] that cleared their floor
  PRIMARY KEY (computed_at, station_id)
);
SELECT create_hypertable('station_calibration', 'computed_at', if_not_exists => TRUE);
CREATE INDEX IF NOT EXISTS idx_station_calibration_station
  ON station_calibration (station_id, computed_at DESC);
GRANT SELECT, INSERT ON station_calibration TO meteomap_app;

-- ── Forecast archive ────────────────────────────────────────
-- Every sector forecast the ingestor already downloads (MeteoGalicia WRF with
-- the Open-Meteo convection fields merged in), kept with the hour it was
-- ISSUED. The live cache overwrites each hour's forecast with the newest one,
-- and convection_grid_hourly keeps a single row per hour written mostly AFTER
-- that hour: neither can say what we knew in the morning about the afternoon.
-- A model that should warn hours ahead has to learn from forecasts that
-- existed hours ahead, or it learns from the answer.
--
-- No extra provider requests: rows are written from the refresh that already
-- happens (about once an hour per sector). ~3,500 rows a day.
CREATE TABLE IF NOT EXISTS forecast_archive (
  issued_at    TIMESTAMPTZ NOT NULL,   -- hour the forecast was fetched (truncated)
  valid_time   TIMESTAMPTZ NOT NULL,   -- hour the forecast is for
  sector       TEXT        NOT NULL,
  model        TEXT        NOT NULL,   -- 'wrf+om' (WRF + Open-Meteo convection) | 'wrf' (convection missing) | 'om'
  wind_ms      REAL,
  wind_dir     REAL,
  gust_ms      REAL,
  temp_c       REAL,
  humidity     REAL,
  precip_mm    REAL,
  precip_prob  REAL,
  cloud_pct    REAL,
  pressure     REAL,
  solar_wm2    REAL,
  cape         REAL,
  cin          REAL,
  lifted_index REAL,
  pbl_m        REAL,
  t500_c       REAL,
  sky_state    TEXT,
  PRIMARY KEY (issued_at, sector, valid_time)
);
ALTER TABLE forecast_archive ADD COLUMN IF NOT EXISTS cloud_low_pct REAL;  -- 2-nov: low cloud decides the breeze
ALTER TABLE forecast_archive ADD COLUMN IF NOT EXISTS visibility_m REAL;   -- 2-nov
ALTER TABLE forecast_archive ADD COLUMN IF NOT EXISTS snow_level_m REAL;   -- 29-dic: height the snow comes down to (WRF)
SELECT create_hypertable('forecast_archive', 'issued_at', if_not_exists => TRUE, chunk_time_interval => INTERVAL '30 days');
CREATE INDEX IF NOT EXISTS idx_forecast_archive_valid
  ON forecast_archive (sector, valid_time, issued_at DESC);
GRANT SELECT, INSERT ON forecast_archive TO meteomap_app;

-- ── Day-before forecast at the ML buoys ─────────────────────
-- What the weather model predicted 24 h before each hour (Open-Meteo previous
-- runs, *_previous_day1) at the five buoys the ML wind model predicts. It
-- already existed when the model has to speak about that hour, so it is a
-- feature that does not leak the answer. Measured 28-sep: afternoon error of
-- the wind model 2.46 -> 1.91 kt. Written by nwpPreviousFetcher.ts every 6 h;
-- a point without history gets it once, in chunks.
-- Since 6-oct also three other models at the buoys ('<model>@boya:<id>': never
-- starts with 'boya', the ML pipeline reads point LIKE 'boya%') and the 47
-- stations of the overnight-minimum model ('est:<station_id>'), with
-- temperature and cloud. ~700k rows a year: still a plain table.
CREATE TABLE IF NOT EXISTS nwp_previous_hourly (
  valid_time  TIMESTAMPTZ NOT NULL,   -- hour the forecast is for (UTC)
  point       TEXT        NOT NULL,   -- 'boya:<id>' (ML pipeline), 'spot:<spot_id>', '<ecmwf|gfs|ukmo>@boya:<id>', 'est:<station_id>'
  lead_days   SMALLINT    NOT NULL,   -- 1 = predicted 24 h before valid_time
  wind_kt     REAL,
  wind_dir    REAL,
  gust_kt     REAL,
  temp_c      REAL,                   -- 2 m temperature (6-oct)
  cloud_pct   REAL,                   -- total cloud cover, % (6-oct)
  fetched_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (valid_time, point, lead_days)
);
-- 6-oct: the table already existed in production without these two.
ALTER TABLE nwp_previous_hourly ADD COLUMN IF NOT EXISTS temp_c REAL;
ALTER TABLE nwp_previous_hourly ADD COLUMN IF NOT EXISTS cloud_pct REAL;
-- UPDATE too: the fetcher upserts (ON CONFLICT DO UPDATE needs it).
GRANT SELECT, INSERT, UPDATE ON nwp_previous_hourly TO meteomap_app;
DO $ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON nwp_previous_hourly TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON nwp_previous_hourly TO ml_job;
  END IF;
END $;

-- ── Field reports ─────────────────────────────────────
-- Someone at the water says whether the wind matches the figure the app showed
-- (more / same / less) and how much whitecap there is. Labels for checking the
-- app, never drawn on the map. Nothing about the reporter is stored except the
-- code of a personal observer link, when they used one; anonymous reports have
-- observer NULL. Observers are added by hand:
--   INSERT INTO field_observers (code, name) VALUES ('codigoelegido', 'Nombre');
CREATE TABLE IF NOT EXISTS field_observers (
  code        TEXT        PRIMARY KEY,   -- 6-32 chars a-z0-9, goes in the link as ?obs=
  name        TEXT        NOT NULL,
  active      BOOLEAN     NOT NULL DEFAULT TRUE,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
-- New codes at least 12 characters (they are generated at random, 14): a short hand-picked one
-- could be guessed. NOT VALID: rows from before the rule are not rechecked.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'field_observers_code_len') THEN
    ALTER TABLE field_observers ADD CONSTRAINT field_observers_code_len CHECK (char_length(code) >= 12) NOT VALID;
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS field_reports (
  time         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  spot_id      TEXT        NOT NULL,
  sector       TEXT,
  observer     TEXT,                   -- field_observers.code, or NULL (anonymous)
  wind_vs_app  SMALLINT    NOT NULL CHECK (wind_vs_app BETWEEN -1 AND 1),   -- -1 less, 0 same, 1 more
  whitecaps    SMALLINT    CHECK (whitecaps BETWEEN 0 AND 2),              -- LEGACY (v2.143, never filled): replaced by water_state
  app_verdict  TEXT,                   -- what the reporter's screen showed
  app_wind_kt  REAL,
  app_version  TEXT,
  -- What the water looks like, which works on a sheltered spot too (whitecaps almost never
  -- form at Cesantes): 0 mirror, 1 moved without foam, 2 some foam, 3 foam everywhere.
  water_state  SMALLINT    CHECK (water_state BETWEEN 0 AND 3),
  dir_seen     SMALLINT    CHECK (dir_seen BETWEEN 0 AND 315 AND dir_seen % 45 = 0)  -- where the wind comes FROM, 8 points
);
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS water_state SMALLINT CHECK (water_state BETWEEN 0 AND 3);
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS dir_seen SMALLINT CHECK (dir_seen BETWEEN 0 AND 315 AND dir_seen % 45 = 0);
-- Knots seen, in ranges (0-5, 5-8, 8-12, 12-16, 16-20, 20-30): only observers with a personal link.
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS kt_lo SMALLINT CHECK (kt_lo BETWEEN 0 AND 30);
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS kt_hi SMALLINT CHECK (kt_hi BETWEEN 0 AND 30);
-- What the observers' BETA said when an observer reported that spot (null = no BETA active), and
-- whether they opened it before reporting: reports made with the figure in front are told apart.
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS beta_kt REAL;
ALTER TABLE field_reports ADD COLUMN IF NOT EXISTS beta_seen BOOLEAN;
CREATE INDEX IF NOT EXISTS idx_field_reports_observer ON field_reports (observer, time DESC) WHERE observer IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_field_reports_time ON field_reports (time DESC);
GRANT SELECT, INSERT ON field_reports TO meteomap_app;
GRANT SELECT ON field_observers TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON field_reports, field_observers TO grafana_ro;
  END IF;
END $$;

-- ── Survey «Opina» (?opina) ───────────────────────────
-- Would anyone pay, and for what. Every answer is a key from a closed list
-- (src/services/opinaSurvey.ts); only the comment (sanitized, 300 characters)
-- and an optional contact the person typed on purpose are free text. No IP,
-- no device id, and the time only to the HOUR (an exact time could be matched
-- against the web server's access log, which does keep the address). The app
-- user can only INSERT: it never reads the contacts. Contacts are deleted on
-- 31-mar-2027, the date the page promises (also in the project's pending list).
CREATE TABLE IF NOT EXISTS opina_answers (
  time         TIMESTAMPTZ NOT NULL DEFAULT date_trunc('hour', NOW()),
  version      SMALLINT    NOT NULL,
  profile      TEXT        NOT NULL,
  channel      TEXT        NOT NULL,
  answers      JSONB       NOT NULL,
  comment      TEXT        CHECK (char_length(comment) <= 300),
  contact      TEXT        CHECK (char_length(contact) <= 120),
  app_version  TEXT
);
CREATE INDEX IF NOT EXISTS idx_opina_answers_time ON opina_answers (time DESC);
GRANT INSERT ON opina_answers TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meteomap_api') THEN
    GRANT INSERT ON opina_answers TO meteomap_api;
  END IF;
  -- Grafana counts the funnel: only columns of closed-list values, never the comment or the contact
  -- (agreed with infra on 2-dec; the panel hides any group under 3 answers).
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT (time, version, profile, channel, answers) ON opina_answers TO grafana_ro;
  END IF;
END $$;

-- ── BETAs for observers ────────────────────────────────
-- The latest state of each hypothesis in its exam (one row per kind and spot, overwritten every
-- cycle by the ingestor). The API shows it only to observers with a personal code and stamps it on
-- their reports (field_reports.beta_kt). Never the map's figure.
CREATE TABLE IF NOT EXISTS beta_signals (
  kind         TEXT        NOT NULL,   -- 'dusk' = «Cesantes al anochecer» (src/services/cesantesDuskBeta.ts)
  spot_id      TEXT        NOT NULL,
  time         TIMESTAMPTZ NOT NULL,
  active       BOOLEAN     NOT NULL,
  estimate_kt  REAL,                   -- what the BETA says (only when active)
  app_kt       REAL,                   -- what the map showed at that moment
  reason       TEXT,                   -- why not, when inactive
  PRIMARY KEY (kind, spot_id)
);
GRANT SELECT, INSERT, UPDATE ON beta_signals TO meteomap_app;
-- The observers' «Laboratorio» reads the model container's results (tables created by its own setup,
-- so only when they exist): read-only.
DO $$ BEGIN
  IF to_regclass('ml_predictions') IS NOT NULL THEN GRANT SELECT ON ml_predictions TO meteomap_app; END IF;
  IF to_regclass('ml_models') IS NOT NULL THEN GRANT SELECT ON ml_models TO meteomap_app; END IF;
END $$;

-- ── Station health ─────────────────────────────────────
-- A sensor failure seen by the nightly detectors (stationHealthJob.ts): one row per day, station,
-- variable and rule. The rule that takes a variable out (failures on 3 distinct days in 30, back
-- after 14 clean days) lives in src/services/stationHealth.ts. The readings are never touched:
-- this decides who uses them, not what is kept.
CREATE TABLE IF NOT EXISTS station_health_strikes (
  day         DATE        NOT NULL,   -- local day (Galicia)
  station_id  TEXT        NOT NULL,
  variable    TEXT        NOT NULL,   -- wind|temperature|humidity|precipitation|solar|pressure
  rule        TEXT        NOT NULL,   -- the detector that saw it
  detail      TEXT,                   -- the numbers behind it
  PRIMARY KEY (day, station_id, variable, rule)
);
-- One row per day the detectors ran: a day without failures is not a day nobody checked.
CREATE TABLE IF NOT EXISTS station_health_days (
  day          DATE        PRIMARY KEY,
  computed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stations     INTEGER     NOT NULL,
  strikes      INTEGER     NOT NULL
);
GRANT SELECT, INSERT ON station_health_strikes, station_health_days TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON station_health_strikes, station_health_days TO grafana_ro;
  END IF;
END $$;
-- How far each sensor can be trusted, day by day (sensorConfidence.ts). Only the days that are not
-- good have a row: 1 = low, the day is inside a stretch of failures and does not count; 2 = medium,
-- it failed that day alone or is under observation after a stretch. The readings are never touched.
-- Rewritten every night for the last 120 days, because a stretch starts at its first failure.
CREATE TABLE IF NOT EXISTS sensor_confidence (
  day         DATE        NOT NULL,   -- local day (Galicia)
  station_id  TEXT        NOT NULL,
  variable    TEXT        NOT NULL,   -- temperature|humidity|precipitation
  level       SMALLINT    NOT NULL CHECK (level IN (1, 2)),
  reason      TEXT        NOT NULL,   -- what failed
  PRIMARY KEY (day, station_id, variable)
);
GRANT SELECT, INSERT, DELETE ON sensor_confidence TO meteomap_app;
-- The readings without the values of the days at low confidence, for studies and models. The dew
-- point comes from the temperature and the humidity, so it goes with either.
CREATE OR REPLACE VIEW readings_trusted AS
SELECT r.time, r.station_id, r.source,
       CASE WHEN c.temp THEN NULL ELSE r.temperature END AS temperature,
       CASE WHEN c.hum THEN NULL ELSE r.humidity END AS humidity,
       CASE WHEN c.temp OR c.hum THEN NULL ELSE r.dew_point END AS dew_point,
       CASE WHEN c.rain THEN NULL ELSE r.precip END AS precip,
       r.wind_speed, r.wind_gust, r.wind_dir, r.pressure, r.solar_rad, r.visibility, r.qc_flag
  FROM readings r
  LEFT JOIN (
    SELECT day, station_id, bool_or(variable = 'temperature') AS temp, bool_or(variable = 'humidity') AS hum,
           bool_or(variable = 'precipitation') AS rain
      FROM sensor_confidence WHERE level = 1 GROUP BY day, station_id
  ) c ON c.station_id = r.station_id AND c.day = (r.time AT TIME ZONE 'Europe/Madrid')::date;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meteomap_api') THEN
    GRANT SELECT ON sensor_confidence TO meteomap_api;  -- which sensors do not count
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON sensor_confidence, readings_trusted TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON sensor_confidence, readings_trusted TO ml_job;
  END IF;
END $$;

-- Never switched on, and its fetcher was removed in v2.178.25: MeteoGalicia said on 9-oct their map
-- services are not for third parties. The table stays (empty) until it is dropped on purpose.
-- IDEG lightning archive (idegLightningArchive.ts): the discharges of MeteoGalicia's own lightning
-- viewer, from the Xunta's public map service «Observacion_raios_ultimas_24h» (layer 1), INCLUDING
-- intra-cloud ones (intra_cloud = CloudInd 1) and how well each was located. Shadow only: no alert
-- reads it. It is to measure whether intra-cloud discharges warn earlier than ground strikes and how
-- late the service publishes (fetched_at - time). Separate from lightning_strikes on purpose: the same
-- ground strike comes from both feeds with different time precision, and mixing them would count it twice.
CREATE TABLE IF NOT EXISTS lightning_ideg (
  time          TIMESTAMPTZ      NOT NULL,   -- UTC, to the second
  lat           DOUBLE PRECISION NOT NULL,
  lon           DOUBLE PRECISION NOT NULL,
  peak_current  REAL,                        -- kA, signed
  intra_cloud   BOOLEAN          NOT NULL,
  multiplicity  SMALLINT,
  sensors       SMALLINT,                    -- detectors that located it (Nsensores)
  semi_major    REAL,                        -- error ellipse as published (SemiEjeMayor / SemiEjeMenor)
  semi_minor    REAL,
  chi_square    REAL,
  source_id     BIGINT,                      -- idDescargas, reference only
  fetched_at    TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (time, lat, lon)
);
SELECT create_hypertable('lightning_ideg', 'time', if_not_exists => TRUE);
GRANT SELECT, INSERT ON lightning_ideg TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON lightning_ideg TO grafana_ro;
  END IF;
END $$;

-- ── METAR archive (metarArchive.ts) ───────────────────────
-- The reports of the Galician airports (LEVX Vigo, LEST Santiago, LECO A Coruña) as published,
-- every 30 min. The map read them live and nothing kept them; stored, present weather (FG, BR,
-- BCFG) plus visibility is the measured fog label the Rías lacked. Raw text kept so any field
-- can be re-read later. ~150 rows a day: no hypertable.
CREATE TABLE IF NOT EXISTS metar_reports (
  obs_time      TIMESTAMPTZ NOT NULL,
  icao          TEXT        NOT NULL,
  visibility_km REAL,                  -- 10 = «10 km or more» (CAVOK, 9999)
  wx            TEXT,                  -- present weather as reported; NULL = none
  temp_c        REAL,
  dewpoint_c    REAL,
  wind_dir      REAL,                  -- NULL when variable (VRB)
  wind_kt       REAL,
  gust_kt       REAL,
  pressure_hpa  REAL,
  cover         TEXT,
  clouds        TEXT,                  -- layers as in the report, e.g. "FEW008 BKN020"
  raw_ob        TEXT        NOT NULL,
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (icao, obs_time)
);
GRANT SELECT, INSERT ON metar_reports TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON metar_reports TO grafana_ro;
  END IF;
END $$;

-- ── INTECMAR archive (intecmarArchive.ts) ─────────────────
-- The Observatorio Costeiro's own record (api.intecmar.gal, CC BY-SA 4.0: cite «Observatorio Costeiro
-- da Xunta de Galicia»). Once a day: the two whole UTC days before, every 10-minute value of the five
-- live platforms with its quality code (Copernicus 0-9, 1 = good), as published and never filtered;
-- re-asked values refresh their code. It fills the holes of the live feed (buoy_readings lost 35-45 %
-- of Cortegada's readings, 19-oct-2026) without touching it. ~45 series x 144 a day.
CREATE TABLE IF NOT EXISTS intecmar_platform (
  time           TIMESTAMPTZ      NOT NULL,   -- UTC
  station_code   INTEGER          NOT NULL,   -- 15001 Cortegada, 15004 A Guarda, 15005 Ribeira, 15009 Muros, 15100 Rande
  parameter_id   INTEGER          NOT NULL,   -- 81 wind speed, 82 wind dir, 83 air temp, 86 RH, 10018 dew point, 20003 water temp, 20005 salinity, 20000 current speed
  func           TEXT             NOT NULL,   -- AVG, RACHA (gust)...
  depth_m        DOUBLE PRECISION NOT NULL,   -- positive = depth, negative = height (wind at -5)
  parameter_code TEXT             NOT NULL,   -- VV, DV, TA, HR, TO, TAU, SAL, VC
  value          DOUBLE PRECISION,            -- NULL when published as -9999
  quality_code   SMALLINT,
  fetched_at     TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_code, parameter_id, func, depth_m, time)
);
SELECT create_hypertable('intecmar_platform', 'time', if_not_exists => TRUE);
GRANT SELECT, INSERT, UPDATE ON intecmar_platform TO meteomap_app;

-- The weekly CTD profiles (43 stations, two campaigns a week), one row per scan and parameter with its
-- QualityFlag. The first scans of a cast are taken out of the water (pressure ~0.25 dbar, salinity ~1,
-- flag 0): kept, so filter by pressure when reading. cast_date as published, without a time zone.
CREATE TABLE IF NOT EXISTS intecmar_ctd (
  cast_id       INTEGER          NOT NULL,
  station_code  TEXT             NOT NULL,   -- V3 Rande, V4 Chapela, V2 Moaña, P0 Combarro...
  cast_date     TIMESTAMP        NOT NULL,
  config_name   TEXT,
  scan          INTEGER          NOT NULL,
  parameter     TEXT             NOT NULL,   -- Temperatura, Salinidad, Presión, Oxígeno, pH...
  value         DOUBLE PRECISION,
  quality_flag  SMALLINT,
  units         TEXT,
  fetched_at    TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (cast_id, scan, parameter)
);
CREATE INDEX IF NOT EXISTS intecmar_ctd_station_date ON intecmar_ctd (station_code, cast_date);
GRANT SELECT, INSERT, UPDATE ON intecmar_ctd TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON intecmar_platform, intecmar_ctd TO grafana_ro;
  END IF;
END $$;

-- ── INTECMAR history: hourly values of the platforms since 2007 (intecmarHistory.ts) ──
-- INTECMAR's own hourly aggregates (function AVG, and MAX for the wind = the hour's highest gust), a
-- month of one series per request, at most a thousand requests a night. Kept as published: NULL where
-- they publish -9999, with its quality code (codes of a year are final from the middle of the next one,
-- when the history reads that year again). `time` as published (the first value of 2007 is 01:00).
-- Same key as intecmar_platform, one-year chunks: ~10 M rows when complete.
CREATE TABLE IF NOT EXISTS intecmar_platform_hourly (
  time           TIMESTAMPTZ      NOT NULL,   -- UTC
  station_code   INTEGER          NOT NULL,   -- as intecmar_platform, plus 15002 Cíes (dead since 4-dec-2025)
  parameter_id   INTEGER          NOT NULL,
  func           TEXT             NOT NULL,   -- AVG, MAX
  depth_m        DOUBLE PRECISION NOT NULL,
  parameter_code TEXT             NOT NULL,
  value          DOUBLE PRECISION,
  quality_code   SMALLINT,
  fetched_at     TIMESTAMPTZ      NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_code, parameter_id, func, depth_m, time)
);
SELECT create_hypertable('intecmar_platform_hourly', 'time', chunk_time_interval => INTERVAL '1 year', if_not_exists => TRUE);
GRANT SELECT, INSERT, UPDATE ON intecmar_platform_hourly TO meteomap_app;

-- What the history has asked, month by month: the job's whole state (it goes on where it stopped) and
-- what Grafana shows. status: ok (stored), empty (no value at all that month), error (retried a week
-- later, 3 times at most; `attempts` counts the failures).
CREATE TABLE IF NOT EXISTS intecmar_history_months (
  station_code   INTEGER     NOT NULL,
  parameter_id   INTEGER     NOT NULL,
  func           TEXT        NOT NULL,
  month          DATE        NOT NULL,       -- first day of the month (UTC)
  status         TEXT        NOT NULL,
  hourly_rows    INTEGER     NOT NULL DEFAULT 0,
  attempts       INTEGER     NOT NULL DEFAULT 0,
  error          TEXT,
  fetched_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_code, parameter_id, func, month)
);
GRANT SELECT, INSERT, UPDATE ON intecmar_history_months TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON intecmar_platform_hourly, intecmar_history_months TO grafana_ro;
  END IF;
END $$;

-- ── MeteoGalicia 2 m wind, SHADOW archive (mgAuxArchive.ts) ───────────────
-- 39 MeteoGalicia stations (most of the 19xxx agro-meteorological series: Prado 19032 next to the
-- Castrelo reservoir, EVEGA Leiro 19026, Cequeliños 19048...) measure wind ONLY at 2 m, among the
-- vines, plus wet-leaf time. The normalizer reads only the 10 m codes, so this was lost. It comes in
-- the same ultimos10min answer we already fetch: no extra request.
-- SHADOW: nothing reads this table. At 2 m among vines the 10-min mean read ~1/4 of the wind on the
-- water on the one strong day checked (3-aug), so it must not reach readings.wind_speed, the engine
-- or the map until an exam against field truths validates it. Values as published, -9999 and
-- MeteoGalicia's own rejected values (validation code other than 1) stored as NULL.
-- ~45 stations x 144 a day.
-- Visibility, irradiance and precipitation of the port stations of Puertos del Estado (POEM), in the
-- rows we already ask for (ingestor/poemAuxArchive.ts). Value divided by its factor, with its quality
-- flag, not filtered. Measured visibility is the truth fog lacks, and low cloud decides the breeze.
CREATE TABLE IF NOT EXISTS poem_aux (
  time              TIMESTAMPTZ NOT NULL,
  station_id        INTEGER     NOT NULL,   -- as in buoy_readings
  visibility        REAL,                   -- vs, in the unit of `units`
  visibility_qc     SMALLINT,
  visibility_cause  TEXT,                   -- vs_cause, as POEM gives it
  irradiance        REAL,                   -- ir
  irradiance_qc     SMALLINT,
  precip            REAL,                   -- pc
  precip_qc         SMALLINT,
  units             TEXT,                   -- what POEM declares, e.g. vs=km;ir=W/m2;pc=mm
  fetched_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_id, time)
);
SELECT create_hypertable('poem_aux', 'time', if_not_exists => TRUE);
GRANT SELECT, INSERT ON poem_aux TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON poem_aux TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON poem_aux TO ml_job;
  END IF;
END $$;

-- What AEMET's hourly answer carries and readings does not keep (ingestor/aemetAuxArchive.ts).
CREATE TABLE IF NOT EXISTS aemet_aux (
  time         TIMESTAMPTZ NOT NULL,
  station_id   TEXT        NOT NULL,   -- aemet_<idema>, as in readings
  ta_min       REAL,                   -- C, minimum of the hour (tamin)
  ta_max       REAL,                   -- C, maximum of the hour (tamax)
  ground_temp  REAL,                   -- C at the surface (ts)
  soil_5       REAL,                   -- C at 5 cm (tss5cm)
  soil_20      REAL,                   -- C at 20 cm (tss20cm)
  wind_sd      REAL,                   -- m/s (stdvv)
  dir_sd       REAL,                   -- degrees (stddv)
  geo925       REAL,                   -- geopotential height of 925 hPa
  fetched_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_id, time)
);
SELECT create_hypertable('aemet_aux', 'time', if_not_exists => TRUE);
GRANT SELECT, INSERT ON aemet_aux TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON aemet_aux TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON aemet_aux TO ml_job;
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS mg_aux_readings (
  time          TIMESTAMPTZ NOT NULL,   -- UTC, end of the 10-min period
  station_id    TEXT        NOT NULL,   -- mg_<idEstacion>, as in readings
  wind_2m       REAL,                   -- m/s, 10-min mean at 2 m (VV_AVG_2m)
  gust_2m       REAL,                   -- m/s (VV_RACHA_2m)
  dir_2m        REAL,                   -- degrees, from (DV_AVG_2m)
  wind_sd_2m    REAL,                   -- m/s, std deviation of speed (VV_SD_2m)
  dir_sd_2m     REAL,                   -- degrees, std deviation of direction (DV_SD_2m)
  leaf_wet_min  REAL,                   -- minutes of wet leaf within the 10 min (HF_SUM_2m)
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_id, time)
);
SELECT create_hypertable('mg_aux_readings', 'time', if_not_exists => TRUE);
-- 2-nov: the rest of the same answer. Grass and soil temperature for frost, sun for what low cloud
-- does to the breeze, spread of the 10 m wind. Nothing reads them yet: they are kept for the models.
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS grass_temp REAL;     -- C at 0.1 m (TA_AVG_0.1m)
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS soil_temp_10 REAL;   -- C at -0.1 m (TS_AVG_-0.1m)
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS soil_moist_20 REAL;  -- HS_CV_AVG_-0.2m
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS sun_min REAL;        -- minutes of sun in the 10 (HSOL_SUM_1.5m)
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS wind_sd_10 REAL;     -- m/s (VV_SD_10m)
ALTER TABLE mg_aux_readings ADD COLUMN IF NOT EXISTS dir_sd_10 REAL;      -- degrees (DV_SD_10m)
GRANT SELECT, INSERT ON mg_aux_readings TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON mg_aux_readings TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON mg_aux_readings TO ml_job;
  END IF;
END $$;

-- ── MeteoGalicia hourly record of every station (mgHourlyArchive.ts) ──────
-- One request a night, all stations. Since 28-oct the 10-min service freezes for 40-90 min on working
-- days and what it did not show is gone from readings; the hourly record still has it. Values as
-- published, kept next to their validation code. Nothing reads it yet, and it never goes to readings.
CREATE TABLE IF NOT EXISTS mg_hourly (
  time          TIMESTAMPTZ NOT NULL,   -- UTC, as published (instanteLecturaUTC)
  station_id    TEXT        NOT NULL,   -- mg_<idEstacion>, as in readings
  wind_avg      REAL,                   -- m/s at 10 m (VV_AVG_10m): 4 of 155 stations at first, the rest weeks later
  wind_gust     REAL,                   -- m/s (VV_RACHA_10m)
  wind_dir      REAL,                   -- degrees, from (DV_AVG_10m)
  wind_avg_2m   REAL,                   -- m/s at 2 m, among the vines: not wind on the water
  wind_gust_2m  REAL,
  wind_dir_2m   REAL,
  temp          REAL,                   -- C at 1.5 m
  temp_min      REAL,
  temp_max      REAL,
  humidity      REAL,                   -- %
  precip        REAL,                   -- L/m2 in the hour
  rain_rate     REAL,                   -- mm/h, highest in the hour (IP_MAX_1.5m)
  solar         REAL,                   -- W/m2
  sun_h         REAL,                   -- hours of sun in the hour
  pressure      REAL,                   -- hPa at the station
  pressure_red  REAL,                   -- hPa reduced to sea level
  leaf_wet_h    REAL,                   -- hours of wet leaf in the hour
  flags         JSONB,                  -- {code: validation} for every value whose code is not 1: 2 suspect, 3 wrong, 5 interpolated
  fetched_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (station_id, time)
);
SELECT create_hypertable('mg_hourly', 'time', chunk_time_interval => INTERVAL '1 month', if_not_exists => TRUE);
GRANT SELECT, INSERT, UPDATE ON mg_hourly TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON mg_hourly TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON mg_hourly TO ml_job;
  END IF;
END $$;

-- ── MeteoGalicia official warnings, with start and end (mgWarningsArchive.ts) ──────
-- The RSS only says what is in force or announced now. One row per type, zone, level and span,
-- with the first and the last time the feed showed it (every 30 min). Nothing reads it yet:
-- it is the label to judge storm, wind and rain detectors with afterwards.
CREATE TABLE IF NOT EXISTS mg_warnings (
  type_id       INTEGER     NOT NULL,   -- idtipoalerta of the feed
  zone_id       INTEGER     NOT NULL,
  level         SMALLINT    NOT NULL,   -- 1 yellow, 2 orange, 3 red
  start_time    TIMESTAMPTZ NOT NULL,
  end_time      TIMESTAMPTZ NOT NULL,
  type          TEXT        NOT NULL,   -- as the feed names it (Galician)
  zone          TEXT        NOT NULL,
  comment       TEXT,
  published_at  TIMESTAMPTZ,            -- pubDate of the item
  first_seen    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (type_id, zone_id, level, start_time, end_time)
);
CREATE INDEX IF NOT EXISTS mg_warnings_start_idx ON mg_warnings (start_time DESC);
GRANT SELECT, INSERT, UPDATE ON mg_warnings TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON mg_warnings TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON mg_warnings TO ml_job;
  END IF;
END $$;

-- ── Nearshore wave forecast of Puertos del Estado (POEM, SAPO and Rias Baixas meshes) ──
-- 94 points inside the rias and off the surf beaches, hourly, 72 h, one set per model run.
-- Values AS SENT (integers): factor and unit not confirmed by the provider yet. Nothing reads it:
-- kept to compare the forecast with what was measured, run by run.
CREATE TABLE IF NOT EXISTS poem_wave_points (
  code       INTEGER PRIMARY KEY,
  mesh       TEXT             NOT NULL,
  latitude   DOUBLE PRECISION NOT NULL,
  longitude  DOUBLE PRECISION NOT NULL,
  kind       TEXT,
  first_seen TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE TABLE IF NOT EXISTS poem_wave_forecast (
  code      INTEGER     NOT NULL,
  mesh      TEXT        NOT NULL,
  run_time  TIMESTAMPTZ NOT NULL,   -- when the mesh last ran (fecha_ejec)
  time      TIMESTAMPTZ NOT NULL,   -- forecast hour
  mt_hm0    INTEGER,                -- total sea: height, peak period, mean period, direction
  mt_tp     INTEGER,
  mt_tm02   INTEGER,
  mt_dmd    INTEGER,
  mf1_hm0   INTEGER,                -- first swell: height
  mv_hm0    INTEGER,                -- wind sea: height (empty in these meshes so far)
  vv_imd    INTEGER,                -- wind speed and direction of the model
  vv_dmd    INTEGER,
  PRIMARY KEY (code, run_time, time)
);
CREATE INDEX IF NOT EXISTS poem_wave_forecast_time_idx ON poem_wave_forecast (time DESC);
GRANT SELECT, INSERT, UPDATE ON poem_wave_points TO meteomap_app;
GRANT SELECT, INSERT ON poem_wave_forecast TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON poem_wave_points, poem_wave_forecast TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON poem_wave_points, poem_wave_forecast TO ml_job;
  END IF;
END $$;

-- ── Feed status (F-01 of the 26-nov-2026 audit) ─────────
-- When each feed the ingestor polls last answered well. The ingestor writes it on every poll and
-- the API, which runs as another process, reads it: without it the map could not tell «no
-- strikes» from «we could not ask». Today only 'lightning'.
CREATE TABLE IF NOT EXISTS feed_status (
  feed        TEXT        PRIMARY KEY,
  last_ok_at  TIMESTAMPTZ,            -- last poll with a good answer, stored; NULL until one
  last_try_at TIMESTAMPTZ NOT NULL    -- last poll, good or not
);
GRANT SELECT, INSERT, UPDATE ON feed_status TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'meteomap_api') THEN
    GRANT SELECT ON feed_status TO meteomap_api;
    GRANT SELECT ON forecast_archive, mg_aux_readings TO meteomap_api;  -- /api/v1/snow
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON feed_status TO grafana_ro;
  END IF;
END $$;

-- ── Surf wave log ────────────────────────────────────────
-- Once an hour, for each surf beach: the wave the map shows there (model height at the spot,
-- times the spot's factor, times the swell alignment) next to what the open-sea buoy of Cabo
-- Silleiro measured. Kept to check the per-beach factors over storms and ordinary days alike.
-- Nothing reads the table and nothing is shown (ingestor/surfWaveLog.ts).
CREATE TABLE IF NOT EXISTS surf_wave_log (
  time            TIMESTAMPTZ NOT NULL,   -- the hour of the note
  spot_id         TEXT        NOT NULL,
  source          TEXT        NOT NULL,   -- 'uswan' | 'open-meteo'
  forecast_time   TIMESTAMPTZ NOT NULL,   -- the forecast hour used, the nearest to `time`
  raw_height_m    REAL        NOT NULL,   -- model height at the spot, before any correction
  period_s        REAL,
  wave_dir        REAL,                   -- where the sea comes from, NULL when the model has none
  coastal_factor  REAL        NOT NULL,   -- the spot's factor that hour
  alignment       REAL        NOT NULL,   -- swell alignment multiplier
  beach_height_m  REAL        NOT NULL,   -- what the map shows
  buoy_time       TIMESTAMPTZ,            -- Cabo Silleiro reading used, NULL when older than 3 h
  buoy_height_m   REAL,
  buoy_period_s   REAL,
  buoy_dir        REAL,
  PRIMARY KEY (time, spot_id)
);
-- Since 29-dic-2026, to judge the nearshore model (USWAN) before it decides what the map shows.
ALTER TABLE surf_wave_log ADD COLUMN IF NOT EXISTS total_height_m REAL;          -- total sea of the model above (raw_height_m is its swell)
ALTER TABLE surf_wave_log ADD COLUMN IF NOT EXISTS nearshore_time TIMESTAMPTZ;   -- hour of the nearshore model used
ALTER TABLE surf_wave_log ADD COLUMN IF NOT EXISTS nearshore_height_m REAL;      -- its total height in the water ~500 m off the beach, no factor applied
GRANT SELECT, INSERT ON surf_wave_log TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON surf_wave_log TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON surf_wave_log TO ml_job;
  END IF;
END $$;

-- ── MeteoGalicia beach forecast log ──────────────────────
-- A few times a day, what MeteoGalicia's beach forecast says for today at the beaches our spots
-- name: the sea in their three steps, the water and the UV. One row for the day before their
-- update of that day and one after it. Kept to compare with surf_wave_log and the buoys; nothing
-- reads the table and nothing is shown (ingestor/mgBeachLog.ts).
CREATE TABLE IF NOT EXISTS mg_beach_log (
  day            DATE        NOT NULL,   -- local day the forecast line is for
  beach_id       INTEGER     NOT NULL,   -- their id of the beach
  updated        BOOLEAN     NOT NULL,   -- whether they had updated that day's forecast when read
  spot_id        TEXT        NOT NULL,   -- our spot that names the beach
  first_seen     TIMESTAMPTZ NOT NULL,
  last_seen      TIMESTAMPTZ NOT NULL,
  updated_at     TIMESTAMPTZ,            -- their update time, NULL while not updated that day
  sea_morning    SMALLINT,               -- 1 weak, 2 moderate, 3 strong
  sea_afternoon  SMALLINT,
  sea_night      SMALLINT,
  water_c        REAL,
  uv_max         REAL,
  PRIMARY KEY (day, beach_id, updated)
);
GRANT SELECT, INSERT, UPDATE ON mg_beach_log TO meteomap_app;
DO $$ BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'grafana_ro') THEN
    GRANT SELECT ON mg_beach_log TO grafana_ro;
  END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ml_job') THEN
    GRANT SELECT ON mg_beach_log TO ml_job;
  END IF;
END $$;
