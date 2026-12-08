import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categoryParentFamily, clickButtonByLabel, deleteThenRepost } from '../orchestrator.js';

// Issue #1: these two slugs failed the manual category fallback.
test('categoryParentFamily knows services_evenementiels', () => {
  assert.equal(categoryParentFamily('services_evenementiels'), 'Services');
});

function withButtons(labels, fn) {
  const clicked = [];
  const buttons = labels.map(label => ({ textContent: ` ${label} `, click: () => clicked.push(label) }));
  globalThis.document = { querySelectorAll: () => buttons };
  try { return { result: fn(), clicked }; } finally { delete globalThis.document; }
}

test('clickButtonByLabel ignores accents and case: "Vetements" finds "Vêtements"', () => {
  const { result, clicked } = withButtons(['Mode', 'Vêtements', 'Chaussures'], () => clickButtonByLabel('Vetements'));
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(clicked, ['Vêtements']);
});

test('clickButtonByLabel reports the available labels when nothing matches', () => {
  const { result, clicked } = withButtons(['Mode', 'Chaussures'], () => clickButtonByLabel('Vetements'));
  assert.equal(result.ok, false);
  assert.deepEqual(result.available, ['Mode', 'Chaussures']);
  assert.deepEqual(clicked, []);
});

function withStorage(fn) {
  const store = {};
  globalThis.chrome = {
    storage: { local: {
      get: async (key) => ({ [key]: store[key] }),
      set: async (obj) => { Object.assign(store, obj); },
    } },
  };
  return fn(store).finally(() => { delete globalThis.chrome; });
}

const adData = { subject: 'Vélo', body: 'Très bon état', price: 120, photos: ['a.jpg', 'b.jpg'] };

test('deleteThenRepost keeps the scraped data when the repost fails after the delete', () => withStorage(async (store) => {
  const calls = [];
  await assert.rejects(
    deleteThenRepost('42', adData, {
      remove: async () => { calls.push('remove'); },
      repost: async () => { calls.push('repost'); throw new Error('wizard timeout'); },
    }),
    /wizard timeout/,
  );
  assert.deepEqual(calls, ['remove', 'repost']);
  assert.deepEqual(store.pendingReposts['42'], adData);
}));

test('deleteThenRepost saves the data before the delete runs', () => withStorage(async (store) => {
  let savedAtDelete;
  await assert.rejects(deleteThenRepost('42', adData, {
    remove: async () => { savedAtDelete = store.pendingReposts?.['42']; throw new Error('delete failed'); },
    repost: async () => {},
  }));
  assert.deepEqual(savedAtDelete, adData);
}));

test('deleteThenRepost clears the saved data after a successful repost and keeps other ads', () => withStorage(async (store) => {
  store.pendingReposts = { '7': { subject: 'Autre' } };
  await deleteThenRepost('42', adData, { remove: async () => {}, repost: async () => {} });
  assert.deepEqual(store.pendingReposts, { '7': { subject: 'Autre' } });
}));

test('deleteThenRepost does not fail when clearing the saved data throws after a successful repost', () => withStorage(async () => {
  const chromeStorage = globalThis.chrome.storage.local;
  const realSet = chromeStorage.set;
  chromeStorage.set = async (obj) => {
    if ('pendingReposts' in obj && !obj.pendingReposts['42']) throw new Error('quota');
    return realSet(obj);
  };
  await deleteThenRepost('42', adData, { remove: async () => {}, repost: async () => {} });
}));

test('deleteThenRepost rethrows the repost error even when logging it fails', () => withStorage(async () => {
  const chromeStorage = globalThis.chrome.storage.local;
  const realSet = chromeStorage.set;
  chromeStorage.set = async (obj) => {
    if ('log' in obj) throw new Error('log failed');
    return realSet(obj);
  };
  await assert.rejects(
    deleteThenRepost('42', adData, { remove: async () => {}, repost: async () => { throw new Error('wizard timeout'); } }),
    /wizard timeout/,
  );
}));

test('deleteThenRepost does not fail when logging the success throws after a successful repost', () => withStorage(async (store) => {
  const chromeStorage = globalThis.chrome.storage.local;
  const realSet = chromeStorage.set;
  chromeStorage.set = async (obj) => {
    if ('log' in obj) throw new Error('log failed');
    return realSet(obj);
  };
  await deleteThenRepost('42', adData, { remove: async () => {}, repost: async () => {} });
  assert.deepEqual(store.pendingReposts, {});
}));

// runCycle counted the ad as failed when this log write rejected: the log must live
// in deleteThenRepost, behind its catch.
test('deleteThenRepost writes the success log itself', () => withStorage(async (store) => {
  await deleteThenRepost('42', adData, { remove: async () => {}, repost: async () => {} });
  assert.ok(JSON.stringify(store.log).includes('reposted (in moderation)'));
}));
