/**
 * The install settings this extension reads. `INSTALL_CONFIG` is the declaration the manifest carries.
 *
 * The platform has no install-settings read an extension can call yet (the same state as k9o-linear and k9o-apns), so
 * `function/main.ts` passes no raw settings and every key resolves to its declared default. Every resolver takes
 * `unknown`, never throws, and treats a value outside its declared bounds as unset.
 */
export const KEY_CLOUD_ID = "cloud_id";
export const KEY_CAPTURE_BODIES = "capture_page_bodies";

/** A Confluence site's cloud id: a UUID, or empty to use the one site the credential reaches. */
export const CLOUD_ID_PATTERN = "^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})?$";

export const INSTALL_CONFIG = [
  {
    key: KEY_CLOUD_ID,
    label: "Atlassian site (cloud id)",
    description:
      "The cloud id of the Confluence site this install talks to. Leave empty to use the one site the connected account reaches; with more than one site, set it.",
    type: "string",
    default: "",
    max_length: 36,
    pattern: CLOUD_ID_PATTERN,
  },
  {
    key: KEY_CAPTURE_BODIES,
    label: "Store page bodies",
    description:
      "Off by default. When on, and a Confluence site is set, a page event fetches the page body with the connected account and keeps it in the project's tables. Every page that account can read, restricted spaces included, is copied.",
    type: "boolean",
    default: false,
  },
] as const;

export type ConfluenceSettings = { cloudId: string; captureBodies: boolean };

const CLOUD_ID_RE = new RegExp(CLOUD_ID_PATTERN);

export function resolveSettings(raw: unknown): ConfluenceSettings {
  const o = raw !== null && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cloud = o[KEY_CLOUD_ID];
  const capture = o[KEY_CAPTURE_BODIES];
  return {
    cloudId: typeof cloud === "string" && cloud.length <= 36 && CLOUD_ID_RE.test(cloud) ? cloud : "",
    captureBodies: typeof capture === "boolean" ? capture : false,
  };
}
