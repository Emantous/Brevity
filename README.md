# Brevity

Brevity uses RTK to shorten terminal output returned to GitHub Copilot. Before
a terminal command runs, Brevity passes the Copilot hook data to RTK. RTK
rewrites commands it supports and leaves the rest unchanged. Brevity does not
rewrite text entered in chat.

## Install

1. Install and enable Brevity in VS Code.
2. On first start, choose where to install its Copilot CLI hook:
   - **This Workspace** adds the hook and command-routing skill under
     `.github/` in the open repository. Brevity also installs them in
     workspaces you open later.
   - **All Copilot CLI Repositories** installs one personal hook, without
     adding hook or skill files to repositories.
   - **Not Now** skips setup. Run **Activate Brevity** later to choose.

The personal hook and skill are stored under Copilot CLI's user directory
(`~/.copilot/`, or `$COPILOT_HOME/` when that variable is set in VS Code's
environment).
Restart Copilot CLI after installing or switching hook scopes.

The command-routing skill tells Copilot to invoke Brevity's managed RTK
executable directly, rather than relying on the hook to rewrite the command.
The executable's path is filled in when the skill is installed, so RTK does
not need to be on the user's `PATH`. Copilot chooses skills from their
descriptions, so the skill encourages use for command tasks but does not
guarantee model selection. The hook remains available for terminal calls that
do not use the skill.

The personal hook applies to Copilot CLI only. VS Code Copilot Chat uses the
workspace hook, so Chat will not be shortened while using personal-only scope.

Personal hooks may be restricted by your organization. If Copilot CLI does not
load the hook, ask your administrator whether personal hooks are allowed.

For hook troubleshooting on Linux or macOS, start Copilot CLI with
`BREVITY_DEBUG_HOOK=1 copilot`, then run `git log`. The diagnostic reports the
tool name, whether Brevity found a command, and whether RTK proposed a rewrite;
it does not log the command text. Close that CLI session afterward.

To change scope later, run **Install Brevity Personal Copilot CLI Hook** or
**Use Brevity Workspace Hooks Instead** from the Command Palette. Switching
removes only Brevity's hook from the previous location and preserves other
hooks.

Run **Disable Brevity Hooks and Command Skill** to remove Brevity's hooks and
skill from the active workspaces and personal Copilot configuration. This also
prevents automatic installation until you run **Activate Brevity** again.

RTK decides which commands it can translate; Brevity does not maintain a
separate command list. To see unshortened output for one command, use RTK's
`rtk bypass <command>` form. Run **Activate Brevity** to restore the hook for
the current installation scope if it was removed.

## Development

```bash
npm install
npm run lint
npm run test:unit
npm test
```

The RTK runtime is downloaded from its GitHub release and checked against a
pinned SHA-256 checksum before use. Runtime files are stored in VS Code's
extension storage. Brevity stores no command text or hook payloads.
