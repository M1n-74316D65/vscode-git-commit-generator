import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const MAX_RETAINED_VSIX = 10;

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function parseSemver(version) {
  const parts = version.split('.').map(Number);
  return parts.length === 3 && parts.every(Number.isInteger) ? parts : undefined;
}

function compareSemverDesc(left, right) {
  for (let i = 0; i < 3; i++) {
    if (left[i] !== right[i]) {
      return right[i] - left[i];
    }
  }
  return 0;
}

function pruneOldVsixArtifacts(outputDirectory, packageName) {
  const pattern = new RegExp(`^${escapeRegExp(packageName)}-(\\d+\\.\\d+\\.\\d+)\\.vsix$`, 'i');
  const matches = [];

  for (const entry of readdirSync(outputDirectory, { withFileTypes: true })) {
    if (!entry.isFile()) {
      continue;
    }
    const match = pattern.exec(entry.name);
    if (!match) {
      continue;
    }
    const parsed = parseSemver(match[1]);
    if (parsed) {
      matches.push({ name: entry.name, version: parsed });
    }
  }

  matches.sort((a, b) => compareSemverDesc(a.version, b.version));
  for (const stale of matches.slice(MAX_RETAINED_VSIX)) {
    rmSync(new URL(stale.name, outputDirectory), { force: true });
  }
}

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (!manifest.name || !manifest.version) {
  throw new Error('package.json must define non-empty "name" and "version" fields');
}

const vsixFileName = `${manifest.name}-${manifest.version}.vsix`;
const outputDirectory = new URL('../artifacts/vsix/', import.meta.url);
const outputPath = new URL(vsixFileName, outputDirectory);
const outputFilePath = fileURLToPath(outputPath);

mkdirSync(outputDirectory, { recursive: true });
if (existsSync(outputFilePath)) {
  rmSync(outputFilePath, { force: true });
}

const binaryName = process.platform === 'win32' ? 'vsce.cmd' : 'vsce';
const localVscePath = fileURLToPath(new URL(`../node_modules/.bin/${binaryName}`, import.meta.url));
const command = existsSync(localVscePath) ? localVscePath : binaryName;

const result = spawnSync(
  command,
  ['package', '--out', outputFilePath],
  {
    stdio: 'inherit',
    shell: process.platform === 'win32',
  }
);

if (result.error) {
  console.error(`Failed to run ${command}: ${result.error.message}`);
  process.exitCode = 1;
} else if (result.status !== 0) {
  process.exitCode = result.status ?? 1;
} else if (!existsSync(outputFilePath) || statSync(outputFilePath).size === 0) {
  console.error(`Packaged VSIX is missing or empty: ${outputFilePath}`);
  process.exitCode = 1;
} else {
  pruneOldVsixArtifacts(outputDirectory, manifest.name);
  console.log(`Packaged VSIX: ${outputFilePath}`);
}
