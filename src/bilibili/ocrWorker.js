/**
 * Worker-thread entrypoint for server-side PaddleOCR PP-OCRv5 inference.
 * Each worker holds its own ONNX Runtime WASM sessions so cover recognition runs
 * across CPU threads without blocking the HTTP / stream-proxy event loop.
 */
import { parentPort, workerData } from 'node:worker_threads';

import {
  createOrtSessionsFromFiles,
  defaultLoadOrtModule,
  recognizeRgbaWithSessions,
} from './ocr.js';

let sessions = null;

async function init() {
  const ort = await defaultLoadOrtModule();
  sessions = await createOrtSessionsFromFiles(
    ort,
    workerData.detPath,
    workerData.recPath,
    workerData.dictPath
  );
  parentPort.postMessage({ type: 'ready' });
}

parentPort.on('message', async (msg) => {
  if (!msg || msg.type !== 'run') return;
  const { id, width, height, rgba } = msg;
  try {
    const result = await recognizeRgbaWithSessions({ width, height, rgba }, sessions);
    parentPort.postMessage({ type: 'result', id, result });
  } catch (err) {
    parentPort.postMessage({ type: 'error', id, error: err?.message || String(err) });
  }
});

init().catch((err) => {
  parentPort.postMessage({ type: 'init_error', error: err?.message || String(err) });
  process.exit(1);
});
