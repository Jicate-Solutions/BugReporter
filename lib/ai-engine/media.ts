/**
 * Media by link for JICATE engine tasks (spotted plan, PR-A, 29 Nov 2026).
 *
 * A task's payload may carry `media: [{ url, kind, mime?, bytes? }]`. The
 * pictures and sound never travel inside the payload (the payload cap is
 * 256 KB and a model cannot see base64 sent as text): the app uploads them to
 * its OWN storage and sends short-lived https links. The public door checks
 * the links here; the Windows drain downloads them (at most 5 MB each, 20 s
 * timeout, per-job temp folder deleted afterwards) and hands images to Claude
 * as image input. buildPrompt leaves `media` out of the prompt text.
 *
 * The door cannot see the real file size without fetching it, so it checks
 * the count, the link and any size the app declares; the drain enforces the
 * real byte cap while downloading.
 */

export const MEDIA_KINDS = ['image', 'audio', 'video'] as const;
export type MediaKind = (typeof MEDIA_KINDS)[number];

export interface MediaItem {
  url: string;
  kind: MediaKind;
  mime?: string;
  bytes?: number;
}

/** Most items one job may carry (plan: max 6). */
export const MAX_MEDIA_ITEMS = 6;
/** Per item, enforced for real by the drain while it downloads. */
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
/** Signed links are long; anything past this is not a storage link. */
export const MAX_MEDIA_URL_LENGTH = 2048;

const MIME_RE = /^[a-z]+\/[a-z0-9.+-]{1,60}$/;
const HOST_RE = /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** The app's allowed media hosts from settings.ai.media_hosts (lower-cased, valid names only). */
export function mediaHostsFrom(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .filter((h): h is string => typeof h === 'string')
    .map((h) => h.trim().toLowerCase())
    .filter((h) => HOST_RE.test(h));
}

export type MediaCheck =
  | { ok: true; media: MediaItem[] | null }
  | { ok: false; code: 'media_invalid' | 'media_not_allowed' | 'media_too_large'; message: string };

const fail = (code: 'media_invalid' | 'media_not_allowed' | 'media_too_large', message: string): MediaCheck => ({
  ok: false,
  code,
  message
});

/**
 * Check `payload.media`. `undefined` = no media (ok, null). Otherwise every
 * item must be an https link (no user:password@, no other port) whose host is
 * EXACTLY one of `allowedHosts`; an app with no media_hosts may send none.
 * Returns the items normalised to {url, kind, mime?, bytes?}; any other
 * field an app sent is dropped.
 */
export function checkMedia(media: unknown, allowedHosts: string[]): MediaCheck {
  if (media === undefined || media === null) return { ok: true, media: null };
  if (!Array.isArray(media)) return fail('media_invalid', 'media must be a list of {url, kind}.');
  if (media.length === 0) return { ok: true, media: null };
  if (media.length > MAX_MEDIA_ITEMS) {
    return fail('media_invalid', `media may hold at most ${MAX_MEDIA_ITEMS} items.`);
  }
  if (allowedHosts.length === 0) {
    return fail('media_not_allowed', 'This app may not send media. Ask the platform admin to add its storage host.');
  }
  const out: MediaItem[] = [];
  for (const [i, raw] of media.entries()) {
    const at = `media[${i}]`;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return fail('media_invalid', `${at} must be an object {url, kind}.`);
    }
    const item = raw as Record<string, unknown>;
    if (typeof item.kind !== 'string' || !(MEDIA_KINDS as readonly string[]).includes(item.kind)) {
      return fail('media_invalid', `${at}.kind must be one of ${MEDIA_KINDS.join(', ')}.`);
    }
    if (typeof item.url !== 'string' || item.url.length === 0) {
      return fail('media_invalid', `${at}.url is required.`);
    }
    if (item.url.length > MAX_MEDIA_URL_LENGTH) {
      return fail('media_invalid', `${at}.url is longer than ${MAX_MEDIA_URL_LENGTH} characters.`);
    }
    let u: URL;
    try {
      u = new URL(item.url);
    } catch {
      return fail('media_invalid', `${at}.url is not a valid link.`);
    }
    if (u.protocol !== 'https:') return fail('media_invalid', `${at}.url must be an https link.`);
    if (u.username || u.password) return fail('media_invalid', `${at}.url must not carry a user name or password.`);
    if (u.port) return fail('media_invalid', `${at}.url must use the standard https port.`);
    if (!allowedHosts.includes(u.hostname.toLowerCase())) {
      return fail('media_not_allowed', `${at}.url is not on one of this app's media hosts.`);
    }
    const norm: MediaItem = { url: u.toString(), kind: item.kind as MediaKind };
    if (item.mime !== undefined) {
      if (typeof item.mime !== 'string' || !MIME_RE.test(item.mime.toLowerCase())) {
        return fail('media_invalid', `${at}.mime is not a valid type.`);
      }
      norm.mime = item.mime.toLowerCase();
    }
    if (item.bytes !== undefined) {
      if (typeof item.bytes !== 'number' || !Number.isInteger(item.bytes) || item.bytes < 0) {
        return fail('media_invalid', `${at}.bytes must be a whole number.`);
      }
      if (item.bytes > MAX_MEDIA_BYTES) {
        return fail('media_too_large', `${at} is larger than ${MAX_MEDIA_BYTES} bytes.`);
      }
      norm.bytes = item.bytes;
    }
    out.push(norm);
  }
  return { ok: true, media: out };
}

/** The payload without `media` (what the prompt and a script see as data). */
export function withoutMedia(payload: unknown): Record<string, unknown> {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return {};
  const rest: Record<string, unknown> = { ...(payload as Record<string, unknown>) };
  delete rest.media;
  return rest;
}

/** The media list of a stored payload (already checked at the door), re-read defensively. */
export function mediaOf(payload: unknown): Array<{ url: string; kind: MediaKind }> {
  const m = (payload as { media?: unknown } | null)?.media;
  if (!Array.isArray(m)) return [];
  return m
    .filter(
      (x): x is { url: string; kind: MediaKind } =>
        !!x &&
        typeof x === 'object' &&
        typeof (x as { url?: unknown }).url === 'string' &&
        (x as { url: string }).url.startsWith('https://') &&
        (MEDIA_KINDS as readonly string[]).includes((x as { kind?: unknown }).kind as string)
    )
    .slice(0, MAX_MEDIA_ITEMS)
    .map((x) => ({ url: x.url, kind: x.kind }));
}
