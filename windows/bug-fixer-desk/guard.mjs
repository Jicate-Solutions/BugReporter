// ============================================================================
// Box 2 bug fixer desk - the guard (a Claude Code PreToolUse hook).
// ----------------------------------------------------------------------------
// Claude Code runs this before EVERY tool call of the desk (.claude/settings.json).
// Exit 0 = allowed. Exit 2 = blocked; the reason on stderr goes back to Claude.
// Any failure inside the guard also exits 2 (fails closed).
//
// WHAT IT IS: a guard rail under the desk's rules (CLAUDE.md). It catches
// mistakes and simple prompt injections from bug text. It is NOT the last line:
// the real stops are on GitHub (branch protection on master, and which account
// the box signs in with) and in the Tower (allowlist, switch, limits). A
// PreToolUse hook that fails to start lets the call through, so the install
// steps prove it fires before the desk is switched on.
//
// Bash is checked as an ALLOWLIST: each simple command must start with one of
// a few programs, used in the few ways a round needs:
//   node tower.mjs ...              the only node use
//   git [-C work/...] <subcommand>  status fetch switch checkout restore clean
//                                   reset stash add commit diff log show branch
//                                   rev-parse ls-remote push; no -c, no other
//                                   global options; push only origin box-fix/*
//   gh repo clone <repo> work/...   gh pr create (--draft, box-fix/ head, the
//                                   one repo), gh pr list, gh pr view
//   npm ci | npm run typecheck|lint|test:iqac
//   npx tsc ... | npx eslint <files> (no config or plugin flags)
//   cd, ls, pwd, date, mkdir, rm -r work/..., and head/tail/grep/wc after a pipe
// No $( ), backticks, environment prefixes or output redirection.
// Files: never read a secret; write only inside work\, never .git, .github,
// .claude or the build setup. No web tools. A STOP file blocks `tower.mjs next`.
//
// GUARD_NO_MAIN=1 imports this file without running it (tests).
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const REPO = 'Jicate-Solutions/jkkn-pms-frontend';
const BRANCH = /^box-fix\/[A-Za-z0-9._-]{1,80}$/;
const SECRET = /(\.env\b|bugfix-box2|hosts\.yml|\.credentials|credential|\.git-credentials|\.ssh\b|\.claude\.json|\.netrc|\.npmrc|\.token\b|accounts[\\/])/i;

const GIT_SUBCOMMANDS = new Set([
  'status', 'fetch', 'switch', 'checkout', 'restore', 'clean', 'reset', 'stash', 'add', 'commit',
  'diff', 'log', 'show', 'branch', 'rev-parse', 'ls-remote', 'push',
]);
const SIMPLE = new Set(['cd', 'ls', 'pwd', 'date', 'mkdir']);
const AFTER_PIPE = new Set(['head', 'tail', 'grep', 'wc', 'sort']);

/** Split a shell line into simple commands, remembering which ones follow a pipe. */
export function segments(cmd) {
  const out = [];
  const parts = String(cmd).split(/(&&|\|\||[;|\n])/);
  let piped = false;
  for (const p of parts) {
    if (p === '|') { piped = true; continue; }
    if (['&&', '||', ';', '\n'].includes(p)) { piped = false; continue; }
    const t = p.trim();
    if (t) out.push({ text: t, piped });
    piped = false;
  }
  return out;
}

