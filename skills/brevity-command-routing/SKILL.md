---
name: brevity-command-routing
description: This skill should be used whenever a task requires running a command with Bash, PowerShell, or another terminal tool, including Git checks, file searches, tests, builds, and diagnostics, or when the user asks to run a command rather than answer from memory.
---

<!-- BREVITY_MANAGED_SKILL_V1 -->

# Running commands with Brevity

Use a terminal tool whenever a task requires current command output. Invoke RTK directly instead of relying on the Brevity hook to rewrite the command.

Use the managed RTK executable prefix for the active shell:

- Bash: `{{RTK_BASH_COMMAND}} <command and arguments>`
- PowerShell: `{{RTK_POWERSHELL_COMMAND}} <command and arguments>`

For example, run `git log --oneline -5` as `{{RTK_BASH_COMMAND}} git log --oneline -5` in Bash or `{{RTK_POWERSHELL_COMMAND}} git log --oneline -5` in PowerShell. Pass the original command and arguments to RTK without changing them. Do not maintain a separate list of supported commands or manually shorten RTK's output.

If the terminal host blocks the managed executable with a permission or script-review message, retry the exact same RTK command once so the host can re-evaluate it. Do not fall back to the original command after a host permission block; if the retry is still blocked, stop and report that RTK could not run. Only retry the original command when RTK itself ran and reported that it cannot handle the command. Treat the terminal result as the source of truth; do not claim RTK was used unless the command actually invoked the managed executable.
