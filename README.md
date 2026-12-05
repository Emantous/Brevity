# Brevity

Brevity adds workspace-aware command routing to GitHub Copilot CLI. Activate it
from VS Code to install a command-routing skill in the current repository. The
extension manages the command tool used by the skill, so you don't need to
install that tool or add it to your `PATH`.

RTK is the first command tool supported by Brevity.

## Features

- **Workspace-scoped setup:** activate or remove Brevity independently in each
  repository.
- **Managed command tool:** Brevity downloads and verifies the tool it uses,
  then stores it in VS Code's extension storage.
- **Safe fallback:** commands the tool cannot handle continue through
  Copilot's normal terminal workflow.
- **No chat rewriting:** Brevity works with terminal commands, not text typed
  into chat.

## Getting started

1. Install and enable Brevity in VS Code.
2. Open the repository where Brevity should be available.
3. Run **Activate Brevity** from the Command Palette.
4. Restart Copilot CLI to load the skill.

Copilot decides when to use a skill, so Brevity guides command routing but
cannot guarantee every command will use the managed tool.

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

The managed command tool is downloaded from its release and checked against a
pinned SHA-256 checksum before use. Runtime files are stored in VS Code's
extension storage.
