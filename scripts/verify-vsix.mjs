import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { inflateRawSync } from 'node:zlib';

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_FILE_SIGNATURE = 0x04034b50;
const MAX_VSIX_SIZE = 5 * 1024 * 1024;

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

function parseZipEntries(buffer) {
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

function readZipEntry(buffer, entry) {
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

const sourceManifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const defaultVsixPath = fileURLToPath(
  new URL(`../artifacts/vsix/${sourceManifest.name}-${sourceManifest.version}.vsix`, import.meta.url)
);
const vsixPath = process.argv[2] ?? defaultVsixPath;
const size = statSync(vsixPath).size;

if (size >= MAX_VSIX_SIZE) {
  throw new Error(`VSIX exceeds 5 MB: ${size} bytes`);
}

const zipBuffer = readFileSync(vsixPath);
const entries = parseZipEntries(zipBuffer);

const manifestEntry = entries.get('extension/package.json');
if (!manifestEntry) {
  throw new Error('Cannot read the packaged manifest: extension/package.json missing from VSIX');
}

const packagedManifest = JSON.parse(readZipEntry(zipBuffer, manifestEntry).toString('utf8'));
if (packagedManifest.version !== sourceManifest.version) {
  throw new Error('Packaged manifest version does not match package.json');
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
if (
  packagedManifest.contributes?.commands?.length !==
  sourceManifest.contributes.commands.length
) {
  throw new Error('Packaged command count does not match package.json');
}

const forbidden = [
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
const packagedFiles = Array.from(entries.keys());
const required = [
  'extension/package.json',
  'extension/package.nls.json',
  'extension/package.nls.es.json',
  'extension/out/extension.js',
  'extension/resources/icon.png',
];
for (const file of required) {
  if (!entries.has(file)) {
    throw new Error(`Required file missing from VSIX: ${file}`);
  }
}
for (const file of packagedFiles) {
  if (forbidden.some((pattern) => pattern.test(file))) {
    throw new Error(`Forbidden file in VSIX: ${file}`);
  }
}

console.log(`Verified ${vsixPath} (${size} bytes, ${packagedFiles.length} files)`);
