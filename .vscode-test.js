const fs = require('node:fs');
const path = require('node:path');
const { defineConfig } = require('@vscode/test-cli');

const manifest = JSON.parse(
  fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')
);
const engineRange = manifest.engines?.vscode;
if (typeof engineRange !== 'string' || !/^\^\d+\.\d+\.\d+$/.test(engineRange)) {
  throw new Error(
    `Expected package.json engines.vscode to be a simple ^major.minor.patch range, got: ${String(engineRange)}`
  );
}
const engineFloor = engineRange.slice(1);

module.exports = defineConfig({
  files: 'out/test/**/*.test.js',
  version: process.env.VSCODE_TEST_VERSION || engineFloor,
  workspaceFolder: '.',
  mocha: {
    ui: 'tdd',
    timeout: 20000,
    failZero: true,
  },
});
