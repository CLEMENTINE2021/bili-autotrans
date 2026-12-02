import assert from 'node:assert/strict';
import test from 'node:test';

import {
  FEED_TABS_STORAGE_KEY,
  filterItems,
  loadTabs,
  normalizeTab,
  parseKeywordList,
  saveTabs,
} from '../public/feedTabs.js';

function memoryStorage(initial = {}) {
  const data = { ...initial };
  return {
    getItem: (k) => (k in data ? data[k] : null),
    setItem: (k, v) => {
      data[k] = String(v);
    },
  };
}

test('normalizeTab cleans user input and drops tabs without an id', () => {
  assert.equal(normalizeTab(null), null);
  assert.equal(normalizeTab({ name: 'no id' }), null);

  const tab = normalizeTab({
    id: 'a b<c>',
    name: '  ',
    source: 'weird',
    rid: 99999,
    order: 'nope',
    filters: { exclude: ' a, b ,,A', minDurationMin: '-5', maxDurationMin: 'x', minViews: '1200.7' },
  });
  assert.equal(tab.id, 'abc');
  assert.equal(tab.name, 'abc', 'falls back to the id when the name is empty');
  assert.equal(tab.source, 'ranking');
  assert.equal(tab.rid, 0, 'unknown partitions fall back to the whole site');
  assert.equal(tab.order, 'totalrank');
  assert.deepEqual(tab.filters.exclude, ['a', 'b']);
  assert.equal(tab.filters.minDurationMin, 0);
  assert.equal(tab.filters.maxDurationMin, 0);
  assert.equal(tab.filters.minViews, 1200);

  const search = normalizeTab({ id: 's1', name: 'ML', source: 'search', keyword: ' 机器学习 ', order: 'click', rid: 36 });
  assert.equal(search.source, 'search');
  assert.equal(search.keyword, '机器学习');
  assert.equal(search.order, 'click');
  assert.equal(search.rid, 36);
});

test('parseKeywordList splits on commas, semicolons and newlines and removes duplicates', () => {
  assert.deepEqual(parseKeywordList('广告, 抽奖；Ad\n广告,ad'), ['广告', '抽奖', 'Ad']);
  assert.deepEqual(parseKeywordList(''), []);
});

test('tabs persist in storage and corrupt data is ignored', () => {
  const storage = memoryStorage();
  assert.deepEqual(loadTabs(storage), []);
  const tab = normalizeTab({ id: 't1', name: 'Tech', source: 'ranking', rid: 188 });
  saveTabs([tab], storage);
  assert.deepEqual(loadTabs(storage), [tab]);

  assert.deepEqual(loadTabs(memoryStorage({ [FEED_TABS_STORAGE_KEY]: '{not json' })), []);
  assert.deepEqual(loadTabs(memoryStorage({ [FEED_TABS_STORAGE_KEY]: '{"a":1}' })), []);
  assert.deepEqual(loadTabs(memoryStorage({ [FEED_TABS_STORAGE_KEY]: '[1,{"id":"ok"},null]' })).map((x) => x.id), ['ok']);
});

test('filterItems applies blocked words, duration limits and minimum views', () => {
  const items = [
    { title: '正常视频', uploader: { name: 'UP1' }, duration: 600, viewCount: 5000 },
    { title: '抽奖活动', uploader: { name: 'UP2' }, duration: 600, viewCount: 5000 },
    { title: '短片', uploader: { name: 'AD Channel' }, duration: 30, viewCount: 5000 },
    { title: '超长直播', uploader: { name: 'UP3' }, duration: 7200, viewCount: 5000 },
    { title: '冷门', uploader: { name: 'UP4' }, duration: 600, viewCount: 10 },
  ];
  assert.equal(filterItems(items, {}).length, 5);
  assert.deepEqual(filterItems(items, { exclude: ['抽奖', 'ad'] }).map((i) => i.title), ['正常视频', '超长直播', '冷门']);
  assert.deepEqual(filterItems(items, { minDurationMin: 1, maxDurationMin: 60 }).map((i) => i.title), ['正常视频', '抽奖活动', '冷门']);
  assert.deepEqual(filterItems(items, { minViews: 1000 }).map((i) => i.title), ['正常视频', '抽奖活动', '短片', '超长直播']);
});

test('migrateStorageKeys moves settings saved under old key names and keeps newer values', async () => {
  const { migrateStorageKeys, STORAGE_KEYS } = await import('../public/storageKeys.js');
  const data = new Map([
    ['pipepipe_bili_danmaku_v1', '{"opacity":0.5}'],
    ['biliweb.loginPromptDismissed', '1'],
    [STORAGE_KEYS.loginPromptDismissed, '0'],
  ]);
  const storage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
  };
  migrateStorageKeys(storage);
  assert.equal(data.get(STORAGE_KEYS.prefs), '{"opacity":0.5}');
  assert.equal(data.get(STORAGE_KEYS.loginPromptDismissed), '0', 'an existing new value wins');
  assert.equal(data.has('pipepipe_bili_danmaku_v1'), false);
  assert.equal(data.has('biliweb.loginPromptDismissed'), false);
  migrateStorageKeys({ getItem() { throw new Error('denied'); } });
});
