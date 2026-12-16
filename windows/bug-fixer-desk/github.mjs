// ============================================================================
// Box 2 bug fixer desk - the desk's ONLY way to reach GitHub.
// ----------------------------------------------------------------------------
// The desk never runs gh, git clone, git fetch or git push itself (the guard
// blocks them). It runs `node github.mjs <command>`, and this file:
//
//   - reads BUGFIX_GITHUB_TOKEN from bugfix-box2.env next to it. That must be a
//     FINE-GRAINED token for Jicate-Solutions/jkkn-pms-frontend only, with
//     Contents and Pull requests read/write (INSTALL.md says how to make one;
//     the Director pastes it on the Tower's Box keys page and the box agent
//     writes it here). A classic ghp_ token is refused.
//   - hands the token ONLY to its own git or gh child process (DESK_GH_TOKEN /
//     GH_TOKEN in that child's environment, never on a command line). The
//     Claude desk, and the repo's tests it runs, never get it in their
//     environment. No `gh auth login` is used: gh gets an empty config folder
//     of its own, and git gets this file as its only credential helper.
//   - always names the one repo by URL, runs git with hooks switched off, and
//     opens pull requests only as drafts against master from box-fix/ branches.
//
// COMMANDS (run from the desk folder)
//   node github.mjs clone                    first time: work\jkkn-pms-frontend
//   node github.mjs fetch                    origin/master up to date
//   node github.mjs push box-fix/<name>      push that branch (never another)
//   node github.mjs pr-create --head box-fix/<name> --title '<title>' --body-file work/pr-body.md
//                                            open a DRAFT PR into master; prints its link
//   node github.mjs pr-list --search <BUG-ID>
//                                            PRs that mention the bug, any state
//   (node github.mjs credential get          git's credential helper; not for the desk)
//
// GITHUB_DESK_NO_MAIN=1 imports this file without running it (tests).
// ============================================================================

