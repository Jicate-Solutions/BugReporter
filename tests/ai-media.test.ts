import { describe, it, expect, vi, beforeAll, beforeEach } from 'vitest';
import { NextRequest } from 'next/server';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  checkMedia,
  mediaHostsFrom,
  mediaOf,
  MAX_MEDIA_BYTES,
  MAX_MEDIA_ITEMS,
  MAX_MEDIA_URL_LENGTH
} from '@/lib/ai-engine/media';
import { buildPrompt, type EngineSpec } from '@/lib/ai-engine/engine';

/**
 * Media by link (spotted plan PR-A): the door's checks, the prompt leaving the
 * links out, and the drain's download / picture helpers.
 */

const HOST = 'abc.supabase.co';
const url = (path = 'a.jpg', host = HOST) => `https://${host}/storage/v1/object/sign/r/${path}?token=t`;

describe('checkMedia (the door)', () => {
  it('no media, null or an empty list is fine and carries nothing', () => {
    expect(checkMedia(undefined, [HOST])).toEqual({ ok: true, media: null });
    expect(checkMedia(null, [])).toEqual({ ok: true, media: null });
    expect(checkMedia([], [])).toEqual({ ok: true, media: null });
  });

  it('accepts https links on an allowed host and drops unknown fields', () => {
    const out = checkMedia([{ url: url(), kind: 'image', mime: 'Image/JPEG', bytes: 1000, secret: 'x' }], [HOST]);
    expect(out).toEqual({ ok: true, media: [{ url: url(), kind: 'image', mime: 'image/jpeg', bytes: 1000 }] });
  });

  it('host allowlist: exact host only, and an app with no media hosts may send none', () => {
    expect(checkMedia([{ url: url(), kind: 'image' }], [])).toMatchObject({ ok: false, code: 'media_not_allowed' });
    for (const host of ['evil.com', `x.${HOST}`, `${HOST}.evil.com`, 'abc.supabase.co.']) {
      expect(checkMedia([{ url: url('a.jpg', host), kind: 'image' }], [HOST])).toMatchObject({
        ok: false,
        code: 'media_not_allowed'
      });
    }
    // Case of the host does not matter.
    expect(checkMedia([{ url: url('a.jpg', HOST.toUpperCase()), kind: 'image' }], [HOST]).ok).toBe(true);
  });

  it('refuses http, user:password@, other ports and junk links', () => {
    const bad = [
      `http://${HOST}/a.jpg`,
      `https://user:pw@${HOST}/a.jpg`,
      `https://${HOST}:8443/a.jpg`,
      'file:///etc/passwd',
      'not a link',
      ''
    ];
    for (const u of bad) {
      expect(checkMedia([{ url: u, kind: 'image' }], [HOST])).toMatchObject({ ok: false, code: 'media_invalid' });
    }
  });

  it('count, link length and declared size limits', () => {
    const many = Array.from({ length: MAX_MEDIA_ITEMS + 1 }, (_, i) => ({ url: url(`${i}.jpg`), kind: 'image' }));
    expect(checkMedia(many, [HOST])).toMatchObject({ ok: false, code: 'media_invalid' });
    expect(checkMedia(many.slice(0, MAX_MEDIA_ITEMS), [HOST]).ok).toBe(true);
    const long = url('x'.repeat(MAX_MEDIA_URL_LENGTH));
    expect(checkMedia([{ url: long, kind: 'image' }], [HOST])).toMatchObject({ ok: false, code: 'media_invalid' });
    expect(checkMedia([{ url: url(), kind: 'audio', bytes: MAX_MEDIA_BYTES + 1 }], [HOST])).toMatchObject({
      ok: false,
      code: 'media_too_large'
    });
    expect(checkMedia([{ url: url(), kind: 'audio', bytes: MAX_MEDIA_BYTES }], [HOST]).ok).toBe(true);
    expect(checkMedia([{ url: url(), kind: 'audio', bytes: -1 }], [HOST])).toMatchObject({ code: 'media_invalid' });
  });

  it('refuses an unknown kind and a non-list', () => {
    expect(checkMedia([{ url: url(), kind: 'pdf' }], [HOST])).toMatchObject({ code: 'media_invalid' });
    expect(checkMedia({ url: url(), kind: 'image' }, [HOST])).toMatchObject({ code: 'media_invalid' });
    expect(checkMedia(['https://x'], [HOST])).toMatchObject({ code: 'media_invalid' });
  });

  it('mediaHostsFrom keeps only valid host names', () => {
    expect(mediaHostsFrom([' ABC.supabase.co ', 'https://x.com', 42, 'localhost', 'a.b'])).toEqual(['abc.supabase.co', 'a.b']);
    expect(mediaHostsFrom('abc.supabase.co')).toEqual([]);
  });

  it('mediaOf re-reads a stored list defensively', () => {
    expect(mediaOf({ media: [{ url: url(), kind: 'image' }, { url: 'http://x', kind: 'image' }, { url: url(), kind: 'pdf' }] }))
      .toEqual([{ url: url(), kind: 'image' }]);
    expect(mediaOf({})).toEqual([]);
    expect(mediaOf(null)).toEqual([]);
  });
});

