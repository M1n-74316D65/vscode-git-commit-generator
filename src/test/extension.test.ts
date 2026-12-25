import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { pathToFileURL } from 'url';
import { suite, test } from 'mocha';
import * as vscode from 'vscode';
import {
  ConfigManager,
  extractPreferredUri,
  migrateLegacyState,
  resolveConfigTarget,
} from '../config';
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
import { formatMessage, getTranslation } from '../i18n';
import {
  COMMIT_STYLES,
  DEFAULT_BODY_THRESHOLD,
  DEFAULT_EXCLUDE_FILES,
  DEFAULT_MODEL_FAMILY,
  DEFAULT_RECENT_COMMITS_COUNT,
  MAX_BODY_THRESHOLD,
  MAX_RECENT_COMMITS_COUNT,
  MIN_BODY_THRESHOLD,
  MIN_RECENT_COMMITS_COUNT,
  SUPPORTED_LANGUAGES,
} from '../types';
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

interface VerifyVsixModule {
  verifyVsixBuffer: (
    buffer: Buffer,
    options?: {
      repoRoot?: string;
      sourceManifest?: Record<string, unknown>;
      expectedEntries?: string[];
    }
  ) => { size: number; fileCount: number; files: string[] };
}

const loadEsmModule = new Function('url', 'return import(url)') as (
  url: string
) => Promise<VerifyVsixModule>;

