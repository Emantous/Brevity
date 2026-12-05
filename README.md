# Brevity

Brevity installs a Copilot CLI skill that tells the agent to invoke RTK directly
for terminal commands. The skill uses the RTK executable managed by the
extension, so RTK does not need to be on the user's `PATH`. Brevity does not
rewrite text entered in chat.

## Install

1. Install and enable Brevity in VS Code.
2. Choose where to install the command-routing skill:
   - **This Workspace** installs it under `.github/skills/` in the open
     repository. Brevity also installs it in workspaces opened later.
   - **All Copilot CLI Repositories** installs one personal skill under
     `~/.copilot/skills/`, or `$COPILOT_HOME/skills/` when that variable is set
     in VS Code's environment.
   - **Not Now** skips setup. Run **Activate Brevity** later to choose.
3. Restart Copilot CLI to load the skill.

Copilot selects skills from their descriptions, so the command-routing skill
encourages RTK use for terminal tasks but cannot guarantee the agent will
select it. When selected, the skill invokes RTK directly and uses its result.
RTK determines which commands it supports; if RTK itself cannot run a command,
the skill instructs the agent to run the original command normally.

To change installation scope, run **Install Brevity Personal Command Skill** or
**Use Brevity Workspace Command Skill** from the Command Palette. Run **Disable
Brevity Command Skill** to remove Brevity's skill from personal and open
workspace locations.

## Development

```bash
npm install
npm run lint
npm run test:unit
npm test
```

The RTK runtime is downloaded from its GitHub release and checked against a
pinned SHA-256 checksum before use. Runtime files are stored in VS Code's
extension storage.
