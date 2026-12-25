import * as vscode from 'vscode';
import { ConfigManager, resolveConfigTarget } from './config';
import { formatMessage } from './i18n';
import { LLMManager } from './llm';
import { CommitStyle } from './types';
import { LogManager } from './logger';
import { NotificationManager } from './notifications';

export const EXTENSION_SETTINGS_QUERY = '@ext:m1n.vscode-llm-api-git-commit-generator';
const COPILOT_EXTENSION_ID = 'GitHub.copilot';
const COPILOT_MARKETPLACE_URL =
  'https://marketplace.visualstudio.com/items?itemName=GitHub.copilot';
const ISSUE_REPORT_URL =
  'https://github.com/M1n-74316D65/vscode-git-commit-generator/issues/new';

export interface IssueReportMetadata {
  extensionVersion: string;
  vscodeVersion: string;
  os: string;
  commitStyle: CommitStyle;
  commitLanguage: string;
}

export function formatIssueMetadataSummary(metadata: IssueReportMetadata): string {
  return [
    `Extension version: ${metadata.extensionVersion}`,
    `VS Code version: ${metadata.vscodeVersion}`,
    `OS: ${metadata.os}`,
    `Commit style: ${metadata.commitStyle}`,
    `Commit language: ${metadata.commitLanguage}`,
  ].join('\n');
}

export function buildIssueReportUrl(metadata: IssueReportMetadata): string {
  const issueBody = [
    '### Description',
    '<!-- Describe the bug or feature request here -->',
    '',
    '### Environment',
    formatIssueMetadataSummary(metadata),
  ].join('\n');

  return `${ISSUE_REPORT_URL}?body=${encodeURIComponent(issueBody)}`;
}

// Warn that no language models are available and offer follow-up actions
async function showNoModelsWarning(): Promise<void> {
  const translation = ConfigManager.getTranslation();
  await NotificationManager.showWarning(translation.messages.noModelsWithCopilot, [
    {
      label: translation.messages.installCopilot,
      action: async () => {
        try {
          await vscode.commands.executeCommand('extension.open', COPILOT_EXTENSION_ID);
        } catch {
          await vscode.env.openExternal(vscode.Uri.parse(COPILOT_MARKETPLACE_URL));
        }
      },
    },
    {
      label: translation.messages.openSettings,
      action: () =>
        vscode.commands.executeCommand(
          'workbench.action.openSettings',
          EXTENSION_SETTINGS_QUERY
        ),
    },
  ]);
}

async function promptModelSelection(
  models: readonly vscode.LanguageModelChat[],
  scopeUri?: vscode.Uri
): Promise<void> {
  const translation = ConfigManager.getTranslation();
  const activeModelId = ConfigManager.getModelId();

  const modelItems = models.map((model) => {
    const tokenLabel = formatMessage(
      translation.labels.inputTokens,
      model.maxInputTokens.toLocaleString(vscode.env.language)
    );
    const isActive = activeModelId !== undefined && model.id === activeModelId;

    return {
      label: model.name,
      description: `${model.vendor} · ${model.family}`,
      detail: isActive
        ? `$(check) ${translation.labels.currentModel} · ${tokenLabel}`
        : tokenLabel,
      model,
    };
  });

  const selected = await vscode.window.showQuickPick(modelItems, {
    placeHolder: translation.messages.selectLanguageModel,
    title: formatMessage(translation.messages.modelsAvailableTitle, String(models.length)),
    ignoreFocusOut: true,
    matchOnDescription: true,
    matchOnDetail: true,
  });

  if (!selected) {
    return;
  }

  const config = vscode.workspace.getConfiguration('gitCommitGenerator', scopeUri);
  const target = resolveConfigTarget(config, 'modelFamily', scopeUri);
  try {
    if (ConfigManager.getConfig(scopeUri).modelFamily !== selected.model.family) {
      await LLMManager.withModelFamilyUpdate(
        async () => {
          await config.update('modelFamily', selected.model.family, target);
        },
        selected.model.family,
        scopeUri
      );
    }
    await ConfigManager.setModelId(selected.model.id);
    LLMManager.clearModelCache();
    LogManager.info(`Language model selected (${selected.model.vendor}:${selected.model.id})`);
  } catch (error) {
    void NotificationManager.showError(
      translation.messages.configSaveFailed,
      'Saving selected language model failed',
      error
    );
  }
}