function buildStoredZip(files: ReadonlyArray<{ name: string; content: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, 'utf8');
    const data = file.content;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(0, 8);
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(0, 14);
    localHeader.writeUInt32LE(data.length, 18);
    localHeader.writeUInt32LE(data.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);
    localParts.push(localHeader, nameBuf, data);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(0, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(0, 16);
    centralHeader.writeUInt32LE(data.length, 20);
    centralHeader.writeUInt32LE(data.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);
    centralParts.push(centralHeader, nameBuf);

    offset += localHeader.length + nameBuf.length + data.length;
  }

  const centralDirSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8);
  eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(centralDirSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function makeFakePng(width: number, height: number): Buffer {
  const png = Buffer.alloc(24);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png, 0);
  png.writeUInt32BE(13, 8);
  png.write('IHDR', 12, 'ascii');
  png.writeUInt32BE(width, 16);
  png.writeUInt32BE(height, 20);
  return png;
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
    // Out-of-workspace scopeUri must not return WorkspaceFolder (which throws on update)
    const outsideUri = vscode.Uri.file('/nonexistent-outside-workspace-dir/file.ts');
    assert.strictEqual(
      resolveConfigTarget(
        makeConfig({ workspaceFolderValue: 'a', workspaceValue: 'b', globalValue: 'c' }),
        'style',
        outsideUri
      ),
      vscode.ConfigurationTarget.Workspace
    );
    assert.strictEqual(
      resolveConfigTarget(makeConfig({ workspaceFolderValue: 'a', globalValue: 'c' }), 'style', outsideUri),
      vscode.ConfigurationTarget.Global
    );
  });

  test('extractPreferredUri and resolveScopeUri handle file URIs, SCM arguments, and workspace fallbacks', () => {
    const fileUri = vscode.Uri.file('/repo/src/index.ts');
    const outputUri = vscode.Uri.parse('output:extension-output-1');
    const untitledUri = vscode.Uri.parse('untitled:Untitled-1');
    const repoRootUri = vscode.Uri.file('/repo');
    const resourceUri = vscode.Uri.file('/repo/src/app.ts');

    assert.strictEqual(extractPreferredUri(fileUri), fileUri);
    assert.strictEqual(extractPreferredUri(outputUri), undefined);
    assert.strictEqual(extractPreferredUri(untitledUri), undefined);
    assert.strictEqual(extractPreferredUri({ rootUri: repoRootUri }), repoRootUri);
    assert.strictEqual(extractPreferredUri({ resourceUri }), resourceUri);
    assert.strictEqual(extractPreferredUri({ rootUri: outputUri }), undefined);
    assert.strictEqual(extractPreferredUri({ resourceUri: untitledUri }), undefined);
    assert.strictEqual(extractPreferredUri(null), undefined);
    assert.strictEqual(extractPreferredUri('invalid'), undefined);
    assert.strictEqual(extractPreferredUri(outputUri, fileUri), fileUri);

    const folderA: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file('/ws/a'),
      name: 'a',
      index: 0,
    };
    const folderB: vscode.WorkspaceFolder = {
      uri: vscode.Uri.file('/ws/b'),
      name: 'b',
      index: 1,
    };
    const virtualFolder: vscode.WorkspaceFolder = {
      uri: vscode.Uri.parse('vscode-vfs://github/owner/repo'),
      name: 'virtual',
      index: 2,
    };

    assert.strictEqual(
      ConfigManager.resolveScopeUri(repoRootUri, [folderA, folderB], fileUri),
      repoRootUri
    );
    assert.strictEqual(
      ConfigManager.resolveScopeUri(undefined, [folderA, folderB], fileUri),
      fileUri
    );
    assert.strictEqual(
      ConfigManager.resolveScopeUri(undefined, [folderA], outputUri),
      folderA.uri
    );
    assert.strictEqual(
      ConfigManager.resolveScopeUri(undefined, [folderA, virtualFolder], undefined),
      folderA.uri
    );
    assert.strictEqual(
      ConfigManager.resolveScopeUri(undefined, [folderA, folderB], undefined),
      undefined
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

  test('engine floor matches @types/vscode and CI/publish workflows', () => {
    const root = path.resolve(__dirname, '../..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const engineRange: string = manifest.engines.vscode;
    assert.match(engineRange, /^\^\d+\.\d+\.\d+$/);
    const engineFloor = engineRange.slice(1);
    assert.strictEqual(manifest.devDependencies['@types/vscode'], engineFloor);

    const ciWorkflow = fs.readFileSync(path.join(root, '.github/workflows/ci.yml'), 'utf8');
    const publishWorkflow = fs.readFileSync(
      path.join(root, '.github/workflows/publish.yml'),
      'utf8'
    );
    assert.ok(ciWorkflow.includes(`"${engineFloor}"`), 'ci.yml must test engine floor');
    assert.ok(publishWorkflow.includes(`"${engineFloor}"`), 'publish.yml must test engine floor');
    assert.ok(publishWorkflow.includes('concurrency:'), 'publish.yml must serialize publish runs');
    assert.ok(
      publishWorkflow.includes("github.event_name == 'push' && github.ref_type == 'tag'") &&
        publishWorkflow.includes("github.event_name == 'workflow_dispatch' && inputs.publish == true"),
      'publish.yml must guard dry-run workflow_dispatch on tags'
    );
  });

  test('verifyVsixBuffer enforces exact allowlist, manifest parity, icon dimensions, and doc hygiene', async () => {
    const root = path.resolve(__dirname, '../..');
    const verifyModule = await loadEsmModule(
      pathToFileURL(path.join(root, 'scripts/verify-vsix.mjs')).href
    );
    const sourceManifest = {
      name: 'demo-ext',
      publisher: 'demo-pub',
      version: '1.2.3',
      main: './out/extension.js',
      icon: 'resources/icon.png',
      engines: { vscode: '^1.90.0' },
      extensionKind: ['workspace'],
      capabilities: { untrustedWorkspaces: { supported: false } },
      contributes: {
        commands: [{ command: 'demo.run' }],
        menus: { 'scm/title': [{ command: 'demo.run' }] },
        configuration: { properties: { 'demo.flag': { type: 'boolean' } } },
      },
    };
    const baseFiles = [
      { name: '[Content_Types].xml', content: Buffer.from('<Types/>') },
      { name: 'extension.vsixmanifest', content: Buffer.from('<PackageManifest/>') },
      { name: 'extension/package.json', content: Buffer.from(JSON.stringify(sourceManifest)) },
      { name: 'extension/readme.md', content: Buffer.from('# Demo\n') },
      { name: 'extension/changelog.md', content: Buffer.from('# Changelog\n') },
      { name: 'extension/LICENSE.txt', content: Buffer.from('MIT') },
      { name: 'extension/resources/icon.png', content: makeFakePng(128, 128) },
      { name: 'extension/out/extension.js', content: Buffer.from('') },
    ];
    const expectedEntries = baseFiles.map((file) => file.name);
    const opts = { repoRoot: root, sourceManifest, expectedEntries };

    // Valid synthetic VSIX passes
    const validResult = verifyModule.verifyVsixBuffer(buildStoredZip(baseFiles), opts);
    assert.strictEqual(validResult.fileCount, baseFiles.length);

    // Unexpected dot-directory leak fails
    assert.throws(
      () =>
        verifyModule.verifyVsixBuffer(
          buildStoredZip([
            ...baseFiles,
            { name: 'extension/.muse/worktrees/leak.json', content: Buffer.from('{}') },
          ]),
          opts
        ),
      /Forbidden file|Unexpected file/
    );

    // Stale JS file outside exact allowlist fails
    assert.throws(
      () =>
        verifyModule.verifyVsixBuffer(
          buildStoredZip([
            ...baseFiles,
            { name: 'extension/out/stale.js', content: Buffer.from('') },
          ]),
          opts
        ),
      /Unexpected file/
    );

    // Missing required file fails
    assert.throws(
      () => verifyModule.verifyVsixBuffer(buildStoredZip(baseFiles.slice(0, -1)), opts),
      /Required file/
    );

    // Manifest version or engine mismatch fails
    const wrongVersion = baseFiles.map((file) =>
      file.name === 'extension/package.json'
        ? { ...file, content: Buffer.from(JSON.stringify({ ...sourceManifest, version: '9.9.9' })) }
        : file
    );
    assert.throws(
      () => verifyModule.verifyVsixBuffer(buildStoredZip(wrongVersion), opts),
      /version does not match/
    );

    const wrongEngine = baseFiles.map((file) =>
      file.name === 'extension/package.json'
        ? {
            ...file,
            content: Buffer.from(
              JSON.stringify({ ...sourceManifest, engines: { vscode: '^1.95.0' } })
            ),
          }
        : file
    );
    assert.throws(
      () => verifyModule.verifyVsixBuffer(buildStoredZip(wrongEngine), opts),
      /engines\.vscode does not match/
    );

    // Non-128x128 icon PNG fails
    const badIcon = baseFiles.map((file) =>
      file.name === 'extension/resources/icon.png'
        ? { ...file, content: makeFakePng(64, 64) }
        : file
    );
    assert.throws(
      () => verifyModule.verifyVsixBuffer(buildStoredZip(badIcon), opts),
      /128x128/
    );

    // Control character in changelog fails
    const badChangelog = baseFiles.map((file) =>
      file.name === 'extension/changelog.md'
        ? { ...file, content: Buffer.from('# Changelog\nBad \x07bell\n') }
        : file
    );
    assert.throws(
      () => verifyModule.verifyVsixBuffer(buildStoredZip(badChangelog), opts),
      /control character/i
    );
  });

  test('every key in en.messages, en.progress, and en.labels is referenced in runtime sources', () => {
    const sourceRoot = path.resolve(__dirname, '../../src');
    const runtimeFiles = collectRuntimeTsFiles(sourceRoot, sourceRoot).filter(
      (file) => !path.relative(sourceRoot, file).replace(/\\/g, '/').startsWith('i18n/')
    );
    const runtimeText = runtimeFiles.map((file) => fs.readFileSync(file, 'utf8')).join('\n');

    const unused: string[] = [];
    for (const section of ['messages', 'progress', 'labels'] as const) {
      for (const key of Object.keys(en[section])) {
        if (!new RegExp(`\\b${key}\\b`).test(runtimeText)) {
          unused.push(`${section}.${key}`);
        }
      }
    }

    assert.deepStrictEqual(unused, [], `Unused i18n keys: ${unused.join(', ')}`);
  });

  test('LogManager.sanitizeMessage redacts single-token HTTPS credentials and additional token formats', () => {
    const raw =
      'clone https://glpat-1234567890@gitlab.example.com/org/repo.git token=glpat-abcdef123456 slack=xoxb-12345678-abc ok=https://example.com/pkg/@vscode/vsce';
    const sanitized = LogManager.sanitizeMessage(raw);
    assert.ok(!sanitized.includes('glpat-1234567890'));
    assert.ok(sanitized.includes('https://[REDACTED]@gitlab.example.com/org/repo.git'));
    assert.ok(!sanitized.includes('glpat-abcdef123456'));
    assert.ok(!sanitized.includes('xoxb-12345678-abc'));
    assert.ok(sanitized.includes('https://example.com/pkg/@vscode/vsce'));
  });

  test('NotificationManager.showError suppresses duplicate Error objects across different messages', async () => {
    NotificationManager.resetPendingForTests();
    const originalShowError = vscode.window.showErrorMessage;
    const originalLogError = LogManager.error;
    let toastCalls = 0;
    let logCalls = 0;

    vscode.window.showErrorMessage = ((..._args: unknown[]) => {
      toastCalls++;
      return Promise.resolve(undefined);
    }) as typeof vscode.window.showErrorMessage;
    LogManager.error = () => {
      logCalls++;
    };

    try {
      const sharedError = new Error('boom');
      await NotificationManager.showError('First message', 'first log', sharedError);
      await NotificationManager.showError('Second message', 'second log', sharedError);
      assert.strictEqual(toastCalls, 1);
      assert.strictEqual(logCalls, 1);

      const freshError = new Error('boom');
      await NotificationManager.showError('Third message', 'third log', freshError);
      assert.strictEqual(toastCalls, 2);
      assert.strictEqual(logCalls, 2);
    } finally {
      vscode.window.showErrorMessage = originalShowError;
      LogManager.error = originalLogError;
      NotificationManager.resetPendingForTests();
    }
  });

  test('formatMessage substitutes placeholders in a single pass', () => {
    assert.strictEqual(formatMessage('{0} -> {1}', '{1}', 'ok'), '{1} -> ok');
    assert.strictEqual(formatMessage('{0}/{0}', 'dup'), 'dup/dup');
    assert.strictEqual(formatMessage('{0} and {2}', 'first'), 'first and {2}');
  });

  test('package.json configuration defaults, bounds, and enums match src/types.ts constants', () => {
    const root = path.resolve(__dirname, '../..');
    const manifest = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
    const properties = manifest.contributes.configuration.properties;

    assert.deepStrictEqual(properties['gitCommitGenerator.language'].enum, [
      'auto',
      ...SUPPORTED_LANGUAGES,
    ]);
    assert.deepStrictEqual(properties['gitCommitGenerator.style'].enum, [...COMMIT_STYLES]);
    assert.deepStrictEqual(properties['gitCommitGenerator.excludeFiles'].default, [
      ...DEFAULT_EXCLUDE_FILES,
    ]);
    assert.strictEqual(
      properties['gitCommitGenerator.modelFamily'].default,
      DEFAULT_MODEL_FAMILY
    );
    assert.strictEqual(
      properties['gitCommitGenerator.bodyThreshold'].default,
      DEFAULT_BODY_THRESHOLD
    );
    assert.strictEqual(
      properties['gitCommitGenerator.bodyThreshold'].minimum,
      MIN_BODY_THRESHOLD
    );
    assert.strictEqual(
      properties['gitCommitGenerator.bodyThreshold'].maximum,
      MAX_BODY_THRESHOLD
    );
    assert.strictEqual(
      properties['gitCommitGenerator.recentCommitsCount'].default,
      DEFAULT_RECENT_COMMITS_COUNT
    );
    assert.strictEqual(
      properties['gitCommitGenerator.recentCommitsCount'].minimum,
      MIN_RECENT_COMMITS_COUNT
    );
    assert.strictEqual(
      properties['gitCommitGenerator.recentCommitsCount'].maximum,
      MAX_RECENT_COMMITS_COUNT
    );
  });
});
