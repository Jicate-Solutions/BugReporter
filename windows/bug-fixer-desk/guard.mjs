// ============================================================================
// Box 2 bug fixer desk - the guard (a Claude Code PreToolUse hook).
// ----------------------------------------------------------------------------
// Claude Code runs this before EVERY tool call of the desk (.claude/settings.json,
// matcher "*"). Exit 0 = allowed. Exit 2 = blocked; the reason on stderr goes
// back to Claude. Any failure inside the guard also exits 2 (fails closed).
//
// WHAT IT IS: a guard rail under the desk's rules (CLAUDE.md). It catches
// mistakes and prompt injections from bug text. It is NOT a sandbox: the desk
// writes code under work\ and then runs that repo's own typecheck, lint and
// tests, so code in the repo runs on the box. The real stops are on GitHub
// (branch protection on master, and which account the box signs in with) and
// in the Tower (allowlist, switch, night window, limits). A PreToolUse hook that
// fails to start lets the call through, so the install steps prove it fires
// before the desk is switched on.
//
// DENY BY DEFAULT. A tool the desk does not use is refused. File tools
// (Read, Grep, Glob, LS, Edit, Write, MultiEdit) work only inside work\ (Read
// may also open this desk's ROUND.md and CLAUDE.md). Never .git, .claude,
// .husky or .githooks; never a secret; writes never touch package files,
// lockfiles, build or test config or CI files.
//
// Bash is checked as an ALLOWLIST: each simple command must be one of
//   node tower.mjs ...                       the only node use
//   git clone <the one repo> work/jkkn-pms-frontend
//   git [-C work/...] fetch origin | checkout -b box-fix/<name> origin/master
//       | reset --hard | clean -fd | stash [pop] | add <files> | commit -F ../commit-msg.txt
//       | push [-u] origin box-fix/<name>
//       | status | diff | log | show | rev-parse   (read only)
//   gh pr create --draft (box-fix/ head, the one repo, master base)
//   gh pr list --repo <the one repo>           (read only)
//   npm ci | npm run typecheck|lint|test:iqac | npx eslint <files>
//   cd, ls, pwd, date, mkdir, rm -r work/..., and head/tail/grep/wc/sort after a
//   pipe (no file names there)
// No $( ), backticks, variables, environment prefixes or redirection. No
// gh api/auth/repo/secret, no curl, wget, Invoke-WebRequest or any other program.
// A STOP file blocks `tower.mjs next`.
//
// GUARD_NO_MAIN=1 imports this file without running it (tests).
// ============================================================================

import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const REPO = 'Jicate-Solutions/jkkn-pms-frontend';
export const BASE = 'master';
export const CLONE_DIR = 'work/jkkn-pms-frontend';
export const CLONE_URL = `https://github.com/${REPO}.git`;
const BRANCH = /^box-fix\/[A-Za-z0-9._-]{1,80}$/;

/**
 * Secret files, sign-ins and token values. By file name or token shape, not by
 * bare words, so source files such as app/api/auth/token/route.ts stay usable.
 */
export const SECRET = new RegExp(
  [
    String.raw`(^|[\\/\s'"=*])\.env($|[._-]|rc\b|\s)`, // .env, .env.local, .envrc
    String.raw`bugfix-box2`,
    String.raw`hosts\.ya?ml`,
    String.raw`github cli`,
    String.raw`\.git-credentials`,
    String.raw`\.gitconfig`,
    String.raw`\.credentials`,
    String.raw`credentials?\.(json|ya?ml|xml|txt|csv)`,
    String.raw`\.ssh\b`,
    String.raw`id_(rsa|dsa|ecdsa|ed25519)`,
    String.raw`\.(pem|key|p12|pfx|ppk|kdbx|jks|keystore)(?![A-Za-z0-9])`,
    String.raw`\.claude\.json`,
    String.raw`(^|[\\/\s'"])\.claude([\\/]|$|\s)`,
    String.raw`[._]netrc`,
    String.raw`\.npmrc`,
    String.raw`\.yarnrc`,
    String.raw`\.pypirc`,
    String.raw`\.docker[\\/]`,
    String.raw`\.(aws|azure|kube|gnupg)[\\/]`,
    String.raw`\.config([\\/]|$|\s)`,
    String.raw`appdata`,
    String.raw`\.token\b`,
    String.raw`secrets?\.(json|ya?ml|toml|txt|env)`,
    String.raw`accounts[\\/]`,
    String.raw`proc[\\/]self`,
    String.raw`printenv`,
    String.raw`\$env:`,
    String.raw`\b(GH_TOKEN|GITHUB_TOKEN|GH_ENTERPRISE_TOKEN|ANTHROPIC_API_KEY|CLAUDE_CODE_OAUTH_TOKEN|JICATE_AI_RUNNER_TOKEN|SUPABASE_SERVICE_ROLE_KEY|DATABASE_URL)\b`,
    // Token values: GitHub, Anthropic, JWT, Slack, AWS.
    String.raw`\b(gh[pousr]_|github_pat_)[A-Za-z0-9]`,
    String.raw`\bsk-ant-`,
    String.raw`\beyJhbGci`,
    String.raw`\bxox[abpr]-`,
    String.raw`\bAKIA[0-9A-Z]{8}`,
  ].join('|'),
  'i'
);