async function setUseGitmojis(newValue: boolean, scopeUri?: vscode.Uri): Promise<void> {
  const config = vscode.workspace.getConfiguration('gitCommitGenerator', scopeUri);
  const target = resolveConfigTarget(config, 'useGitmojis', scopeUri);
  try {
    await config.update('useGitmojis', newValue, target);
    LogManager.info(`Gitmojis ${newValue ? 'enabled' : 'disabled'}`);
  } catch (error) {
    const translation = ConfigManager.getTranslation();
    void NotificationManager.showError(
      translation.messages.configSaveFailed,
      'Saving Gitmojis setting failed',
      error
    );
  }
}

// Style definitions with categories for QuickPick
interface StyleDefinition {
  id: CommitStyle;
  format: string;
  category: 'popular' | 'framework' | 'devops' | 'system' | 'specialized' | 'minimal';
}

const styles: readonly StyleDefinition[] = [
  // Popular
  { id: 'conventional', format: 'type: description', category: 'popular' },
  { id: 'angular', format: 'type(scope): description', category: 'popular' },
  { id: 'atom', format: ':emoji: description', category: 'popular' },
  { id: 'eslint', format: 'Tag: Description', category: 'popular' },
  // Framework
  { id: 'ember', format: '[TAG] short description', category: 'framework' },
  { id: 'graphql', format: 'description (type)', category: 'framework' },
  { id: 'rails', format: '[Tag] description', category: 'framework' },
  { id: 'symfony', format: '[Type] Description', category: 'framework' },
  // DevOps & Tools
  { id: 'bitbucket', format: 'JIRA-123: description', category: 'devops' },
  { id: 'docker', format: 'scope: description', category: 'devops' },
  { id: 'karma', format: 'type(scope): description', category: 'devops' },
  // System
  { id: 'jquery', format: 'Component: Short description', category: 'system' },
  { id: 'linux', format: 'subsystem: description', category: 'system' },
  // Specialized
  { id: 'semantic', format: 'type: description (closes #X)', category: 'specialized' },
  // Minimal
  { id: 'plain', format: 'Description', category: 'minimal' },
];

const CATEGORY_ORDER: readonly StyleDefinition['category'][] = [
  'popular',
  'framework',
  'devops',
  'system',
  'specialized',
  'minimal',
];

// Group styles by category
function groupStylesByCategory(
  allStyles: readonly StyleDefinition[]
): Map<StyleDefinition['category'], StyleDefinition[]> {
  const grouped = new Map<StyleDefinition['category'], StyleDefinition[]>();

  for (const category of CATEGORY_ORDER) {
    const categoryStyles = allStyles.filter((style) => style.category === category);
    if (categoryStyles.length > 0) {
      grouped.set(category, categoryStyles);
    }
  }

  return grouped;
}

