import { test } from 'node:test';
import assert from 'node:assert/strict';
import { categoryParentFamily, clickButtonByLabel } from '../orchestrator.js';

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
