/**
 * Where MeteoMapGal lives. One place for the address, so moving it is one line and not a search.
 *
 * SITE_ORIGINS: every address that serves this app. The API accepts requests from all of them and a move of the
 * saved settings is only accepted between two of them.
 * HOME_ORIGIN: the address people should end up on. An app opened on another one of ours offers to go there
 * (components/common/MoveNotice). Changing this line is the switch; nothing happens while both lists agree.
 *
 * Shared by the web and the server: keep it free of browser or Node APIs.
 */
export const SITE_ORIGINS = ['https://meteomapgal.navia3d.com', 'https://meteomapgal.com'] as const;

export const HOME_ORIGIN: string = 'https://meteomapgal.navia3d.com';

/**
 * The address the app is moving to. Only the previews of the notice (`?mudanza=`) read it, so that before the
 * switch they name the address people will be sent to and not the one they are already on. After the switch it
 * is HOME_ORIGIN.
 */
export const MOVE_TARGET_ORIGIN: string = 'https://meteomapgal.com';

/** The address without the scheme, for places that print it. */
export const HOME_HOST: string = new URL(HOME_ORIGIN).host;

export const isSiteOrigin = (origin: string | null | undefined): boolean =>
  origin != null && (SITE_ORIGINS as readonly string[]).includes(origin);
