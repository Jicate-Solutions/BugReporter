import type { Application } from '@boobalan_jkkn/shared';

export type AppSettings = NonNullable<Application['settings']>;

/** Takes the settings stored right now and returns them with one part changed. */
export type SettingsChange = (current: AppSettings) => AppSettings;

type Obj = Record<string, any>;

const isObject = (v: unknown): v is Obj =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Put onto `current` only what the user changed, i.e. where `after` differs from
 * `before` (what the screen loaded). Everything else in `current` stays as it is.
 */
export function applyEdits<T extends Obj>(current: T, before: Obj, after: Obj): T {
  const next: Obj = { ...current };
  for (const key of Object.keys(after)) {
    if (JSON.stringify(before[key]) === JSON.stringify(after[key])) continue;
    next[key] =
      isObject(after[key]) && isObject(before[key])
        ? applyEdits(isObject(next[key]) ? next[key] : {}, before[key], after[key])
        : after[key];
  }
  return next as T;
}

/** The settings the Edit Application form edits, and nothing else. */
export function formSettings(settings: Application['settings']) {
  return {
    allowed_domains: settings?.allowed_domains || [],
    webhook_url: settings?.webhook_url || '',
    github_repo: settings?.github_repo || '',
    deploy_hook_url: settings?.deploy_hook_url || '',
    test_credentials_note: settings?.test_credentials_note || '',
    auto_triage_policy: {
      auto_merge_eligible:
        settings?.auto_triage_policy?.auto_merge_eligible ?? false,
    },
    ai: {
      enabled: settings?.ai?.enabled ?? false,
      allowed_tasks: settings?.ai?.allowed_tasks || [],
    },
  };
}
