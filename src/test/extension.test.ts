import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { suite, test } from 'mocha';
import * as vscode from 'vscode';
import { ConfigManager, migrateLegacyState, resolveConfigTarget } from '../config';
import {
  buildIssueReportUrl,
  formatIssueMetadataSummary,
  IssueReportMetadata,
} from '../config-commands';
import {
  releaseGenerationLock,
  resolveScope,
  tryAcquireGenerationLock,
} from '../commands';
import { getTranslation } from '../i18n';
import { en } from '../i18n/en';
import { es } from '../i18n/es';
import { LogManager } from '../logger';
import { NotificationAction, NotificationManager } from '../notifications';

function collectRuntimeTsFiles(dir: string, root: string): string[] {
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (path.relative(root, fullPath) === 'test') {
        continue;
      }
      results.push(...collectRuntimeTsFiles(fullPath, root));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      results.push(fullPath);
    }
  }
  return results;
}

function flattenStringLeaves(
  obj: Record<string, unknown>,
  prefix = ''
): Map<string, string> {
  const leaves = new Map<string, string>();
  for (const [key, value] of Object.entries(obj)) {
    const fullKey = prefix ? `${prefix}.${key}` : key;
    if (typeof value === 'string') {
      leaves.set(fullKey, value);
    } else if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      for (const [childKey, childVal] of flattenStringLeaves(
        value as Record<string, unknown>,
        fullKey
      )) {
        leaves.set(childKey, childVal);
      }
    }
  }
  return leaves;
}

function extractPlaceholders(text: string): string[] {
  return [...new Set(Array.from(text.matchAll(/\{\d+\}/g), (match) => match[0]))].sort();
}

