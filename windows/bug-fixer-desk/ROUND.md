# One bug fixer round

Do these steps in order. Keep chat output short: one line per bug, one summary line at the end.

## 1. Ask the Tower

Run `node tower.mjs next`. Then by `status`:

| status | do |
|---|---|
| `stopped` | Say "stopped (STOP file)". Next round in 60 minutes. |
| `switched_off` | Say "switched off in the Tower". Next round in 60 minutes. |
| `outside_hours` | Say so. Next round in 60 minutes. |
| `night_full` | Say "tonight's limit reached". Next round in 60 minutes. |
| `nothing_to_do` | Say "no new bugs left". Next round in 60 minutes. |
| `round_open` | Bugs from an earlier round are still open (the desk was restarted). For each listed id run `node tower.mjs error <id> 'desk restarted, attempt abandoned'`. Next round in 5 minutes. |
| `round` | Work the bugs below, in the order listed. |
| an error | Run `node tower.mjs error 'next failed: <short reason>'`. Next round in 30 minutes. |

The full round is in `work/round.json`; screenshots are in `work/shots/<BUG-ID>.png`.

## 2. For each bug

**a. Start.** `node tower.mjs start <attempt_id>`. Note the deadline it prints. Finish this bug before it.

**b. Clean clone on a new branch.**
- First time only: `gh repo clone Jicate-Solutions/jkkn-pms-frontend work/jkkn-pms-frontend`.
- Every bug: `git -C work/jkkn-pms-frontend fetch origin`, then
  `git -C work/jkkn-pms-frontend switch --discard-changes -C box-fix/<bug-id-lower>-<first 6 of attempt_id> origin/master`,
  then `git -C work/jkkn-pms-frontend clean -fd`.
- Run `npm ci` in the clone only when `package-lock.json` changed since the last install
  (compare `git -C work/jkkn-pms-frontend log -1 --format=%H -- package-lock.json` with `work/lock-installed.txt`;
  after a successful `npm ci`, write that hash to `work/lock-installed.txt`).

**c. Is it still real?** Read the screenshot (it often says more than the words), the description,
the page link and the console log. The app runs under `/app`, so
`https://jkknsmilecare.com/app/<path>` is `app/<path>/page.tsx` (ids in the path are `[id]` folders).
Read that code. Then check:
- `git -C work/jkkn-pms-frontend log --oneline --since=<bug created_at> -- <the files>`: was it changed since?
- `git -C work/jkkn-pms-frontend log --oneline -i --grep=<BUG-ID>` and
  `gh pr list --repo Jicate-Solutions/jkkn-pms-frontend --state all --search <BUG-ID>`: was it handled?

Decide, and when in doubt say **real**:
- `real`: the code still does what the bug describes.
- `already_fixed`: the code now does the right thing (name the commit or PR).
- `stale`: the page or feature no longer exists, or the report cannot be understood or acted on.
- `not_a_bug`: the app works as built; the person wants something new.

Report it: `node tower.mjs checked <attempt_id> <verdict> '<why, one plain line>'`.
If it is not `real`, go to the next bug.

**d. Fix it.** Prove the cause in the code first. Make the smallest change that fixes it. Obey the
app's own `CLAUDE.md` and this desk's hard rules. At most 15 files. If you cannot find a safe fix
before the deadline: `git -C work/jkkn-pms-frontend switch --discard-changes master`,
`node tower.mjs finished <attempt_id> cant_fix --note '<why>'`, next bug.

**e. Test.** In the clone: `npm run typecheck`, `npx eslint <the changed files>`, `npm run test:iqac`.
If typecheck fails, check whether it already fails on `master` the same way (`git stash`, run, `git stash pop`);
a failure that was already there does not count, but say so. If your change breaks a test and you
cannot fix it in time: discard the change,
`node tower.mjs finished <attempt_id> tests_failed --tests failed --tests-note '<what failed>' --note '<what you tried>'`, next bug.

**f. Commit, push, draft PR.**
- Write the commit message to `work/commit-msg.txt`: first line `fix(<area>): <what> (<BUG-ID>)`, a blank
  line, two or three plain sentences, then `Box-2-bug-fixer: <attempt_id>`.
- `git -C work/jkkn-pms-frontend add <the changed files>` (never `git add -A`), then
  `git -C work/jkkn-pms-frontend commit -F ../commit-msg.txt`.
- `git -C work/jkkn-pms-frontend push -u origin box-fix/<name>`.
- Write the PR body to `work/pr-body.md`: the bug id and page link; what was wrong; what you changed;
  the tests you ran and their results; "Draft from the Box 2 bug fixer. A person reviews and merges it."
- `gh pr create --repo Jicate-Solutions/jkkn-pms-frontend --base master --head box-fix/<name> --draft --title 'Fix <BUG-ID>: <short what>' --body-file work/pr-body.md`
- `node tower.mjs finished <attempt_id> pr_opened --pr <the PR link> --branch box-fix/<name> --tests passed --tests-note '<what ran>' --files <n> --note '<what was wrong, one plain line>'`

**g. Anything goes wrong** (a command fails twice, the clone breaks):
`node tower.mjs error <attempt_id> '<what happened>'`, then the next bug.

## 3. End of round

One line: how many bugs, how many draft PRs, how many stale or already fixed, any errors.
Next round in 20 minutes.
