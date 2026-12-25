import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import {
  DEFAULT_RECENT_COMMITS_COUNT,
  GitDiff,
  GitDiffStats,
  MAX_RECENT_COMMITS_COUNT,
  MIN_RECENT_COMMITS_COUNT,
} from './types';
import { createGlobMatcher, filterDiffSections } from './glob';
import { LogManager } from './logger';

const execFileAsync = promisify(execFile);

// Constants
const GIT_COMMAND_TIMEOUT_MS = 30000;
const GIT_VERSION_MAX_BUFFER = 64 * 1024;
const EXEC_MAX_BUFFER = 8 * 1024 * 1024; // 8MB, comfortably above preferred diff sizes
const UNTRACKED_DIFF_CONCURRENCY = 4;
const MAX_UNTRACKED_FILE_BYTES = 1024 * 1024; // 1MB per untracked/unborn file
const MAX_UNTRACKED_FILES = 100;
const MAX_UNTRACKED_TOTAL_DIFF_BYTES = 4 * 1024 * 1024; // 4MB total untracked diff output
const MAX_PATHSPEC_ARGS = 256;
const MAX_PATHSPEC_BYTES = 16 * 1024;

const SAFE_GIT_DIFF_CONFIG_ARGS = [
  '-c',
  'color.ui=false',
  '-c',
  'core.quotepath=false',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.relative=false',
] as const;

const SAFE_GIT_DIFF_FLAGS = [
  '--no-color',
  '--src-prefix=a/',
  '--dst-prefix=b/',
  '--no-ext-diff',
  '--no-textconv',
  '--submodule=short',
] as const;

/**
 * Coerce the recentCommitsCount setting into a safe integer for `execFile` git CLI arguments.
 * Falls back to the default on NaN/garbage, clamps to 0..MAX.
 */
export function sanitizeRecentCommitsCount(value: unknown): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) {
    return DEFAULT_RECENT_COMMITS_COUNT;
  }
  return Math.min(Math.max(Math.round(parsed), MIN_RECENT_COMMITS_COUNT), MAX_RECENT_COMMITS_COUNT);
}

export interface GitApiRepository {
  rootUri: vscode.Uri;
  inputBox?: { value: string };
}

export interface GitApi {
  git?: { path?: string };
  repositories: GitApiRepository[];
  getRepository?: (uri: vscode.Uri) => GitApiRepository | null | undefined;
  openRepository?: (uri: vscode.Uri) => Thenable<GitApiRepository | null | undefined>;
}

interface GitCommandError extends Error {
  code?: number | string;
  stdout?: string;
}

interface ChangedFileEntry {
  paths: string[];
}

function createAbortError(): Error {
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  (error as NodeJS.ErrnoException).code = 'ABORT_ERR';
  return error;
}

function isAbortError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  const code = (error as NodeJS.ErrnoException).code;
  return error.name === 'AbortError' || code === 'ABORT_ERR';
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw createAbortError();
  }
}

function normalizePathForComparison(fsPath: string): string {
  const slashNormalized = fsPath.replace(/\\/g, '/');
  const trimmed = slashNormalized.replace(/\/+$/, '') || '/';
  return process.platform === 'win32' || process.platform === 'darwin'
    ? trimmed.toLowerCase()
    : trimmed;
}

function tryRealpath(fsPath: string): string {
  try {
    return fs.realpathSync(fsPath);
  } catch {
    const segments: string[] = [];
    let current = path.resolve(fsPath);
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) {
        return fsPath;
      }
      segments.unshift(path.basename(current));
      current = parent;
      try {
        return path.join(fs.realpathSync(current), ...segments);
      } catch {
        continue;
      }
    }
  }
}

function isNormalizedPathInside(target: string, root: string): boolean {
  if (target === root) {
    return true;
  }
  if (root === '/') {
    return target.startsWith('/');
  }
  return target.startsWith(`${root}/`);
}

function isSamePath(leftFsPath: string, rightFsPath: string): boolean {
  if (normalizePathForComparison(leftFsPath) === normalizePathForComparison(rightFsPath)) {
    return true;
  }
  return (
    normalizePathForComparison(tryRealpath(leftFsPath)) ===
    normalizePathForComparison(tryRealpath(rightFsPath))
  );
}

