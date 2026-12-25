import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const MAX_VSIX_SIZE = 5 * 1024 * 1024;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const EXPECTED_ICON_WIDTH = 128;
const EXPECTED_ICON_HEIGHT = 128;
const ILLEGAL_CONTROL_CHAR_PATTERN = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;

const FORBIDDEN_PATTERNS = [
  /^extension\/\./,
  /^extension\/src\//,
  /^extension\/out\/test\//,
  /^extension\/scripts\//,
  /^extension\/artifacts\//,
  /^extension\/(?:package-lock|bun\.lock)/,
  /^extension\/AGENTS\.md$/,
  /^extension\/tsconfig\.json$/,
  /^extension\/\.vscode-test\.js$/,
  /\.(?:ts|map)$/,
  /^extension\/resources\/(?!icon\.png$)/,
];

function findEndOfCentralDirectory(buffer) {
  const minOffset = Math.max(0, buffer.length - 22 - 65535);
  for (let offset = buffer.length - 22; offset >= minOffset; offset--) {
    if (buffer.readUInt32LE(offset) === EOCD_SIGNATURE) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        return offset;
      }
    }
  }
  throw new Error('Invalid VSIX archive: End of Central Directory record not found');
}

export function parseZipEntries(buffer) {
  if (buffer.length < 22) {
    throw new Error('Invalid VSIX archive: file is too small to be a valid ZIP');
  }

  const eocdOffset = findEndOfCentralDirectory(buffer);
  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralDirSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (
    totalEntries === 0xffff ||
    centralDirSize === 0xffffffff ||
    centralDirOffset === 0xffffffff
  ) {
    throw new Error('Unsupported ZIP64 archive format');
  }

  const centralDirEnd = centralDirOffset + centralDirSize;
  if (centralDirEnd > buffer.length) {
    throw new Error('Invalid VSIX archive: Central Directory extends past end of file');
  }

  const entries = new Map();
  let cursor = centralDirOffset;

  for (let index = 0; index < totalEntries; index++) {
    if (cursor + 46 > centralDirEnd) {
      throw new Error('Invalid VSIX archive: truncated Central Directory header');
    }
    if (buffer.readUInt32LE(cursor) !== CENTRAL_DIR_SIGNATURE) {
      throw new Error(`Invalid VSIX archive: bad Central Directory signature at offset ${cursor}`);
    }

    const compressionMethod = buffer.readUInt16LE(cursor + 10);
    const compressedSize = buffer.readUInt32LE(cursor + 20);
    const uncompressedSize = buffer.readUInt32LE(cursor + 24);
    const fileNameLength = buffer.readUInt16LE(cursor + 28);
    const extraFieldLength = buffer.readUInt16LE(cursor + 30);
    const fileCommentLength = buffer.readUInt16LE(cursor + 32);
    const localHeaderOffset = buffer.readUInt32LE(cursor + 42);

    const headerEnd = cursor + 46 + fileNameLength + extraFieldLength + fileCommentLength;
    if (headerEnd > centralDirEnd) {
      throw new Error('Invalid VSIX archive: Central Directory entry extends past directory bounds');
    }

    const fileName = buffer.toString('utf8', cursor + 46, cursor + 46 + fileNameLength);
    entries.set(fileName, {
      fileName,
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor = headerEnd;
  }

  return entries;
}

export function readZipEntry(buffer, entry) {
  const offset = entry.localHeaderOffset;
  if (offset + 30 > buffer.length) {
    throw new Error(`Invalid VSIX archive: truncated local header for ${entry.fileName}`);
  }
  if (buffer.readUInt32LE(offset) !== LOCAL_FILE_SIGNATURE) {
    throw new Error(`Invalid VSIX archive: bad local header signature for ${entry.fileName}`);
  }

  const fileNameLength = buffer.readUInt16LE(offset + 26);
  const extraFieldLength = buffer.readUInt16LE(offset + 28);
  const dataStart = offset + 30 + fileNameLength + extraFieldLength;
  const dataEnd = dataStart + entry.compressedSize;

  if (dataEnd > buffer.length) {
    throw new Error(`Invalid VSIX archive: truncated file data for ${entry.fileName}`);
  }

  const compressedData = buffer.subarray(dataStart, dataEnd);
  let data;
  if (entry.compressionMethod === 0) {
    data = compressedData;
  } else if (entry.compressionMethod === 8) {
    data = inflateRawSync(compressedData);
  } else {
    throw new Error(
      `Unsupported ZIP compression method ${entry.compressionMethod} for ${entry.fileName}`
    );
  }

  if (data.length !== entry.uncompressedSize) {
    throw new Error(
      `Uncompressed size mismatch for ${entry.fileName}: expected ${entry.uncompressedSize}, got ${data.length}`
    );
  }

  return data;
}

function collectRuntimeJsEntries(srcDir, currentDir = srcDir) {
  const entries = [];
  for (const dirEntry of readdirSync(currentDir, { withFileTypes: true })) {
    const fullPath = path.join(currentDir, dirEntry.name);
    if (dirEntry.isDirectory()) {
      if (path.relative(srcDir, fullPath) === 'test') {
        continue;
      }
      entries.push(...collectRuntimeJsEntries(srcDir, fullPath));
    } else if (
      dirEntry.isFile() &&
      dirEntry.name.endsWith('.ts') &&
      !dirEntry.name.endsWith('.d.ts')
    ) {
      const relativeTs = path.relative(srcDir, fullPath).replace(/\\/g, '/');
      entries.push(`extension/out/${relativeTs.slice(0, -3)}.js`);
    }
  }
  return entries;
}

export function buildExpectedVsixEntries(repoRoot, sourceManifest) {
  const expected = new Set([
    '[Content_Types].xml',
    'extension.vsixmanifest',
    'extension/package.json',
    'extension/readme.md',
    'extension/changelog.md',
    'extension/LICENSE.txt',
    `extension/${sourceManifest.icon}`,
  ]);

  for (const entry of readdirSync(repoRoot, { withFileTypes: true })) {
    if (entry.isFile() && /^package\.nls(?:\.[^.]+)?\.json$/.test(entry.name)) {
      expected.add(`extension/${entry.name}`);
    }
  }

  for (const jsEntry of collectRuntimeJsEntries(path.join(repoRoot, 'src'))) {
    expected.add(jsEntry);
  }

  return Array.from(expected).sort();
}

function verifyManifestParity(packagedManifest, sourceManifest) {
  const scalarFields = ['name', 'publisher', 'version', 'main', 'icon'];
  for (const field of scalarFields) {
    if (packagedManifest[field] !== sourceManifest[field]) {
      throw new Error(`Packaged manifest ${field} does not match package.json`);
    }
  }

  if (packagedManifest.engines?.vscode !== sourceManifest.engines?.vscode) {
    throw new Error('Packaged manifest engines.vscode does not match package.json');
  }

  if (JSON.stringify(packagedManifest.extensionKind) !== JSON.stringify(sourceManifest.extensionKind)) {
    throw new Error('Packaged manifest extensionKind does not match package.json');
  }

  if (JSON.stringify(packagedManifest.capabilities) !== JSON.stringify(sourceManifest.capabilities)) {
    throw new Error('Packaged manifest capabilities do not match package.json');
  }

  if (packagedManifest.enabledApiProposals !== undefined) {
    throw new Error('Packaged manifest enables proposed APIs');
  }
  if (packagedManifest.contributes?.menus?.['scm/inputBox'] !== undefined) {
    throw new Error('Packaged manifest contains the proposed SCM input-box menu');
  }

  const scmTitleMenus = packagedManifest.contributes?.menus?.['scm/title'] ?? [];
  for (const menuItem of scmTitleMenus) {
    if (menuItem && Object.prototype.hasOwnProperty.call(menuItem, 'toggled')) {
      throw new Error(
        `Packaged manifest contains invalid 'toggled' property on scm/title menu item: ${menuItem.command ?? JSON.stringify(menuItem)}`
      );
    }
  }

  const expectedCommandIds = (sourceManifest.contributes?.commands ?? [])
    .map((cmd) => cmd.command)
    .sort();
  const actualCommandIds = (packagedManifest.contributes?.commands ?? [])
    .map((cmd) => cmd.command)
    .sort();
  if (JSON.stringify(actualCommandIds) !== JSON.stringify(expectedCommandIds)) {
    throw new Error('Packaged command IDs do not match package.json');
  }

  const expectedConfigKeys = Object.keys(
    sourceManifest.contributes?.configuration?.properties ?? {}
  ).sort();
  const actualConfigKeys = Object.keys(
    packagedManifest.contributes?.configuration?.properties ?? {}
  ).sort();
  if (JSON.stringify(actualConfigKeys) !== JSON.stringify(expectedConfigKeys)) {
    throw new Error('Packaged configuration keys do not match package.json');
  }
}

function verifyIconPng(iconBuffer) {
  if (
    iconBuffer.length < 24 ||
    !iconBuffer.subarray(0, 8).equals(PNG_SIGNATURE) ||
    iconBuffer.toString('ascii', 12, 16) !== 'IHDR'
  ) {
    throw new Error('Packaged icon is not a valid PNG file');
  }

  const width = iconBuffer.readUInt32BE(16);
  const height = iconBuffer.readUInt32BE(20);
  if (width !== EXPECTED_ICON_WIDTH || height !== EXPECTED_ICON_HEIGHT) {
    throw new Error(
      `Packaged icon dimensions must be ${EXPECTED_ICON_WIDTH}x${EXPECTED_ICON_HEIGHT}, got ${width}x${height}`
    );
  }
}

function verifyTextDocsControlChars(zipBuffer, entries, packagedFiles) {
  const docFiles = packagedFiles.filter(
    (file) =>
      file === 'extension/readme.md' ||
      file === 'extension/changelog.md' ||
      /^extension\/package\.nls(?:\.[^.]+)?\.json$/.test(file)
  );

  for (const file of docFiles) {
    const content = readZipEntry(zipBuffer, entries.get(file)).toString('utf8');
    if (ILLEGAL_CONTROL_CHAR_PATTERN.test(content)) {
      throw new Error(`Illegal control character found in packaged file: ${file}`);
    }
  }
}

export function verifyVsixBuffer(zipBuffer, options = {}) {
  const defaultRepoRoot = fileURLToPath(new URL('../', import.meta.url));
  const repoRoot = options.repoRoot ?? defaultRepoRoot;
  const sourceManifest =
    options.sourceManifest ??
    JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const expectedEntries =
    options.expectedEntries ?? buildExpectedVsixEntries(repoRoot, sourceManifest);

  if (zipBuffer.length >= MAX_VSIX_SIZE) {
    throw new Error(`VSIX exceeds 5 MB: ${zipBuffer.length} bytes`);
  }

  const entries = parseZipEntries(zipBuffer);
  const packagedFiles = Array.from(entries.keys()).sort();

  const manifestEntry = entries.get('extension/package.json');
  if (!manifestEntry) {
    throw new Error('Cannot read the packaged manifest: extension/package.json missing from VSIX');
  }

  const packagedManifest = JSON.parse(readZipEntry(zipBuffer, manifestEntry).toString('utf8'));
  verifyManifestParity(packagedManifest, sourceManifest);

  for (const file of packagedFiles) {
    if (FORBIDDEN_PATTERNS.some((pattern) => pattern.test(file))) {
      throw new Error(`Forbidden file in VSIX: ${file}`);
    }
  }

  const expectedSet = new Set(expectedEntries);
  const actualSet = new Set(packagedFiles);
  const missing = expectedEntries.filter((file) => !actualSet.has(file));
  if (missing.length > 0) {
    throw new Error(`Required file(s) missing from VSIX: ${missing.join(', ')}`);
  }
  const unexpected = packagedFiles.filter((file) => !expectedSet.has(file));
  if (unexpected.length > 0) {
    throw new Error(`Unexpected file(s) in VSIX: ${unexpected.join(', ')}`);
  }

  const iconEntry = entries.get(`extension/${sourceManifest.icon}`);
  if (!iconEntry) {
    throw new Error(`Packaged icon missing from VSIX: extension/${sourceManifest.icon}`);
  }
  verifyIconPng(readZipEntry(zipBuffer, iconEntry));
  verifyTextDocsControlChars(zipBuffer, entries, packagedFiles);

  return { size: zipBuffer.length, fileCount: packagedFiles.length, files: packagedFiles };
}

export function verifyVsixFile(vsixPath, options = {}) {
  const size = statSync(vsixPath).size;
  if (size >= MAX_VSIX_SIZE) {
    throw new Error(`VSIX exceeds 5 MB: ${size} bytes`);
  }
  const zipBuffer = readFileSync(vsixPath);
  return verifyVsixBuffer(zipBuffer, options);
}

const isCliEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isCliEntry) {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const sourceManifest = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const defaultVsixPath = path.join(
    repoRoot,
    'artifacts',
    'vsix',
    `${sourceManifest.name}-${sourceManifest.version}.vsix`
  );
  const vsixPath = process.argv[2] ?? defaultVsixPath;
  const summary = verifyVsixFile(vsixPath, { repoRoot, sourceManifest });
  console.log(`Verified ${vsixPath} (${summary.size} bytes, ${summary.fileCount} files)`);
}
