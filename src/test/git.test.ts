import * as assert from 'assert';
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { promisify } from 'util';
import { suite, test } from 'mocha';
import * as vscode from 'vscode';
import { GitApi, GitManager, sanitizeRecentCommitsCount } from '../git';
import { resolveScopedDiff } from '../commands';

const execFileAsync = promisify(execFile);

async function runTestGit(args: string[], cwd: string): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

async function initTempRepo(prefix: string): Promise<string> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  await runTestGit(['init'], root);
  await runTestGit(['config', 'user.email', 'tests@example.com'], root);
  await runTestGit(['config', 'user.name', 'Extension Tests'], root);
  return root;
}

async function commitNoSign(cwd: string, message: string): Promise<void> {
  await runTestGit(['-c', 'commit.gpgsign=false', 'commit', '-m', message], cwd);
}

suite('Git Manager', () => {
  test('sanitizeRecentCommitsCount clamps and sanitizes input', () => {
    assert.strictEqual(sanitizeRecentCommitsCount(10), 10);
    assert.strictEqual(sanitizeRecentCommitsCount(0), 0);
    assert.strictEqual(sanitizeRecentCommitsCount(-5), 0);
    assert.strictEqual(sanitizeRecentCommitsCount(9999), 50);
    assert.strictEqual(sanitizeRecentCommitsCount(7.6), 8);
    assert.strictEqual(sanitizeRecentCommitsCount('garbage'), 10);
    assert.strictEqual(sanitizeRecentCommitsCount(NaN), 10);
    assert.strictEqual(sanitizeRecentCommitsCount(undefined), 10);
  });

  test('resolves the deepest matching repository and leaves ambiguous roots unresolved', () => {
    const roots = ['/workspace/project', '/workspace/project/packages/app', '/workspace/other'];

    assert.strictEqual(
      GitManager.resolveRepositoryRoot(
        roots,
        vscode.Uri.file('/workspace/project/packages/app/src/index.ts')
      ),
      '/workspace/project/packages/app'
    );
    assert.strictEqual(GitManager.resolveRepositoryRoot(roots), undefined);
    assert.strictEqual(
      GitManager.resolveRepositoryRoot(['/workspace/project']),
      '/workspace/project'
    );
  });

  test('resolveRepository returns undefined (not repositories[0]) when preferredUri does not match', () => {
    const repoA = { rootUri: vscode.Uri.file('/workspace/repo-a'), inputBox: { value: '' } };
    const repoB = { rootUri: vscode.Uri.file('/workspace/repo-a/nested'), inputBox: { value: '' } };
    const git: GitApi = {
      repositories: [repoA, repoB],
      getRepository: () => null,
    };

    assert.strictEqual(
      GitManager.resolveRepository(git, vscode.Uri.file('/unrelated/other/file.ts')),
      undefined
    );
    assert.strictEqual(
      GitManager.resolveRepository(git, vscode.Uri.file('/workspace/repo-a/nested/src/index.ts')),
      repoB
    );
    assert.strictEqual(
      GitManager.resolveRepository(git, vscode.Uri.file('/workspace/repo-a/README.md')),
      repoA
    );
    assert.strictEqual(GitManager.resolveRepository(git), undefined);
    assert.strictEqual(GitManager.resolveRepository({ repositories: [repoA] }), repoA);
  });

  test('computeStatsFromDiff accurately counts ++i and --- inside hunks while ignoring file headers and CRLF', () => {
    const diff = [
      'diff --git a/a.ts b/a.ts',
      '--- a/a.ts',
      '+++ b/a.ts',
      '@@ -1,3 +1,4 @@',
      ' context',
      '+++i;',
      '+added',
      '----',
      '-removed',
      'diff --git a/b.md b/b.md',
      '--- a/b.md',
      '+++ b/b.md',
      '@@ -1,2 +1,2 @@',
      '---',
      '+++',
    ].join('\r\n');
    const stats = GitManager.computeStatsFromDiff(diff);

    assert.strictEqual(stats.filesChanged, 2);
    assert.strictEqual(stats.insertions, 3); // +++i;, +added, +++
    assert.strictEqual(stats.deletions, 3); // ----, -removed, ---
  });

  test('hasHead returns false on unborn repo, true on committed repo, and throws on non-repo', async () => {
    const repoRoot = await initTempRepo('git-commit-gen-head-');
    const nonRepoRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'git-commit-gen-nonrepo-'));

    try {
      const manager = new GitManager(repoRoot);
      assert.strictEqual(await manager.hasHead(), false);

      fs.writeFileSync(path.join(repoRoot, 'init.txt'), 'hello\n');
      await runTestGit(['add', 'init.txt'], repoRoot);
      await commitNoSign(repoRoot, 'initial');

      assert.strictEqual(await manager.hasHead(), true);

      await assert.rejects(new GitManager(nonRepoRoot).hasHead());
    } finally {
      fs.rmSync(repoRoot, { recursive: true, force: true });
      fs.rmSync(nonRepoRoot, { recursive: true, force: true });
    }
  });

  test('getDiff("staged") and hasStagedChanges() handle staged files including all-excluded staged files', async () => {
    const root = await initTempRepo('git-commit-gen-staged-');

    try {
      fs.writeFileSync(path.join(root, 'base.txt'), 'v1\n');
      await runTestGit(['add', 'base.txt'], root);
      await commitNoSign(root, 'initial');

      const manager = new GitManager(root);
      assert.strictEqual(await manager.hasStagedChanges(), false);
      assert.strictEqual(await manager.getDiff('staged'), undefined);

      // Stage only an excluded .env file and also make an unstaged edit to base.txt
      fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
      await runTestGit(['add', '.env'], root);
      fs.writeFileSync(path.join(root, 'base.txt'), 'v2-unstaged\n');

      assert.strictEqual(await manager.hasStagedChanges(), true);
      assert.strictEqual(await manager.getDiff('staged', ['**/.env*']), undefined);

      // Now also stage a normal file
      fs.writeFileSync(path.join(root, 'feature.ts'), 'export const x = 1;\n');
      await runTestGit(['add', 'feature.ts'], root);

      const stagedDiff = await manager.getDiff('staged', ['**/.env*']);
      assert.ok(stagedDiff);
      assert.ok(stagedDiff.content.includes('feature.ts'));
      assert.ok(!stagedDiff.content.includes('SECRET=1'));
      assert.ok(!stagedDiff.content.includes('v2-unstaged'));
      assert.strictEqual(stagedDiff.stats.filesChanged, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('all-changes diff includes untracked files in a repository without HEAD', async () => {
    const root = await initTempRepo('git-commit-gen-unborn-');

    try {
      fs.writeFileSync(path.join(root, 'new-file.txt'), 'first line\nsecond line\n');
      fs.writeFileSync(path.join(root, '.env'), 'SECRET=hidden\n');

      const diff = await new GitManager(root).getDiff('all', ['**/.env*']);

      assert.ok(diff);
      assert.ok(diff.content.includes('new-file.txt'));
      assert.ok(diff.content.includes('+first line'));
      assert.ok(!diff.content.includes('SECRET=hidden'));
      assert.strictEqual(diff.stats.filesChanged, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('all-changes diff includes tracked edits and untracked files after the first commit', async () => {
    const root = await initTempRepo('git-commit-gen-born-');

    try {
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'before\n');
      await runTestGit(['add', 'tracked.txt'], root);
      await commitNoSign(root, 'initial');
      fs.writeFileSync(path.join(root, 'tracked.txt'), 'after\n');
      fs.writeFileSync(path.join(root, 'untracked.txt'), 'new\n');

      const diff = await new GitManager(root).getDiff('all');

      assert.ok(diff);
      assert.ok(diff.content.includes('tracked.txt'));
      assert.ok(diff.content.includes('untracked.txt'));
      assert.strictEqual(diff.stats.filesChanged, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('untracked literal "-" file, nested git repo dir, and oversized >1MB file are handled cleanly', async () => {
    const root = await initTempRepo('git-commit-gen-edge-untracked-');

    try {
      fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
      await runTestGit(['add', 'base.txt'], root);
      await commitNoSign(root, 'initial');

      // 1. Literal "-" file (must NOT hang reading stdin)
      fs.writeFileSync(path.join(root, '-'), 'dash-file-content\n');

      // 2. Untracked nested git repository directory (must be skipped cleanly)
      const nestedDir = path.join(root, 'sub');
      fs.mkdirSync(nestedDir);
      await runTestGit(['init'], nestedDir);
      fs.writeFileSync(path.join(nestedDir, 'inner.txt'), 'nested\n');

      // 3. Oversized untracked file (> 1 MB, must be skipped cleanly)
      fs.writeFileSync(path.join(root, 'huge.bin'), 'A'.repeat(1024 * 1024 + 2048));

      // 4. Normal sibling untracked file
      fs.writeFileSync(path.join(root, 'normal.txt'), 'normal-content\n');

      const diff = await new GitManager(root).getDiff('all');

      assert.ok(diff);
      assert.ok(diff.content.includes('dash-file-content'));
      assert.ok(diff.content.includes('normal-content'));
      assert.ok(!diff.content.includes('huge.bin'));
      assert.ok(!diff.content.includes('nested'));
      assert.strictEqual(diff.stats.filesChanged, 2);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('getDiff("all") resists color.ui=always, core.quotepath=true, diff.noprefix=true and excludes café/.env', async () => {
    const root = await initTempRepo('git-commit-gen-config-bypass-');

    try {
      await runTestGit(['config', 'color.ui', 'always'], root);
      await runTestGit(['config', 'core.quotepath', 'true'], root);
      await runTestGit(['config', 'diff.noprefix', 'true'], root);
      await runTestGit(['config', 'diff.mnemonicPrefix', 'true'], root);

      const cafeDir = path.join(root, 'café');
      fs.mkdirSync(cafeDir);
      fs.writeFileSync(path.join(root, '.env'), 'ROOT_SECRET=v1\n');
      fs.writeFileSync(path.join(cafeDir, '.env'), 'CAFE_SECRET=v1\n');
      fs.writeFileSync(path.join(cafeDir, 'code.ts'), 'export const v = 1;\n');
      await runTestGit(['add', '.'], root);
      await commitNoSign(root, 'initial');

      // Modify tracked .env, tracked café/.env, and tracked café/code.ts
      fs.writeFileSync(path.join(root, '.env'), 'ROOT_SECRET=v2\n');
      fs.writeFileSync(path.join(cafeDir, '.env'), 'CAFE_SECRET=v2\n');
      fs.writeFileSync(path.join(cafeDir, 'code.ts'), 'export const v = 2;\n');

      const diff = await new GitManager(root).getDiff('all', ['**/.env*']);

      assert.ok(diff);
      assert.ok(diff.content.includes('export const v = 2;'));
      assert.ok(!diff.content.includes('ROOT_SECRET'));
      assert.ok(!diff.content.includes('CAFE_SECRET'));
      assert.ok(!/\x1b\[/.test(diff.content), 'diff output should not contain ANSI escape codes');
      assert.strictEqual(diff.stats.filesChanged, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('getRecentCommits returns [] on unborn repo and strips ANSI/ref decorations on committed repo', async () => {
    const root = await initTempRepo('git-commit-gen-log-');

    try {
      await runTestGit(['config', 'color.ui', 'always'], root);
      await runTestGit(['config', 'log.decorate', 'full'], root);
      await runTestGit(['config', 'log.showSignature', 'true'], root);

      const manager = new GitManager(root);
      assert.deepStrictEqual(await manager.getRecentCommits(5), []);

      fs.writeFileSync(path.join(root, 'a.txt'), '1\n');
      await runTestGit(['add', 'a.txt'], root);
      await commitNoSign(root, 'feat: first commit');

      fs.writeFileSync(path.join(root, 'a.txt'), '2\n');
      await runTestGit(['add', 'a.txt'], root);
      await commitNoSign(root, 'fix: second commit');

      const commits = await manager.getRecentCommits(5);
      assert.strictEqual(commits.length, 2);
      assert.ok(commits[0].endsWith('fix: second commit'));
      assert.ok(commits[1].endsWith('feat: first commit'));
      for (const line of commits) {
        assert.ok(!/\x1b\[/.test(line), `Unexpected ANSI code in commit line: ${line}`);
        assert.ok(!line.includes('HEAD ->'), `Unexpected ref decoration in commit line: ${line}`);
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('getDiff honors AbortController cancellation', async () => {
    const root = await initTempRepo('git-commit-gen-abort-');

    try {
      fs.writeFileSync(path.join(root, 'file.txt'), 'hello\n');
      const controller = new AbortController();
      controller.abort();

      await assert.rejects(
        new GitManager(root).getDiff('all', [], controller.signal),
        (error: unknown) =>
          error instanceof Error &&
          (error.name === 'AbortError' || (error as NodeJS.ErrnoException).code === 'ABORT_ERR')
      );
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('resolveRepositoryRoot matches deleted descendant paths inside a symlinked repository root', () => {
    const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'git-commit-gen-symlink-root-'));
    const realRoot = path.join(tmpParent, 'real-repo');
    const symlinkRoot = path.join(tmpParent, 'link-repo');
    fs.mkdirSync(realRoot);
    fs.symlinkSync(realRoot, symlinkRoot, 'dir');

    try {
      const missingDescendant = vscode.Uri.file(path.join(symlinkRoot, 'deleted', 'missing.ts'));
      assert.strictEqual(
        GitManager.resolveRepositoryRoot([realRoot], missingDescendant),
        realRoot
      );
    } finally {
      fs.rmSync(tmpParent, { recursive: true, force: true });
    }
  });

  test('resolveRepository ignores non-file URIs and falls back only for a single repository', () => {
    const repoA = { rootUri: vscode.Uri.file('/workspace/repo-a'), inputBox: { value: '' } };
    const repoB = { rootUri: vscode.Uri.file('/workspace/repo-b'), inputBox: { value: '' } };
    const outputUri = vscode.Uri.parse('output:extension-output-logs');

    assert.strictEqual(
      GitManager.resolveRepository({ repositories: [repoA] }, outputUri),
      repoA
    );
    assert.strictEqual(
      GitManager.resolveRepository({ repositories: [repoA, repoB] }, outputUri),
      undefined
    );
  });

  test('setCommitMessage opens an unopened repository via git.openRepository when available', async () => {
    const repoRoot = path.join(os.tmpdir(), 'git-commit-gen-open-repo');
    const openedRepo = {
      rootUri: vscode.Uri.file(repoRoot),
      inputBox: { value: '' },
    };
    let openCalledWith: string | undefined;
    const fakeGitApi: GitApi = {
      repositories: [],
      openRepository: async (uri: vscode.Uri) => {
        openCalledWith = uri.fsPath;
        return openedRepo;
      },
    };
    const originalGetExtension = vscode.extensions.getExtension;
    vscode.extensions.getExtension = ((id: string) => {
      if (id === 'vscode.git') {
        return {
          isActive: true,
          exports: { getAPI: () => fakeGitApi },
        } as unknown as vscode.Extension<unknown>;
      }
      return originalGetExtension(id);
    }) as typeof vscode.extensions.getExtension;

    try {
      const ok = await new GitManager(repoRoot).setCommitMessage('feat: opened repo');
      assert.strictEqual(ok, true);
      assert.strictEqual(openCalledWith, repoRoot);
      assert.strictEqual(openedRepo.inputBox.value, 'feat: opened repo');
    } finally {
      vscode.extensions.getExtension = originalGetExtension;
    }
  });

  test('getDiff("all") skips untracked symlinks pointing to excluded secret files', async () => {
    const root = await initTempRepo('git-commit-gen-symlink-untracked-');

    try {
      fs.writeFileSync(path.join(root, 'base.txt'), 'base\n');
      await runTestGit(['add', 'base.txt'], root);
      await commitNoSign(root, 'initial');

      fs.writeFileSync(path.join(root, '.env'), 'SECRET=top_secret\n');
      fs.symlinkSync(path.join(root, '.env'), path.join(root, 'notes.txt'));
      fs.writeFileSync(path.join(root, 'visible.txt'), 'safe\n');

      const diff = await new GitManager(root).getDiff('all', ['**/.env*']);
      assert.ok(diff);
      assert.ok(diff.content.includes('visible.txt'));
      assert.ok(!diff.content.includes('notes.txt'));
      assert.ok(!diff.content.includes('SECRET=top_secret'));
      assert.strictEqual(diff.stats.filesChanged, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('getDiff("all") batches includePathspecs beyond 256 files without leaking excluded files', async () => {
    const root = await initTempRepo('git-commit-gen-batch-pathspec-');

    try {
      const excludedDir = path.join(root, 'excluded');
      const includedDir = path.join(root, 'src');
      fs.mkdirSync(excludedDir);
      fs.mkdirSync(includedDir);

      const fileCount = 266;
      for (let i = 0; i < fileCount; i++) {
        fs.writeFileSync(path.join(excludedDir, `f-${i}.log`), `old-secret-${i}\n`);
        fs.writeFileSync(path.join(includedDir, `f-${i}.ts`), `export const n${i} = 0;\n`);
      }
      await runTestGit(['add', '.'], root);
      await commitNoSign(root, 'initial bulk files');

      for (let i = 0; i < fileCount; i++) {
        fs.writeFileSync(path.join(excludedDir, `f-${i}.log`), `new-secret-${i}\n`);
        fs.writeFileSync(path.join(includedDir, `f-${i}.ts`), `export const n${i} = 1;\n`);
      }

      const diff = await new GitManager(root).getDiff('all', ['excluded/**']);
      assert.ok(diff);
      assert.strictEqual(diff.stats.filesChanged, fileCount);
      assert.ok(!diff.content.includes('new-secret-'));
      assert.ok(diff.content.includes('src/f-0.ts'));
      assert.ok(diff.content.includes(`src/f-${fileCount - 1}.ts`));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('resolveScopedDiff handles auto, allStagedExcluded, staged, and empty scopes', async () => {
    const root = await initTempRepo('git-commit-gen-scoped-diff-');

    try {
      fs.writeFileSync(path.join(root, 'base.txt'), 'v1\n');
      await runTestGit(['add', 'base.txt'], root);
      await commitNoSign(root, 'initial');

      const manager = new GitManager(root);

      // Nothing staged and clean working tree
      const emptyStaged = await resolveScopedDiff('staged', manager, ['**/.env*']);
      assert.deepStrictEqual(emptyStaged, { kind: 'empty', scope: 'staged' });
      const emptyAuto = await resolveScopedDiff('auto', manager, ['**/.env*']);
      assert.deepStrictEqual(emptyAuto, { kind: 'empty', scope: 'all' });

      // Unstaged edit only -> auto falls through to 'all'
      fs.writeFileSync(path.join(root, 'base.txt'), 'v2-unstaged\n');
      const autoAll = await resolveScopedDiff('auto', manager, ['**/.env*']);
      assert.strictEqual(autoAll.kind, 'diff');
      if (autoAll.kind === 'diff') {
        assert.strictEqual(autoAll.scope, 'all');
        assert.ok(autoAll.diff.content.includes('v2-unstaged'));
      }

      // Only excluded file staged + unstaged edit -> auto and staged return allStagedExcluded
      fs.writeFileSync(path.join(root, '.env'), 'SECRET=1\n');
      await runTestGit(['add', '.env'], root);
      const autoExcluded = await resolveScopedDiff('auto', manager, ['**/.env*']);
      assert.deepStrictEqual(autoExcluded, { kind: 'allStagedExcluded' });
      const stagedExcluded = await resolveScopedDiff('staged', manager, ['**/.env*']);
      assert.deepStrictEqual(stagedExcluded, { kind: 'allStagedExcluded' });

      // Non-excluded staged file -> auto picks staged only
      fs.writeFileSync(path.join(root, 'feat.ts'), 'export const a = 1;\n');
      await runTestGit(['add', 'feat.ts'], root);
      const autoStaged = await resolveScopedDiff('auto', manager, ['**/.env*']);
      assert.strictEqual(autoStaged.kind, 'diff');
      if (autoStaged.kind === 'diff') {
        assert.strictEqual(autoStaged.scope, 'staged');
        assert.ok(autoStaged.diff.content.includes('feat.ts'));
        assert.ok(!autoStaged.diff.content.includes('v2-unstaged'));
        assert.ok(!autoStaged.diff.content.includes('SECRET=1'));
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