function isSameOrInside(targetFsPath: string, rootFsPath: string): boolean {
  const directTarget = normalizePathForComparison(targetFsPath);
  const directRoot = normalizePathForComparison(rootFsPath);
  if (isNormalizedPathInside(directTarget, directRoot)) {
    return true;
  }
  const realTarget = normalizePathForComparison(tryRealpath(targetFsPath));
  const realRoot = normalizePathForComparison(tryRealpath(rootFsPath));
  return isNormalizedPathInside(realTarget, realRoot);
}

function deduplicatePaths(paths: string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];

  for (const rawPath of paths) {
    const key = normalizePathForComparison(tryRealpath(rawPath));
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(rawPath);
    }
  }

  return unique;
}

function parseNameStatusZ(output: string): ChangedFileEntry[] {
  const tokens = output.split('\0');
  const entries: ChangedFileEntry[] = [];
  let i = 0;

  while (i < tokens.length) {
    const status = tokens[i++];
    if (!status) {
      continue;
    }

    if (status.startsWith('R') || status.startsWith('C')) {
      const oldPath = tokens[i++];
      const newPath = tokens[i++];
      if (oldPath && newPath) {
        entries.push({ paths: [oldPath, newPath] });
      }
    } else {
      const filePath = tokens[i++];
      if (filePath) {
        entries.push({ paths: [filePath] });
      }
    }
  }

  return entries;
}

function fitsPathspecBudget(pathspecs: readonly string[]): boolean {
  if (pathspecs.length > MAX_PATHSPEC_ARGS) {
    return false;
  }
  let totalBytes = 0;
  for (const spec of pathspecs) {
    totalBytes += Buffer.byteLength(spec, 'utf8') + 1;
    if (totalBytes > MAX_PATHSPEC_BYTES) {
      return false;
    }
  }
  return true;
}

function chunkPathspecGroups(groups: readonly string[][]): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let currentBytes = 0;

  for (const group of groups) {
    const uniqueSpecs = [...new Set(group)];
    const groupBytes = uniqueSpecs.reduce(
      (sum, spec) => sum + Buffer.byteLength(spec, 'utf8') + 1,
      0
    );

    if (
      current.length > 0 &&
      (current.length + uniqueSpecs.length > MAX_PATHSPEC_ARGS ||
        currentBytes + groupBytes > MAX_PATHSPEC_BYTES)
    ) {
      chunks.push(current);
      current = [];
      currentBytes = 0;
    }

    current.push(...uniqueSpecs);
    currentBytes += groupBytes;
  }

  if (current.length > 0) {
    chunks.push(current);
  }

  return chunks;
}

async function runGit(
  args: string[],
  cwd?: string,
  acceptedExitCodes: number[] = [0],
  signal?: AbortSignal
): Promise<string> {
  throwIfAborted(signal);
  const gitExecutable = await GitManager.resolveGitPath();
  throwIfAborted(signal);

  try {
    const { stdout } = await execFileAsync(gitExecutable, args, {
      cwd,
      timeout: GIT_COMMAND_TIMEOUT_MS,
      maxBuffer: EXEC_MAX_BUFFER,
      encoding: 'utf8',
      signal,
    });
    return stdout;
  } catch (error) {
    if (signal?.aborted || isAbortError(error)) {
      throw error;
    }

    const gitError = error as GitCommandError;
    if (
      typeof gitError.code === 'number' &&
      acceptedExitCodes.includes(gitError.code) &&
      typeof gitError.stdout === 'string'
    ) {
      return gitError.stdout;
    }
    throw error;
  }
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  mapper: (value: T) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  throwIfAborted(signal);
  if (values.length === 0) {
    return [];
  }

  const results = new Array<R>(values.length);
  let nextIndex = 0;

  const workers = Array.from(
    { length: Math.min(concurrency, values.length) },
    async () => {
      for (;;) {
        throwIfAborted(signal);
        const index = nextIndex++;
        if (index >= values.length) {
          return;
        }
        results[index] = await mapper(values[index]);
      }
    }
  );

  await Promise.all(workers);
  return results;
}

