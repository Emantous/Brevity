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

## Repository-map parsing

The repository-map parser uses the MIT-licensed `@vscode/tree-sitter-wasm`
0.3.1 distribution; its bundled JavaScript, TypeScript, and Python grammars are
MIT-licensed. Its prebuilt WebAssembly runtime and grammars avoid
platform-specific native binaries and repository-code execution. The currently
enabled grammars extract symbols and identifier references from JavaScript,
TypeScript/TSX, and Python. Files accepted by workspace discovery but without
an enabled grammar are retained as path-only outlines; syntax errors are
reported with their source location and do not produce symbols or references.

When an extension-storage directory is supplied to the parser, its compact
per-file index is cached locally in VS Code extension storage, outside the
workspace. Cache identity is the normalized absolute workspace-folder path;
moving a folder therefore starts with a fresh cache instead of reusing records
from its old location. The old identity is cleaned when VS Code reports the
folder removed or Brevity is removed from that workspace; a move that is not
reported as a workspace-folder removal may leave an unreachable old cache
until that cleanup occurs. Each discovered file is fingerprinted with SHA-256
over its exact bytes (not size or modification time), so same-size edits and
edits with preserved timestamps are detected. Cache entries contain parse
results, not source files; the map's file set is reconciled on every scan and
consumers must rebuild relationships from the resulting current entries.

Cache writes use a same-directory temporary file and atomic rename. Malformed,
incompatible, or schema-version-mismatched data is discarded and rebuilt
without writing to workspace files. Removing Brevity from a workspace deletes
only that workspace folder's cache; removing a folder from the VS Code
workspace does the same. Cache compatibility includes a fingerprint of the
parser source and the `@vscode/tree-sitter-wasm` package version, so parser or
grammar upgrades invalidate prior parse results even when file bytes have not
changed. The cache schema is versioned independently and must be bumped when
the stored index format changes.

The index stores relative paths, source line ranges, and short source snippets
(signatures up to 200 characters and reference contexts up to 160 characters),
not complete source files. These snippets remain in local VS Code extension
storage and are not written into the workspace. Grammar updates are made by
reviewing and pinning a parser-distribution release, its bundled grammar
licenses, and the resulting VS Code package size.
