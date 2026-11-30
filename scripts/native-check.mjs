// Loads the native modules from a packaged app directory using ITS OWN Node runtime.
// Usage: <app>/runtime/node scripts/native-check.mjs <app dir>
// Must be a real file (not `node -e`): node-llama-cpp forks a child that re-runs this process's script.
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const appDir = path.resolve(process.argv[2] || '');
const req = createRequire(path.join(appDir, 'package.json'));

req('sherpa-onnx-node');
console.log('sherpa-onnx-node: ok');

const llamaEntry = path.join(appDir, 'node_modules', 'node-llama-cpp', 'dist', 'index.js');
const { getLlama } = await import(pathToFileURL(llamaEntry).href);
// Windows and Linux bundles ship the CPU build only. Apple Silicon only has a Metal build
// (there is no CPU-only prebuilt), so let node-llama-cpp pick the backend there, like the app does.
const options =
  process.platform === 'darwin'
    ? { build: 'never', skipDownload: true }
    : { gpu: false, build: 'never', skipDownload: true };
const llama = await getLlama(options);
console.log(`node-llama-cpp: ok (gpu=${llama.gpu})`);
await llama.dispose();
