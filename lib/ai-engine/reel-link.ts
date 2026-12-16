/**
 * spotted.reel_from_link — the app sends ONLY an Instagram link; Box 2 fetches
 * the reel itself (Instagram blocks the app's own server), reads the caption,
 * the frames and the voice-over, and answers in spotted.reel_places' shape.
 * Director, 29 Nov 2026 19:2x: "Build it, with limits".
 *
 * The door's part, here:
 *   - the link: only instagram.com /reel/, /reels/ and /p/ links. It is
 *     rebuilt from the shortcode alone (https://www.instagram.com/<kind>/<code>/),
 *     so no other host, port, user:password@ or path can ever be fetched (SSRF).
 *     The box checks the shortcode again and rebuilds the link itself.
 *   - the daily cap: at most REEL_FETCH_DAILY_CAP jobs of this task per India
 *     day, across every app, refused with 429 daily_limit_reached. Counted and
 *     enqueued in one locked database call (enqueueReelJob). The box keeps its
 *     own count of real fetches (retries included) with the same cap.
 *   - no media: the whole point is that the app has no file to send.
 *   - the dedupe key defaults to the shortcode, so a double tap is one fetch.
 *
 * Which apps may use it: only an app whose settings.ai.allowed_tasks lists the
 * task (Spotted alone, set by hand). The task row goes in switched off.
 */

import type { SupabaseClient } from '@supabase/supabase-js';

export const REEL_LINK_TASK = 'spotted.reel_from_link';
/** Reel fetches a day across Spotted (Director: "at most about 30"). */
export const REEL_FETCH_DAILY_CAP = 30;
/** The runner kind the box reports when reel_fetch.py and yt-dlp are installed. */
export const REEL_KIND = 'reel';

const HOSTS = new Set(['instagram.com', 'www.instagram.com', 'm.instagram.com']);
const PATH_RE = /^\/(reel|reels|p)\/([A-Za-z0-9_-]{5,64})\/?$/;
const MAX_LINK_LENGTH = 500;

export type ReelLink =
  | { ok: true; url: string; kind: 'reel' | 'p'; shortcode: string }
  | { ok: false; message: string };

/**
 * Normalise and check one Instagram link. Accepts what a phone's share sheet
 * gives (with or without https://, www. or m., any ?igsh=... tail) and
 * returns the one canonical link. Anything else is refused.
 */
export function normaliseReelLink(raw: unknown): ReelLink {
  const bad = (message: string): ReelLink => ({ ok: false, message });
  if (typeof raw !== 'string') return bad('reel_url must be a link to an Instagram reel.');
  const text = raw.trim();
  if (!text || text.length > MAX_LINK_LENGTH) return bad('reel_url must be a link to an Instagram reel.');
  if (/\s/.test(text)) return bad('reel_url must be one link, with no spaces.');
  const withScheme = /^[a-z][a-z0-9+.-]*:/i.test(text) ? text : `https://${text}`;
  let u: URL;
  try {
    u = new URL(withScheme);
  } catch {
    return bad('reel_url is not a valid link.');
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return bad('reel_url must be an https link.');
  if (u.username || u.password) return bad('reel_url must not carry a user name or password.');
  if (u.port) return bad('reel_url must not name a port.');
  if (!HOSTS.has(u.hostname.toLowerCase())) {
    return bad('Only instagram.com reel links are accepted (instagram.com/reel/…, /reels/… or /p/…).');
  }
  const m = PATH_RE.exec(u.pathname);
  if (!m) return bad('Only instagram.com/reel/…, /reels/… or /p/… links are accepted.');
  const kind = m[1] === 'p' ? 'p' : 'reel';
  return { ok: true, url: `https://www.instagram.com/${kind}/${m[2]}/`, kind, shortcode: m[2] };
}

export type ReelDoorCheck =
  | { ok: true; payload: Record<string, unknown>; dedupeKey: string }
  | { ok: false; status: number; code: string; message: string };

/** The door's checks for spotted.reel_from_link that need no database: the link, no media, the language. */
export function checkReelLinkJob(
  payload: Record<string, unknown>,
  { dedupeKey }: { dedupeKey?: string } = {}
): ReelDoorCheck {
  if (payload.media !== undefined && payload.media !== null) {
    return { ok: false, status: 400, code: 'media_not_supported', message: `${REEL_LINK_TASK} takes only reel_url, no media.` };
  }
  const link = normaliseReelLink(payload.reel_url);
  if (!link.ok) return { ok: false, status: 400, code: 'reel_link_invalid', message: link.message };
  const language = typeof payload.language === 'string' ? payload.language.trim().toLowerCase() : undefined;
  return {
    ok: true,
    payload: {
      reel_url: link.url,
      ...(language && ['en', 'ta', 'tanglish'].includes(language) ? { language } : {})
    },
    dedupeKey: dedupeKey ?? `reel:${link.kind}:${link.shortcode}`
  };
}

export const REEL_LIMIT_MESSAGE = `Today's ${REEL_FETCH_DAILY_CAP} reel fetches are used up. Please upload this reel, or try the link again tomorrow.`;

export type CappedEnqueueOutcome =
  | { ok: true; job_id: string; interactive: boolean }
  | { ok: false; error: string; max_bytes?: number };

/**
 * Count today's jobs and enqueue in ONE database call
 * (fn_ai_engine_enqueue_daily_capped, migration 20261129_spotted_reel_from_link_cap.sql),
 * under an advisory lock, so two requests at once cannot both pass the cap.
 * Fails closed: if the function is not in the database yet, the job is refused
 * (error 'cap_unavailable'), never enqueued without the cap.
 */
export async function enqueueReelJob(
  admin: SupabaseClient,
  args: { applicationId: string; appSlug: string; organizationId: string; payload: Record<string, unknown>; dedupeKey: string }
): Promise<CappedEnqueueOutcome> {
  const { data, error } = await admin.rpc('fn_ai_engine_enqueue_daily_capped', {
    p_job_type: REEL_LINK_TASK,
    p_cap: REEL_FETCH_DAILY_CAP,
    p_application_id: args.applicationId,
    p_app_slug: args.appSlug,
    p_organization_id: args.organizationId,
    p_payload: args.payload,
    p_dedupe_key: args.dedupeKey
  });
  if (error?.code === 'PGRST202') return { ok: false, error: 'cap_unavailable' };
  if (error) throw new Error(`enqueue failed: ${error.message}`);
  return data as CappedEnqueueOutcome;
}