export class GitManager {
  private static cachedGitPath: string | undefined;
  private cwd: string;

  constructor(cwd: string) {
    this.cwd = cwd;
  }

  static clearCachedGitPath(): void {
    this.cachedGitPath = undefined;
  }

  /**
   * Resolve the Git executable path from `vscode.git` v1 API, cached and falling back to `'git'`.
   */
  static async resolveGitPath(): Promise<string> {
    if (this.cachedGitPath !== undefined) {
      return this.cachedGitPath;
    }

    const git = await this.getGitApi();
    const apiGitPath = git?.git?.path;
    if (typeof apiGitPath === 'string' && apiGitPath.trim().length > 0) {
      this.cachedGitPath = apiGitPath;
      return this.cachedGitPath;
    }

    if (!vscode.extensions.getExtension('vscode.git')) {
      this.cachedGitPath = 'git';
    }

    return 'git';
  }

  /**
   * Find the git repository root in the current workspace
   */
  static async findGitRepositories(): Promise<string[]> {
    const git = await this.getGitApi();
    if (git?.repositories.length) {
      return deduplicatePaths(git.repositories.map((repository) => repository.rootUri.fsPath));
    }

    const workspaceFolders = vscode.workspace.workspaceFolders;
    if (!workspaceFolders || workspaceFolders.length === 0) {
      return [];
    }

    const fileFolders = workspaceFolders.filter((folder) => folder.uri.scheme === 'file');
    if (fileFolders.length === 0) {
      return [];
    }

    // Try to find git root in parallel for all file-backed workspace folders
    const roots = await Promise.all(
      fileFolders.map(async (folder) => {
        try {
          const rawRoot = (
            await runGit(['rev-parse', '--show-toplevel'], folder.uri.fsPath)
          ).trim();
          return rawRoot ? vscode.Uri.file(rawRoot).fsPath : undefined;
        } catch (error) {
          const gitError = error as GitCommandError;
          // Exit code 128 is expected when a workspace folder is not a git repository
          if (gitError.code !== 128) {
            LogManager.error('Git repository root resolution failed', error);
          }
          return undefined;
        }
      })
    );

    return deduplicatePaths(roots.filter((root): root is string => Boolean(root)));
  }

  static resolveRepositoryRoot(
    repositoryRoots: string[],
    preferredUri?: vscode.Uri
  ): string | undefined {
    if (preferredUri?.scheme === 'file') {
      const preferredPath = preferredUri.fsPath;
      const containingRoots = repositoryRoots
        .filter((root) => isSameOrInside(preferredPath, root))
        .sort(
          (left, right) =>
            normalizePathForComparison(right).length - normalizePathForComparison(left).length
        );

      if (containingRoots.length > 0) {
        return containingRoots[0];
      }
    }

    return repositoryRoots.length === 1 ? repositoryRoots[0] : undefined;
  }

  /**
   * Check if git is available in the system
   */
  static async isGitAvailable(): Promise<boolean> {
    try {
      const gitExecutable = await this.resolveGitPath();
      await execFileAsync(gitExecutable, ['--version'], {
        timeout: 5000,
        maxBuffer: GIT_VERSION_MAX_BUFFER,
      });
      return true;
    } catch {
      return false;
    }
  }

  private static async getGitApi(): Promise<GitApi | undefined> {
    try {
      const gitExtension = vscode.extensions.getExtension('vscode.git');
      if (!gitExtension) {
        return undefined;
      }

      if (!gitExtension.isActive) {
        await gitExtension.activate();
      }

      return gitExtension.exports.getAPI(1) as GitApi;
    } catch (error) {
      LogManager.error('VS Code Git extension API lookup failed', error);
      return undefined;
    }
  }

