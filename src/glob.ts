/**
 * Minimal zero-dependency glob matcher supporting `**`, `*` and `?`.
 * Uses a deterministic O(P * S) iterative DP matcher (zero regex backtracking)
 * and POSIX `/` path separators (git diff output style).
 */

type GlobToken =
  | { kind: 'globstarSlash' } // `**/` — zero or more complete path segments
  | { kind: 'globstar' }      // `**`  — zero or more characters including `/`
  | { kind: 'star' }          // `*`   — zero or more non-`/` characters
  | { kind: 'anyNonSlash' }   // `?`   — single non-`/` character
  | { kind: 'char'; ch: string };

/**
 * Normalize a glob pattern: trim whitespace, convert `\` to `/`, collapse
 * consecutive slashes, strip leading `./` and `/`, and convert trailing `/`
 * to `/**`. Returns `''` for empty/degenerate patterns.
 */
export function normalizeGlobPattern(pattern: string): string {
  let normalized = pattern.trim().replace(/\\/g, '/').replace(/\/+/g, '/');

  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }

  if (normalized === '' || normalized === '.') {
    return '';
  }

  if (normalized.endsWith('/')) {
    normalized = `${normalized}**`;
  }

  return normalized;
}

/**
 * Normalize a file path for matching: convert `\` to `/` and strip leading
 * `./` and `/` prefixes (preserving whitespace in filenames).
 */
function normalizeGlobPath(filePath: string): string {
  let normalized = filePath.replace(/\\/g, '/').replace(/\/+/g, '/');

  while (normalized.startsWith('./') || normalized.startsWith('/')) {
    normalized = normalized.startsWith('./') ? normalized.slice(2) : normalized.slice(1);
  }

  return normalized;
}

function tokenizeGlob(normalizedPattern: string): GlobToken[] {
  const tokens: GlobToken[] = [];
  let i = 0;

  while (i < normalizedPattern.length) {
    const ch = normalizedPattern[i];

    if (ch === '*') {
      let starCount = 1;
      while (normalizedPattern[i + starCount] === '*') {
        starCount++;
      }

      if (starCount >= 2) {
        const atSegmentStart = i === 0 || normalizedPattern[i - 1] === '/';
        if (atSegmentStart && normalizedPattern[i + starCount] === '/') {
          pushToken(tokens, { kind: 'globstarSlash' });
          i += starCount + 1;
        } else {
          pushToken(tokens, { kind: 'globstar' });
          i += starCount;
        }
      } else {
        pushToken(tokens, { kind: 'star' });
        i += 1;
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'anyNonSlash' });
      i += 1;
    } else {
      tokens.push({ kind: 'char', ch });
      i += 1;
    }
  }

  return tokens;
}

function pushToken(tokens: GlobToken[], next: GlobToken): void {
  const prev = tokens[tokens.length - 1];
  if (!prev) {
    tokens.push(next);
    return;
  }

  // Collapse redundant adjacent wildcards
  if (prev.kind === 'globstar') {
    if (next.kind === 'globstar' || next.kind === 'globstarSlash' || next.kind === 'star') {
      return;
    }
  } else if (prev.kind === 'globstarSlash') {
    if (next.kind === 'globstarSlash') {
      return;
    }
    if (next.kind === 'globstar') {
      tokens[tokens.length - 1] = next;
      return;
    }
  } else if (prev.kind === 'star') {
    if (next.kind === 'star') {
      return;
    }
    if (next.kind === 'globstar') {
      tokens[tokens.length - 1] = next;
      return;
    }
  }

  tokens.push(next);
}

