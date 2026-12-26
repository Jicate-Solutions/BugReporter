/**
 * Saving the application form replaces the whole `settings` column, so any
 * settings.ai key the form does not send back is deleted. The AI door reads
 * media_hosts and runs_per_minute from there, and neither is on the form.
 *
 * This drives the real component: it renders ApplicationForm once (server
 * render, no browser), then edits and submits through the form object and
 * submit handler the component itself created.
 */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { UseFormReturn } from 'react-hook-form';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Application } from '@boobalan_jkkn/shared';

const seen = vi.hoisted(() => ({
  form: null as unknown,
  submit: null as null | (() => Promise<void>)
}));

vi.mock('react-hook-form', async (importOriginal) => {
  const real = await importOriginal<typeof import('react-hook-form')>();
  return {
    ...real,
    useForm: (options: Parameters<typeof real.useForm>[0]) => {
      const form = real.useForm(options);
      const handleSubmit = form.handleSubmit;
      form.handleSubmit = ((...args: Parameters<typeof handleSubmit>) => {
        const run = handleSubmit(...args);
        seen.submit = () => run();
        return run;
      }) as typeof handleSubmit;
      seen.form = form;
      return form;
    }
  };
});

import { ApplicationForm } from '@/app/(dashboard)/org/[slug]/apps/_components/application-form';

const AI = {
  enabled: true,
  allowed_tasks: ['spotted.reel_places'],
  media_hosts: ['media.example.com'],
  runs_per_minute: 120,
  invented_later: { keep: 'me' }
};

const app = (settings: Application['settings']): Application => ({
  id: 'app-1',
  organization_id: 'org-1',
  name: 'Old name',
  slug: 'old-name',
  api_key: 'not-a-key',
  created_by_user_id: 'user-1',
  app_url: 'https://app.example.com',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  settings
});

type Saved = { name: string; settings: { ai?: Record<string, unknown> } };
type AnyForm = UseFormReturn<any>;

/** Open the form on `application`, make the edits, press save; returns what is saved. */
async function save(application: Application | undefined, edits: Record<string, unknown>): Promise<Saved> {
  const onSubmit = vi.fn(async () => {});
  renderToStaticMarkup(createElement(ApplicationForm, { application, onSubmit }));
  for (const [field, value] of Object.entries(edits)) (seen.form as AnyForm).setValue(field, value);
  await seen.submit!();
  expect(onSubmit).toHaveBeenCalledTimes(1);
  return (onSubmit.mock.calls as unknown as [Saved][])[0][0];
}

describe('application form keeps settings.ai keys it does not edit', () => {
  beforeEach(() => {
    seen.form = null;
    seen.submit = null;
  });

  it('changing only the name keeps every stored key', async () => {
    const saved = await save(app({ ai: AI }), { name: 'New name' });
    expect(saved.name).toBe('New name');
    expect(saved.settings.ai).toEqual(AI);
  });

  it('switching AI off, then on again, keeps them', async () => {
    const off = await save(app({ ai: AI }), { 'settings.ai.enabled': false });
    expect(off.settings.ai).toEqual({ ...AI, enabled: false });

    const on = await save(app(off.settings), { 'settings.ai.enabled': true });
    expect(on.settings.ai).toEqual(AI);
  });

  it('an edit to the task list still wins over the stored list', async () => {
    const saved = await save(app({ ai: AI }), { 'settings.ai.allowed_tasks': [] });
    expect(saved.settings.ai).toEqual({ ...AI, allowed_tasks: [] });
  });

  it('a key pushed into the form itself is still dropped', async () => {
    const saved = await save(app({ ai: { enabled: true, allowed_tasks: [] } }), {
      'settings.ai.runs_per_minute': 1000
    });
    expect(saved.settings.ai).toEqual({ enabled: true, allowed_tasks: [] });
  });

  it('a new application sends the same ai settings as before', async () => {
    const saved = await save(undefined, {
      name: 'Brand new',
      slug: 'brand-new',
      app_url: 'https://new.example.com'
    });
    expect(saved.settings.ai).toEqual({ enabled: false, allowed_tasks: [] });
  });
});