describe('buildPrompt leaves media out of the text', () => {
  const spec: EngineSpec = { instructions: 'Find places.', model: 'sonnet', output_format: 'json', timeout_seconds: 60, max_answer_words: null };

  it('no link reaches the prompt; one line says how many items, in order', () => {
    const p = buildPrompt(spec, {
      caption: 'Best dosa in Erode',
      media: [
        { url: url('frame0.jpg'), kind: 'image' },
        { url: url('voice.m4a'), kind: 'audio' }
      ]
    });
    expect(p).not.toContain('https://');
    expect(p).not.toContain('token=');
    expect(p).not.toContain('"media"');
    expect(p).toContain('Best dosa in Erode');
    expect(p).toContain('2 media item(s), numbered from 0 in this order: 0 image, 1 audio');
  });

  it('a payload without media builds exactly the old prompt', () => {
    const p = buildPrompt(spec, { question: 'hi' });
    expect(p).not.toContain('media item');
    expect(p).toContain('<DATA>\n{\n  "question": "hi"\n}\n</DATA>');
  });
});

// ── the door, end to end with mocks ─────────────────────────────────────────

const door = vi.hoisted(() => ({
  settings: {} as Record<string, unknown>,
  engineTask: null as null | { job_type: string; enabled: boolean; interactive: boolean },
  enqueued: [] as Array<Record<string, unknown>>
}));

// The server-key rule is tested in ai-door-server-key.test.ts; off here.
vi.mock('@/lib/ai/ai-door-server-key', () => ({ aiDoorServerKeyRefusal: async () => null }));
vi.mock('@/lib/middleware/api-key-auth', async (orig) => {
  const real = await orig<typeof import('@/lib/middleware/api-key-auth')>();
  return {
    ...real,
    withApiKeyAuth: (handler: (r: NextRequest, c: unknown) => Promise<Response>) => (r: NextRequest) =>
      handler(r, { application: { id: 'app-1', slug: 'spotted', organization_id: 'org-1' } })
  };
});
vi.mock('@/lib/middleware/rate-limit', async (orig) => ({
  ...(await orig<typeof import('@/lib/middleware/rate-limit')>()),
  enforceRateLimit: async () => null
}));
vi.mock('@supabase/supabase-js', () => ({
  createClient: () => ({
    from: () => ({
      select: () => ({ eq: () => ({ single: async () => ({ data: { settings: { ai: door.settings } }, error: null }) }) })
    })
  })
}));
vi.mock('@/lib/supabase/admin', () => ({ createAdminClient: () => ({}) }));
vi.mock('@/lib/ai-engine/engine', async (orig) => ({
  ...(await orig<typeof import('@/lib/ai-engine/engine')>()),
  getEngineTask: async () => door.engineTask,
  enqueueEngineJob: async (_a: unknown, args: Record<string, unknown>) => {
    door.enqueued.push(args);
    return { ok: true, job_id: '11111111-2222-4333-8444-555555555555', interactive: false };
  }
}));

