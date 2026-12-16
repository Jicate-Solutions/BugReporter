# Installing the Box 2 bug fixer desk

Every step is the Director's, on his word. The desk stays switched off (`bug_fixer_apps.enabled = false`)
until step 9. There is **no `gh auth login`** for this desk: its GitHub access is one fine-grained
token for one repo, which only `github.mjs` reads.

## Why a fine-grained token, not a GitHub sign-in

The desk runs the repo's own `npm ci`, typecheck, lint and tests, so code from the repo, including
code the desk wrote, runs on Box 2 as the same Windows user. Anything that user can read, that code
can read. A browser sign-in (`gh auth login`) would leave a token there with access to every repo the
account can reach. A fine-grained token limited to `Jicate-Solutions/jkkn-pms-frontend`, with
Contents and Pull requests only, can at worst push a branch or open a PR on that one repo. Its
`master` is protected on GitHub (a pull request is required), so it cannot change `master`.

## 1. Tower

Apply `supabase/migrations/20261129_box_bug_fixer.sql` (add-only). Update the box agent on Box 2
to the version with the `bug-fixer-github-token` Box keys target, so it can deliver step 4.

## 2. Box 2 folder

Copy `windows/bug-fixer-desk/*`, including `.claude\settings.json`, to `C:\jicate-ai\bug-fixer-desk\`.
Copy `windows/jicate-ai-engine/new-runner-token.ps1` into the same folder.

## 3. Desk runner token, made on the box

In that folder, run
`powershell -NoProfile -ExecutionPolicy Bypass -File .\new-runner-token.ps1 -Runner bugfix-box2`.
It writes `bugfix-box2.env` and prints only a hash. Send the hash line to the Box desk, which adds it
to `ai_runner_tokens` (an add-only insert).

## 4. The GitHub token (on github.com, signed in as an account that can push to the repo)

1. Click your profile picture (top right), then **Settings**.
2. In the left sidebar, at the bottom, click **Developer settings**.
3. Click **Personal access tokens**, then **Fine-grained tokens**, then **Generate new token**.
4. **Token name:** `Box 2 bug fixer - jkkn-pms-frontend`. **Expiration:** 90 days.
5. **Resource owner:** `Jicate-Solutions`.
6. **Repository access:** **Only select repositories**, then pick `Jicate-Solutions/jkkn-pms-frontend` alone.
7. **Permissions**, then **Repository permissions**:
   - **Contents:** Read and write.
   - **Pull requests:** Read and write.
   - **Metadata:** Read-only. GitHub adds it by itself.
   - Leave everything else at **No access**, Workflows included.
8. Click **Generate token**, then copy it. It starts with `github_pat_`; `github.mjs` refuses any other kind.
9. If the organisation asks for approval, an owner approves it: **Jicate-Solutions**, then **Settings**,
   then **Personal access tokens**, then **Pending requests**.
10. In the Control Tower, open **AI**, then **Box keys**, then **Bug fixer desk GitHub token**
    (`bug-fixer-github-token`, Box 2). Paste the token and save. The box agent writes it into
    `C:\jicate-ai\bug-fixer-desk\bugfix-box2.env` as `BUGFIX_GITHUB_TOKEN` and reports "delivered".
    The token is never typed on the box and never shown again.

Before 90 days are up, make a new token the same way and save it on the same Box keys row.

## 5. Clear any older GitHub sign-in on Box 2

If `gh auth login` or `gh auth setup-git` was ever run on Box 2 for this desk, undo it in a normal
console. That broad sign-in would otherwise stay readable by repo code.
- `gh auth logout --hostname github.com`
- `git config --global --unset-all credential.https://github.com.helper` (this one only if
  `gh auth setup-git` was run)
- In Windows **Credential Manager**, then **Windows Credentials**, remove any `git:https://github.com` entry.

`github.mjs` ignores all of these anyway: it gives git only its own credential helper, and gh an
empty config folder of its own.

## 6. Commit name, once

`git config --global user.name "JICATE Box 2 bug fixer"` and
`git config --global user.email "<an address he picks>"`.

## 7. Claude sign-in

`start-desk.cmd` uses the box's own Claude sign-in. If Claude says "not logged in", type `/login`
in the desk window and sign in in the browser.

## 8. Start, then test before switching on

Double-click `C:\jicate-ai\bug-fixer-desk\start-desk.cmd`. Then, in the desk window:
- Ask it to run `curl --version`. Expect "Blocked by the desk guard", which proves the hook fires.
- Ask it to run `node tower.mjs next`. Expect `switched_off`, which proves the runner token and route.
- Ask it to run `node github.mjs fetch` after `node github.mjs clone`. Expect both to work, which proves
  the token, and that no sign-in prompt appears.
- Watch one `/loop` reschedule. It uses `ScheduleWakeup`, which the guard lets re-run only the
  desk's own round prompt.

## 9. Switch on

Set `bug_fixer_apps.enabled = true` for `jkkn-pms`. Watch the first round on AI > Box 2 bug fixer.

## Switch off, any of these

- Set `enabled = false`. The next step of a running round is refused, and the round is closed.
- Put a file named `STOP` in the desk folder.
- Close the desk window.
- Revoke the `bugfix-box2` runner token, or delete the GitHub token on github.com.