suite('Git Commit Generator', () => {
  test('registers contributed commands', async () => {
    const extension = vscode.extensions.getExtension('m1n.vscode-llm-api-git-commit-generator');

    assert.ok(extension);
    await extension.activate();

    const commands = await vscode.commands.getCommands(true);

    const manifest = extension.packageJSON as {
      contributes: { commands: Array<{ command: string }> };
    };
    for (const contribution of manifest.contributes.commands) {
      assert.ok(commands.includes(contribution.command), `${contribution.command} is not registered`);
    }
  });

  test('manifest uses only stable, supported workspace capabilities', () => {
    const root = path.resolve(__dirname, '../..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));

    assert.strictEqual(manifest.enabledApiProposals, undefined);
    assert.strictEqual(manifest.contributes.menus['scm/inputBox'], undefined);
    assert.deepStrictEqual(manifest.extensionKind, ['workspace']);
    assert.strictEqual(manifest.capabilities.untrustedWorkspaces.supported, false);
    assert.strictEqual(manifest.capabilities.virtualWorkspaces.supported, false);
  });

  test('manifest SCM title, gitmojis, reportIssue, resource scope, and command gating match spec', () => {
    const root = path.resolve(__dirname, '../..');
    const manifestText = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const manifest = JSON.parse(manifestText);
    const commands: Array<{ command: string; enablement?: string }> = manifest.contributes.commands;
    const scmTitle: Array<{ command: string; group?: string; when?: string; toggled?: unknown }> =
      manifest.contributes.menus['scm/title'];
    const commandPalette: Array<{ command: string; when?: string }> =
      manifest.contributes.menus.commandPalette;

    // Only generation is inline in scm/title
    const inline = scmTitle.filter((item) => item.group === 'navigation');
    assert.deepStrictEqual(
      inline.map((item) => item.command),
      ['git-commit-generator.generate']
    );

    // Zero invalid `toggled` properties on scm/title menu entries
    for (const item of scmTitle) {
      assert.strictEqual(
        Object.prototype.hasOwnProperty.call(item, 'toggled'),
        false,
        `scm/title item ${item.command} must not use toggled`
      );
    }

    // enableGitmojis and disableGitmojis are when-gated in scm/title and hidden in commandPalette
    const enableGitmojis = scmTitle.find(
      (item) => item.command === 'git-commit-generator.enableGitmojis'
    );
    const disableGitmojis = scmTitle.find(
      (item) => item.command === 'git-commit-generator.disableGitmojis'
    );
    assert.ok(enableGitmojis, 'enableGitmojis missing from scm/title');
    assert.ok(disableGitmojis, 'disableGitmojis missing from scm/title');
    assert.ok(enableGitmojis.when?.includes('!config.gitCommitGenerator.useGitmojis'));
    assert.ok(disableGitmojis.when?.includes('config.gitCommitGenerator.useGitmojis'));
    assert.ok(!disableGitmojis.when?.includes('!config.gitCommitGenerator.useGitmojis'));

    const hiddenEnable = commandPalette.find(
      (item) => item.command === 'git-commit-generator.enableGitmojis'
    );
    const hiddenDisable = commandPalette.find(
      (item) => item.command === 'git-commit-generator.disableGitmojis'
    );
    assert.strictEqual(hiddenEnable?.when, 'false');
    assert.strictEqual(hiddenDisable?.when, 'false');

    // reportIssue is contributed in commands and scm/title
    assert.ok(
      commands.some((cmd) => cmd.command === 'git-commit-generator.reportIssue'),
      'reportIssue missing from contributes.commands'
    );
    assert.ok(
      scmTitle.some((item) => item.command === 'git-commit-generator.reportIssue'),
      'reportIssue missing from scm/title'
    );

    // All 8 configuration settings use scope: "resource"
    const properties: Record<string, { scope?: string }> =
      manifest.contributes.configuration.properties;
    const propKeys = Object.keys(properties);
    assert.strictEqual(propKeys.length, 8);
    for (const key of propKeys) {
      assert.strictEqual(
        properties[key].scope,
        'resource',
        `Configuration property ${key} must have scope: "resource"`
      );
    }

    // Zero gitOpenRepositoryCount gating anywhere in manifest
    assert.strictEqual(
      manifestText.includes('gitOpenRepositoryCount'),
      false,
      'package.json must not gate commands on gitOpenRepositoryCount'
    );
  });

  test('manifest localization catalogs contain the same referenced keys', () => {
    const root = path.resolve(__dirname, '../..');
    const manifestText = fs.readFileSync(path.join(root, 'package.json'), 'utf8');
    const english = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.json'), 'utf8'));
    const spanish = JSON.parse(fs.readFileSync(path.join(root, 'package.nls.es.json'), 'utf8'));
    const referenced = new Set(
      Array.from(manifestText.matchAll(/%([^%]+)%/g), (match) => match[1])
    );

    assert.deepStrictEqual(Object.keys(spanish).sort(), Object.keys(english).sort());
    assert.deepStrictEqual([...referenced].sort(), Object.keys(english).sort());
  });

  test('runtime sources (recursively including src/i18n/) use Output Channel logger instead of console methods', () => {
    const sourceRoot = path.resolve(__dirname, '../../src');
    const runtimeFiles = collectRuntimeTsFiles(sourceRoot, sourceRoot);
    const relativeFiles = runtimeFiles.map((file) =>
      path.relative(sourceRoot, file).replace(/\\/g, '/')
    );

    assert.ok(
      relativeFiles.includes('i18n/en.ts') && relativeFiles.includes('i18n/es.ts'),
      'Recursive scan must include src/i18n/ files'
    );

    for (const file of runtimeFiles) {
      const content = fs.readFileSync(file, 'utf8');
      assert.ok(
        !/console\.(?:log|warn|error|info|debug|trace)\b/.test(content),
        `${path.relative(sourceRoot, file)} uses console output`
      );
    }
  });

  test('returns a supported language when auto-detecting and loads active translation', () => {
    const language = ConfigManager.getLanguage();
    assert.ok(['en', 'es', 'fr', 'de', 'it', 'pt', 'ja'].includes(language));

    const translation = ConfigManager.getTranslation();
    assert.ok(translation.messages.generating.length > 0);
    assert.ok(translation.messages.selectStyleTitle.length > 0);
  });

  test('getTranslation safely falls back to English for prototype property names', () => {
    for (const unsafeKey of ['constructor', 'toString', '__proto__', 'valueOf', 'hasOwnProperty']) {
      assert.strictEqual(getTranslation(unsafeKey), en);
      assert.strictEqual(ConfigManager.getTranslation(unsafeKey), en);
    }
    assert.strictEqual(getTranslation('es'), es);
    assert.strictEqual(getTranslation('en'), en);
  });

  test('en.ts and es.ts have 100% recursive key and placeholder parity', () => {
    const enLeaves = flattenStringLeaves(en as unknown as Record<string, unknown>);
    const esLeaves = flattenStringLeaves(es as unknown as Record<string, unknown>);

    assert.ok(enLeaves.size > 50, 'Expected full catalog of translation keys');
    assert.deepStrictEqual([...esLeaves.keys()].sort(), [...enLeaves.keys()].sort());

    for (const [key, enValue] of enLeaves) {
      const esValue = esLeaves.get(key);
      assert.ok(typeof esValue === 'string' && esValue.trim().length > 0, `Empty es value for ${key}`);
      assert.ok(enValue.trim().length > 0, `Empty en value for ${key}`);
      assert.deepStrictEqual(
        extractPlaceholders(esValue),
        extractPlaceholders(enValue),
        `Placeholder mismatch for i18n key "${key}"`
      );
    }
  });

  test('resolveConfigTarget prefers WorkspaceFolder > Workspace > Global', () => {
    const makeConfig = (inspected: unknown) =>
      ({ inspect: () => inspected }) as unknown as vscode.WorkspaceConfiguration;

    assert.strictEqual(
      resolveConfigTarget(makeConfig({ workspaceFolderValue: 'a', workspaceValue: 'b', globalValue: 'c' }), 'style'),
      vscode.ConfigurationTarget.WorkspaceFolder
    );
    assert.strictEqual(
      resolveConfigTarget(makeConfig({ workspaceValue: 'b', globalValue: 'c' }), 'style'),
      vscode.ConfigurationTarget.Workspace
    );
    assert.strictEqual(
      resolveConfigTarget(makeConfig({ globalValue: 'c' }), 'style'),
      vscode.ConfigurationTarget.Global
    );
    assert.strictEqual(
      resolveConfigTarget(makeConfig(undefined), 'style'),
      vscode.ConfigurationTarget.Global
    );
  });

  test('migrateLegacyState awaits globalState.update before deleting modelId and tolerates rejections', async () => {
    // 1. Happy path: verify strict ordering (globalState.update finishes before config.update('modelId'))
    const events: string[] = [];
    const values = new Map<string, unknown>();
    const globalState = {
      get: (key: string) => values.get(key),
      update: async (key: string, value: unknown) => {
        events.push(`globalState.start:${key}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
        values.set(key, value);
        events.push(`globalState.end:${key}`);
      },
    } as unknown as vscode.Memento;
    const config = {
      get: (key: string, defaultValue: unknown) => (key === 'modelId' ? 'legacy-model' : defaultValue),
      inspect: (key: string) =>
        key === 'modelId' || key === 'hasShownWelcome' || key === 'notificationLevel'
          ? { globalValue: true }
          : undefined,
      update: async (key: string) => {
        events.push(`config.update:${key}`);
      },
    } as unknown as vscode.WorkspaceConfiguration;

    await migrateLegacyState(globalState, config);

    assert.strictEqual(values.get('modelId'), 'legacy-model');
    assert.strictEqual(events[0], 'globalState.start:modelId');
    assert.strictEqual(events[1], 'globalState.end:modelId');
    assert.strictEqual(events[2], 'config.update:modelId');
    assert.ok(events.includes('config.update:hasShownWelcome'));
    assert.ok(events.includes('config.update:notificationLevel'));

    // 2. When config.update rejects: does NOT throw and still attempts remaining cleanup keys
    const attemptedConfigUpdates: string[] = [];
    const rejectingConfig = {
      get: (key: string, defaultValue: unknown) => (key === 'modelId' ? 'legacy-model-2' : defaultValue),
      inspect: (key: string) =>
        key === 'modelId' || key === 'hasShownWelcome' ? { globalValue: true } : undefined,
      update: async (key: string) => {
        attemptedConfigUpdates.push(key);
        throw new Error('settings file is read-only');
      },
    } as unknown as vscode.WorkspaceConfiguration;
    const freshValues = new Map<string, unknown>();
    const freshGlobalState = {
      get: (key: string) => freshValues.get(key),
      update: async (key: string, value: unknown) => {
        freshValues.set(key, value);
      },
    } as unknown as vscode.Memento;

    await migrateLegacyState(freshGlobalState, rejectingConfig);
    assert.strictEqual(freshValues.get('modelId'), 'legacy-model-2');
    assert.deepStrictEqual(attemptedConfigUpdates, ['modelId', 'hasShownWelcome']);

    // 3. When globalState.update rejects: does NOT throw and does NOT delete legacy modelId from config
    const deletedKeysOnStateFail: string[] = [];
    const rejectingGlobalState = {
      get: () => undefined,
      update: async () => {
        throw new Error('globalState unavailable');
      },
    } as unknown as vscode.Memento;
    const configPreservingModelId = {
      get: (key: string, defaultValue: unknown) => (key === 'modelId' ? 'preserve-me' : defaultValue),
      inspect: (key: string) =>
        key === 'modelId' || key === 'hasShownWelcome' ? { globalValue: true } : undefined,
      update: async (key: string) => {
        deletedKeysOnStateFail.push(key);
      },
    } as unknown as vscode.WorkspaceConfiguration;

    await migrateLegacyState(rejectingGlobalState, configPreservingModelId);
    assert.ok(!deletedKeysOnStateFail.includes('modelId'));
    assert.ok(deletedKeysOnStateFail.includes('hasShownWelcome'));
  });

  test('LogManager.describeError normalizes unknown names/codes and sanitizeMessage strips controls and redacts tokens', () => {
    // Allowlisted names & codes
    assert.strictEqual(LogManager.describeError(new TypeError('bad')), 'TypeError');
    const enoent = Object.assign(new Error('missing'), { code: 'ENOENT' });
    assert.strictEqual(LogManager.describeError(enoent), 'Error:ENOENT');
    const exit128 = Object.assign(new Error('git failed'), { code: 128 });
    assert.strictEqual(LogManager.describeError(exit128), 'Error:128');

    // Unknown error names and unknown codes -> UnknownError
    const customErr = Object.assign(new Error('secret details'), {
      name: 'LeakyInternalError',
      code: 'SECRET_TOKEN_CODE',
    });
    assert.strictEqual(LogManager.describeError(customErr), 'UnknownError:UnknownError');

    const badExitCode = Object.assign(new Error('bad code'), { code: 9999 });
    assert.strictEqual(LogManager.describeError(badExitCode), 'Error:UnknownError');
    assert.strictEqual(LogManager.describeError('raw string error'), 'UnknownError');

    // sanitizeMessage strips newlines/control chars and redacts secrets
    const raw =
      'Line1\r\nLine2\t\x00\x1b[31m https://alice:s3cr3t@example.com/repo Bearer abc.def.ghi ghp_1234567890abcdef github_pat_1234567890 sk-1234567890abcdef';
    const sanitized = LogManager.sanitizeMessage(raw);
    assert.ok(!/[\x00-\x1f\x7f]/.test(sanitized), 'Control chars and newlines must be stripped');
    assert.ok(!sanitized.includes('alice:s3cr3t'));
    assert.ok(sanitized.includes('https://[REDACTED]@example.com/repo'));
    assert.ok(!sanitized.includes('abc.def.ghi'));
    assert.ok(sanitized.includes('Bearer [REDACTED]'));
    assert.ok(!sanitized.includes('ghp_1234567890abcdef'));
    assert.ok(!sanitized.includes('github_pat_1234567890'));
    assert.ok(!sanitized.includes('sk-1234567890abcdef'));
  });

  test('NotificationManager deduplicates concurrent identical messages and cleans up pending set on rejection', async () => {
    NotificationManager.resetPendingForTests();
    const internal = NotificationManager as unknown as {
      pendingErrors: Set<string>;
      showDeduped: (
        pending: Set<string>,
        message: string,
        actions: readonly NotificationAction[],
        display: (text: string, ...items: string[]) => Thenable<string | undefined>
      ) => Promise<void>;
    };

    try {
      // 1. Concurrent deduplication
      let displayCalls = 0;
      let resolveToast!: (value: string | undefined) => void;
      const deferredDisplay = () => {
        displayCalls++;
        return new Promise<string | undefined>((resolve) => {
          resolveToast = resolve;
        });
      };

      const first = internal.showDeduped(internal.pendingErrors, 'Same error', [], deferredDisplay);
      const duplicate = internal.showDeduped(internal.pendingErrors, 'Same error', [], deferredDisplay);

      assert.strictEqual(displayCalls, 1);
      assert.strictEqual(internal.pendingErrors.has('Same error'), true);

      await duplicate; // Duplicate resolves immediately without displaying again
      resolveToast(undefined);
      await first;
      assert.strictEqual(internal.pendingErrors.has('Same error'), false);

      // 2. Async rejection cleans up pending set and does not reject caller
      let rejectCalls = 0;
      await internal.showDeduped(internal.pendingErrors, 'Rejecting toast', [], () => {
        rejectCalls++;
        return Promise.reject(new Error('UI host closed'));
      });
      assert.strictEqual(rejectCalls, 1);
      assert.strictEqual(internal.pendingErrors.has('Rejecting toast'), false);

      // Subsequent call with the same message is NOT stuck deduplicated
      await internal.showDeduped(internal.pendingErrors, 'Rejecting toast', [], () => {
        rejectCalls++;
        return Promise.resolve(undefined);
      });
      assert.strictEqual(rejectCalls, 2);
      assert.strictEqual(internal.pendingErrors.has('Rejecting toast'), false);

      // 3. Synchronous throw cleans up pending set
      await internal.showDeduped(internal.pendingErrors, 'Sync throw toast', [], () => {
        throw new Error('sync display failure');
      });
      assert.strictEqual(internal.pendingErrors.has('Sync throw toast'), false);
    } finally {
      NotificationManager.resetPendingForTests();
    }
  });

  test('formatIssueMetadataSummary and buildIssueReportUrl include only minimal non-sensitive metadata', () => {
    const metadata: IssueReportMetadata = {
      extensionVersion: '1.3.1',
      vscodeVersion: '1.90.0',
      os: 'darwin',
      commitStyle: 'conventional',
      commitLanguage: 'en',
    };

    const summary = formatIssueMetadataSummary(metadata);
    assert.deepStrictEqual(summary.split('\n'), [
      'Extension version: 1.3.1',
      'VS Code version: 1.90.0',
      'OS: darwin',
      'Commit style: conventional',
      'Commit language: en',
    ]);

    const url = buildIssueReportUrl(metadata);
    const parsed = new URL(url);
    assert.strictEqual(
      `${parsed.origin}${parsed.pathname}`,
      'https://github.com/M1n-74316D65/vscode-git-commit-generator/issues/new'
    );
    assert.deepStrictEqual([...parsed.searchParams.keys()], ['body']);

    const body = parsed.searchParams.get('body') ?? '';
    assert.ok(body.includes(summary));
    assert.ok(!body.includes(process.cwd()), 'Issue URL must not leak local workspace path');
  });

  test('resolveScope maps auto to staged when staged changes exist', () => {
    assert.strictEqual(resolveScope('auto', true), 'staged');
    assert.strictEqual(resolveScope('auto', false), 'all');
    assert.strictEqual(resolveScope('staged', false), 'staged');
    assert.strictEqual(resolveScope('all', true), 'all');
  });

  test('single-flight generation lock', () => {
    assert.strictEqual(tryAcquireGenerationLock(), true);
    assert.strictEqual(tryAcquireGenerationLock(), false);
    releaseGenerationLock();
    assert.strictEqual(tryAcquireGenerationLock(), true);
    releaseGenerationLock();
  });
});
