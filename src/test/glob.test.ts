import * as assert from 'assert';
import { performance } from 'perf_hooks';
import { suite, test } from 'mocha';
import {
  createGlobMatcher,
  filterDiffSections,
  matchesGlob,
  normalizeGlobPattern,
} from '../glob';
import { GitManager } from '../git';

suite('Glob Matcher & Diff Section Filtering', () => {
  test('matchesGlob supports **, * and ?', () => {
    assert.ok(matchesGlob('**/package-lock.json', 'package-lock.json'));
    assert.ok(matchesGlob('**/package-lock.json', 'a/b/package-lock.json'));
    assert.ok(!matchesGlob('**/package-lock.json', 'a/b/package.json'));
    assert.ok(matchesGlob('**/.env*', '.env'));
    assert.ok(matchesGlob('**/.env*', 'config/.env.local'));
    assert.ok(matchesGlob('src/*.ts', 'src/index.ts'));
    assert.ok(!matchesGlob('src/*.ts', 'src/deep/index.ts'));
    assert.ok(matchesGlob('src/?.ts', 'src/a.ts'));
    assert.ok(!matchesGlob('src/?.ts', 'src/ab.ts'));
    assert.ok(matchesGlob('src/**', 'src/a/b/c.ts'));
  });

  test('matchesGlob handles mid-segment **/ without swallowing the slash', () => {
    assert.strictEqual(matchesGlob('foo**/bar', 'foo/bar'), true);
    assert.strictEqual(matchesGlob('foo**/bar', 'foo123/bar'), true);
    assert.strictEqual(matchesGlob('foo**/bar', 'foo123/nested/bar'), true);
    assert.strictEqual(matchesGlob('foo**/bar', 'foobar'), false);
  });

  test('normalizeGlobPattern and matchesGlob handle trailing slash, ./, /, Windows \\, and untrimmed patterns', () => {
    // Trailing slash expands to directory glob
    assert.strictEqual(normalizeGlobPattern('dist/'), 'dist/**');
    assert.ok(matchesGlob('dist/', 'dist/index.js'));
    assert.ok(matchesGlob('dist/', 'dist/nested/chunk.js'));
    assert.ok(!matchesGlob('dist/', 'src/dist/index.js'));

    // Leading ./ and leading /
    assert.strictEqual(normalizeGlobPattern('./.env'), '.env');
    assert.ok(matchesGlob('./.env', '.env'));
    assert.ok(matchesGlob('./.env', './.env'));
    assert.strictEqual(normalizeGlobPattern('/dist/**'), 'dist/**');
    assert.ok(matchesGlob('/dist/**', 'dist/bundle.js'));

    // Windows backslashes in pattern and path
    assert.strictEqual(normalizeGlobPattern('src\\gen\\**'), 'src/gen/**');
    assert.ok(matchesGlob('src\\gen\\**', 'src/gen/schema.ts'));
    assert.ok(matchesGlob('src/gen/**', 'src\\gen\\schema.ts'));
    assert.ok(matchesGlob('dist\\', 'dist\\app.js'));

    // Untrimmed and degenerate patterns
    assert.strictEqual(normalizeGlobPattern('   **/.env*   '), '**/.env*');
    assert.ok(matchesGlob('   **/.env*   ', 'secrets/.env.prod'));
    assert.strictEqual(normalizeGlobPattern('   '), '');
    assert.strictEqual(normalizeGlobPattern('.'), '');
    assert.strictEqual(normalizeGlobPattern('./'), '');
    assert.ok(!matchesGlob('   ', 'anything.ts'));
    assert.ok(!matchesGlob('.', 'anything.ts'));
  });

  test('createGlobMatcher compiles patterns once and handles empty patterns', () => {
    const emptyMatcher = createGlobMatcher(['', '   ', '.']);
    assert.strictEqual(emptyMatcher('.env'), false);

    const matcher = createGlobMatcher([' dist/ ', './.env', 'src\\gen\\**']);
    assert.strictEqual(matcher('dist/a/b.js'), true);
    assert.strictEqual(matcher('.env'), true);
    assert.strictEqual(matcher('src/gen/types.ts'), true);
    assert.strictEqual(matcher('src/index.ts'), false);
  });

  test('matchesGlob is immune to ReDoS backtracking (< 50 ms on adversarial inputs)', () => {
    const start1 = performance.now();
    const matched1 = matchesGlob('*a*a*a*a*a*a*a*a*b', 'a'.repeat(60));
    const elapsed1 = performance.now() - start1;

    assert.strictEqual(matched1, false);
    assert.ok(elapsed1 < 50, `Expected < 50ms for *a*...*b, got ${elapsed1.toFixed(2)}ms`);

    const start2 = performance.now();
    const matched2 = matchesGlob('**/*a*a*a*a*a*a*a*a*b', 'dir/' + 'a'.repeat(60));
    const elapsed2 = performance.now() - start2;

    assert.strictEqual(matched2, false);
    assert.ok(elapsed2 < 50, `Expected < 50ms for **/*a*...*b, got ${elapsed2.toFixed(2)}ms`);
  });

  test('filterDiffSections drops sections matching exclude patterns', () => {
    const diff = [
      'diff --git a/src/app.ts b/src/app.ts',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1 +1 @@',
      '+code',
      'diff --git a/package-lock.json b/package-lock.json',
      '--- a/package-lock.json',
      '+++ b/package-lock.json',
      '@@ -1 +1 @@',
      '+lock',
      'diff --git a/.env b/.env',
      '--- a/.env',
      '+++ b/.env',
      '@@ -1 +1 @@',
      '+SECRET=x',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['**/package-lock.json', '**/.env*']);

    assert.ok(filtered.includes('src/app.ts'));
    assert.ok(!filtered.includes('package-lock.json'));
    assert.ok(!filtered.includes('SECRET'));
    assert.strictEqual(GitManager.computeStatsFromDiff(filtered).filesChanged, 1);

    // No patterns -> unchanged
    assert.strictEqual(filterDiffSections(diff, []), diff);
  });

  test('filterDiffSections decodes C-quoted UTF-8 and escaped git diff paths', () => {
    const diff = [
      'diff --git "a/caf\\303\\251/.env" "b/caf\\303\\251/.env"',
      '--- "a/caf\\303\\251/.env"',
      '+++ "b/caf\\303\\251/.env"',
      '@@ -0,0 +1 @@',
      '+TOKEN=topsecret',
      'diff --git "a/dir/quote\\"name/.env.local" "b/dir/quote\\"name/.env.local"',
      '--- "a/dir/quote\\"name/.env.local"',
      '+++ "b/dir/quote\\"name/.env.local"',
      '@@ -0,0 +1 @@',
      '+SECRET=escaped',
      'diff --git "a/caf\\303\\251/app.ts" "b/caf\\303\\251/app.ts"',
      '--- "a/caf\\303\\251/app.ts"',
      '+++ "b/caf\\303\\251/app.ts"',
      '@@ -0,0 +1 @@',
      '+export const ok = true;',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['**/.env*']);

    assert.ok(!filtered.includes('TOKEN=topsecret'));
    assert.ok(!filtered.includes('SECRET=escaped'));
    assert.ok(filtered.includes('export const ok = true;'));
    assert.strictEqual(GitManager.computeStatsFromDiff(filtered).filesChanged, 1);

    // Also match explicit UTF-8 directory pattern against octal-escaped diff header
    const filteredCafe = filterDiffSections(diff, ['café/**']);
    assert.ok(!filteredCafe.includes('caf\\303\\251'));
    assert.ok(filteredCafe.includes('SECRET=escaped'));
    assert.strictEqual(filterDiffSections(diff, ['café/**', 'dir/**']), '');
  });

  test('filterDiffSections handles symmetric paths containing " b/"', () => {
    const diff = [
      'diff --git a/dir b/file.ts b/dir b/file.ts',
      '--- a/dir b/file.ts',
      '+++ b/dir b/file.ts',
      '@@ -1 +1 @@',
      '+excluded',
      'diff --git a/src/keep.ts b/src/keep.ts',
      '--- a/src/keep.ts',
      '+++ b/src/keep.ts',
      '@@ -1 +1 @@',
      '+kept',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['dir b/**']);

    assert.ok(!filtered.includes('excluded'));
    assert.ok(filtered.includes('src/keep.ts'));
    assert.strictEqual(GitManager.computeStatsFromDiff(filtered).filesChanged, 1);
  });

  test('filterDiffSections handles CRLF line endings and normalized patterns', () => {
    const diff = [
      'diff --git a/dist/bundle.js b/dist/bundle.js',
      '--- a/dist/bundle.js',
      '+++ b/dist/bundle.js',
      '@@ -1 +1 @@',
      '+minified',
      'diff --git a/src/main.ts b/src/main.ts',
      '--- a/src/main.ts',
      '+++ b/src/main.ts',
      '@@ -1 +1 @@',
      '+kept',
    ].join('\r\n');

    const filtered = filterDiffSections(diff, [' dist/ ', './.env', '/build/**']);

    assert.ok(!filtered.includes('minified'));
    assert.ok(filtered.includes('src/main.ts'));
    assert.strictEqual(GitManager.computeStatsFromDiff(filtered).filesChanged, 1);
  });

  test('filterDiffSections drops preamble when all file sections are excluded, preserves it otherwise', () => {
    const preambleOnlyAfterFilter = [
      'warning: LF will be replaced by CRLF',
      'diff --git a/.env b/.env',
      '@@ -1 +1 @@',
      '+SECRET=x',
    ].join('\n');

    assert.strictEqual(filterDiffSections(preambleOnlyAfterFilter, ['**/.env*']), '');

    const withKeptSection = [
      'warning: LF will be replaced by CRLF',
      'diff --git a/src/app.ts b/src/app.ts',
      '@@ -1 +1 @@',
      '+code',
      'diff --git a/.env b/.env',
      '@@ -1 +1 @@',
      '+SECRET=x',
    ].join('\n');

    const filtered = filterDiffSections(withKeptSection, ['**/.env*']);
    assert.ok(filtered.startsWith('warning: LF will be replaced by CRLF'));
    assert.ok(filtered.includes('src/app.ts'));
    assert.ok(!filtered.includes('SECRET'));
  });

  test('matchesGlob and filterDiffSections normalize consecutive slashes in file paths', () => {
    assert.strictEqual(matchesGlob('**/.env*', 'a//b/.env'), true);
    assert.strictEqual(matchesGlob('a/**/.env', 'a//b/.env'), true);

    const diff = [
      'diff --git a/a//b/.env b/a//b/.env',
      '--- a/a//b/.env',
      '+++ b/a//b/.env',
      '@@ -1 +1 @@',
      '+DOUBLE_SLASH_SECRET=1',
      'diff --git a/src/ok.ts b/src/ok.ts',
      '--- a/src/ok.ts',
      '+++ b/src/ok.ts',
      '@@ -1 +1 @@',
      '+ok',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['a/**/.env']);
    assert.ok(!filtered.includes('DOUBLE_SLASH_SECRET'));
    assert.ok(filtered.includes('src/ok.ts'));
  });

  test('filterDiffSections excludes /dev/null headers and binary sections without ---/+++ lines', () => {
    const diff = [
      'diff --git /dev/null b/.env',
      'new file mode 100644',
      'index 0000000..1111111',
      'diff --git a/.env /dev/null',
      'deleted file mode 100644',
      'index 1111111..0000000',
      'diff --git /dev/null b/dir b/.env.db',
      'new file mode 100644',
      'Binary files /dev/null and b/dir b/.env.db differ',
      'diff --git a/src/keep.ts b/src/keep.ts',
      '--- a/src/keep.ts',
      '+++ b/src/keep.ts',
      '@@ -1 +1 @@',
      '+keep',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['**/.env*']);
    assert.ok(!filtered.includes('.env'));
    assert.ok(!filtered.includes('Binary files'));
    assert.ok(filtered.includes('src/keep.ts'));
    assert.strictEqual(GitManager.computeStatsFromDiff(filtered).filesChanged, 1);
  });

  test('filterDiffSections fails closed on unparseable diff sections when exclude patterns are active', () => {
    const diff = [
      'diff --git malformed_header_without_prefixes',
      '+SECRET=1',
      'diff --git a/src/safe.ts b/src/safe.ts',
      '--- a/src/safe.ts',
      '+++ b/src/safe.ts',
      '@@ -1 +1 @@',
      '+safe',
    ].join('\n');

    const filtered = filterDiffSections(diff, ['**/.env*']);
    assert.ok(!filtered.includes('SECRET=1'));
    assert.ok(!filtered.includes('malformed_header_without_prefixes'));
    assert.ok(filtered.includes('src/safe.ts'));
  });
});
