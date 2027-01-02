# Brevity

Brevity adds workspace-aware command routing and repository navigation hints to
GitHub Copilot CLI. Activate it from VS Code to install a command-routing skill
and task-aware repository-map hook in the current repository. The extension
manages the command tool used by the skill, so you don't need to install that
tool or add it to your `PATH`.

RTK is the first command tool supported by Brevity.

## Features

- **Workspace-scoped setup:** activate or remove Brevity independently in each
  repository.
- **Managed command tool:** Brevity downloads and verifies the tool it uses,
  then stores it in VS Code's extension storage.
- **Task-aware repository map:** A compact local index helps Copilot find
  relevant files and definitions for a coding request.
- **Safe fallback:** commands the tool cannot handle continue through
  Copilot's normal terminal workflow.
- **No chat rewriting:** Brevity works with terminal commands, not text typed
  into chat.

## Getting started

1. Install and enable Brevity in VS Code.
2. Open the repository where Brevity should be available.
3. Run **Activate Brevity** from the Command Palette.
4. Restart Copilot CLI to load the skill and repository-map hook.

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
Discovery honors `.gitignore`, skips symlinks and files outside the selected
workspace, and excludes common generated or dependency directories, credential
files, and individual files larger than 1 MiB. The map is a navigation aid,
not a source of truth; Copilot should open and verify cited source files.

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
storage and are not written into the workspace. Selected paths and snippets
are included in the ordinary Copilot CLI prompt; Brevity does not send source
code to a separate service. Grammar updates are made by reviewing and pinning
a parser-distribution release, its bundled grammar licenses, and the resulting
VS Code package size.

## Task-aware map delivery decision (#41)

Decision for #41; implemented in #40. Activation manages a workspace
`.github/hooks/brevity-task-map.json` using Copilot CLI's native
`userPromptTransformed` event and the local Node runner at
`src/core/repoMap/promptHook.js`. It merges into a valid existing hooks file
without changing unrelated entries; unsupported or unsafe configurations are
left untouched. Removal deletes only Brevity's marked entry and removes the
file only when nothing else remains. This adds no VS Code command, setting, or
status UI. Existing RTK skill and hook behavior remain unchanged.

The runner reads one event JSON object from stdin.
`prompt`, `transformedPrompt`, and `cwd` are strings; `sessionId` is a string
and `timestamp` is an epoch-millisecond integer.

```json
{"prompt":"...","transformedPrompt":"...","cwd":"...","sessionId":"...","timestamp":123}
```

It uses `prompt` for relevance and `COPILOT_PROJECT_DIR` as
the repository root (or the working directory when outside a repository), as
reported by local `copilot help environment`; it must not assume event `cwd`
is the root. Discovery must remain bounded to `COPILOT_PROJECT_DIR`. It
preserves `transformedPrompt` as the model-facing base and ignores
`sessionId` and `timestamp`. For a relevant task, it builds a bounded map using
the local index/cache/ranking/rendering pipeline. Ranking is implemented in
`src/core/repoMap/ranking.js`; `src/core/repoMap/rendering.js` emits a compact
JSON map capped at 8 KiB by exact UTF-8 size. It omits low-ranked entries,
keeps unsupported files as path outlines, and marks inferred file links
explicitly. Oversized signatures are omitted whole rather than cut off. The
runner then appends navigation evidence to `transformedPrompt` in one
compact JSON response: `{"modifiedTransformedPrompt":"..."}`. The map contains
relative paths and source line locations, and tells Copilot to open and verify
each cited source. This replaces model-facing content, not the prompt shown in
the timeline. The runner makes no external API calls; Copilot CLI chooses its
ordinary model transport.

For an irrelevant prompt, no map, or handled runner error it writes `{}` and
exits successfully, leaving the transformed prompt unchanged so the normal
turn continues. Diagnostics go to stderr; stdout contains only response JSON.

This is preferable to a workspace skill, which is task-selected and cannot
guarantee delivery; an MCP/local tool, which the model must choose; or static
instructions, which are not request-aware. Avoid `userPromptSubmitted`: current
official documentation lists `modifiedPrompt` for that event only for SDK
programmatic hooks; command/HTTP hook output is dropped. Local Copilot CLI
1.0.129 bundled docs conflict on this point. This decision follows the current
official contract and uses `userPromptTransformed`, whose command-hook output
supports `modifiedTransformedPrompt`. Use the Copilot-native camelCase event,
not Claude Code aliases with different snake_case fields.

References: [userPromptSubmitted
contract](https://docs.github.com/en/copilot/reference/hooks-reference#userpromptsubmitted--userpromptsubmit)
and [userPromptTransformed
contract](https://docs.github.com/en/copilot/reference/hooks-reference#userprompttransformed).
Documentation and local CLI-help contracts have been checked. A separate
temporary command-hook probe in an isolated trusted repository, with
`COPILOT_OFFLINE=true` and a localhost OpenAI-compatible mock, confirmed that
a marker returned in `modifiedTransformedPrompt` reached the model request
(CLI exit 0; no external requests). Unit tests cover the Brevity runner,
managed hook lifecycle, and fail-open response contract.

## Repository-map pilot

Run `node scripts/repo-map-pilot.js` from the repository root for a repeatable
offline check. It measures first-run and cached indexing time, map size in
bytes, map assembly time, and whether expected files and symbols appear for
exact-symbol, unfamiliar-file, and cross-file tasks. It makes no model
requests and reports no provider usage. A map's byte size is not a token-usage
or task-quality measurement.

For a complete-task comparison, run each task from the pilot output once with
Brevity removed and once with it activated, using fresh Copilot sessions and
the same model. Record task correctness, provider-reported input usage when
available, elapsed time, and source files read; include cold and cached
indexing time from the offline report. The initial three-task live comparison
passed its focused tests but showed mixed per-task input usage, so it does not
support a general savings claim. Do not infer savings from map size alone.