describe('POST /api/v1/public/ai/run with media', () => {
  let POST: (r: NextRequest) => Promise<Response>;
  beforeAll(async () => {
    ({ POST } = (await import('@/app/api/v1/public/ai/run/route')) as unknown as { POST: typeof POST });
  });
  beforeEach(() => {
    door.settings = { enabled: true, allowed_tasks: ['spotted.reel_places'], media_hosts: [HOST] };
    door.engineTask = { job_type: 'spotted.reel_places', enabled: true, interactive: false };
    door.enqueued = [];
  });
  const send = (payload: unknown, task = 'spotted.reel_places') =>
    POST(new NextRequest('https://tower.test/api/v1/public/ai/run', { method: 'POST', body: JSON.stringify({ task, payload }) }));

  it('queues a job with the media normalised', async () => {
    const res = await send({ caption: 'x', media: [{ url: url(), kind: 'image', extra: 1 }] });
    expect(res.status).toBe(202);
    expect(door.enqueued[0].payload).toEqual({ caption: 'x', media: [{ url: url(), kind: 'image' }] });
  });

  it('403 for a host not in media_hosts, and when the app has none', async () => {
    expect((await send({ media: [{ url: url('a.jpg', 'evil.com'), kind: 'image' }] })).status).toBe(403);
    door.settings = { enabled: true, allowed_tasks: ['spotted.reel_places'] };
    const res = await send({ media: [{ url: url(), kind: 'image' }] });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe('media_not_allowed');
    expect(door.enqueued).toHaveLength(0);
  });

  it('400 for too many items, 413 for a declared size over 5 MB', async () => {
    const many = Array.from({ length: MAX_MEDIA_ITEMS + 1 }, () => ({ url: url(), kind: 'image' }));
    expect((await send({ media: many })).status).toBe(400);
    expect((await send({ media: [{ url: url(), kind: 'audio', bytes: MAX_MEDIA_BYTES + 1 }] })).status).toBe(413);
    expect(door.enqueued).toHaveLength(0);
  });

  it('a task MyJKKN serves cannot take media (it would get the links as text)', async () => {
    door.settings = { enabled: true, allowed_tasks: ['bug.summarize'], media_hosts: [HOST] };
    door.engineTask = null;
    const res = await send({ media: [{ url: url(), kind: 'image' }] }, 'bug.summarize');
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe('media_not_supported');
  });
});

// ── the drain's media helpers ───────────────────────────────────────────────

process.env.JICATE_AI_DRAIN_NO_MAIN = '1';
type Drain = Record<string, any>;
let drain: Drain;
beforeAll(async () => {
  drain = await import('@/windows/jicate-ai-engine/jicate-ai-drain.mjs');
});

const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAFklEQVR4nGO4IyJCEmIY1TCqYfhqAAACcQQQFwFJQgAAAABJRU5ErkJggg==',
  'base64'
);
const fileResponse = (body: Buffer, status = 200, headers: Record<string, string> = {}) =>
  new Response(new Uint8Array(body), { status, headers });

