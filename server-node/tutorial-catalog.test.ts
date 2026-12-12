import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseTutorialCatalog, parseTutorialJson } from './tutorial-catalog.ts';

const catalog = {
  version: 1,
  course_id: 'lab-a',
  deck: 'Lab A',
  sections: [
    { chapter_id: 'intro', section_id: 'welcome', trigger: 'manual',
      cards: [{ id: 'first', front: 'Question text', back: 'Answer text' }] },
    { chapter_id: 'build', section_id: 'exercise', trigger: 'check',
      cards: [{ id: 'second', front: 'Another question', back: 'Another answer', archived: false }] },
  ],
};

test('tutorial catalogs accept the strict schema and optional archived status', () => {
  assert.deepEqual(parseTutorialCatalog(JSON.stringify(catalog), 'lab-a'), catalog);
});

test('tutorial catalogs reject malformed text, duplicate keys, and unpaired surrogates', () => {
  for (const front of ['', '  ', '\0', '\ud800']) {
    const invalid = structuredClone(catalog);
    invalid.sections[0].cards[0].front = front;
    assert.throws(() => parseTutorialCatalog(JSON.stringify(invalid), 'lab-a'));
  }
  assert.throws(() => parseTutorialJson('{"version":1,"version":1}'));
  assert.throws(() => parseTutorialJson('{"card":{"id":"a","id":"b"}}'));
});

test('tutorial catalogs reject reserved or unstable IDs and duplicate course identifiers', () => {
  for (const id of ['constructor', 'prototype', '__proto__', 'bad id', 'white-space ']) {
    const invalid = structuredClone(catalog);
    invalid.sections[0].cards[0].id = id;
    assert.throws(() => parseTutorialCatalog(JSON.stringify(invalid), 'lab-a'), id);
  }
  const duplicateCard = structuredClone(catalog);
  duplicateCard.sections[1].cards[0].id = 'first';
  assert.throws(() => parseTutorialCatalog(JSON.stringify(duplicateCard), 'lab-a'));
  const duplicateSection = structuredClone(catalog);
  duplicateSection.sections[1].section_id = 'welcome';
  assert.throws(() => parseTutorialCatalog(JSON.stringify(duplicateSection), 'lab-a'));
  assert.throws(() => parseTutorialCatalog(JSON.stringify(catalog), 'constructor'));
});

test('tutorial catalogs reject fields outside their declared schema', () => {
  const invalid = structuredClone(catalog) as typeof catalog & { public_url?: string };
  invalid.public_url = 'https://example.invalid';
  assert.throws(() => parseTutorialCatalog(JSON.stringify(invalid), 'lab-a'));
  const invalidCard = structuredClone(catalog) as typeof catalog;
  (invalidCard.sections[0].cards[0] as typeof invalidCard.sections[0]['cards'][number] & { source?: string }).source = 'imported';
  assert.throws(() => parseTutorialCatalog(JSON.stringify(invalidCard), 'lab-a'));
});
