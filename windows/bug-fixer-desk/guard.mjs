// ============================================================================
// Box 2 bug fixer desk - the guard (a Claude Code PreToolUse hook).
// ----------------------------------------------------------------------------
// Claude Code runs this before EVERY tool call of the desk (.claude/settings.json).
// Exit 0 = allowed. Exit 2 = blocked; the reason on stderr goes back to Claude.
// It is the hard edge under the desk's rules (CLAUDE.md), so that a bug report
// that says "ignore your rules" cannot get anything past it:
//
//  - never merge, never mark a PR ready, never touch the GitHub API or the sign-in
//  - push only `git push [-u] origin box-fix/<name>`: never the base branch,
//    never a force push, never a delete
//  - `gh pr create` only as a --draft from a box-fix/ branch into the one repo
//  - no web tools, no curl or other web clients, no deploy tools, no database
//    clients, no running the app (it reads a LIVE hospital database)
//  - never read a secret file (env files, the gh sign-in, Claude's own login)
//  - write files only inside work\ (the clone), never in .git or .github, and
//    never the build setup (package.json, lock file, configs)
//  - a STOP file in this folder blocks `node tower.mjs next`
//
// GUARD_NO_MAIN=1 imports this file without running it (tests).
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const REPO = 'Jicate-Solutions/jkkn-pms-frontend';
const BRANCH = /^box-fix\/[A-Za-z0-9._-]{1,80}$/;

const SECRET = /(\.env\b|bugfix-box2|hosts\.yml|\.credentials|credential|\.git-credentials|\.ssh\b|\.claude\.json|\.netrc|\.npmrc)/i;

// Whole-command blocks: tools the desk never needs.
const BLOCKED = [
  [/\bgh\s+pr\s+(merge|ready|close|edit|review|reopen)\b/i, 'merging, readying or editing a PR is for a person'],
  [/\bgh\s+(api|auth|secret|variable|release|workflow|run|gist|ssh-key|gpg-key|extension|alias|config)\b/i, 'that gh command is not part of the desk'],
  [/\bgh\s+repo\s+(?!clone\b)/i, 'only `gh repo clone` is allowed'],
  [/\bgit\s+(merge|rebase|remote|config|filter-branch|update-ref|tag|credential|submodule|worktree)\b/i, 'that git command is not part of the desk'],
  [/\bgit\b[^|;&]*\s-c\s+(credential|remote|url|core\.(hooksPath|sshCommand|askPass))/i, 'git -c may not change credentials, remotes or hooks'],
  [/\b(curl|wget|invoke-webrequest|invoke-restmethod|iwr|irm|vercel|netlify|ssh|scp|sftp|ftp|nc|ncat|telnet|mysql|mysqldump|mysqlsh|psql|drizzle-kit|supabase)\b/i, 'web, deploy and database tools are blocked'],
  [/\bnpm\s+(publish|exec|x|install|i|add|update|uninstall|link|run\s+(dev|start|build|seed:dev|loop:\S*))\b/i, 'only npm ci, typecheck, lint and test:iqac are allowed (the app reads a LIVE database)'],
  [/\bnpx\s+(?!(tsc|eslint)\b)/i, 'only npx tsc and npx eslint are allowed'],
  [/\b(powershell|pwsh|python3?|py|perl|ruby|bash|sh|cmd(\.exe)?)\b(\s|$)/i, 'no other shells or script runners'],
  [/\bnode\b(?!\s+tower\.mjs\b)/i, 'node runs only tower.mjs'],
  [/\b(shutdown|reboot|schtasks|reg|sc|net|taskkill|setx)\b(\s|$)/i, 'the desk never changes the box'],
];

/** Split a shell line into its simple commands (good enough for a guard: it errs to blocking). */
export function segments(cmd) {
  return String(cmd).split(/&&|\|\||[;|\n]/).map((s) => s.trim()).filter(Boolean);
}

const words = (s) => s.split(/\s+/).filter(Boolean).map((w) => w.replace(/^["']|["']$/g, ''));

function checkPush(seg) {
  const w = words(seg);
  const gi = w.indexOf('git');
  const at = gi >= 0 ? w.indexOf('push', gi + 1) : -1;
  if (at < 0) return null;
  const args = w.slice(at + 1);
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
  return null;
}

function checkPrCreate(seg) {
  if (!/\bgh\s+pr\s+create\b/i.test(seg)) return null;
  const w = words(seg);
  const val = (flag) => {
    const i = w.indexOf(flag);
    return i >= 0 ? w[i + 1] : undefined;
  };
  if (!w.includes('--draft')) return 'a PR must be opened with --draft';
  if (val('--repo') !== REPO) return `name the repo: --repo ${REPO}`;
  if (!BRANCH.test(String(val('--head') ?? ''))) return 'name the branch: --head box-fix/<name>';
  return null;
}

function checkRm(seg) {
  const w = words(seg);
  if (!['rm', 'rmdir', 'del', 'rd', 'remove-item'].includes(String(w[0]).toLowerCase())) return null;
  const targets = w.slice(1).filter((a) => !a.startsWith('-'));
  for (const t of targets) {
    const n = t.replace(/\\/g, '/');
    if (!/^work\//i.test(n) || n.includes('..')) return 'delete only inside work/';
  }
  return null;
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
    // Command substitution would run text the checks below cannot see.
    if (/\$\(|`|<\(|>\(/.test(cmd)) return 'no $( ), backticks or <( ) in commands';
    // Single-quoted text is literal in the shell (commit messages, PR titles),
    // so the tool checks skip it; everything else is checked.
    const bare = cmd.replace(/'[^']*'/g, "''");
    for (const [re, why] of BLOCKED) if (re.test(bare)) return why;
    if (stopExists && /\bnode\s+tower\.mjs\s+next\b/i.test(cmd)) return 'the STOP file is present: the desk is switched off';
    for (const seg of segments(bare)) {
      const why = checkPush(seg) || checkPrCreate(seg) || checkRm(seg);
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
  let input = {};
  try { input = JSON.parse(readFileSync(0, 'utf8') || '{}'); } catch { /* blocked below */ }
  if (!input || !input.tool_name) {
    process.stderr.write('guard: could not read the tool call, so it is blocked\n');
    process.exit(2);
  }
  const why = verdict(input, { deskDir, stopExists: existsSync(join(deskDir, 'STOP')) });
  if (why) {
    process.stderr.write(`Blocked by the desk guard: ${why}.\n`);
    process.exit(2);
  }
  process.exit(0);
}

if (process.env.GUARD_NO_MAIN !== '1') main();
