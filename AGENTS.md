# Repository Guidelines

## Project Overview

VS Code extension (`m1n.vscode-llm-api-git-commit-generator`, v1.4.0) that generates Git commit messages from repository changes using VS Code's built-in Language Model API (`vscode.lm`, e.g. GitHub Copilot) — no external HTTP calls, no API keys. Supports 15 commit styles, optional Gitmoji prefixes, seven commit-message languages, EN/ES UI localization, and smart body generation.

## Architecture & Data Flow

Entry: `src/extension.ts` exports `activate`/`deactivate`. `activate()` initializes the Output Channel logger and LLM manager, registers commands (`registerCommands`, `registerConfigCommands`) immediately without blocking, subscribes to configuration/model-availability changes, and runs legacy setting cleanup and Git availability checks asynchronously. `deactivate()` clears the model cache and disposes the logger.

Main flow (`git-commit-generator.generate` in `src/commands.ts`, plus scoped variants `generateStaged`/`generateAll`):

1. `GitManager.findGitRepositories()` + `resolveRepositoryRoot()` — repo discovery via `vscode.git` extension API (`getAPI(1)`), fallback `git rev-parse --show-toplevel` per workspace folder; SCM/URI argument or active-editor containment chooses the deepest match, otherwise multi-root workspaces show a repository picker before acquiring the lock.
2. Single-flight lock (`tryAcquireGenerationLock`) — a second invocation while one runs shows a localized info message and returns.
3. Scope resolution & diff retrieval inside nested cancellable progress (`ProgressLocation.SourceControl` spinner + inner Notification progress wired to an `AbortController`) — `generate` is auto-scope (staged diff if non-empty, stops with `allStagedExcluded` if staged files exist but are all excluded, else all changes); `generateStaged`/`generateAll` force the scope.
4. `GitManager.getDiff(scope, excludePatterns, signal)` — shells out via `promisify(execFile)` using the resolved `vscode.git` path with `-c color.ui=false -c core.quotepath=false -c diff.noprefix=false -c diff.mnemonicPrefix=false -c diff.relative=false --no-color --src-prefix=a/ --dst-prefix=b/ --no-ext-diff --no-textconv --submodule=short`, pre-filtering excluded tracked files via pathspecs (batching `includePathspecs` if budgets overflow; `git diff --staged` vs `git diff HEAD --`, plus bounded-concurrency/capped regular-file-only `git diff --no-index` sections for untracked/unborn files; 8MB maxBuffer, 30s timeout). As defense in depth, sections whose path matches `gitCommitGenerator.excludeFiles` globs (or cannot be parsed while excludes are active) are dropped (`src/glob.ts`, zero-dep iterative DP matcher supporting `**`/`*`/`?`); stats are computed from the filtered diff content. Returns `undefined` on empty diff, throws on git failure.
5. `LLMManager.generateCommitMessage()` — model selection with 3-strategy fallback (preferred id → family → any) and an epoch-guarded 5-minute static model cache; `compressContext` (hard pre-token diff bound, then iterative `model.countTokens` vs `maxInputTokens − headroom`, drop recent commits, reduce diff at file/hunk/line boundaries ~20%/step without emitting headerless chunks, else `PromptTooLargeError`; shows `diffTooLarge` only when diff content shrank); `buildPrompt` (i18n system prompt + per-style rules honoring `useGitmojis`/`includeBody` + per-request random nonce untrusted-data delimiters); `sendRequestWithRetry` (3 retries, linear backoff, retries only retryable `LanguageModelError`s, caps response length, reports streaming char count/retries via progress).
6. `parseCommitMessage` (normalizes CRLF, extracts fenced blocks, cleans paired outer quotes, first non-empty line = subject, rest = body) → `GitManager.setCommitMessage()` writes into the SCM input box (`repo.inputBox.value`), with a clipboard fallback if unavailable.

State: static mutable fields on manager classes (model cache and generation lock) + VS Code workspace configuration `gitCommitGenerator.*`. No DI container, no external state store.

## Key Directories

- `src/` — all extension source (entry, commands, git, llm, config, notifications, types, i18n, glob matcher)
- `src/i18n/` — `en.ts`, `es.ts`, `index.ts` message catalogs
- `src/test/` — extension-host tests
- `resources/` — 128×128 RGBA PNG Marketplace icon (`icon.png`; source assets excluded from VSIX)
- `out/` — compiled JS output (gitignored)

## Development Commands

Package manager: **Bun** (`bun.lock` is canonical).

