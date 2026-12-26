/**
 * The edit page has three savers of the one `settings` record: the Edit
 * Application form, the Bug Status Portal card and the Screenshot annotation
 * card. Each must change only its own part of what is stored at that moment.
 *
 * This mounts the real page with real React on a tiny stand-in DOM, against an
 * in-memory applications row, and presses the page's own switches and buttons.
 */
import { act, createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from '@boobalan_jkkn/shared';
import { findAll, installMiniDom, propsOf, type PageNode } from './helpers/mini-dom';

const db = vi.hoisted(() => ({
  row: null as any,
  /** null, or what the next settings-only read gives instead of the row. */
  failRead: null as null | { data: null; error: { message: string } | null },
  updates: [] as any[]
}));
const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));

vi.mock('react-hot-toast', () => ({ default: toast }));
vi.mock('next/navigation', () => ({
  useParams: () => ({ slug: 'org', appSlug: 'my-app' }),
  useRouter: () => ({ push: () => {} })
}));
vi.mock('@/hooks/organizations/use-organization-context', () => {
  const value = { organization: { id: 'org-1', slug: 'org' }, loading: false };
  return { useOrganizationContext: () => value };
});
// Radix's switch measures itself; a plain button carries the same contract.
vi.mock('@/components/ui/switch', async () => {
  const { createElement: h } = await import('react');
  return {
    Switch: ({ checked, onCheckedChange, ...rest }: any) =>
      h('button', {
        ...rest,
        role: 'switch',
        'aria-checked': checked,
        onClick: () => onCheckedChange(!checked)
      })
  };
});
// The AI task tick boxes are not pressed here.
vi.mock('@/components/ui/checkbox', () => ({ Checkbox: () => null }));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({
    from: (table: string) => {
      let patch: any = null;
      let columns = '*';
      const q: any = {
        select: (c = '*') => ((columns = c), q),
        eq: () => q,
        order: () => q,
        limit: async () => ({ data: [], error: null }),
        update: (p: any) => ((patch = p), q),
        single: async () => {
          if (table !== 'applications') throw new Error(`unexpected ${table}`);
          if (patch) {
            db.updates.push(patch);
            // Stored as JSON, like the real column.
            db.row = JSON.parse(JSON.stringify({ ...db.row, ...patch }));
          } else if (columns === 'settings' && db.failRead) {
            return db.failRead;
          }
          return { data: structuredClone(db.row), error: null };
        }
      };
      return q;
    }
  })
}));

import EditApplicationPage from '@/app/(dashboard)/org/[slug]/apps/[appSlug]/edit/page';

const SETTINGS = {
  allowed_domains: ['example.com'],
  webhook_url: 'https://old.example.com/hook',
  ai: {
    enabled: true,
    allowed_tasks: ['spotted.reel_places'],
    media_hosts: ['media.example.com'],
    runs_per_minute: 120
  },
  annotation: { enabled: false, tools: ['rect'], later_key: 1 },
  bug_portal: {
    enabled: true,
    allow_reporter_notes: true,
    allow_reporter_reopen: true,
    allow_reporter_close: false,
    allow_reporter_status: false,
    require_signature: false,
    webhook_enabled: true,
    webhook_secret: 'old-placeholder',
    later_key: 2
  },
  invented_later: { keep: 'me' }
};

let page: PageNode;
let unmount = async () => {};

const saved = () => db.row.settings;
const storeElsewhere = (change: Record<string, unknown>) => {
  db.row = structuredClone({ ...db.row, settings: { ...db.row.settings, ...change } });
};

async function open(settings: unknown = SETTINGS) {
  await unmount();
  db.row = structuredClone({
    id: 'app-1',
    organization_id: 'org-1',
    name: 'My app',
    slug: 'my-app',
    api_key: 'not-a-key',
    app_url: 'https://app.example.com',
    settings
  } as Application);
  page = installMiniDom();
  const { createRoot } = await import('react-dom/client');
  const root = createRoot(page as unknown as Element);
  await act(async () => root.render(createElement(EditApplicationPage)));
  unmount = async () => act(async () => root.unmount());
}

function one(what: string, test: (n: PageNode) => boolean): PageNode {
  const found = findAll(page, test);
  expect(found, what).toHaveLength(1);
  return found[0];
}
const button = (text: string) =>
  one(text, (n) => n.nodeName === 'BUTTON' && n.textContent.trim() === text);
const cardSwitch = (name: string) =>
  one(name, (n) => propsOf(n).role === 'switch' && [propsOf(n).id, propsOf(n)['aria-label']].includes(name));
/** A form control, found by the label above or beside it. */
const formControl = (label: string) => {
  const id = propsOf(one(label, (n) => n.nodeName === 'LABEL' && n.textContent === label)).htmlFor;
  return one(label, (n) => propsOf(n).id === id && n.nodeName !== 'LABEL');
};
const portalUrl = () => one('portal webhook url', (n) => propsOf(n).id === 'webhook-url');

const press = (n: PageNode) => act(async () => propsOf(n).onClick({}));
const type = (n: PageNode, value: string) =>
  act(async () => propsOf(n).onChange({ target: { value }, type: 'change' }));