/** Tools that read or write nothing outside the session (the loop, to-do lists). */
export const PLAIN_TOOLS = new Set([
  'TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet',
  'ScheduleWakeup', 'CronCreate', 'CronList', 'CronDelete', 'ToolSearch',
]);
const READ_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit']);
/** Desk files the desk may read, never change. */
const DESK_READABLE = ['round.md', 'claude.md'];

const SIMPLE = new Set(['cd', 'ls', 'pwd', 'date', 'mkdir']);
const AFTER_PIPE = new Set(['head', 'tail', 'grep', 'wc', 'sort']);
const BLOCKED_PROGRAMS = new Set([
  'curl', 'wget', 'invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm', 'start-bitstransfer', 'bitsadmin',
  'certutil', 'nc', 'ncat', 'telnet', 'ftp', 'sftp', 'ssh', 'scp', 'rsync', 'vercel', 'netlify', 'supabase',
  'mysql', 'psql', 'mongo', 'mongosh', 'sqlcmd', 'powershell', 'pwsh', 'cmd', 'bash', 'sh', 'zsh', 'wsl',
  'python', 'python3', 'py', 'deno', 'bun', 'env', 'printenv', 'set', 'export', 'cat', 'type', 'more', 'less',
  'get-content', 'gc', 'findstr', 'yarn', 'pnpm',
]);
const BLOCKED_GH = new Set([
  'api', 'auth', 'repo', 'secret', 'variable', 'gist', 'workflow', 'run', 'release', 'extension', 'alias',
  'config', 'ssh-key', 'gpg-key', 'codespace', 'browse', 'cache', 'attestation', 'ruleset', 'org', 'label',
]);

// ── shell parsing ────────────────────────────────────────────────────────────

/**
 * Quoted text becomes a placeholder, so the structure checks below never see
 * it, while the per-command checks get the real words back (a quoted path is
 * still checked as a path).
 */
