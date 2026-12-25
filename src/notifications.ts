import * as vscode from 'vscode';
import { ConfigManager } from './config';
import { LogManager } from './logger';

export interface NotificationAction {
  label: string;
  action: () => Thenable<unknown> | void;
}

export class NotificationManager {
  private static pendingErrors = new Set<string>();
  private static pendingWarnings = new Set<string>();
  private static pendingInfos = new Set<string>();
  private static notifiedErrors = new WeakSet<object>();

  static showError(
    message: string,
    logMessage = 'Operation failed',
    error?: unknown
  ): Promise<void> {
    if (typeof error === 'object' && error !== null) {
      if (this.notifiedErrors.has(error)) {
        return Promise.resolve();
      }
      this.notifiedErrors.add(error);
    }

    LogManager.error(logMessage, error);

    const actions: NotificationAction[] = LogManager.isInitialized()
      ? [
          {
            label: ConfigManager.getTranslation().messages.openLogs,
            action: () => LogManager.show(),
          },
        ]
      : [];

    return this.showDeduped(
      this.pendingErrors,
      message,
      actions,
      (text, ...items) => vscode.window.showErrorMessage(text, ...items)
    );
  }

  static showWarning(
    message: string,
    actions: readonly NotificationAction[] = [],
    logMessage?: string
  ): Promise<void> {
    if (logMessage) {
      LogManager.warn(logMessage);
    }

    return this.showDeduped(
      this.pendingWarnings,
      message,
      actions,
      (text, ...items) => vscode.window.showWarningMessage(text, ...items)
    );
  }

  static showInfo(
    message: string,
    actions: readonly NotificationAction[] = [],
    logMessage?: string
  ): Promise<void> {
    if (logMessage) {
      LogManager.info(logMessage);
    }

    return this.showDeduped(
      this.pendingInfos,
      message,
      actions,
      (text, ...items) => vscode.window.showInformationMessage(text, ...items)
    );
  }

  static resetPendingForTests(): void {
    this.pendingErrors.clear();
    this.pendingWarnings.clear();
    this.pendingInfos.clear();
    this.notifiedErrors = new WeakSet<object>();
  }

  private static showDeduped(
    pending: Set<string>,
    message: string,
    actions: readonly NotificationAction[],
    display: (text: string, ...items: string[]) => Thenable<string | undefined>
  ): Promise<void> {
    if (pending.has(message)) {
      return Promise.resolve();
    }
    pending.add(message);

    const labels = actions.map((item) => item.label);
    let shown: Thenable<string | undefined>;
    try {
      shown = display(message, ...labels);
    } catch (displayError) {
      pending.delete(message);
      LogManager.error('Notification display failed', displayError);
      return Promise.resolve();
    }

    return Promise.resolve(shown)
      .then((selection) => {
        pending.delete(message);
        if (!selection) {
          return undefined;
        }
        const matched = actions.find((item) => item.label === selection);
        if (!matched) {
          return undefined;
        }
        return Promise.resolve()
          .then(() => matched.action())
          .catch((actionError) => {
            LogManager.error('Notification action failed', actionError);
          });
      })
      .catch((displayError) => {
        LogManager.error('Notification display failed', displayError);
      })
      .finally(() => {
        pending.delete(message);
      })
      .then(() => undefined);
  }
}
