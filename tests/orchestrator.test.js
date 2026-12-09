import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { categoryParentFamily, chooseCategory, clickCategoryBySlug, pickSuggestedCategory, deleteThenRepost } from '../orchestrator.js';

// Read from the live deposit form on 2026-12-09: family -> { slug of the ad URL: label }.
const depositCategories = JSON.parse(readFileSync(new URL('./fixtures/deposit-categories.json', import.meta.url)));

// Issue #1: 22 of the old 53 slugs no longer matched any subcategory of the form.
test('categoryParentFamily knows the family of every subcategory of the deposit form', () => {
  for (const [family, subs] of Object.entries(depositCategories)) {
    for (const slug of Object.keys(subs)) assert.equal(categoryParentFamily(slug), family, slug);
  }
});

function withButtons(labels, fn) {
  const clicked = [];
  const buttons = labels.map((label, i) => ({ textContent: ` ${label} `, click: () => clicked.push(i) }));
  globalThis.document = { querySelectorAll: () => buttons };
  try { return { result: fn(), clicked }; } finally { delete globalThis.document; }
}

test('clickCategoryBySlug finds every subcategory of the deposit form from its slug', () => {
  for (const [family, subs] of Object.entries(depositCategories)) {
    for (const [slug, label] of Object.entries(subs)) {
      const families = Object.keys(depositCategories);
      const { result, clicked } = withButtons([...families, ...Object.values(subs)], () => clickCategoryBySlug(slug));
      assert.deepEqual(result, { ok: true }, slug);
      assert.deepEqual(clicked, [families.length + Object.keys(subs).indexOf(slug)], `${family} > ${slug}`);
    }
  }
});

test('clickCategoryBySlug picks the subcategory, not the family of the same name', () => {
  const clicked = [];
  const buttons = ['family', 'other family', 'subcategory'].map((role, i) => ({
    textContent: ['Animaux', 'Divers', 'Animaux'][i], click: () => clicked.push(role),
  }));
  globalThis.document = { querySelectorAll: () => buttons };
  try { assert.deepEqual(clickCategoryBySlug('animaux'), { ok: true }); } finally { delete globalThis.document; }
  assert.deepEqual(clicked, ['subcategory']);
});

test('clickCategoryBySlug reports the available labels when nothing matches', () => {
  const { result, clicked } = withButtons(['Mode', 'Chaussures'], () => clickCategoryBySlug('vetements'));
  assert.equal(result.ok, false);
  assert.deepEqual(result.available, ['Mode', 'Chaussures']);
  assert.deepEqual(clicked, []);
});

// Records every page function chooseCategory sends, and answers like the deposit form would.
function withWizardTab(answers, fn) {
  const calls = [];
  const store = {};
  globalThis.chrome = {
    storage: { local: { get: async (key) => ({ [key]: store[key] }), set: async (obj) => { Object.assign(store, obj); } } },
    scripting: { executeScript: async ({ func, args }) => {
      calls.push({ func, args });
      const answer = answers.get(func);
      return [{ result: answer === undefined ? true : answer }];
    } },
  };
  return fn(calls).finally(() => { delete globalThis.chrome; });
}

test('chooseCategory hands the ad slug itself to the suggestion matcher', () => withWizardTab(
  new Map([[pickSuggestedCategory, { matched: true, label: 'Mode > Accessoires & Bagagerie' }]]),
  async (calls) => {
    await chooseCategory(1, 'accessoires_bagagerie');
    assert.deepEqual(calls.find(c => c.func === pickSuggestedCategory).args, ['accessoires_bagagerie']);
    assert.equal(calls.some(c => c.func === clickCategoryBySlug), false);
  }));

test('chooseCategory falls back to family then subcategory, with the ad slug unchanged', () => withWizardTab(
  new Map([[pickSuggestedCategory, { matched: false }], [clickCategoryBySlug, { ok: true }]]),
  async (calls) => {
    await chooseCategory(1, 'dvd_films');
    assert.deepEqual(calls.find(c => c.func === clickCategoryBySlug).args, ['dvd_films']);
    assert.ok(calls.some(c => c.args?.[0] === 'Loisirs'), 'family Loisirs clicked');
  }));

// A suggested category is a radio whose container holds two spans: family, then subcategory.
function withRadios(pairs, fn) {
  const clicked = [];
  const leaf = (text) => ({ children: [], textContent: text });
  const radios = pairs.map(([family, sub]) => ({
    closest: () => null,
    parentElement: { querySelectorAll: () => [leaf(family), leaf(sub)] },
    click: () => clicked.push(sub),
  }));
  globalThis.document = { querySelectorAll: () => radios };
  try { return { result: fn(), clicked }; } finally { delete globalThis.document; }
}

test('pickSuggestedCategory matches the subcategory slug exactly', () => {
  const { result, clicked } = withRadios([['Mode', 'Accessoires & Bagagerie'], ['Mode', 'Vêtements']], () => pickSuggestedCategory('accessoires_bagagerie'));
  assert.equal(result.matched, true);
  assert.deepEqual(clicked, ['Accessoires & Bagagerie']);
});

test('pickSuggestedCategory does not take "Accessoires animaux" for animaux', () => {
  const { result, clicked } = withRadios([['Animaux', 'Accessoires animaux']], () => pickSuggestedCategory('animaux'));
  assert.equal(result.matched, false);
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
