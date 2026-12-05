# Brevity

Brevity installs one Copilot CLI skill in the current workspace. The skill
tells the agent to invoke RTK directly for terminal commands using the RTK
executable managed by the extension, so RTK does not need to be on the user's
`PATH`. Brevity does not rewrite text entered in chat.

## Install

1. Install and enable Brevity in VS Code.
2. Open the repository where Brevity should be available.
3. Run **Activate Brevity** from the Command Palette.
4. Restart Copilot CLI to load the skill.

Copilot selects skills from their descriptions, so the command-routing skill
encourages RTK use for terminal tasks but cannot guarantee the agent will
select it. When selected, the skill invokes RTK directly and uses its result.
RTK determines which commands it supports; if RTK itself cannot run a command,
the skill instructs the agent to run the original command normally.

Run **Remove Brevity from This Workspace** from the Command Palette to remove
the skill from the current repository. Each repository is activated and
removed independently.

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
