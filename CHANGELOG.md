# Changelog

All notable changes to the Git Commit Message Generator extension will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Changed

- Replace the `.vscodeignore` blocklist with a strict allowlist so dot-directories and stray files cannot enter the VSIX.
- Restrict `tsconfig.json` compilation to `src/**/*.ts`.
- Default `.vscode-test.js` to the `package.json#engines.vscode` floor (`1.90.0`).
- Upgrade `scripts/verify-vsix.mjs` to enforce an exact archive allowlist, structural manifest parity, 128×128 PNG header checks, and text-doc control-character scans.
- Retain up to the latest 10 semver-named VSIX artifacts in `scripts/package-vsix.mjs` and verify non-empty output after packaging.
- Consolidate numeric and default configuration constants in `src/types.ts` and reuse a single-pass `formatMessage` helper in `src/i18n/index.ts`.
- Extract `resolveScopedDiff` in `src/commands.ts` and enable `matchOnDescription` on the multi-root repository picker.
- Scale oversized diffs down proportionally in `LLMManager.compressContext` so large diffs converge within a few token-count passes.
- Remove five unused `en.ts`/`es.ts` message keys and add an automated test guarding against unused catalog keys.

### Fixed

- Pass resource-scoped URIs through configuration commands (`selectModel`, `refreshModels`, `selectStyle`, `toggleGitmojis`, `enableGitmojis`, `disableGitmojis`, `reportIssue`) and avoid `WorkspaceFolder` updates for URIs outside workspace folders.
- Match scoped `modelFamily` changes in `onDidChangeConfiguration` so folder-scoped model picks do not clear the saved `modelId`.
- Ignore mismatched global `modelId` entries when a workspace or folder overrides `gitCommitGenerator.modelFamily`.
- Invalidate `GitManager.cachedGitPath` when `git.path` changes or on deactivation, and open unopened repositories via `git.openRepository` in `setCommitMessage`.
- Resolve the nearest existing ancestor in `tryRealpath` for deleted or unsaved paths inside symlinked repository roots, and ignore non-`file:` URIs in `resolveRepository`.
- Prevent `parseCommitMessage` from truncating bodies containing mid-line triple backticks, support 4-backtick outer fences, and stop `cleanSubject` from stripping separate quoted phrases.
- Check cancellation immediately after `model.countTokens` in `compressContext` so cancelled runs do not emit `diffTooLarge`.
- Use `reportIssueTitle` as the modal title with `reportIssuePreview` in `detail`, map retryable non-rate-limit LM errors to `maxRetriesExceeded`, and align Atom Gitmoji guidance with shortcodes.
- Serialize `.github/workflows/publish.yml` with `concurrency` and gate Marketplace publishing on `push` tags or `workflow_dispatch` with `publish: true`.
- Deduplicate `NotificationManager.showError` by `Error` object identity across differing messages.

### Security

- Batch tracked diff `includePathspecs` when pathspec budgets overflow so excluded files are never diffed by Git.
- Skip untracked symlinks during `git diff --no-index`, isolate transient per-file untracked diff errors, and add `diff.relative=false`, `--submodule=short`, and `--no-show-signature` to Git invocations.
- Normalize consecutive slashes, parse `/dev/null` and `Binary files` headers, and fail closed on unparseable diff sections in `src/glob.ts`.
- Redact single-token HTTPS credentials and `glpat-`/`xox*` tokens in `LogManager.sanitizeMessage`.

## [1.4.0] - 2026-12-07

### Added

- Add `Git Commit: Report Issue / Request Feature` in the Command Palette and SCM overflow menu with a minimal non-sensitive metadata preview before opening GitHub Issues.
- Add explicit `Enable Gitmojis` and `Disable Gitmojis` actions to the SCM overflow menu reflecting the current `gitCommitGenerator.useGitmojis` setting while keeping `Toggle Gitmojis` in the Command Palette.
- Add `bun run verify:vsix` and replace POSIX `unzip` calls with a cross-platform pure-Node ZIP verifier.
- Add `resource` scope to all `gitCommitGenerator.*` settings so multi-root workspaces can configure per-folder overrides.

