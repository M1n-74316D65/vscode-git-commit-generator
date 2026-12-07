import * as vscode from 'vscode';
import { registerCommands } from './commands';
import { registerConfigCommands } from './config-commands';
import { GitManager } from './git';
import { ConfigManager } from './config';
import { LLMManager } from './llm';
import { LogManager } from './logger';
import { NotificationManager } from './notifications';

async function checkGitAvailability(): Promise<void> {
  try {
    const isGitAvailable = await GitManager.isGitAvailable();
    if (!isGitAvailable) {
      const translation = ConfigManager.getTranslation();
      await NotificationManager.showWarning(
        translation.messages.gitUnavailable,
        [
          {
            label: translation.messages.openSettings,
            action: () =>
              vscode.commands.executeCommand('workbench.action.openSettings', 'git.path'),
          },
        ],
        'Git is not available on PATH'
      );
    }
  } catch (error) {
    LogManager.error('Git availability check failed', error);
  }
}

export function activate(context: vscode.ExtensionContext): void {
  LogManager.initialize(context);

  try {
    LLMManager.initialize(context);

    // Register all commands unconditionally before optional async startup work
    registerCommands(context);
    registerConfigCommands(context);

    // Clear pinned modelId and cache when the user edits modelFamily directly in Settings
    context.subscriptions.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('gitCommitGenerator.modelFamily')) {
          const currentFamily = ConfigManager.getConfig().modelFamily;
          if (!LLMManager.consumeInternalModelFamilyUpdate(currentFamily)) {
            LLMManager.clearModelCache();
            void ConfigManager.clearModelId().catch((error) => {
              LogManager.warn(
                `Failed to clear saved model ID after modelFamily change (${LogManager.describeError(error)})`
              );
            });
          }
        }
      })
    );

    // Initialize persisted state (sync globalState bind + non-blocking legacy cleanup)
    void ConfigManager.initialize(context).catch((error) => {
      LogManager.warn(`Configuration initialization failed (${LogManager.describeError(error)})`);
    });

    // Check Git availability asynchronously so lazy activation is never blocked
    void checkGitAvailability();

    LogManager.info('Extension activated');
  } catch (error) {
    NotificationManager.showError(
      ConfigManager.getTranslation().messages.activationFailed,
      'Extension activation failed',
      error
    );
  }
}

export function deactivate(): void {
  LLMManager.clearModelCache();
  LogManager.dispose();
}
