import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { runInNewContext } from 'node:vm';

const script = await readFile(new URL('../public/theme.js', import.meta.url), 'utf8');

function loadTheme(localStorage) {
  const system = Object.assign(new EventTarget(), { matches: false });
  const window = Object.assign(new EventTarget(), { matchMedia: () => system });
  const picker = Object.assign(new EventTarget(), { elements: { theme: { value: '' } } });
  const dataset = {};
  const document = Object.assign(new EventTarget(), {
    documentElement: { dataset },
    getElementById: (id) => id === 'themePicker' ? picker : null,
  });
  runInNewContext(script, { document, window, localStorage });
  const initial = dataset.theme;
  document.dispatchEvent(new Event('DOMContentLoaded'));
  return {
    initial, dataset, window, system, selection: picker.elements.theme,
    choose(value) {
      picker.elements.theme.value = value;
      picker.dispatchEvent(new Event('change'));
    },
  };
}

test('theme follows system changes until overridden and restores the choice before page load', () => {
  const values = new Map();
  const storage = { getItem: key => values.get(key), setItem: (key, value) => values.set(key, value) };
  const page = loadTheme(storage);
  assert.equal(page.initial, 'light');
  assert.equal(page.selection.value, 'system');
  page.system.matches = true;
  page.system.dispatchEvent(new Event('change'));
  assert.equal(page.dataset.theme, 'dark');
  page.choose('light');
  assert.equal(page.dataset.theme, 'light');
  page.choose('dark');
  page.system.matches = false;
  page.system.dispatchEvent(new Event('change'));
  assert.equal(page.dataset.theme, 'dark');
  assert.equal(loadTheme(storage).initial, 'dark');

  page.window.dispatchEvent(Object.assign(new Event('storage'), { key: null, newValue: null }));
  assert.equal(page.selection.value, 'system');
  assert.equal(page.dataset.theme, 'light');
});

test('theme selection still works when the browser blocks storage', () => {
  const blocked = () => { throw new Error('Storage unavailable'); };
  const page = loadTheme({ getItem: blocked, setItem: blocked });
  assert.equal(page.initial, 'light');
  page.choose('dark');
  assert.equal(page.dataset.theme, 'dark');
  page.choose('system');
  assert.equal(page.dataset.theme, 'light');
});
