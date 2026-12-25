import * as path from 'path';
import * as vscode from 'vscode';
import { GitManager } from './git';
import { LLMManager } from './llm';
import { ConfigManager, extractPreferredUri } from './config';
import { GenerationContext, GitDiff } from './types';
import { LogManager } from './logger';
import { NotificationManager } from './notifications';

export type GenerationScope = 'auto' | 'staged' | 'all';

export type ScopedDiffResolution =
  | { kind: 'diff'; scope: 'staged' | 'all'; diff: GitDiff }
  | { kind: 'allStagedExcluded' }
  | { kind: 'empty'; scope: 'staged' | 'all' };

// Single-flight lock: only one generation may run at a time
let generationInProgress = false;

/**
 * Try to acquire the single-flight generation lock.
 */
export function tryAcquireGenerationLock(): boolean {
  if (generationInProgress) {
    return false;
  }
  generationInProgress = true;
  return true;
}

/**
 * Release the single-flight generation lock.
 */
export function releaseGenerationLock(): void {
  generationInProgress = false;
}

/**
 * Resolve an 'auto' scope to a concrete scope based on whether
 * there are staged changes.
 */
export function resolveScope(
  requested: GenerationScope,
  hasStagedChanges: boolean
): 'staged' | 'all' {
  if (requested !== 'auto') {
    return requested;
  }
  return hasStagedChanges ? 'staged' : 'all';
}

export async function resolveScopedDiff(
  scope: GenerationScope,
  gitManager: GitManager,
  excludeFiles: string[],
  signal?: AbortSignal
): Promise<ScopedDiffResolution> {
  if (scope === 'auto') {
    const stagedDiff = await gitManager.getDiff('staged', excludeFiles, signal);
    if (stagedDiff) {
      return { kind: 'diff', scope: resolveScope('auto', true), diff: stagedDiff };
    }
    if (await gitManager.hasStagedChanges(signal)) {
      return { kind: 'allStagedExcluded' };
    }
    const allDiff = await gitManager.getDiff('all', excludeFiles, signal);
    return allDiff
      ? { kind: 'diff', scope: resolveScope('auto', false), diff: allDiff }
      : { kind: 'empty', scope: 'all' };
  }

  const diff = await gitManager.getDiff(scope, excludeFiles, signal);
  if (diff) {
    return { kind: 'diff', scope, diff };
  }
  if (scope === 'staged' && (await gitManager.hasStagedChanges(signal))) {
    return { kind: 'allStagedExcluded' };
  }
  return { kind: 'empty', scope };
}

function getRepositoryQuickPickLabel(root: string): string {
  const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root));
  if (folder && path.resolve(folder.uri.fsPath) === path.resolve(root)) {
    return folder.name;
  }
  return path.basename(root) || folder?.name || root;
}

function isCancellationOrAbort(
  error: unknown,
  token?: vscode.CancellationToken
): boolean {
  if (token?.isCancellationRequested || error instanceof vscode.CancellationError) {
    return true;
  }
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return error.name === 'AbortError' || code === 'ABORT_ERR';
  }
  return false;
}

