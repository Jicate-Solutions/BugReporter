@echo off
REM Box 2 bug fixer desk - starts the long-running Claude Code desk in this folder.
REM The Director runs this himself, in a console on Box 2 (Chrome Remote Desktop).
REM It uses the box's own Claude Max sign-in and the gh sign-in made with
REM "gh auth login". No key or token is typed here.
REM
REM --setting-sources project,local : this folder's rules and guard only, not the
REM                                   box's own user settings (Box 2's saved default is
REM                                   bypassPermissions, which this desk must not use)
REM --permission-mode dontAsk        : anything outside .claude\settings.json is refused
REM                                   instead of waiting for a click
REM --strict-mcp-config              : no MCP servers
REM
REM To stop: put a file named STOP in this folder (the next round hands out nothing),
REM or close this window. The Tower switch (bug_fixer_apps.enabled) also stops it.
cd /d "%~dp0"
claude --model opus --setting-sources project,local --permission-mode dontAsk --strict-mcp-config "/loop Do one bug fixer round: follow ROUND.md exactly."
