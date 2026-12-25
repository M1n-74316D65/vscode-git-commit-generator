import * as vscode from 'vscode';
import {
  COMMIT_STYLES,
  CommitStyle,
  DEFAULT_BODY_THRESHOLD,
  DEFAULT_EXCLUDE_FILES,
  DEFAULT_MODEL_FAMILY,
  DEFAULT_RECENT_COMMITS_COUNT,
  ExtensionConfig,
  MAX_BODY_THRESHOLD,
  MAX_RECENT_COMMITS_COUNT,
  MIN_BODY_THRESHOLD,
  MIN_RECENT_COMMITS_COUNT,
  SUPPORTED_LANGUAGES,
  SupportedLanguage,
} from './types';
import { getTranslation, Language, Translation } from './i18n';
import { LogManager } from './logger';

const LEGACY_CLEANUP_KEYS = ['hasShownWelcome', 'notificationLevel'] as const;

function normalizeLocaleCode(locale: string): string {
  return locale.trim().toLowerCase().split(/[-_]/)[0] ?? '';
}

function isSupportedLanguage(value: unknown): value is SupportedLanguage {
  return typeof value === 'string' && (SUPPORTED_LANGUAGES as readonly string[]).includes(value);
}

function isCommitStyle(value: unknown): value is CommitStyle {
  return typeof value === 'string' && (COMMIT_STYLES as readonly string[]).includes(value);
}

function clampInteger(value: unknown, min: number, max: number, fallback: number): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.min(Math.max(Math.round(value), min), max);
}

function asFileUri(value: unknown): vscode.Uri | undefined {
  return value instanceof vscode.Uri && value.scheme === 'file' ? value : undefined;
}

/**
 * Extract a preferred `file:` URI from a command argument (Uri, SourceControl,
 * or SourceControlResourceState), falling back to the active editor URI.
 */
export function extractPreferredUri(
  source?: unknown,
  activeEditorUri?: vscode.Uri
): vscode.Uri | undefined {
  const directUri = asFileUri(source);
  if (directUri) {
    return directUri;
  }

  if (typeof source === 'object' && source !== null) {
    const candidate = source as { rootUri?: unknown; resourceUri?: unknown };
    const rootUri = asFileUri(candidate.rootUri);
    if (rootUri) {
      return rootUri;
    }
    const resourceUri = asFileUri(candidate.resourceUri);
    if (resourceUri) {
      return resourceUri;
    }
  }

  return asFileUri(activeEditorUri);
}

/**
 * Pick the most specific configuration target already defining `key`
 * so updates are not silently shadowed by workspace or folder settings.
 */
export function resolveConfigTarget(
  config: vscode.WorkspaceConfiguration,
  key: string,
  scopeUri?: vscode.Uri
): vscode.ConfigurationTarget {
  const inspected = config.inspect(key);
  if (
    inspected?.workspaceFolderValue !== undefined &&
    (!scopeUri || Boolean(vscode.workspace.getWorkspaceFolder(scopeUri)))
  ) {
    return vscode.ConfigurationTarget.WorkspaceFolder;
  }
  if (inspected?.workspaceValue !== undefined) {
    return vscode.ConfigurationTarget.Workspace;
  }
  return vscode.ConfigurationTarget.Global;
}

export async function migrateLegacyState(
  globalState: vscode.Memento,
  config: vscode.WorkspaceConfiguration
): Promise<void> {
  const rawLegacyModelId = config.get<unknown>('modelId', null);
  const legacyModelId =
    typeof rawLegacyModelId === 'string' && rawLegacyModelId.trim().length > 0
      ? rawLegacyModelId.trim()
      : undefined;

  let modelIdPersisted = true;
  if (legacyModelId && !globalState.get<string>('modelId')) {
    try {
      await globalState.update('modelId', legacyModelId);
    } catch (error) {
      modelIdPersisted = false;
      LogManager.warn(
        `Failed to migrate legacy modelId to globalState (${LogManager.describeError(error)})`
      );
    }
  }

  if (modelIdPersisted && config.inspect('modelId')?.globalValue !== undefined) {
    try {
      await config.update('modelId', undefined, vscode.ConfigurationTarget.Global);
    } catch (error) {
      LogManager.warn(
        `Failed to remove legacy modelId setting (${LogManager.describeError(error)})`
      );
    }
  }

  for (const legacyKey of LEGACY_CLEANUP_KEYS) {
    if (config.inspect(legacyKey)?.globalValue !== undefined) {
      try {
        await config.update(legacyKey, undefined, vscode.ConfigurationTarget.Global);
      } catch (error) {
        LogManager.warn(
          `Failed to remove legacy ${legacyKey} setting (${LogManager.describeError(error)})`
        );
      }
    }
  }
}

export class ConfigManager {
  private static readonly SECTION = 'gitCommitGenerator';
  private static globalState: vscode.Memento | undefined;