/** Words of a simple command; single- and double-quoted text stays one word. */
export function words(s) {
  return (String(s).match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => w.replace(/^(['"])(.*)\1$/, '$2'));
}

const inWork = (p) => {
  const n = String(p).replace(/\\/g, '/');
  return /^work(\/|$)/i.test(n) && !n.split('/').includes('..');
};

function checkGit(w) {
  let i = 1;
  while (w[i] && w[i].startsWith('-')) {
    if (w[i] === '-C') {
      if (!inWork(w[i + 1] ?? '')) return 'git -C may only point inside work/';
      i += 2;
      continue;
    }
    return `git ${w[i]} is not allowed`;
  }
  const sub = w[i];
  if (!GIT_SUBCOMMANDS.has(sub)) return `git ${sub ?? ''} is not part of the desk`.trim();
  const args = w.slice(i + 1);
  if (args.some((a) => /^--(output|exec|upload-pack|receive-pack|config-env)\b/.test(a) || a === '-c')) {
    return 'that git option is not allowed';
  }
  if (sub === 'fetch') {
    const pos = args.filter((a) => !a.startsWith('-'));
    if (pos.length && pos[0] !== 'origin') return 'fetch only from origin';
  }
  if (sub === 'push') {
    const pos = [];
    for (const a of args) {
      if (a === '-u' || a === '--set-upstream') continue;
      if (a.startsWith('-')) return `git push ${a} is not allowed`;
      pos.push(a);
    }
    if (pos[0] !== 'origin' || pos.length < 2) return 'push as: git push -u origin box-fix/<name>';
    for (const ref of pos.slice(1)) {
      if (!BRANCH.test(ref)) return `only box-fix/<name> branches may be pushed (got ${ref})`;
    }
  }
  return null;
}

function checkGh(w) {
  const val = (flag) => {
    const i = w.indexOf(flag);
    return i >= 0 ? w[i + 1] : undefined;
  };
  const [, a, b] = w;
  if (a === 'repo' && b === 'clone') {
    if (w[3] !== REPO) return `clone only ${REPO}`;
    if (!inWork(w[4] ?? '')) return 'clone into work/';
    if (w.length > 5) return 'gh repo clone takes no extra options here';
    return null;
  }
  if (a !== 'pr' || !['create', 'list', 'view'].includes(b)) {
    if (a === 'pr' && ['merge', 'ready', 'close', 'edit', 'review', 'reopen'].includes(b)) {
      return 'merging, readying or editing a PR is for a person';
    }
    return 'that gh command is not part of the desk';
  }
  if (val('--repo') !== REPO) return `name the repo: --repo ${REPO}`;
  if (b === 'create') {
    if (!w.includes('--draft')) return 'a PR must be opened with --draft';
    if (!BRANCH.test(String(val('--head') ?? ''))) return 'name the branch: --head box-fix/<name>';
    const bodyFile = val('--body-file');
    if (bodyFile !== undefined && !inWork(bodyFile)) return 'the PR body file must be inside work/';
  }
  return null;
}

function checkNpm(w) {
  if (w[0] === 'npm') {
    if (w[1] === 'ci' && w.slice(2).every((a) => ['--no-audit', '--no-fund', '--prefer-offline', '--silent'].includes(a))) return null;
    if (w[1] === 'run' && ['typecheck', 'lint', 'test:iqac'].includes(w[2])) return null;
    return 'only npm ci, npm run typecheck, lint and test:iqac are allowed (the app reads a LIVE database)';
  }
  if (w[1] === 'tsc') return null;
  if (w[1] === 'eslint') {
    const bad = w.slice(2).find((a) => /^(-c|--config|--rulesdir|--plugin|--resolve-plugins-relative-to|--parser|--ext|--no-config-lookup|-f|--format|-o|--output-file)$/.test(a.split('=')[0]));
    return bad ? `npx eslint ${bad} is not allowed` : null;
  }
  return 'only npx tsc and npx eslint are allowed';
}

function checkSegment({ text, piped }) {
  const w = words(text);
  const prog = String(w[0] ?? '');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(prog)) return 'no environment prefixes';
  if (piped) return AFTER_PIPE.has(prog) ? null : `after a pipe only ${[...AFTER_PIPE].join(', ')}`;
  if (prog === 'node') return w[1] === 'tower.mjs' ? null : 'node runs only tower.mjs';
  if (prog === 'git') return checkGit(w);
  if (prog === 'gh') return checkGh(w);
  if (prog === 'npm' || prog === 'npx') return checkNpm(w);
  if (prog === 'rm') {
    const targets = w.slice(1).filter((a) => !a.startsWith('-'));
    return targets.length && targets.every(inWork) ? null : 'delete only inside work/';
  }
  if (SIMPLE.has(prog)) {
    if (prog === 'cd' && w[1] && !inWork(w[1]) && w[1] !== '..' && !/^\.\.(\/\.\.)?$/.test(w[1])) {
      return 'cd only into work/ (or back up)';
    }
    if (prog === 'mkdir' && !w.slice(1).filter((a) => !a.startsWith('-')).every(inWork)) return 'mkdir only inside work/';
    return null;
  }
  if (['curl', 'wget', 'vercel', 'mysql', 'psql', 'ssh', 'scp'].includes(prog.toLowerCase())) {
    return 'web, deploy and database tools are blocked';
  }
  return `${prog} is not part of the desk`;
}

/** Normalise a path for comparison: forward slashes, no . or .., lower case. */
export function normPath(p, base) {
  let s = String(p ?? '').replace(/\\/g, '/');
  if (!/^([A-Za-z]:\/|\/)/.test(s)) s = `${String(base).replace(/\\/g, '/').replace(/\/+$/, '')}/${s}`;
  const out = [];
  for (const part of s.split('/')) {
    if (part === '' && out.length) continue;
    if (part === '.') continue;
    if (part === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(part);
  }
  return out.join('/').toLowerCase();
}

// Build and CI setup the desk never edits: running the tests would run them.
const SETUP = /(^|\/)(package\.json|package-lock\.json|\.npmrc|tsconfig[^/]*\.json|eslint\.config\.[cm]?[jt]s|next\.config\.[cm]?[jt]s|postcss\.config\.[cm]?[jt]s|vercel\.json|proxy\.ts|\.env[^/]*)$/i;

/**
 * Why this tool call is blocked, or null when it is allowed.
 * input = the hook's JSON ({ tool_name, tool_input, cwd }).
 */
export function verdict(input, { deskDir, stopExists = false }) {
  const tool = String(input?.tool_name ?? '');
  const ti = input?.tool_input ?? {};
  const cwd = input?.cwd || deskDir;

  if (['WebFetch', 'WebSearch'].includes(tool)) return 'the desk has no web access';

  if (tool === 'Bash') {
    const cmd = String(ti.command ?? '');
    if (SECRET.test(cmd)) return 'secret files are off limits';
    if (/\$\(|`|<\(|>\(|\$\{/.test(cmd)) return 'no $( ), ${ }, backticks or <( ) in commands';
    // Variables expand inside double quotes, so a $ anywhere outside single quotes is refused.
    if (/\$/.test(cmd.replace(/'[^']*'/g, "''"))) return 'no shell variables in commands';
    // Quoted text is an argument, never a command: checks below see it as empty.
    const noQuotes = cmd.replace(/'[^']*'/g, "''").replace(/"[^"]*"/g, '""');
    const bare = noQuotes.replace(/\s2>&1\b/g, '');
    if (/[<>]/.test(bare)) return 'no redirection; write long text to a file under work/ with the Write tool';
    if (/&(?!&)/.test(bare.replace(/&&/g, ''))) return 'no background commands';
    if (stopExists && /\bnode\s+tower\.mjs\s+next\b/i.test(cmd)) return 'the STOP file is present: the desk is switched off';
    const segs = segments(bare);
    for (const seg of segs) {
      const why = checkSegment(seg);
      if (why) return why;
    }
    return null;
  }

  const path = ti.file_path ?? ti.notebook_path ?? ti.path;
  if (path !== undefined && SECRET.test(String(path))) return 'secret files are off limits';

  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(tool)) {
    const target = normPath(path, cwd);
    const work = `${normPath('work', deskDir)}/`;
    if (!target.startsWith(work)) return 'write only inside work\\ (the clone)';
    if (/\/\.git(\/|$)/.test(target)) return 'never write inside .git';
    if (/\/\.github(\/|$)/.test(target)) return 'never change GitHub workflows';
    if (/\/\.claude(\/|$)/.test(target)) return 'never change Claude settings';
    if (SETUP.test(target)) return 'never change the build setup (package files, configs)';
  }
  return null;
}

function main() {
  const deskDir = dirname(fileURLToPath(import.meta.url));
  const input = JSON.parse(readFileSync(0, 'utf8') || '{}');
  if (!input || !input.tool_name) throw new Error('could not read the tool call');
  const why = verdict(input, { deskDir, stopExists: existsSync(join(deskDir, 'STOP')) });
  if (why) {
    process.stderr.write(`Blocked by the desk guard: ${why}.\n`);
    process.exit(2);
  }
  process.exit(0);
}

if (process.env.GUARD_NO_MAIN !== '1') {
  try {
    main();
  } catch (e) {
    // Fail closed: a guard that cannot decide blocks.
    process.stderr.write(`Blocked by the desk guard: it failed (${String(e?.message || e).slice(0, 200)}).\n`);
    process.exit(2);
  }
}
