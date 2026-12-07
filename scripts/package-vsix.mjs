import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const manifest = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
if (!manifest.name || !manifest.version) {
  throw new Error('package.json must define non-empty "name" and "version" fields');
}

const vsixFileName = `${manifest.name}-${manifest.version}.vsix`;
const outputDirectory = new URL('../artifacts/vsix/', import.meta.url);
const outputPath = new URL(vsixFileName, outputDirectory);
const outputFilePath = fileURLToPath(outputPath);

mkdirSync(outputDirectory, { recursive: true });
for (const entry of readdirSync(outputDirectory, { withFileTypes: true })) {
  if (entry.isFile() && entry.name.toLowerCase().endsWith('.vsix')) {
    rmSync(new URL(entry.name, outputDirectory), { force: true });
  }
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
} else {
  console.log(`Packaged VSIX: ${outputFilePath}`);
}