  /**
   * Store the extension globalState for internal (non-settings) persistence.
   * Migrates values previously written to workspace configuration without throwing.
   */
  static async initialize(context: vscode.ExtensionContext): Promise<void> {
    this.globalState = context.globalState;

    try {
      const config = vscode.workspace.getConfiguration(this.SECTION);
      await migrateLegacyState(this.globalState, config);
    } catch (error) {
      LogManager.warn(`Legacy state migration failed (${LogManager.describeError(error)})`);
    }
  }

  static getModelId(): string | undefined {
    const value = this.globalState?.get<unknown>('modelId');
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
  }

  static async setModelId(modelId: string | undefined): Promise<void> {
    await this.globalState?.update('modelId', modelId);
  }

  static async clearModelId(): Promise<void> {
    await this.globalState?.update('modelId', undefined);
  }

  static resolveScopeUri(
    source?: unknown,
    workspaceFolders: readonly vscode.WorkspaceFolder[] | undefined = vscode.workspace.workspaceFolders,
    activeEditorUri: vscode.Uri | undefined = vscode.window.activeTextEditor?.document.uri
  ): vscode.Uri | undefined {
    const preferred = extractPreferredUri(source, activeEditorUri);
    if (preferred) {
      return preferred;
    }

    const fileFolders = (workspaceFolders ?? []).filter(
      (folder) => folder.uri.scheme === 'file'
    );
    return fileFolders.length === 1 ? fileFolders[0].uri : undefined;
  }

  static getUiLanguage(): Language {
    const baseLang = normalizeLocaleCode(vscode.env.language);
    return baseLang === 'es' ? 'es' : 'en';
  }

  static getCommitLanguage(scope?: vscode.ConfigurationScope): SupportedLanguage {
    const config = vscode.workspace.getConfiguration(this.SECTION, scope);
    const configured = config.get<unknown>('language', 'auto');

    if (typeof configured === 'string') {
      const normalized = configured.trim().toLowerCase();
      if (normalized !== 'auto' && isSupportedLanguage(normalized)) {
        return normalized;
      }
    }

    const baseLang = normalizeLocaleCode(vscode.env.language);
    return isSupportedLanguage(baseLang) ? baseLang : 'en';
  }

  static getLanguage(scope?: vscode.ConfigurationScope): SupportedLanguage {
    return this.getCommitLanguage(scope);
  }

  static getTranslation(lang?: string): Translation {
    if (typeof lang === 'string') {
      return getTranslation(lang);
    }
    return getTranslation(this.getUiLanguage());
  }

  static getConfig(scope?: vscode.ConfigurationScope): ExtensionConfig {
    const config = vscode.workspace.getConfiguration(this.SECTION, scope);
    const rawStyle = config.get<unknown>('style', 'conventional');
    const rawUseGitmojis = config.get<unknown>('useGitmojis', true);
    const rawIncludeBody = config.get<unknown>('includeBody', true);
    const rawBodyThreshold = config.get<unknown>('bodyThreshold', DEFAULT_BODY_THRESHOLD);
    const rawRecentCommitsCount = config.get<unknown>(
      'recentCommitsCount',
      DEFAULT_RECENT_COMMITS_COUNT
    );
    const rawExcludeFiles = config.get<unknown>('excludeFiles', DEFAULT_EXCLUDE_FILES);
    const rawModelFamily = config.get<unknown>('modelFamily', DEFAULT_MODEL_FAMILY);

    const normalizedStyle = typeof rawStyle === 'string' ? rawStyle.trim().toLowerCase() : '';
    const style: CommitStyle = isCommitStyle(normalizedStyle) ? normalizedStyle : 'conventional';

    const excludeFiles = Array.isArray(rawExcludeFiles)
      ? rawExcludeFiles
          .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [...DEFAULT_EXCLUDE_FILES];

    return {
      language: this.getCommitLanguage(scope),
      style,
      useGitmojis: typeof rawUseGitmojis === 'boolean' ? rawUseGitmojis : true,
      includeBody: typeof rawIncludeBody === 'boolean' ? rawIncludeBody : true,
      bodyThreshold: clampInteger(
        rawBodyThreshold,
        MIN_BODY_THRESHOLD,
        MAX_BODY_THRESHOLD,
        DEFAULT_BODY_THRESHOLD
      ),
      recentCommitsCount: clampInteger(
        rawRecentCommitsCount,
        MIN_RECENT_COMMITS_COUNT,
        MAX_RECENT_COMMITS_COUNT,
        DEFAULT_RECENT_COMMITS_COUNT
      ),
      excludeFiles,
      modelFamily:
        typeof rawModelFamily === 'string' && rawModelFamily.trim().length > 0
          ? rawModelFamily.trim()
          : DEFAULT_MODEL_FAMILY,
    };
  }
}