### Changed

- Derive extension UI language from `vscode.env.language` independently of `gitCommitGenerator.language` (commit message language).
- Remove `gitOpenRepositoryCount > 0` command gating so global configuration commands remain enabled without an open Git repository and generation commands can use the `git rev-parse` fallback.
- Output versioned VSIX packages (`artifacts/vsix/vscode-llm-api-git-commit-generator-<version>.vsix`) using the pinned local `vsce` binary and cross-platform `clean` and VS Code build tasks.
- Gate `.github/workflows/publish.yml` behind the VS Code `1.90.0` and `stable` test matrix, default manual `workflow_dispatch` runs to dry-run (`publish: false`), and publish via the pinned local `vsce` binary.
- Harmonize commit style names (`Rails`, `Karma`, `Semantic`, `Plain`) and provider-neutral Language Model wording across UI, prompts, and documentation.

### Fixed

- Register commands immediately during activation without blocking on legacy migrations or Git availability checks, and reset cached models and logger state on disposal/deactivation.
- Route all user notifications through `NotificationManager` with deduplication and safe rejection cleanup, open `git.path` when Git is unavailable, close progress notifications before model pickers, avoid double-fetching models on refresh, and offer a clipboard fallback when the SCM input box cannot be updated.
- Run Git diff and history commands inside cancellable progress with `AbortSignal` propagation, run repository selection before acquiring the single-flight lock, and stop `auto` scope from silently switching to unstaged changes when all staged files match `excludeFiles`.
- Prevent headerless or empty diff slices during prompt compression, cap streamed responses, handle retryable errors/rate limits and `NotFound` cache invalidation cleanly, honor `useGitmojis` and `includeBody` across all 15 commit styles, and normalize CRLF, fenced blocks, and paired outer quotes when parsing commit messages.
- Resolve the Git executable path from the `vscode.git` API, fix Windows/symlink repository matching, distinguish unborn repositories from fatal Git errors, and fix diff stat counting for hunk lines beginning with `+++` or `---`.
- Remove the invalid `toggled` property from `contributes.menus['scm/title']`.
- Check actual PR and commit diffs in CI's `git diff --check` step, add least-privilege `contents: read` workflow permissions, and enable `mocha.failZero: true` in `.vscode-test.js`.

### Security

- Prevent `excludeFiles` bypasses from Git path quoting (`core.quotepath`), ANSI color output, custom diff prefixes, and external diff drivers, and pre-filter excluded paths via Git pathspecs with size/file caps for untracked and unborn repository diffs.
- Replace regex-based glob matching in `src/glob.ts` with a deterministic iterative DP matcher to eliminate ReDoS risk.
- Wrap untrusted repository diffs and commit history in per-request random nonce delimiters to strengthen prompt-injection isolation.
- Validate settings and translation lookups at runtime using `Object.hasOwn`, and sanitize/allowlist error codes and messages written to the Output Channel.

## [1.3.1] - 2026-08-11

### Changed

- Remove dead code: unused diff-stat parser, unreachable SCM repository fallbacks, and a warning-only diff-size check superseded by token-based prompt compression.
- Deduplicate the no-language-models warning, retryable-error matching, and the extension settings query constant.
- Restore automated Visual Studio Marketplace publishing from the release workflow on `v*` version tags.

## [1.3.0] - 2026-07-30

### Changed

- Include untracked files in all-changes generation and support repositories without an initial commit.
- Ask users to select a repository when a multi-root workspace has no unambiguous active repository.
- Reduce oversized diffs at file, hunk, and line boundaries before model token counting.
- Include the configured number of recent commits instead of silently limiting prompt context to five.
- Treat repository content as untrusted prompt data and validate generated subjects before writing to SCM.
- Keep only generation inline in the SCM title and move configuration actions to its overflow menu.
- Remove the redundant status bar item and success notifications for model, style, and Gitmoji changes.

## [1.2.1] - 2026-07-30

### Added

- Add a localized `Show Logs` command and Output Channel for runtime diagnostics.
- Add English and Spanish localization for manifest commands, settings, and capability descriptions.
- Add CI checks for VS Code 1.90.0 and the current stable release.
- Add packaged-VSIX integrity checks for size, manifest content, and excluded development files.

