import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  APP_DIR_NAME,
  defaultDataDir,
  LEGACY_APP_DIR_NAME,
  migrateLegacyDataDir,
} from '../src/legacyData.js';

function tmpParent() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'bat-migrate-'));
}

test('legacy data directory is moved to the new name, keeping all files', () => {
  const parent = tmpParent();
  const legacy = path.join(parent, LEGACY_APP_DIR_NAME);
  fs.mkdirSync(path.join(legacy, 'models'), { recursive: true });
  fs.writeFileSync(path.join(legacy, 'models', 'model.gguf'), 'model-bytes');
  fs.writeFileSync(path.join(legacy, 'bilibili-auth.json'), '{"x":1}');

  const logs = [];
  assert.equal(migrateLegacyDataDir({ parent, log: (m) => logs.push(m) }), true);

  const current = defaultDataDir(parent);
  assert.equal(path.basename(current), APP_DIR_NAME);
  assert.equal(fs.existsSync(legacy), false);
  assert.equal(fs.readFileSync(path.join(current, 'models', 'model.gguf'), 'utf8'), 'model-bytes');
  assert.equal(fs.readFileSync(path.join(current, 'bilibili-auth.json'), 'utf8'), '{"x":1}');
  assert.equal(logs.length, 1);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('migration never overwrites an existing new data directory', () => {
  const parent = tmpParent();
  const legacy = path.join(parent, LEGACY_APP_DIR_NAME);
  const current = path.join(parent, APP_DIR_NAME);
  fs.mkdirSync(legacy);
  fs.writeFileSync(path.join(legacy, 'old.txt'), 'old');
  fs.mkdirSync(current);
  fs.writeFileSync(path.join(current, 'new.txt'), 'new');

  assert.equal(migrateLegacyDataDir({ parent, log: () => {} }), false);
  assert.equal(fs.readFileSync(path.join(legacy, 'old.txt'), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(current, 'new.txt'), 'utf8'), 'new');
  assert.equal(fs.existsSync(path.join(current, 'old.txt')), false);
  fs.rmSync(parent, { recursive: true, force: true });
});

test('migration is a no-op on a fresh install', () => {
  const parent = tmpParent();
  assert.equal(migrateLegacyDataDir({ parent, log: () => {} }), false);
  assert.equal(fs.existsSync(defaultDataDir(parent)), false);
  fs.rmSync(parent, { recursive: true, force: true });
});