  static resolveRepository(
    git: GitApi,
    preferredUri?: vscode.Uri
  ): GitApiRepository | undefined {
    if (!preferredUri || preferredUri.scheme !== 'file') {
      return git.repositories.length === 1 ? git.repositories[0] : undefined;
    }

    if (git.getRepository) {
      const directMatch = git.getRepository(preferredUri);
      if (directMatch) {
        return directMatch;
      }
    }

    const exactMatch = git.repositories.find((repository) =>
      isSamePath(repository.rootUri.fsPath, preferredUri.fsPath)
    );
    if (exactMatch) {
      return exactMatch;
    }

    const containingRepositories = git.repositories.filter((repository) =>
      isSameOrInside(preferredUri.fsPath, repository.rootUri.fsPath)
    );

    if (containingRepositories.length > 0) {
      return containingRepositories.sort(
        (left, right) =>
          normalizePathForComparison(right.rootUri.fsPath).length -
          normalizePathForComparison(left.rootUri.fsPath).length
      )[0];
    }

    return undefined;
  }

  /**
   * Check whether the repository has any staged changes before exclusion filtering.
   */
  async hasStagedChanges(signal?: AbortSignal): Promise<boolean> {
    const output = await runGit(
      [
        '-c',
        'color.ui=false',
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.relative=false',
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--staged',
        '--name-only',
        '-z',
      ],
      this.cwd,
      [0],
      signal
    );

    return output.split('\0').some((entry) => entry.length > 0);
  }

  /**
   * Check whether HEAD resolves to a commit. Returns false only on an unborn HEAD
   * (git exit code 1); rethrows fatal git, filesystem, timeout, and abort errors.
   */
  async hasHead(signal?: AbortSignal): Promise<boolean> {
    try {
      await runGit(['rev-parse', '--verify', '--quiet', 'HEAD'], this.cwd, [0], signal);
      return true;
    } catch (error) {
      if (!isAbortError(error) && (error as GitCommandError).code === 1) {
        return false;
      }
      throw error;
    }
  }

  /**
   * Get a diff for the given scope ('staged' = staged changes only,
   * 'all' = all changes relative to HEAD including unstaged).
   * Paths matching excludePatterns (glob, e.g. `**\/package-lock.json`)
   * are pre-filtered via Git pathspecs and dropped from the diff before stats are computed.
   * Returns undefined when the resulting diff is empty;
   * throws when the git command fails so the caller can report the real error.
   */
  async getDiff(
    scope: 'staged' | 'all',
    excludePatterns: string[] = [],
    signal?: AbortSignal
  ): Promise<GitDiff | undefined> {
    throwIfAborted(signal);
    let diffOutput: string;

    if (scope === 'staged') {
      diffOutput = await this.getTrackedDiff('--staged', excludePatterns, signal);
    } else {
      const hasHead = await this.hasHead(signal);
      if (hasHead) {
        diffOutput = await this.getTrackedDiff('HEAD', excludePatterns, signal);
        const untrackedDiff = await this.getUntrackedDiff(excludePatterns, signal);
        if (untrackedDiff) {
          diffOutput = [diffOutput.replace(/\n+$/, ''), untrackedDiff]
            .filter(Boolean)
            .join('\n');
        }
      } else {
        diffOutput = await this.getUnbornRepositoryDiff(excludePatterns, signal);
      }
    }

    const filtered = filterDiffSections(diffOutput, excludePatterns);

    if (!filtered.trim()) {
      return undefined;
    }

    const stats = GitManager.computeStatsFromDiff(filtered);
    if (stats.filesChanged === 0) {
      return undefined;
    }

    return {
      content: filtered,
      stats,
    };
  }

  /**
   * Compute diff stats directly from unified diff content
   * (exact, unlike parsing the `--stat` summary line).
   */
  static computeStatsFromDiff(diff: string): GitDiffStats {
    let filesChanged = 0;
    let insertions = 0;
    let deletions = 0;
    let inHunk = false;

    for (const rawLine of diff.split('\n')) {
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      if (line.startsWith('diff --git ')) {
        filesChanged++;
        inHunk = false;
      } else if (line.startsWith('@@ ')) {
        inHunk = true;
      } else if (!inHunk) {
        continue;
      } else if (line.startsWith('+')) {
        insertions++;
      } else if (line.startsWith('-')) {
        deletions++;
      }
    }

    return { filesChanged, insertions, deletions };
  }