import { readFileSync, mkdirSync, existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO = 'Jicate-Solutions/jkkn-pms-frontend';
export const REPO_URL = `https://github.com/${REPO}.git`;
export const BASE = 'master';
export const ENV_NAME = 'bugfix-box2.env';
export const TOKEN_KEY = 'BUGFIX_GITHUB_TOKEN';
const BRANCH = /^box-fix\/[A-Za-z0-9._-]{1,80}$/;
/** Fine-grained personal access tokens only. */
export const FINE_GRAINED = /^github_pat_[A-Za-z0-9_]{20,255}$/;

/** Read one key from a dotenv file (same rules as tower.mjs). */
export function readEnvValue(text, key) {
  for (const raw of String(text).split('\n')) {
    const line = raw.replace(/\r$/, '').replace(/^﻿/, '');
    if (line.startsWith(`${key}=`)) {
      return line.slice(key.length + 1).trim().replace(/^["']|["']$/g, '').replace(/(?:\\[rn])+$/g, '').trim();
    }
  }
  return '';
}

/** The token from the env file text, or a plain error. Never echoes the value. */
export function tokenFrom(envText) {
  const t = readEnvValue(envText, TOKEN_KEY);
  if (!t) throw new Error(`${ENV_NAME} has no ${TOKEN_KEY} yet (the Director saves it on the Tower's Box keys page)`);
  if (!FINE_GRAINED.test(t)) throw new Error(`${TOKEN_KEY} must be a fine-grained token (github_pat_...), limited to ${REPO}`);
  return t;
}

/**
 * git's credential helper: answer only for https://github.com/<the one repo>,
 * with the token git was handed in DESK_GH_TOKEN by this file. Returns the text
 * to print (empty = "I have nothing", git then fails instead of prompting).
 */
export function credentialAnswer(action, stdinText, token) {
  if (action !== 'get' || !token || !FINE_GRAINED.test(token)) return '';
  const req = {};
  for (const line of String(stdinText).split(/\r?\n/)) {
    const i = line.indexOf('=');
    if (i > 0) req[line.slice(0, i)] = line.slice(i + 1);
  }
  const path = String(req.path ?? '').replace(/\.git$/i, '').replace(/^\/+|\/+$/g, '').toLowerCase();
  if (req.protocol !== 'https' || String(req.host).toLowerCase() !== 'github.com' || path !== REPO.toLowerCase()) return '';
  return `username=x-access-token\npassword=${token}\n`;
}

/** Parse `--flag value` / `--flag=value` against an allowed set. */
function flags(list, allowed) {
  const out = {};
  for (let k = 0; k < list.length; k++) {
    const a = list[k];
    if (!a.startsWith('--')) throw new Error(`unexpected argument ${a}`);
    const eq = a.indexOf('=');
    const name = eq > 0 ? a.slice(2, eq) : a.slice(2);
    if (!allowed.includes(name)) throw new Error(`option --${name} is not allowed`);
    const v = eq > 0 ? a.slice(eq + 1) : list[++k];
    if (v === undefined) throw new Error(`--${name} needs a value`);
    out[name] = v;
  }
  return out;
}

/**
 * The exact child process for a desk command: { tool: 'git'|'gh', args, cwd }.
 * Exported for tests; this is where every rule of the desk's GitHub access lives.
 */
export function plan(argv, here = HERE) {
  const [cmd, ...rest] = argv;
  const clone = join(here, 'work', 'jkkn-pms-frontend');
  const fwd = (p) => p.replace(/\\/g, '/');
  // git: no stored helper (gh's, the Windows manager's), only this file; no hooks; never a prompt.
  const gitCfg = [
    '-c', 'credential.helper=',
    '-c', `credential.helper=!node "${fwd(join(here, 'github.mjs'))}" credential`,
    '-c', 'credential.useHttpPath=true',
    '-c', 'credential.interactive=never',
    '-c', `core.hooksPath=${fwd(join(here, 'gh-config', 'no-hooks'))}`,
    '-c', 'core.askPass=',
  ];
  switch (cmd) {
    case 'clone':
      if (rest.length) throw new Error('clone takes nothing');
      if (existsSync(join(clone, '.git'))) throw new Error('work\\jkkn-pms-frontend is already cloned; use fetch');
      return { tool: 'git', args: [...gitCfg, 'clone', '--', REPO_URL, clone], cwd: here };
    case 'fetch':
      if (rest.length) throw new Error('fetch takes nothing');
      return {
        tool: 'git',
        args: ['-C', clone, ...gitCfg, 'fetch', '--no-tags', '--', REPO_URL, `+refs/heads/${BASE}:refs/remotes/origin/${BASE}`],
        cwd: here,
      };
    case 'push': {
      if (rest.length !== 1 || !BRANCH.test(rest[0])) throw new Error('push as: node github.mjs push box-fix/<name>');
      const b = rest[0];
      return {
        tool: 'git',
        args: ['-C', clone, ...gitCfg, 'push', '--no-verify', '--', REPO_URL, `refs/heads/${b}:refs/heads/${b}`],
        cwd: here,
      };
    }
    case 'pr-create': {
      const f = flags(rest, ['head', 'title', 'body-file']);
      if (!BRANCH.test(String(f.head ?? ''))) throw new Error('name the branch: --head box-fix/<name>');
      if (!f.title) throw new Error("give a --title '<title>'");
      if (f['body-file'] !== 'work/pr-body.md') throw new Error('the PR body goes in --body-file work/pr-body.md');
      return {
        tool: 'gh',
        args: ['pr', 'create', '--repo', REPO, '--base', BASE, '--head', f.head, '--draft', '--title', f.title, '--body-file', join(here, 'work', 'pr-body.md')],
        cwd: here,
      };
    }
    case 'pr-list': {
      const f = flags(rest, ['search']);
      if (!f.search) throw new Error('give --search <BUG-ID>');
      return {
        tool: 'gh',
        args: ['pr', 'list', '--repo', REPO, '--state', 'all', '--limit', '20', '--search', f.search],
        cwd: here,
      };
    }
    default:
      throw new Error('commands: clone | fetch | push | pr-create | pr-list');
  }
}

/** The child's environment: the token for this child only, gh with an empty config of its own. */
export function childEnv(base, token, here = HERE) {
  const env = { ...base };
  for (const k of Object.keys(env)) if (/^(GH_|GITHUB_|GIT_ASKPASS|SSH_ASKPASS|GIT_CONFIG)/i.test(k)) delete env[k];
  return {
    ...env,
    DESK_GH_TOKEN: token, // read by this file as git's credential helper
    GH_TOKEN: token, // read by gh
    GH_CONFIG_DIR: join(here, 'gh-config'),
    GH_PROMPT_DISABLED: '1',
    GH_NO_UPDATE_NOTIFIER: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
}

function main() {
  const argv = process.argv.slice(2);
  if (argv[0] === 'credential') {
    const input = readFileSync(0, 'utf8');
    process.stdout.write(credentialAnswer(argv[1], input, process.env.DESK_GH_TOKEN));
    return;
  }
  const step = plan(argv);
  const token = tokenFrom(readFileSync(join(HERE, ENV_NAME), 'utf8'));
  mkdirSync(join(HERE, 'gh-config', 'no-hooks'), { recursive: true });
  const r = spawnSync(step.tool, step.args, {
    cwd: step.cwd,
    env: childEnv(process.env, token),
    encoding: 'utf8',
    timeout: 10 * 60_000,
    windowsHide: true,
  });
  const scrub = (s) => String(s ?? '').split(token).join('[token]');
  if (r.stdout) process.stdout.write(scrub(r.stdout));
  if (r.stderr) process.stderr.write(scrub(r.stderr));
  if (r.error) throw new Error(`${step.tool} did not run: ${r.error.message}`);
  process.exit(r.status ?? 1);
}

if (process.env.GITHUB_DESK_NO_MAIN !== '1') {
  try {
    main();
  } catch (e) {
    console.error(`github.mjs: ${String(e?.message || e).slice(0, 400)}`);
    process.exit(1);
  }
}