describe('drain: download and pictures', () => {
  it('sniffs only the picture types Claude takes', () => {
    expect(drain.sniffImageType(PNG)).toBe('image/png');
    expect(drain.sniffImageType(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]))).toBe('image/jpeg');
    expect(drain.sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe('image/webp');
    expect(drain.sniffImageType(Buffer.from('<svg xmlns="x"></svg>'))).toBeNull();
  });

  it('downloads into the job folder under names it makes, with no redirects', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
    try {
      const calls: RequestInit[] = [];
      const fetchImpl = async (_url: string, init: RequestInit) => {
        calls.push(init);
        return fileResponse(PNG, 200, { 'content-type': 'image/png' });
      };
      const files = await drain.downloadMedia([{ url: url('../../evil.png'), kind: 'image' }], dir, { fetchImpl });
      expect(calls[0]).toMatchObject({ redirect: 'error' });
      expect(files).toHaveLength(1);
      expect(files[0].path).toBe(join(dir, 'media-0.img'));
      expect(readFileSync(files[0].path).equals(PNG)).toBe(true);
      const blocks = drain.imageBlocks(files);
      expect(blocks[0]).toEqual({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: PNG.toString('base64') } });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('stops at the byte cap (declared or counted) without retry, and never names the link', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
    try {
      const big = Buffer.alloc(2048, 1);
      const counted = drain.downloadMedia([{ url: url(), kind: 'audio' }], dir, {
        fetchImpl: async () => fileResponse(big), maxBytes: 1024
      });
      await expect(counted).rejects.toMatchObject({ retry: false });
      await expect(counted).rejects.not.toThrow(/https|token/);
      const declared = drain.downloadMedia([{ url: url(), kind: 'audio' }], dir, {
        fetchImpl: async () => fileResponse(Buffer.alloc(10), 200, { 'content-length': '999999999' })
      });
      await expect(declared).rejects.toThrow(/limit is/);
      expect(existsSync(join(dir, 'media-0.audio'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an expired link fails at once; a server error or timeout is retried', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'media-test-'));
    try {
      const one = [{ url: url(), kind: 'image' }];
      await expect(drain.downloadMedia(one, dir, { fetchImpl: async () => fileResponse(Buffer.alloc(0), 403) }))
        .rejects.toMatchObject({ retry: false });
      await expect(drain.downloadMedia(one, dir, { fetchImpl: async () => fileResponse(Buffer.alloc(0), 503) }))
        .rejects.toMatchObject({ retry: true });
      const slow = async () => { throw Object.assign(new Error('t'), { name: 'TimeoutError' }); };
      await expect(drain.downloadMedia(one, dir, { fetchImpl: slow })).rejects.toThrow(/longer than 20s/);
      await expect(drain.downloadMedia([{ url: 'http://x/a', kind: 'image' }], dir, { fetchImpl: slow }))
        .rejects.toMatchObject({ retry: false });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses a file that is not a picture, and pictures over the total cap', () => {
    const read = (p: string) => (p === 'svg' ? Buffer.from('<svg></svg>          ') : PNG);
    expect(() => drain.imageBlocks([{ index: 0, kind: 'image', path: 'svg' }], { readImpl: read })).toThrow(/not a PNG/);
    expect(() => drain.imageBlocks(
      [{ index: 0, kind: 'image', path: 'a' }, { index: 1, kind: 'image', path: 'b' }],
      { readImpl: read, totalMax: PNG.length + 1 }
    )).toThrow(/add up to more than/);
  });

  it('stdin: the plain prompt without pictures, one stream-json user message with them', () => {
    expect(drain.stdinFor('hello', [])).toBe('hello');
    const line = drain.stdinFor('hello', [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }]);
    expect(line.endsWith('\n')).toBe(true);
    expect(JSON.parse(line)).toEqual({
      type: 'user',
      message: { role: 'user', content: [{ type: 'text', text: 'hello' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA==' } }] }
    });
  });

  it('claude flags: unchanged for text jobs, stream-json input for pictures, tools still off', () => {
    const job = { model: 'sonnet', effort: 'high' };
    const text = drain.claudeArgs(job);
    expect(text).toEqual([
      '-p', '--model', 'sonnet', '--output-format', 'stream-json', '--verbose', '--restricted',
      '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands', '--tools', '', '--allowedTools', '',
      '--effort', 'high'
    ]);
    // A CLI too old for --tools: the old flags, exactly.
    expect(drain.claudeArgs(job, { noToolsFlag: true })).not.toContain('--tools');
    const pics = drain.claudeArgs(job, { images: true });
    expect(pics).toContain('--input-format');
    expect(pics[pics.indexOf('--allowedTools') + 1]).toBe('');
  });
});
