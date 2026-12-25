import * as vscode from 'vscode';

const OUTPUT_CHANNEL_NAME = 'Git Commit Generator';

const ALLOWED_ERROR_NAMES = new Set<string>([
  'Error',
  'TypeError',
  'RangeError',
  'SyntaxError',
  'AbortError',
  'CancellationError',
  'LanguageModelError',
  'FileSystemError',
  'PromptTooLargeError',
  'InvalidModelResponseError',
  'NoModelsAvailableError',
]);

const ALLOWED_ERROR_CODES = new Set<string>([
  'NoPermissions',
  'Blocked',
  'NotFound',
  'OffTopic',
  'ENOENT',
  'EACCES',
  'EPERM',
  'EISDIR',
  'ENOTDIR',
  'ETIMEDOUT',
  'ERR_CHILD_PROCESS_STDIO_MAXBUFFER',
  'ABORT_ERR',
  'FileNotFound',
  'FileExists',
  'FileNotADirectory',
  'FileIsADirectory',
  'Unavailable',
]);

const CONTROL_CHAR_PATTERN = /[\x00-\x1f\x7f]/g;
const URL_CREDENTIAL_PATTERN = /(https?:\/\/)[^\s/@]+@/gi;
const BEARER_TOKEN_PATTERN = /\bBearer\s+\S+/gi;
const SECRET_TOKEN_PATTERN =
  /\b(?:gh[pousr]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,}|glpat-[A-Za-z0-9_-]{8,}|xox[baprs]-[A-Za-z0-9-]{8,}|sk-[A-Za-z0-9_-]{8,})\b/g;

export class LogManager {
  private static channel: vscode.OutputChannel | undefined;

  static isInitialized(): boolean {
    return this.channel !== undefined;
  }

  static initialize(context: vscode.ExtensionContext): void {
    if (this.channel) {
      return;
    }

    this.channel = vscode.window.createOutputChannel(OUTPUT_CHANNEL_NAME);
    context.subscriptions.push({
      dispose: () => this.dispose(),
    });
    context.subscriptions.push(
      vscode.commands.registerCommand('git-commit-generator.showLogs', () => {
        this.show();
      })
    );
  }

  static info(message: string): void {
    this.write('INFO', message);
  }

  static warn(message: string): void {
    this.write('WARN', message);
  }

  static error(message: string, error?: unknown): void {
    const errorSummary = error === undefined ? '' : ` (${this.describeError(error)})`;
    this.write('ERROR', `${message}${errorSummary}`);
  }

  static show(): void {
    this.channel?.show(true);
  }

  static dispose(): void {
    const channel = this.channel;
    this.channel = undefined;
    channel?.dispose();
  }

  static sanitizeMessage(message: string): string {
    return message
      .replace(CONTROL_CHAR_PATTERN, ' ')
      .replace(URL_CREDENTIAL_PATTERN, '$1[REDACTED]@')
      .replace(BEARER_TOKEN_PATTERN, 'Bearer [REDACTED]')
      .replace(SECRET_TOKEN_PATTERN, '[REDACTED]');
  }

  static describeError(error: unknown): string {
    if (error instanceof vscode.LanguageModelError) {
      const rawCode = error.code as unknown;
      if (rawCode === undefined || rawCode === null || rawCode === '') {
        return 'LanguageModelError';
      }
      return `LanguageModelError:${this.normalizeErrorCode(rawCode) ?? 'UnknownError'}`;
    }

    if (error instanceof vscode.FileSystemError) {
      const rawCode = error.code as unknown;
      if (rawCode === undefined || rawCode === null || rawCode === '') {
        return 'FileSystemError';
      }
      return `FileSystemError:${this.normalizeErrorCode(rawCode) ?? 'UnknownError'}`;
    }

    if (error instanceof vscode.CancellationError) {
      return 'CancellationError';
    }

    if (error instanceof Error) {
      const name = ALLOWED_ERROR_NAMES.has(error.name) ? error.name : 'UnknownError';
      const rawCode = (error as { code?: unknown }).code;
      if (rawCode !== undefined && rawCode !== null && rawCode !== '') {
        return `${name}:${this.normalizeErrorCode(rawCode) ?? 'UnknownError'}`;
      }
      return name;
    }

    return 'UnknownError';
  }

  private static normalizeErrorCode(code: unknown): string | undefined {
    if (typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255) {
      return String(code);
    }
    if (typeof code === 'string' && ALLOWED_ERROR_CODES.has(code)) {
      return code;
    }
    return undefined;
  }

  private static write(level: string, message: string): void {
    const sanitized = this.sanitizeMessage(message);
    this.channel?.appendLine(`[${new Date().toISOString()}] [${level}] ${sanitized}`);
  }
}