const saveForm = () =>
  act(async () => {
    // The page's save rethrows after its toast; the failed-read test expects it.
    await propsOf(one('form', (n) => n.nodeName === 'FORM')).onSubmit({
      preventDefault() {},
      persist() {}
    }).catch(() => {});
  });
const savePortal = () => press(button('Save portal settings'));
const saveAnnotation = () => press(button('Save annotation settings'));
const savers = [
  ['the form', saveForm],
  ['the portal card', savePortal],
  ['the annotation card', saveAnnotation]
] as const;

describe('each save on the edit page changes only its own part', () => {
  beforeEach(() => {
    db.failRead = null;
    db.updates = [];
    vi.clearAllMocks();
    vi.stubGlobal('fetch', async () => ({ ok: false }));
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });
  afterEach(async () => {
    await unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each(savers.slice(1))('AI switched off in the form stays off after saving %s', async (_n, save) => {
    await open();
    await press(formControl('Enable AI (₹0 Max lane)'));
    await saveForm();
    expect(saved().ai).toEqual({ ...SETTINGS.ai, enabled: false });
    await save();
    expect(db.updates).toHaveLength(2);
    expect(saved().ai).toEqual({ ...SETTINGS.ai, enabled: false });
  });

  it('a form save keeps portal settings and a secret stored after the page opened', async () => {
    await open();
    const bug_portal = {
      ...SETTINGS.bug_portal,
      require_signature: true,
      webhook_secret: 'new-placeholder'
    };
    storeElsewhere({ bug_portal });
    await type(formControl('Application Name'), 'New name');
    await saveForm();
    expect(db.row.name).toBe('New name');
    expect(saved().bug_portal).toEqual(bug_portal);
  });

  it('portal switched on, then a form save: portal, its new secret and URL stay', async () => {
    await open({ ai: { enabled: false } });
    await press(cardSwitch('Enable Bug Status Portal'));
    await press(cardSwitch('webhook-enabled'));
    await type(portalUrl(), 'https://new.example.com/hook');
    await savePortal();
    const { bug_portal } = saved();
    expect(bug_portal.webhook_secret).toMatch(/^whsec_/);
    expect(bug_portal).toMatchObject({ enabled: true, webhook_enabled: true });

    await saveForm();
    expect(saved().bug_portal).toEqual(bug_portal);
    expect(saved().webhook_url).toBe('https://new.example.com/hook');

    // A second portal save must not mint another secret.
    await savePortal();
    expect(saved().bug_portal).toEqual(bug_portal);
  });

  it('a webhook URL changed in the form survives a portal save', async () => {
    await open();
    await type(formControl('Webhook URL (Optional)'), 'https://new.example.com/hook');
    await saveForm();
    await savePortal();
    expect(saved().webhook_url).toBe('https://new.example.com/hook');
  });

  it.each(savers)('saving %s unchanged leaves the whole record as stored', async (_n, save) => {
    await open();
    await save();
    expect(db.updates).toHaveLength(1);
    expect(saved().bug_portal.allow_reporter_close).toBe(false);
    expect(saved().invented_later).toEqual({ keep: 'me' });
    expect(saved()).toEqual(SETTINGS);
  });

  it.each(savers)('a failed read saves nothing from %s and says so', async (_n, save) => {
    for (const failure of [
      { data: null, error: { message: 'network down' } },
      { data: null, error: null }
    ]) {
      await open();
      db.failRead = failure;
      await save();
      expect(db.updates).toEqual([]);
      expect(saved()).toEqual(SETTINGS);
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenLastCalledWith(
        "Could not read this app's current settings, so nothing was saved. Please try again."
      );
    }
    expect(toast.error).toHaveBeenCalledTimes(2);
  });

  it('each card still saves its own edits', async () => {
    await open();
    await press(cardSwitch('Enable screenshot annotation'));
    await press(cardSwitch('annotation-tool-redact'));
    await saveAnnotation();
    expect(saved()).toEqual({
      ...SETTINGS,
      annotation: { enabled: true, tools: ['rect', 'redact'], later_key: 1 }
    });
    await press(cardSwitch('allow-notes'));
    await savePortal();
    expect(saved().bug_portal).toEqual({ ...SETTINGS.bug_portal, allow_reporter_notes: false });
  });

  it('after a save the page shows what is stored and keeps unsaved typing', async () => {
    await open();
    await type(formControl('Application Name'), 'Typed, not saved');
    await type(portalUrl(), 'https://new.example.com/hook');
    storeElsewhere({ ai: { ...SETTINGS.ai, enabled: false } });
    await savePortal();

    expect(propsOf(formControl('Webhook URL (Optional)')).value).toBe('https://new.example.com/hook');
    expect(propsOf(formControl('Enable AI (₹0 Max lane)'))['aria-checked']).toBe(false);
    expect(propsOf(formControl('Application Name')).value).toBe('Typed, not saved');

    // And the other way: the form's URL shows in the portal card.
    await type(formControl('Webhook URL (Optional)'), 'https://third.example.com/hook');
    await saveForm();
    expect(propsOf(portalUrl()).value).toBe('https://third.example.com/hook');
    expect(db.row.name).toBe('Typed, not saved');
  });
});
