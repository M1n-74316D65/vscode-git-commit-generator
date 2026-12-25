export interface GitDiffStats {
  filesChanged: number;
  insertions: number;
  deletions: number;
}

export interface GitDiff {
  content: string;
  stats: GitDiffStats;
}

export const SUPPORTED_LANGUAGES = ['en', 'es', 'fr', 'de', 'it', 'pt', 'ja'] as const;
export type SupportedLanguage = (typeof SUPPORTED_LANGUAGES)[number];

export const COMMIT_STYLES = [
  'conventional',
  'angular',
  'atom',
  'eslint',
  'jquery',
  'ember',
  'linux',
  'symfony',
  'rails',
  'graphql',
  'docker',
  'karma',
  'semantic',
  'plain',
  'bitbucket',
] as const;
export type CommitStyle = (typeof COMMIT_STYLES)[number];

export const DEFAULT_EXCLUDE_FILES: readonly string[] = [
  '**/package-lock.json',
  '**/.env*',
];

export const DEFAULT_BODY_THRESHOLD = 5;
export const MIN_BODY_THRESHOLD = 1;
export const MAX_BODY_THRESHOLD = 50;

export const DEFAULT_RECENT_COMMITS_COUNT = 10;
export const MIN_RECENT_COMMITS_COUNT = 0;
export const MAX_RECENT_COMMITS_COUNT = 50;

export const DEFAULT_MODEL_FAMILY = 'gpt-4o';

export interface GenerationContext {
  diff: string;
  language: SupportedLanguage;
  style: CommitStyle;
  useGitmojis: boolean;
  recentCommits: string[];
  includeBody: boolean;
  stats: GitDiffStats;
}

export interface CommitMessage {
  subject: string;
  body?: string;
}

export interface ExtensionConfig {
  language: SupportedLanguage;
  style: CommitStyle;
  useGitmojis: boolean;
  includeBody: boolean;
  bodyThreshold: number;
  recentCommitsCount: number;
  excludeFiles: string[];
  modelFamily: string;
}