export function maskQuotes(cmd) {
  const quoted = [];
  const masked = String(cmd).replace(/'[^']*'|"[^"]*"/g, (q) => {
    quoted.push(q.slice(1, -1));
    return `\u0000${quoted.length - 1}\u0000`;
  });
  return { masked, quoted };
}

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
export function words(s, quoted = []) {
  const unmask = (w) => w.replace(/\u0000(\d+)\u0000/g, (_, i) => quoted[Number(i)] ?? '');
  return (String(s).match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map((w) => unmask(w.replace(/^(['"])(.*)\1$/, '$2')));
}

const slashes = (p) => String(p).replace(/\\/g, '/');
const isAbs = (p) => /^([A-Za-z]:|[\\/]|~)/.test(String(p));
const hasDotDot = (p) => slashes(p).split('/').includes('..');

const inWork = (p) => {
  const n = slashes(p);
  return /^work(\/|$)/i.test(n) && !hasDotDot(n);
};

/** A path inside the clone given relative to it: no absolute path, no .., not empty. */
const repoRelative = (p) => String(p).length > 0 && !isAbs(p) && !hasDotDot(p);

// Dirs no file tool ever enters.
const NEVER_DIR = /(^|\/)(\.git|\.claude|\.husky|\.githooks)(\/|$)/i;
// Build, test and CI setup the desk never edits: running the tests would run them.
export const SETUP = new RegExp(
  [
    String.raw`(^|/)(package\.json|package-lock\.json|npm-shrinkwrap\.json|yarn\.lock|pnpm-lock\.yaml|pnpm-workspace\.yaml|bun\.lockb?|\.npmrc|\.nvmrc|\.node-version|\.yarnrc(\.yml)?)$`,
    String.raw`(^|/)(tsconfig[^/]*\.json|jsconfig[^/]*\.json)$`,
    String.raw`(^|/)(\.?eslint[^/]*|\.prettier[^/]*|prettier\.config\.[^/]*|\.babelrc[^/]*|babel\.config\.[^/]*|\.swcrc|\.browserslistrc)$`,
    String.raw`(^|/)(next|postcss|tailwind|vite|vitest|jest|playwright|cypress|webpack|rollup|turbo|nx|svelte|astro|nuxt|remix|metro|drizzle|knip|lint-staged|commitlint|stylelint)\.config\.[^/]*$`,
    String.raw`(^|/)(vitest|jest)\.(setup|workspace)[^/]*$`,
    String.raw`(^|/)(turbo\.json|nx\.json|vercel\.json|netlify\.toml|lerna\.json|\.lintstagedrc[^/]*|\.gitattributes|\.gitmodules|proxy\.ts|middleware\.ts|instrumentation\.ts)$`,
    String.raw`(^|/)(\.github|\.gitlab|\.circleci|\.buildkite|\.vercel|\.devcontainer)(/|$)`,
    String.raw`(^|/)(\.gitlab-ci\.yml|\.travis\.yml|azure-pipelines\.yml|bitbucket-pipelines\.yml|jenkinsfile|dockerfile|docker-compose[^/]*\.ya?ml|\.env[^/]*)$`,
  ].join('|'),
  'i'
);

// ── git ──────────────────────────────────────────────────────────────────────

const GIT_BAD_ARG = /^(--(output|exec|exec-path|upload-pack|receive-pack|config-env|no-index|ext-diff|git-dir|work-tree|namespace|super-prefix|template|separate-git-dir|reference|recurse-submodules)\b|-c$|-o$)/;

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
  const args = w.slice(i + 1);
  if (args.some((a) => GIT_BAD_ARG.test(a))) return 'that git option is not allowed';
  const pos = args.filter((a) => !a.startsWith('-'));
  const flags = args.filter((a) => a.startsWith('-'));
  const exactly = (want) => args.length === want.length && want.every((x, k) => x === args[k]);

  switch (sub) {
    case 'clone':
      if (i !== 1) return 'git clone takes no -C';
      if (!exactly([CLONE_URL, CLONE_DIR])) return `clone only as: git clone ${CLONE_URL} ${CLONE_DIR}`;
      return null;
    case 'fetch':
      if (pos[0] !== 'origin' || pos.length > 2 || (pos[1] && pos[1] !== BASE)) return 'fetch only: git fetch origin';
      if (flags.some((f) => !['--prune', '--quiet', '-q'].includes(f))) return 'fetch takes no other options';
      return null;
    case 'checkout':
      if (args.length === 3 && args[0] === '-b' && BRANCH.test(args[1]) && args[2] === `origin/${BASE}`) return null;
      return `checkout only as: git checkout -b box-fix/<name> origin/${BASE}`;
    case 'reset':
      return exactly(['--hard']) ? null : 'reset only as: git reset --hard';
    case 'clean':
      return exactly(['-fd']) ? null : 'clean only as: git clean -fd';
    case 'stash':
      return args.length === 0 || exactly(['pop']) ? null : 'stash only as: git stash, git stash pop';
    case 'add': {
      if (flags.some((f) => f !== '--')) return 'git add takes file names only (never -A, -f or other options)';
      if (!pos.length) return 'name the files to add';
      for (const p of pos) {
        if (!repoRelative(p) || ['.', '*', ':/'].includes(p) || /[*?]/.test(p) || p.startsWith(':')) {
          return `git add takes plain file paths inside the clone (got ${p || 'an empty name'})`;
        }
        if (NEVER_DIR.test(slashes(p)) || SETUP.test(slashes(p))) return `never stage ${p}`;
      }
      return null;
    }
    case 'commit':
      return exactly(['-F', '../commit-msg.txt']) ? null : 'commit only as: git commit -F ../commit-msg.txt';
    case 'push': {
      for (const a of flags) if (a !== '-u' && a !== '--set-upstream') return `git push ${a} is not allowed`;
      if (pos[0] !== 'origin' || pos.length !== 2) return 'push as: git push -u origin box-fix/<name>';
      if (!BRANCH.test(pos[1])) return `only box-fix/<name> branches may be pushed (got ${pos[1]})`;
      return null;
    }
    case 'status':
    case 'diff':
    case 'log':
    case 'show':
    case 'rev-parse':
      // Read only. Never a path outside the clone.
      for (const a of args) {
        const val = a.includes('=') ? a.slice(a.indexOf('=') + 1) : a;
        if (isAbs(val) || hasDotDot(val)) return `git ${sub} reads only inside the clone`;
      }
      return null;
    default:
      return `git ${sub ?? ''} is not part of the desk`.trim();
  }
}

// ── gh ───────────────────────────────────────────────────────────────────────

/** Parse `--flag value` / `--flag=value` / bare flags against an allowed set. */
function ghFlags(list, valueFlags, boolFlags) {
  const out = {};
  for (let k = 0; k < list.length; k++) {
    const a = list[k];
    if (!a.startsWith('-')) return { error: `gh takes no bare argument here (got ${a || 'an empty one'})` };
    const [name, inline] = a.includes('=') ? [a.slice(0, a.indexOf('=')), a.slice(a.indexOf('=') + 1)] : [a, undefined];
    if (boolFlags.includes(name) && inline === undefined) { out[name] = true; continue; }
    if (!valueFlags.includes(name)) return { error: `gh option ${name} is not allowed` };
    const v = inline ?? list[++k];
    if (v === undefined) return { error: `${name} needs a value` };
    out[name] = v;
  }
  return { out };
}

function checkGh(w) {
  const [, a, b] = w;
  if (BLOCKED_GH.has(a)) return `gh ${a} is not part of the desk`;
  if (a !== 'pr') return 'that gh command is not part of the desk';
  if (['merge', 'ready', 'close', 'edit', 'review', 'reopen', 'comment', 'checkout'].includes(b)) {
    return 'merging, readying or editing a PR is for a person';
  }
  if (b === 'create') {
    const { out, error } = ghFlags(w.slice(3), ['--repo', '--base', '--head', '--title', '--body-file'], ['--draft']);
    if (error) return error;
    if (out['--repo'] !== REPO) return `name the repo: --repo ${REPO}`;
    if (!out['--draft']) return 'a PR must be opened with --draft';
    if (out['--base'] !== BASE) return `the base must be --base ${BASE}`;
    if (!BRANCH.test(String(out['--head'] ?? ''))) return 'name the branch: --head box-fix/<name>';
    if (out['--title'] === undefined) return 'give a --title';
    if (out['--body-file'] === undefined || !inWork(out['--body-file'])) return 'the PR body goes in --body-file work/pr-body.md';
    return null;
  }
  if (b === 'list') {
    const { out, error } = ghFlags(w.slice(3), ['--repo', '--state', '--search', '--limit', '-L'], []);
    if (error) return error;
    if (out['--repo'] !== REPO) return `name the repo: --repo ${REPO}`;
    if (out['--state'] !== undefined && !['open', 'closed', 'merged', 'all'].includes(out['--state'])) return 'bad --state';
    return null;
  }
  return 'that gh command is not part of the desk';
}

// ── npm ──────────────────────────────────────────────────────────────────────

function checkNpm(w) {
  if (w[0] === 'npm') {
    if (w[1] === 'ci' && w.slice(2).every((a) => ['--no-audit', '--no-fund', '--prefer-offline', '--silent'].includes(a))) return null;
    if (w[1] === 'run' && ['typecheck', 'lint', 'test:iqac'].includes(w[2]) && w.length === 3) return null;
    return 'only npm ci, npm run typecheck, lint and test:iqac are allowed (the app reads a LIVE database)';
  }
  // npx: only the repo's own eslint (never a download), on files inside the clone.
  let k = 1;
  if (w[k] === '--no' || w[k] === '--no-install') k++;
  if (w[k] !== 'eslint') return 'only npx eslint <files> is allowed';
  for (const a of w.slice(k + 1)) {
    if (a.startsWith('-')) {
      if (!['--max-warnings', '--quiet'].includes(a.split('=')[0]) && !/^\d+$/.test(a)) return `npx eslint ${a} is not allowed`;
      continue;
    }
    if (!/^\d+$/.test(a) && !repoRelative(a)) return 'npx eslint takes file paths inside the clone';
  }
  return null;
}

// ── one simple command ───────────────────────────────────────────────────────

function checkPiped(prog, args) {
  if (!AFTER_PIPE.has(prog)) return `after a pipe only ${[...AFTER_PIPE].join(', ')}`;
  // Filters read the pipe only: never a file name, never a recursive grep.
  if (prog === 'grep') {
    let pattern = 0;
    for (let k = 0; k < args.length; k++) {
      const a = args[k];
      if (/^-[ivnEFcwxohHl]+$/.test(a) || /^-[ABCm]\d*$/.test(a)) {
        if (/^-[ABCm]$/.test(a)) k++;
        continue;
      }
      if (a === '-e') { pattern++; k++; continue; }
      if (a.startsWith('-')) return `grep ${a} is not allowed after a pipe`;
      pattern++;
    }
    return pattern <= 1 ? null : 'grep after a pipe reads the pipe only (no file names)';
  }
  for (const a of args) if (!/^-/.test(a) && !/^\d+$/.test(a)) return `${prog} after a pipe reads the pipe only (no file names)`;
  return null;
}

function checkSegment({ text, piped }, quoted) {
  const w = words(text, quoted);
  const prog = String(w[0] ?? '');
  if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(prog)) return 'no environment prefixes';
  if (piped) return checkPiped(prog, w.slice(1));
  if (prog === 'node') return w[1] === 'tower.mjs' ? null : 'node runs only tower.mjs';
  if (prog === 'git') return checkGit(w);
  if (prog === 'gh') return checkGh(w);
  if (prog === 'npm' || prog === 'npx') return checkNpm(w);
  if (prog === 'rm') {
    const targets = w.slice(1).filter((a) => !a.startsWith('-'));
    return targets.length && targets.every(inWork) ? null : 'delete only inside work/';
  }
  if (SIMPLE.has(prog)) {
    const operands = w.slice(1).filter((a) => !a.startsWith('-'));
    if (prog === 'cd') {
      if (operands.length !== 1) return 'cd only into work/ (or back up)';
      const t = slashes(operands[0]);
      return inWork(t) || /^\.\.(\/\.\.)?\/?$/.test(t) ? null : 'cd only into work/ (or back up)';
    }
    if (prog === 'ls') return operands.every(inWork) ? null : 'ls only inside work/';
    if (prog === 'mkdir') return operands.length && operands.every(inWork) ? null : 'mkdir only inside work/';
    if (prog === 'date') return w.slice(1).every((a) => a.startsWith('+') || a === '-u') ? null : 'date only prints the time';
    if (prog === 'pwd') return w.length === 1 ? null : 'pwd takes nothing';
  }
  if (BLOCKED_PROGRAMS.has(prog.toLowerCase().replace(/\.exe$/, ''))) {
    return `${prog} is blocked (no web, deploy, database, shell or file-printing tools)`;
  }
  return `${prog || 'that'} is not part of the desk`;
}

// ── paths for the file tools ─────────────────────────────────────────────────

/** Normalise a path for comparison: forward slashes, no . or .., lower case. */
export function normPath(p, base) {
  let s = slashes(p ?? '');
  if (!/^([A-Za-z]:\/|\/)/.test(s)) s = `${slashes(base).replace(/\/+$/, '')}/${s}`;
  const out = [];
  for (const part of s.split('/')) {
    if (part === '' && out.length) continue;
    if (part === '.') continue;
    if (part === '..') { if (out.length > 1) out.pop(); continue; }
    out.push(part);
  }
  return out.join('/').toLowerCase();
}

function checkFileTool(tool, ti, { deskDir, cwd }) {
  // The path-like fields only: file contents may well name process.env or a token check.
  const strings = ['file_path', 'path', 'pattern', 'glob'].map((k) => ti[k]).filter((v) => typeof v === 'string');
  if (strings.some((v) => SECRET.test(v))) return 'secret files are off limits';
  const work = `${normPath('work', deskDir)}/`;
  const desk = normPath('.', deskDir);

  const raw = tool === 'Read' || WRITE_TOOLS.has(tool) ? ti.file_path : ti.path;
  if (WRITE_TOOLS.has(tool) || tool === 'Read') {
    if (typeof raw !== 'string' || !raw) return `${tool} needs a file path inside work\\`;
  }
  // Grep, Glob and LS default to the folder Claude runs in, the desk folder: name work\ instead.
  const target = normPath(typeof raw === 'string' && raw ? raw : cwd, cwd);
  const inside = `${target}/`.startsWith(work);
  const deskFile = tool === 'Read' && DESK_READABLE.some((f) => target === `${desk}/${f}`);
  if (!inside && !deskFile) {
    return WRITE_TOOLS.has(tool) ? 'write only inside work\\ (the clone)' : `${tool} only inside work\\ (give a path under work\\)`;
  }
  if (NEVER_DIR.test(target)) return 'never inside .git, .claude, .husky or .githooks';

  // A search pattern must not climb out of the folder it searches.
  for (const key of ['pattern', 'glob']) {
    if (tool === 'Grep' && key === 'pattern') continue; // Grep's pattern is text, not a path
    const v = ti[key];
    if (typeof v === 'string' && (isAbs(v) || hasDotDot(v))) return `the ${key} must stay inside work\\ (no absolute path, no ..)`;
    if (typeof v === 'string' && NEVER_DIR.test(slashes(v))) return 'never inside .git, .claude, .husky or .githooks';
  }

  if (WRITE_TOOLS.has(tool) && SETUP.test(target)) {
    return 'never change package files, lockfiles, build or test config, or CI files';
  }
  return null;
}

/**
 * Why this tool call is blocked, or null when it is allowed.
 * input = the hook's JSON ({ tool_name, tool_input, cwd }).
 */
export function verdict(input, { deskDir, stopExists = false }) {
  const tool = String(input?.tool_name ?? '');
  const ti = input?.tool_input && typeof input.tool_input === 'object' ? input.tool_input : {};
  const cwd = input?.cwd || deskDir;

  if (['WebFetch', 'WebSearch'].includes(tool)) return 'the desk has no web access';
  if (PLAIN_TOOLS.has(tool)) return null;
  if (tool === 'Skill') return ti.skill === 'loop' ? null : `the desk runs no skill but loop (got ${ti.skill ?? 'none'})`;
  if (READ_TOOLS.has(tool) || WRITE_TOOLS.has(tool)) return checkFileTool(tool, ti, { deskDir, cwd });

  if (tool === 'Bash') {
    const cmd = String(ti.command ?? '');
    if (SECRET.test(cmd)) return 'secret files are off limits';
    if (/\$\(|`|<\(|>\(|\$\{/.test(cmd)) return 'no $( ), ${ }, backticks or <( ) in commands';
    const { masked, quoted } = maskQuotes(cmd);
    // Variables expand inside double quotes, so a $ anywhere outside single quotes is refused.
    if (/\$/.test(cmd.replace(/'[^']*'/g, "''"))) return 'no shell variables in commands';
    const bare = masked.replace(/\s2>&1\b/g, '');
    if (/[<>]/.test(bare)) return 'no redirection; write long text to a file under work/ with the Write tool';
    if (/&(?!&)/.test(bare.replace(/&&/g, ''))) return 'no background commands';
    if (stopExists && /\bnode\s+tower\.mjs\s+next\b/i.test(bare)) return 'the STOP file is present: the desk is switched off';
    for (const seg of segments(bare)) {
      const why = checkSegment(seg, quoted);
      if (why) return why;
    }
    return null;
  }

  // Deny by default: Agent, NotebookEdit, MCP tools, anything new.
  return `${tool || 'that tool'} is not a tool this desk uses`;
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