function matchTokens(tokens: readonly GlobToken[], path: string): boolean {
  const pathLen = path.length;
  let dp = new Uint8Array(pathLen + 1);
  dp[0] = 1;

  for (const token of tokens) {
    const next = new Uint8Array(pathLen + 1);
    let anyReachable = false;

    switch (token.kind) {
      case 'char':
        for (let j = 0; j < pathLen; j++) {
          if (dp[j] && path[j] === token.ch) {
            next[j + 1] = 1;
            anyReachable = true;
          }
        }
        break;

      case 'anyNonSlash':
        for (let j = 0; j < pathLen; j++) {
          if (dp[j] && path[j] !== '/') {
            next[j + 1] = 1;
            anyReachable = true;
          }
        }
        break;

      case 'star': {
        let reachable = 0;
        for (let j = 0; j <= pathLen; j++) {
          if (dp[j]) {
            reachable = 1;
          }
          if (reachable) {
            next[j] = 1;
            anyReachable = true;
          }
          if (j < pathLen && path[j] === '/') {
            reachable = 0;
          }
        }
        break;
      }

      case 'globstar': {
        let reachable = 0;
        for (let j = 0; j <= pathLen; j++) {
          if (dp[j]) {
            reachable = 1;
          }
          if (reachable) {
            next[j] = 1;
            anyReachable = true;
          }
        }
        break;
      }

      case 'globstarSlash': {
        let canContinueSegment = 0;
        for (let j = 0; j <= pathLen; j++) {
          if (dp[j]) {
            next[j] = 1;
            anyReachable = true;
          }
          if (j < pathLen) {
            if (path[j] === '/') {
              if (canContinueSegment) {
                next[j + 1] = 1;
                anyReachable = true;
              }
              canContinueSegment = 0;
            } else if (next[j]) {
              canContinueSegment = 1;
            }
          }
        }
        break;
      }
    }

    if (!anyReachable) {
      return false;
    }
    dp = next;
  }

  return dp[pathLen] === 1;
}

function compilePatterns(patterns: readonly string[]): GlobToken[][] {
  const compiled: GlobToken[][] = [];

  for (const raw of patterns) {
    const normalized = normalizeGlobPattern(raw);
    if (normalized.length > 0) {
      compiled.push(tokenizeGlob(normalized));
    }
  }

  return compiled;
}

/**
 * Compile a list of glob patterns once and return a reusable path matcher.
 */
export function createGlobMatcher(patterns: readonly string[]): (filePath: string) => boolean {
  const compiled = compilePatterns(patterns);
  if (compiled.length === 0) {
    return () => false;
  }

  return (filePath: string): boolean => {
    const normalizedPath = normalizeGlobPath(filePath);
    return compiled.some((tokens) => matchTokens(tokens, normalizedPath));
  };
}

/**
 * Check whether a file path matches a glob pattern.
 */