export function registerCommands(context: vscode.ExtensionContext): void {
  const runGenerate = async (
    scope: GenerationScope,
    sourceControl?: vscode.SourceControl | vscode.Uri
  ): Promise<void> => {
    const translation = ConfigManager.getTranslation();

    if (generationInProgress) {
      void NotificationManager.showInfo(translation.messages.alreadyInProgress);
      return;
    }

    let gitRoot: string | undefined;
    try {
      const repositoryRoots = await GitManager.findGitRepositories();
      if (repositoryRoots.length === 0) {
        void NotificationManager.showWarning(translation.messages.noGitRepository);
        return;
      }

      gitRoot = GitManager.resolveRepositoryRoot(
        repositoryRoots,
        extractPreferredUri(sourceControl, vscode.window.activeTextEditor?.document.uri)
      );

      if (!gitRoot) {
        const selected = await vscode.window.showQuickPick(
          repositoryRoots.map((root) => ({
            label: getRepositoryQuickPickLabel(root),
            description: root,
            root,
          })),
          {
            title: translation.messages.selectRepositoryTitle,
            placeHolder: translation.messages.selectRepository,
            ignoreFocusOut: true,
            matchOnDescription: true,
          }
        );
        if (!selected) {
          return;
        }
        gitRoot = selected.root;
      }
    } catch (error) {
      NotificationManager.showError(
        translation.messages.error,
        'Repository discovery failed',
        error
      );
      return;
    }

    if (!tryAcquireGenerationLock()) {
      void NotificationManager.showInfo(translation.messages.alreadyInProgress);
      return;
    }

    try {
      const repoUri = vscode.Uri.file(gitRoot);
      const gitManager = new GitManager(gitRoot);
      const config = ConfigManager.getConfig(repoUri);

      // Outer spinner in the Source Control view, inner cancellable notification
      const commitMessage = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.SourceControl },
        async () =>
          vscode.window.withProgress(
            {
              location: vscode.ProgressLocation.Notification,
              title: translation.messages.generating,
              cancellable: true,
            },
            async (progress, token) => {
              const abortController = new AbortController();
              const cancelDisposable = token.onCancellationRequested(() => {
                abortController.abort();
              });

              try {
                if (token.isCancellationRequested) {
                  abortController.abort();
                  return undefined;
                }

                progress.report({ increment: 5, message: translation.messages.generating });

                const resolution = await resolveScopedDiff(
                  scope,
                  gitManager,
                  config.excludeFiles,
                  abortController.signal
                );

                if (token.isCancellationRequested) {
                  return undefined;
                }

                if (resolution.kind === 'allStagedExcluded') {
                  void NotificationManager.showInfo(translation.messages.allStagedExcluded);
                  return undefined;
                }

                if (resolution.kind === 'empty') {
                  void NotificationManager.showWarning(
                    resolution.scope === 'staged'
                      ? translation.messages.noStagedChanges
                      : translation.messages.noChanges
                  );
                  return undefined;
                }

                const diff = resolution.diff;

                // Get recent commits for context
                progress.report({
                  increment: 10,
                  message: translation.messages.analyzingHistory,
                });
                const recentCommits = await gitManager.getRecentCommits(
                  config.recentCommitsCount,
                  abortController.signal
                );

                if (token.isCancellationRequested) {
                  return undefined;
                }

                // Build generation context
                const generationContext: GenerationContext = {
                  diff: diff.content,
                  language: config.language,
                  style: config.style,
                  useGitmojis: config.useGitmojis,
                  recentCommits,
                  includeBody:
                    config.includeBody && diff.stats.filesChanged >= config.bodyThreshold,
                  stats: diff.stats,
                };

                // Generate commit message with progress reporting
                const result = await LLMManager.generateCommitMessage(
                  generationContext,
                  progress,
                  token,
                  repoUri
                );
                if (token.isCancellationRequested) {
                  return undefined;
                }

                return result;
              } catch (error) {
                if (isCancellationOrAbort(error, token)) {
                  return undefined;
                }
                throw error;
              } finally {
                cancelDisposable.dispose();
              }
            }
          )
      );

      if (!commitMessage) {
        return;
      }

      // Format the final message
      let fullMessage = commitMessage.subject;
      if (commitMessage.body) {
        fullMessage += '\n\n' + commitMessage.body;
      }

      // Set the message in the Git input box, falling back to clipboard if unavailable
      const success = await gitManager.setCommitMessage(fullMessage);

      if (!success) {
        try {
          await vscode.env.clipboard.writeText(fullMessage);
          void NotificationManager.showWarning(
            translation.messages.commitMessageCopied,
            [
              {
                label: translation.messages.copyToClipboard,
                action: () => vscode.env.clipboard.writeText(fullMessage),
              },
            ],
            'Git SCM input unavailable; copied generated commit message to clipboard'
          );
        } catch (clipboardError) {
          LogManager.error('Copying commit message to clipboard failed', clipboardError);
          void NotificationManager.showWarning(translation.messages.error, [
            {
              label: translation.messages.copyToClipboard,
              action: async () => {
                await vscode.env.clipboard.writeText(fullMessage);
                void NotificationManager.showInfo(translation.messages.commitMessageCopied);
              },
            },
          ]);
        }
        return;
      }

      LogManager.info('Commit message generated and written to the SCM input');
    } catch (error) {
      if (isCancellationOrAbort(error)) {
        return;
      }
      NotificationManager.showError(
        translation.messages.error,
        'Generate command failed',
        error
      );
    } finally {
      releaseGenerationLock();
    }
  };

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'git-commit-generator.generate',
      (sourceControl?: vscode.SourceControl | vscode.Uri) =>
        runGenerate('auto', sourceControl)
    ),
    vscode.commands.registerCommand(
      'git-commit-generator.generateStaged',
      (sourceControl?: vscode.SourceControl | vscode.Uri) =>
        runGenerate('staged', sourceControl)
    ),
    vscode.commands.registerCommand(
      'git-commit-generator.generateAll',
      (sourceControl?: vscode.SourceControl | vscode.Uri) =>
        runGenerate('all', sourceControl)
    )
  );
}
