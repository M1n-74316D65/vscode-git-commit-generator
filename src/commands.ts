import * as path from 'path';
import * as vscode from 'vscode';
import { GitManager } from './git';
import { LLMManager } from './llm';
import { ConfigManager } from './config';
import { GenerationContext } from './types';
import { LogManager } from './logger';
import { NotificationManager } from './notifications';

export type GenerationScope = 'auto' | 'staged' | 'all';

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

function extractPreferredUri(
  sourceControl?: vscode.SourceControl | vscode.Uri
): vscode.Uri | undefined {
  if (sourceControl instanceof vscode.Uri) {
    return sourceControl;
  }
  return sourceControl?.rootUri ?? vscode.window.activeTextEditor?.document.uri;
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
        extractPreferredUri(sourceControl)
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

                // Resolve the effective scope (auto prefers staged changes without leaking
                // unstaged edits when all staged files match excludeFiles)
                let effectiveScope: 'staged' | 'all';
                let diff;
                if (scope === 'auto') {
                  const stagedDiff = await gitManager.getDiff(
                    'staged',
                    config.excludeFiles,
                    abortController.signal
                  );
                  if (stagedDiff) {
                    effectiveScope = resolveScope('auto', true);
                    diff = stagedDiff;
                  } else if (await gitManager.hasStagedChanges(abortController.signal)) {
                    void NotificationManager.showInfo(translation.messages.allStagedExcluded);
                    return undefined;
                  } else {
                    effectiveScope = resolveScope('auto', false);
                    diff = await gitManager.getDiff(
                      'all',
                      config.excludeFiles,
                      abortController.signal
                    );
                  }
                } else {
                  effectiveScope = scope;
                  diff = await gitManager.getDiff(
                    effectiveScope,
                    config.excludeFiles,
                    abortController.signal
                  );
                  if (
                    !diff &&
                    effectiveScope === 'staged' &&
                    (await gitManager.hasStagedChanges(abortController.signal))
                  ) {
                    void NotificationManager.showInfo(translation.messages.allStagedExcluded);
                    return undefined;
                  }
                }

                if (token.isCancellationRequested) {
                  return undefined;
                }

                if (!diff) {
                  void NotificationManager.showWarning(
                    effectiveScope === 'staged'
                      ? translation.messages.noStagedChanges
                      : translation.messages.noChanges
                  );
                  return undefined;
                }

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