export function matchesGlob(pattern: string, filePath: string): boolean {
  const normalizedPattern = normalizeGlobPattern(pattern);
  if (!normalizedPattern) {
    return false;
  }
  return matchTokens(tokenizeGlob(normalizedPattern), normalizeGlobPath(filePath));
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

function isOctalDigit(ch: string): boolean {
  return ch >= '0' && ch <= '7';
}

function unquoteGitPath(content: string): string {
  const bytes: number[] = [];
  let i = 0;

  while (i < content.length) {
    if (content[i] === '\\' && i + 1 < content.length) {
      if (
        i + 3 < content.length &&
        isOctalDigit(content[i + 1]) &&
        isOctalDigit(content[i + 2]) &&
        isOctalDigit(content[i + 3])
      ) {
        bytes.push(parseInt(content.slice(i + 1, i + 4), 8) & 0xff);
        i += 4;
        continue;
      }

      const next = content[i + 1];
      switch (next) {
        case '"':
          bytes.push(0x22);
          i += 2;
          continue;
        case '\\':
          bytes.push(0x5c);
          i += 2;
          continue;
        case 'a':
          bytes.push(0x07);
          i += 2;
          continue;
        case 'b':
          bytes.push(0x08);
          i += 2;
          continue;
        case 'f':
          bytes.push(0x0c);
          i += 2;
          continue;
        case 'n':
          bytes.push(0x0a);
          i += 2;
          continue;
        case 'r':
          bytes.push(0x0d);
          i += 2;
          continue;
        case 't':
          bytes.push(0x09);
          i += 2;
          continue;
        case 'v':
          bytes.push(0x0b);
          i += 2;
          continue;
        default: {
          const cp = content.codePointAt(i + 1)!;
          const ch = String.fromCodePoint(cp);
          for (const byte of Buffer.from(ch, 'utf8')) {
            bytes.push(byte);
          }
          i += 1 + ch.length;
          continue;
        }
      }
    }

    const cp = content.codePointAt(i)!;
    const ch = String.fromCodePoint(cp);
    for (const byte of Buffer.from(ch, 'utf8')) {
      bytes.push(byte);
    }
    i += ch.length;
  }

  return Buffer.from(bytes).toString('utf8');
}

function parseCQuotedToken(
  input: string,
  startIndex: number
): { value: string; nextIndex: number } | undefined {
  if (input[startIndex] !== '"') {
    return undefined;
  }

  let i = startIndex + 1;
  while (i < input.length) {
    if (input[i] === '\\') {
      i += 2;
      continue;
    }
    if (input[i] === '"') {
      return {
        value: unquoteGitPath(input.slice(startIndex + 1, i)),
        nextIndex: i + 1,
      };
    }
    i += 1;
  }

  return undefined;
}

function stripABPrefixes(rawOld: string, rawNew: string): string[] | undefined {
  if (rawOld === '/dev/null' && rawNew.startsWith('b/')) {
    return [rawNew.slice(2)];
  }
  if (rawNew === '/dev/null' && rawOld.startsWith('a/')) {
    return [rawOld.slice(2)];
  }
  if (!rawOld.startsWith('a/') || !rawNew.startsWith('b/')) {
    return undefined;
  }
  return [rawOld.slice(2), rawNew.slice(2)];
}

function parseDiffGitHeader(headerLine: string): string[] | undefined {
  if (!headerLine.startsWith('diff --git ')) {
    return undefined;
  }

  const rest = headerLine.slice('diff --git '.length);

  // Case 1: First path is C-quoted
  if (rest.startsWith('"')) {
    const first = parseCQuotedToken(rest, 0);
    if (!first || rest[first.nextIndex] !== ' ') {
      return undefined;
    }

    const secondStart = first.nextIndex + 1;
    if (rest[secondStart] === '"') {
      const second = parseCQuotedToken(rest, secondStart);
      if (!second || second.nextIndex !== rest.length) {
        return undefined;
      }
      return stripABPrefixes(first.value, second.value);
    }

    return stripABPrefixes(first.value, rest.slice(secondStart));
  }

  // Case 2: Only second path is C-quoted
  if (rest.endsWith('"')) {
    let pos = rest.indexOf(' "');
    while (pos !== -1) {
      const second = parseCQuotedToken(rest, pos + 1);
      if (second && second.nextIndex === rest.length) {
        const stripped = stripABPrefixes(rest.slice(0, pos), second.value);
        if (stripped) {
          return stripped;
        }
      }
      pos = rest.indexOf(' "', pos + 1);
    }
    return undefined;
  }

  // Case 3: Both paths are unquoted
  if (rest.startsWith('/dev/null b/')) {
    return [rest.slice('/dev/null b/'.length)];
  }
  if (rest.startsWith('a/') && rest.endsWith(' /dev/null')) {
    return [rest.slice(2, -' /dev/null'.length)];
  }
  if (!rest.startsWith('a/')) {
    return undefined;
  }

  // Check symmetric `a/<p> b/<p>` first so paths containing ` b/` split cleanly
  if (rest.length >= 5 && (rest.length - 5) % 2 === 0) {
    const pathLen = (rest.length - 5) / 2;
    if (
      rest[2 + pathLen] === ' ' &&
      rest.slice(2 + pathLen + 1, 2 + pathLen + 3) === 'b/' &&
      rest.slice(2, 2 + pathLen) === rest.slice(2 + pathLen + 3)
    ) {
      return [rest.slice(2, 2 + pathLen)];
    }
  }

  // Unambiguous single ` b/` separator (e.g. normal rename)
  const firstSep = rest.indexOf(' b/', 2);
  if (firstSep !== -1 && rest.indexOf(' b/', firstSep + 3) === -1) {
    return [rest.slice(2, firstSep), rest.slice(firstSep + 3)];
  }

  return undefined;
}

function parseRenameOrCopyPath(rawValue: string): string {
  if (rawValue.startsWith('"')) {
    const parsed = parseCQuotedToken(rawValue, 0);
    if (parsed && parsed.nextIndex === rawValue.length) {
      return parsed.value;
    }
  }
  return rawValue;
}

function parseUnifiedFileHeaderPath(rawValue: string, expectedPrefix: 'a/' | 'b/'): string | undefined {
  let value: string;

  if (rawValue.startsWith('"')) {
    const parsed = parseCQuotedToken(rawValue, 0);
    if (!parsed) {
      return undefined;
    }
    value = parsed.value;
  } else {
    const tabIndex = rawValue.indexOf('\t');
    value = tabIndex === -1 ? rawValue : rawValue.slice(0, tabIndex);
  }

  if (value === '/dev/null' || value.length === 0) {
    return undefined;
  }

  return value.startsWith(expectedPrefix) ? value.slice(expectedPrefix.length) : value;
}

function extractSectionPaths(sectionLines: readonly string[]): string[] {
  const paths = new Set<string>();
  const headerLine = stripTrailingCr(sectionLines[0] ?? '');
  const parsedHeader = parseDiffGitHeader(headerLine);

  if (parsedHeader && parsedHeader.length > 0) {
    for (const filePath of parsedHeader) {
      paths.add(filePath);
    }
    return [...paths];
  }

  // Fallback for renames/asymmetric headers with ` b/` or non-standard prefixes:
  // inspect section header lines before the first hunk (`@@ `).
  for (let i = 1; i < sectionLines.length; i++) {
    const line = stripTrailingCr(sectionLines[i]);
    if (line.startsWith('@@ ')) {
      break;
    }

    if (line.startsWith('rename from ')) {
      paths.add(parseRenameOrCopyPath(line.slice('rename from '.length)));
    } else if (line.startsWith('rename to ')) {
      paths.add(parseRenameOrCopyPath(line.slice('rename to '.length)));
    } else if (line.startsWith('copy from ')) {
      paths.add(parseRenameOrCopyPath(line.slice('copy from '.length)));
    } else if (line.startsWith('copy to ')) {
      paths.add(parseRenameOrCopyPath(line.slice('copy to '.length)));
    } else if (line.startsWith('--- ')) {
      const oldPath = parseUnifiedFileHeaderPath(line.slice('--- '.length), 'a/');
      if (oldPath) {
        paths.add(oldPath);
      }
    } else if (line.startsWith('+++ ')) {
      const newPath = parseUnifiedFileHeaderPath(line.slice('+++ '.length), 'b/');
      if (newPath) {
        paths.add(newPath);
      }
    } else if (line.startsWith('Binary files ')) {
      const binaryMatch = line.match(/^Binary files (.+) and (.+) differ$/);
      if (binaryMatch) {
        const oldPath = parseUnifiedFileHeaderPath(binaryMatch[1], 'a/');
        const newPath = parseUnifiedFileHeaderPath(binaryMatch[2], 'b/');
        if (oldPath) {
          paths.add(oldPath);
        }
        if (newPath) {
          paths.add(newPath);
        }
      }
    }
  }

  return [...paths];
}

/**
 * Drop file sections from a unified diff whose paths match any of the
 * given glob patterns. Sections are split on `diff --git ` headers;
 * any preamble before the first header is preserved only if at least
 * one file section remains.
 */
export function filterDiffSections(diffOutput: string, excludePatterns: string[]): string {
  const compiled = compilePatterns(excludePatterns);
  if (compiled.length === 0) {
    return diffOutput;
  }

  const lines = diffOutput.split('\n');
  const preamble: string[] = [];
  const sections: string[][] = [];
  let currentSection: string[] | undefined;

  for (const line of lines) {
    if (stripTrailingCr(line).startsWith('diff --git ')) {
      currentSection = [line];
      sections.push(currentSection);
    } else if (currentSection) {
      currentSection.push(line);
    } else {
      preamble.push(line);
    }
  }

  if (sections.length === 0) {
    return diffOutput;
  }

  const keptSections: string[][] = [];
  for (const section of sections) {
    const sectionPaths = extractSectionPaths(section);
    // Fail closed when exclude patterns are active and section paths cannot be determined
    const shouldExclude =
      sectionPaths.length === 0 ||
      sectionPaths.some((sectionPath) => {
        const normalized = normalizeGlobPath(sectionPath);
        return compiled.some((tokens) => matchTokens(tokens, normalized));
      });

    if (!shouldExclude) {
      keptSections.push(section);
    }
  }

  if (keptSections.length === 0) {
    return '';
  }

  const outputLines: string[] = [...preamble];
  for (const section of keptSections) {
    outputLines.push(...section);
  }
  return outputLines.join('\n');
}