  /**
   * Get recent commits for context
   */
  async getRecentCommits(count: number, signal?: AbortSignal): Promise<string[]> {
    const safeCount = sanitizeRecentCommitsCount(count);
    if (safeCount === 0) {
      return [];
    }

    throwIfAborted(signal);

    try {
      if (!(await this.hasHead(signal))) {
        return [];
      }

      const stdout = await runGit(
        [
          '-c',
          'color.ui=false',
          'log',
          '--no-color',
          '--no-decorate',
          '--no-show-signature',
          '--format=%h %s',
          '-n',
          String(safeCount),
        ],
        this.cwd,
        [0],
        signal
      );

      return stdout
        .split('\n')
        .map((line) => (line.endsWith('\r') ? line.slice(0, -1) : line))
        .filter((line) => line.length > 0);
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) {
        throw error;
      }
      LogManager.error('Recent Git commit lookup failed', error);
      return [];
    }
  }

  private async getTrackedDiff(
    diffTarget: '--staged' | 'HEAD',
    excludePatterns: string[],
    signal?: AbortSignal
  ): Promise<string> {
    const baseDiffArgs = [
      ...SAFE_GIT_DIFF_CONFIG_ARGS,
      'diff',
      ...SAFE_GIT_DIFF_FLAGS,
      diffTarget,
    ];

    const hasActivePatterns = excludePatterns.some((pattern) => pattern.trim().length > 0);
    if (!hasActivePatterns) {
      return runGit([...baseDiffArgs, '--'], this.cwd, [0], signal);
    }

    const statusOutput = await runGit(
      [
        '-c',
        'color.ui=false',
        '-c',
        'core.quotepath=false',
        '-c',
        'diff.relative=false',
        'diff',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        '--name-status',
        '-z',
        diffTarget,
        '--',
      ],
      this.cwd,
      [0],
      signal
    );

    const entries = parseNameStatusZ(statusOutput);
    if (entries.length === 0) {
      return '';
    }

    const isExcluded = createGlobMatcher(excludePatterns);
    const excludedPaths = new Set<string>();
    const includedEntryGroups: string[][] = [];

    for (const entry of entries) {
      if (entry.paths.some((filePath) => isExcluded(filePath))) {
        for (const filePath of entry.paths) {
          excludedPaths.add(filePath);
        }
      } else {
        includedEntryGroups.push(entry.paths.map((filePath) => `:(literal)${filePath}`));
      }
    }

    if (includedEntryGroups.length === 0) {
      return '';
    }

    if (excludedPaths.size === 0) {
      return runGit([...baseDiffArgs, '--'], this.cwd, [0], signal);
    }

    const excludePathspecs = [...excludedPaths].map(
      (filePath) => `:(literal,exclude)${filePath}`
    );
    if (fitsPathspecBudget(excludePathspecs)) {
      return runGit([...baseDiffArgs, '--', '.', ...excludePathspecs], this.cwd, [0], signal);
    }

    const chunks = chunkPathspecGroups(includedEntryGroups);
    const parts: string[] = [];
    for (const chunk of chunks) {
      const output = await runGit([...baseDiffArgs, '--', ...chunk], this.cwd, [0], signal);
      const trimmed = output.replace(/\n+$/, '');
      if (trimmed) {
        parts.push(trimmed);
      }
    }
    return parts.join('\n');
  }

  private async getUntrackedDiff(
    excludePatterns: string[],
    signal?: AbortSignal
  ): Promise<string> {
    const output = await runGit(
      ['-c', 'core.quotepath=false', 'ls-files', '--others', '--exclude-standard', '-z'],
      this.cwd,
      [0],
      signal
    );
    return this.getPathsAsNewFileDiff(output, excludePatterns, signal);
  }

  private async getUnbornRepositoryDiff(
    excludePatterns: string[],
    signal?: AbortSignal
  ): Promise<string> {
    const output = await runGit(
      [
        '-c',
        'core.quotepath=false',
        'ls-files',
        '--cached',
        '--others',
        '--exclude-standard',
        '-z',
      ],
      this.cwd,
      [0],
      signal
    );
    return this.getPathsAsNewFileDiff(output, excludePatterns, signal);
  }

  private async getPathsAsNewFileDiff(
    nulSeparatedPaths: string,
    excludePatterns: string[],
    signal?: AbortSignal
  ): Promise<string> {
    throwIfAborted(signal);
    const isExcluded = createGlobMatcher(excludePatterns);

    const eligiblePaths = [
      ...new Set(
        nulSeparatedPaths
          .split('\0')
          .filter(Boolean)
          .filter((filePath) => !isExcluded(filePath))
      ),
    ];

    let skippedByFileCount = 0;
    let skippedOversized = 0;
    let skippedByTotalCap = 0;
    let totalDiffBytes = 0;

    const paths = eligiblePaths.length > MAX_UNTRACKED_FILES
      ? ((skippedByFileCount = eligiblePaths.length - MAX_UNTRACKED_FILES),
        eligiblePaths.slice(0, MAX_UNTRACKED_FILES))
      : eligiblePaths;

    const rootUri = vscode.Uri.file(this.cwd);

    const sections = await mapWithConcurrency(
      paths,
      UNTRACKED_DIFF_CONCURRENCY,
      async (filePath) => {
        throwIfAborted(signal);

        if (totalDiffBytes >= MAX_UNTRACKED_TOTAL_DIFF_BYTES) {
          skippedByTotalCap++;
          return '';
        }

        let stat: vscode.FileStat;
        try {
          stat = await vscode.workspace.fs.stat(
            vscode.Uri.joinPath(rootUri, ...filePath.split('/'))
          );
        } catch {
          return '';
        }

        const isDirectory = (stat.type & vscode.FileType.Directory) !== 0;
        const isSymbolicLink = (stat.type & vscode.FileType.SymbolicLink) !== 0;
        const isRegularFile = (stat.type & vscode.FileType.File) !== 0;
        if (isDirectory || isSymbolicLink || !isRegularFile) {
          return '';
        }

        if (stat.size > MAX_UNTRACKED_FILE_BYTES) {
          skippedOversized++;
          return '';
        }

        const diffTarget = filePath === '-' ? './-' : filePath;
        let section: string;
        try {
          section = await runGit(
            [
              ...SAFE_GIT_DIFF_CONFIG_ARGS,
              'diff',
              ...SAFE_GIT_DIFF_FLAGS,
              '--no-index',
              '--',
              '/dev/null',
              diffTarget,
            ],
            this.cwd,
            [0, 1],
            signal
          );
        } catch (error) {
          if (signal?.aborted || isAbortError(error)) {
            throw error;
          }
          LogManager.warn(
            `Skipped untracked file diff due to error (${LogManager.describeError(error)})`
          );
          return '';
        }

        const sectionBytes = Buffer.byteLength(section, 'utf8');
        if (totalDiffBytes + sectionBytes > MAX_UNTRACKED_TOTAL_DIFF_BYTES) {
          skippedByTotalCap++;
          return '';
        }
        totalDiffBytes += sectionBytes;

        return section;
      },
      signal
    );

    if (skippedOversized > 0 || skippedByFileCount > 0 || skippedByTotalCap > 0) {
      LogManager.info(
        `Skipped untracked files due to diff limits (oversized: ${skippedOversized}, fileCountCap: ${skippedByFileCount}, totalSizeCap: ${skippedByTotalCap})`
      );
    }

    return sections
      .filter(Boolean)
      .join('\n')
      .replace(/\n+$/, '');
  }

  /**
   * Set commit message in the Git SCM input box
   */
  async setCommitMessage(message: string): Promise<boolean> {
    try {
      const git = await GitManager.getGitApi();
      if (!git) {
        LogManager.error('VS Code Git extension API is unavailable');
        return false;
      }

      const repoUri = vscode.Uri.file(this.cwd);
      let repo = GitManager.resolveRepository(git, repoUri);
      if (!repo && typeof git.openRepository === 'function') {
        repo = (await git.openRepository(repoUri)) ?? undefined;
      }
      if (!repo) {
        LogManager.error('No matching Git repository is available for the target path');
        return false;
      }

      if (!repo.inputBox) {
        LogManager.error('The target Git SCM input is unavailable');
        return false;
      }

      repo.inputBox.value = message;
      return true;
    } catch (error) {
      LogManager.error('Writing the Git SCM input failed', error);
      return false;
    }
  }
}