```bash
bun install          # install
bun run compile      # cross-platform clean (node fs.rmSync) + tsc -p ./
bun run watch        # tsc --watch
bun run test         # pretest (compile) + vscode-test
bun run package:vsix # package versioned VSIX under artifacts/vsix/
bun run verify:vsix  # verify packaged VSIX with pure-Node ZIP check
```

Debug: F5 in VS Code (`.vscode/launch.json` "Run Extension", preLaunchTask = default build).

## Code Conventions & Common Patterns

- TypeScript, `strict: true`, `module: commonjs`, `target: ES2022`, source maps on. Plain `tsc` build — no bundler, no ESLint/Prettier configs.
- **Zero runtime dependencies** — only VS Code APIs (`vscode.lm`, `vscode.git`, `vscode.window`, `child_process`). Keep it that way.
- Managers are static classes (`GitManager`, `LLMManager`, `ConfigManager`, `LogManager`, `NotificationManager`) imported directly; only `GitManager` is instantiated per-repo (`new GitManager(root)`).
- Naming: `XxxManager` classes, `registerXxxCommands` functions, kebab-case filenames, command ids `git-commit-generator.<verb>`, category `"Git Commit"`.
- Async: async/await throughout, `promisify(execFile)` with explicit timeouts and `AbortSignal`, `Promise.all` for parallel git-root probes, `for await` over LM response streams, `vscode.CancellationToken` checks in long operations.
- Errors: try/catch → sanitized Output Channel logging + localized notifications with an Open Logs action. `vscode.LanguageModelError` is classified primarily by `error.code` (NoPermissions/Blocked/NotFound), with `error.cause.message` substrings (off_topic/rate_limit/consent/quota) as fallback. User cancellation (`vscode.CancellationError` / token) returns silently. Git helpers return `undefined` on "no staged changes" and throw on git failure.
- i18n: all user-facing strings from `src/i18n/` catalogs, camelCase keys, `{0}`/`{1}` placeholders. Add keys to both `en.ts` and `es.ts`.
- Settings live under `gitCommitGenerator.*` in `package.json#contributes.configuration` — add new settings there and mirror in `ConfigManager`.
- Use ESM `import`/`export` syntax with extensionless relative paths for local modules.

## Important Files

- `package.json` — stable extension manifest: commands, `scm/title` menus (inline `generate` button + overflow entries for `generateStaged`/`generateAll`, model/style selection, `when`-gated `enableGitmojis`/`disableGitmojis`, and `reportIssue`, all `scmProvider == git`), capability declarations, and `resource`-scoped configuration schema (no `activationEvents` block — VS Code ≥1.74 auto-generates them from contributed commands)
- `src/extension.ts` — activation entry point
- `src/commands.ts` — main generation orchestration (scopes, single-flight lock, nested cancellable progress)
- `src/llm.ts` — model selection, prompt compression/building, retry logic (15 style templates live here)
- `src/git.ts` — repo discovery and git shell-outs
- `src/glob.ts` — zero-dep iterative DP glob matcher + diff-section filter for `excludeFiles`
- `src/config.ts`, `src/config-commands.ts` — runtime-validated settings access and configuration/support commands (`selectModel`, `openSettings`, `refreshModels`, `selectStyle`, `toggleGitmojis`, `enableGitmojis`, `disableGitmojis`, `reportIssue`)
- `.vscode-test.js` — test runner config
- `README.md`, `CHANGELOG.md` — user docs; CHANGELOG follows Keep-a-Changelog/SemVer

## Runtime/Tooling Preferences

- VS Code engine `^1.90.0`; Node 20.x types; TypeScript ^5.3.
- Bun only (see above). Tests download VS Code via `@vscode/test-electron`.
- GitHub Actions runs the Extension Host suite against VS Code 1.90.0 and stable, then packages and verifies the VSIX. There is no lint, formatter, or coverage tooling.

## Testing & QA

- Mocha (TDD-style `suite`/`test`) + Node `assert`, running **inside the real VS Code Extension Host** via `@vscode/test-cli` — no mocking frameworks; tests use the live `vscode` API.
- Test suites under `src/test/`: `extension.test.ts`, `glob.test.ts`, `git.test.ts`, and `llm.test.ts` (command registration, manifest/NLS/i18n parity, config validation, glob matching, git diff/repo discovery, and LLM prompt/retry/compression). Tests compile to `out/test/**/*.test.js`.
- Run with `bun run test`. `.vscode-test.js` defaults to the `package.json#engines.vscode` floor (`1.90.0`); Mocha timeout is 20s; select another VS Code version with `VSCODE_TEST_VERSION`.
- No coverage thresholds exist. `vscode-test --coverage` is available (bundled c8) but unconfigured.
- When asserting extension presence, the id is `m1n.vscode-llm-api-git-commit-generator`.