export function registerConfigCommands(context: vscode.ExtensionContext): void {
  // Command to select language model
  const selectModelDisposable = vscode.commands.registerCommand(
    'git-commit-generator.selectModel',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      const translation = ConfigManager.getTranslation();
      let allModels: vscode.LanguageModelChat[] | undefined;

      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: translation.messages.fetchingModels,
          cancellable: false,
        },
        async () => {
          try {
            allModels = await vscode.lm.selectChatModels({});
          } catch (error) {
            void NotificationManager.showError(
              translation.messages.errorFetchingModels,
              'Fetching available language models failed',
              error
            );
          }
        }
      );

      if (!allModels) {
        return;
      }

      if (allModels.length === 0) {
        await showNoModelsWarning();
        return;
      }

      await promptModelSelection(allModels, scopeUri);
    }
  );

  // Command to open settings
  const openSettingsDisposable = vscode.commands.registerCommand(
    'git-commit-generator.openSettings',
    async () => {
      await vscode.commands.executeCommand(
        'workbench.action.openSettings',
        EXTENSION_SETTINGS_QUERY
      );
    }
  );

  // Command to refresh/check available models and open selector
  const refreshModelsDisposable = vscode.commands.registerCommand(
    'git-commit-generator.refreshModels',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      const translation = ConfigManager.getTranslation();
      // Clear the cache once to force a fresh model fetch
      LLMManager.clearModelCache();

      let models: vscode.LanguageModelChat[] | undefined;
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: translation.messages.refreshingModels,
          cancellable: false,
        },
        async () => {
          try {
            models = await vscode.lm.selectChatModels({});

            if (models.length > 0) {
              // Populate the cache with the freshly fetched models
              LLMManager.cacheModels(models);
              LogManager.info('Available language models refreshed');
            }
          } catch (error) {
            void NotificationManager.showError(
              translation.messages.errorRefreshingModels,
              'Refreshing available language models failed',
              error
            );
          }
        }
      );

      if (!models) {
        return;
      }

      if (models.length === 0) {
        await showNoModelsWarning();
        return;
      }

      // Open the model selector directly with the freshly fetched models
      await promptModelSelection(models, scopeUri);
    }
  );

  // Command to select commit style
  const selectStyleDisposable = vscode.commands.registerCommand(
    'git-commit-generator.selectStyle',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      const config = vscode.workspace.getConfiguration('gitCommitGenerator', scopeUri);
      const currentStyle = ConfigManager.getConfig(scopeUri).style;
      const translation = ConfigManager.getTranslation();

      const groupedStyles = groupStylesByCategory(styles);
      const quickPickItems: (vscode.QuickPickItem & { styleId?: CommitStyle })[] = [];

      groupedStyles.forEach((categoryStyles, categoryKey) => {
        quickPickItems.push({
          label: translation.categories[categoryKey],
          kind: vscode.QuickPickItemKind.Separator,
        });

        for (const style of categoryStyles) {
          const styleLabel = translation.styles[style.id];
          quickPickItems.push({
            label: styleLabel,
            description: style.format,
            detail:
              style.id === currentStyle
                ? `$(check) ${formatMessage(translation.messages.currentStyle, styleLabel)}`
                : '',
            styleId: style.id,
          });
        }
      });

      const selected = await vscode.window.showQuickPick(quickPickItems, {
        placeHolder: translation.messages.selectStyle,
        title: translation.messages.selectStyleTitle,
        ignoreFocusOut: true,
        matchOnDescription: true,
      });

      if (!selected?.styleId) {
        return;
      }

      const target = resolveConfigTarget(config, 'style', scopeUri);
      try {
        await config.update('style', selected.styleId, target);
        LogManager.info(`Commit style selected (${selected.styleId})`);
      } catch (error) {
        void NotificationManager.showError(
          translation.messages.configSaveFailed,
          'Saving commit style failed',
          error
        );
      }
    }
  );

  // Command to toggle gitmojis (Command Palette & keybindings)
  const toggleGitmojisDisposable = vscode.commands.registerCommand(
    'git-commit-generator.toggleGitmojis',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      const currentValue = ConfigManager.getConfig(scopeUri).useGitmojis;
      await setUseGitmojis(!currentValue, scopeUri);
    }
  );

  // Explicit enable/disable gitmoji commands for SCM overflow menu state
  const enableGitmojisDisposable = vscode.commands.registerCommand(
    'git-commit-generator.enableGitmojis',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      await setUseGitmojis(true, scopeUri);
    }
  );

  const disableGitmojisDisposable = vscode.commands.registerCommand(
    'git-commit-generator.disableGitmojis',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      await setUseGitmojis(false, scopeUri);
    }
  );

  // Command to report an issue or request a feature with non-sensitive metadata preview
  const reportIssueDisposable = vscode.commands.registerCommand(
    'git-commit-generator.reportIssue',
    async (source?: unknown) => {
      const scopeUri = ConfigManager.resolveScopeUri(source);
      const translation = ConfigManager.getTranslation();
      const config = ConfigManager.getConfig(scopeUri);
      const rawVersion = (context.extension.packageJSON as { version?: unknown } | undefined)
        ?.version;
      const extensionVersion =
        typeof rawVersion === 'string' && rawVersion.trim().length > 0
          ? rawVersion.trim()
          : 'unknown';

      const metadata: IssueReportMetadata = {
        extensionVersion,
        vscodeVersion: vscode.version,
        os: process.platform,
        commitStyle: config.style,
        commitLanguage: config.language,
      };

      const metadataSummary = formatIssueMetadataSummary(metadata);
      const selection = await vscode.window.showInformationMessage(
        translation.messages.reportIssueTitle,
        {
          modal: true,
          detail: formatMessage(translation.messages.reportIssuePreview, metadataSummary),
        },
        translation.messages.reportIssueOpen
      );

      if (selection === translation.messages.reportIssueOpen) {
        await vscode.env.openExternal(vscode.Uri.parse(buildIssueReportUrl(metadata)));
      }
    }
  );

  context.subscriptions.push(
    selectModelDisposable,
    openSettingsDisposable,
    refreshModelsDisposable,
    selectStyleDisposable,
    toggleGitmojisDisposable,
    enableGitmojisDisposable,
    disableGitmojisDisposable,
    reportIssueDisposable
  );
}