### Changed

- Use Bun and `bun.lock` as the project package-manager source of truth.
- Disable the extension in untrusted and virtual workspaces.
- Clear the language model cache when available models change.
- Make retry delays cancellable and include a reason in language model access requests.
- Package release artifacts under `artifacts/vsix/`.
- Build release artifacts only from version tags and require manual Marketplace upload of the verified VSIX.

### Removed

- Remove the proposed SCM input-box contribution and proposed-API packaging workaround.
- Remove first-run and generated-message success notifications.

### Fixed

- Await legacy configuration migrations during activation.
- Update VS Code test tooling for current macOS application bundles.

## [1.2.0] - 2026-07-26

### Added

- Support commit messages in French, German, Italian, Portuguese, and Japanese.
- Detect supported VS Code locale languages when `gitCommitGenerator.language` is `auto`.

### Changed

- Simplify model-picker rows and style-picker category labels.
- Use clearer progress, error, and status messages in English and Spanish.
- Update the README with current commands, settings, and language support.

## [1.1.0] - 2026-07-20

### Added
- Generate button in the SCM commit input box (progressive enhancement; toolbar buttons remain the fallback)
- `Generate Commit Message (Staged Changes)` and `Generate Commit Message (All Changes)` commands; the main generate command auto-detects scope
- Token-aware prompt compression that fits large diffs into the model context window, with a clear error when it cannot
- `excludeFiles` setting to filter paths (lockfiles, `.env`) out of the diff with glob patterns
- Single-flight generation lock with a localized "already in progress" message
- Source Control spinner alongside the cancellable progress notification, with live streaming character count
- Marketplace icon
- Publish-safe packaging that strips proposed-API declarations from the manifest

### Fixed
- Large staged diffs (≥1MB) no longer fail silently or report "no staged changes"
- Generated messages always target the repository that was diffed in multi-root workspaces
- Cancellation no longer shows an error toast; only retryable LM errors are retried
- `modelFamily` setting no longer writes schema-violating values
- Internal state (`hasShownWelcome`, `modelId`) moved out of user settings into extension storage
- `recentCommitsCount` is clamped before use in shell commands

## [1.0.2] - 2026-07-20

### Fixed
- Hardened diff handling, error classification, and command activation

## [1.0.1] - 2026-03-28

### Changed
- Tighten production packaging and versioned VSIX output for marketplace publishing
- Improve cancellation flow, Git repo targeting, and localized extension messaging

### Added
- Extension-host smoke tests for command registration and translation loading

### Removed
- Outdated production checklist document and unused model selector module

## [1.0.0] - 2026-03-28

### Added
- Initial release with 15 commit styles
- Multi-language support (English and Spanish)
- Model caching with intelligent fallback
- Retry logic with exponential backoff for LLM requests
- Welcome message for first-time users
- Cancellation support during generation
- Detailed progress reporting
- Git availability checking
- Status bar showing current style and gitmoji status
- 4 grouped SCM buttons for easy access
- Localized model selection, activation, and status bar messaging
- Working VS Code extension-host smoke tests
- Improved multi-repository targeting for SCM commit input

### Features
- **15 Commit Styles**: Conventional Commits, Angular, Atom, ESLint, jQuery, Ember.js, Linux Kernel, Symfony, Rails, GraphQL, Docker, Karma, Semantic Versioning, Plain, Bitbucket
- **Gitmoji Toggle**: Independent control of emoji prefixes
- **Smart Body Generation**: Auto-generates detailed descriptions based on configurable file thresholds
- **Context Awareness**: Uses recent commit history for consistency
- **Language Model Selection**: Pick from available VS Code LLM models
- **Model Caching**: 5-minute cache to optimize performance
- **Error Handling**: Graceful handling with retry logic

### Security
- No API keys required (uses VS Code's built-in LLM API)
- Respects user permissions and LLM consent
- Secure model selection and caching

## [0.9.0] - 2026-03-28 (Beta)

### Added
- Beta release for testing
- Core generation functionality
- Basic configuration options
- Status bar integration
