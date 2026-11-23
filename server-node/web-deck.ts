import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import { parse } from 'csv-parse/sync';

type RecordValue = Record<string, unknown>;

export function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

const whitespace = '[\\u0009-\\u000d\\u001c-\\u0020\\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000]';
const jsonStart = new RegExp('^' + whitespace + '*[\\[{]', 'u');
const edgeWhitespace = new RegExp('^' + whitespace + '+|' + whitespace + '+$', 'gu');
function trim(value: string) { return value.replace(edgeWhitespace, ''); }

function nonblank(value: unknown): value is string {
  return typeof value === 'string' && trim(value).length > 0;
}

function asciiJsonString(value: string) {
  return JSON.stringify(value).replace(/[\u007f-\uffff]/g, unit =>
    '\\u' + unit.charCodeAt(0).toString(16).padStart(4, '0'));
}

function codePointOrder(left: string, right: string) {
  const a = left[Symbol.iterator]();
  const b = right[Symbol.iterator]();
  for (;;) {
    const x = a.next();
    const y = b.next();
    if (x.done || y.done) return Number(y.done) - Number(x.done);
    const difference = x.value.codePointAt(0)! - y.value.codePointAt(0)!;
    if (difference) return difference;
  }
}

// The browser uses the existing Python-format key to identify an imported deck.
// SQLite's independent persisted queue identity is deliberately not involved.
function pythonKeyJson(value: unknown): string {
  if (typeof value === 'string') return asciiJsonString(value);
  if (value === null || typeof value === 'boolean' || Number.isSafeInteger(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(pythonKeyJson).join(', ') + ']';
  if (record(value)) {
    return '{' + Object.keys(value).sort(codePointOrder).map(key =>
      asciiJsonString(key) + ': ' + pythonKeyJson(value[key])).join(', ') + '}';
  }
  throw new Error('Card metadata numbers must be safe JSON integers.');
}

export class UnsupportedDeckNumber extends Error {}

export function parseNativeDeckJson(text: string): unknown {
  return JSON.parse(text, (_key: string, value: unknown, context?: { source?: string }) => {
    if (typeof value === 'number' &&
        (!Number.isSafeInteger(value) || !/^-?\d+$/.test(context?.source ?? ''))) {
      throw new UnsupportedDeckNumber();
    }
    return value;
  });
}

export function normalizeNativeDeck(input: unknown, fallback = 'Imported deck', positional = false) {
  const data = Array.isArray(input) ? { cards: input as unknown[] } : input;
  if (!record(data) || !Array.isArray(data.cards)) {
    throw new Error('JSON must contain a cards array, or be an array of cards.');
  }
  const deck = { ...data };
  if (deck.warnings === null) delete deck.warnings;
  if ('warnings' in deck && (!Array.isArray(deck.warnings) || !deck.warnings.every(w => typeof w === 'string'))) {
    throw new Error('Deck warnings must be an array of strings.');
  }
  if ('deck_id' in deck && !nonblank(deck.deck_id)) throw new Error('deck_id must be a non-empty string.');
  if ('deck' in deck && typeof deck.deck !== 'string') throw new Error('Deck name must be text.');

  const ids = new Set<string>();
  let suppliedIds = !positional;
  const cards = (data.cards as unknown[]).map((value, index) => {
    const label = 'Card ' + (index + 1);
    if (!record(value) || !nonblank(value.front) || !nonblank(value.back)) {
      throw new Error(label + ' needs non-empty front and back strings.');
    }
    const card = { ...value };
    for (const key of ['topic', 'source', 'source_deck', 'tags', 'content_format']) {
      if (card[key] === null) delete card[key];
    }
    suppliedIds &&= 'id' in card;
    if ('id' in card && typeof card.id !== 'string' && !Number.isSafeInteger(card.id)) {
      throw new Error(label + ' ID must be a string or integer.');
    }
    if ('archived' in card && typeof card.archived !== 'boolean') {
      throw new Error(label + ' archived must be true or false.');
    }
    const id = String(card.id ?? index + 1);
    if (!nonblank(id)) throw new Error(label + ' needs a non-empty ID.');
    if (['__proto__', 'constructor', 'prototype'].includes(id)) throw new Error(label + ' uses a reserved ID.');
    if (ids.has(id)) throw new Error('Card IDs must be unique within a deck.');
    ids.add(id);
    for (const field of ['topic', 'source', 'source_deck']) {
      if (field in card && typeof card[field] !== 'string') {
        throw new Error(label + ' metadata ' + field + ' must be a string.');
      }
    }
    if ('tags' in card && typeof card.tags !== 'string' &&
        !(Array.isArray(card.tags) && card.tags.every(tag => typeof tag === 'string'))) {
      throw new Error(label + ' metadata tags must be a string or an array of strings.');
    }
    if ('content_format' in card && card.content_format !== 'markdown' && card.content_format !== 'html') {
      throw new Error(label + ' content_format must be markdown or html.');
    }
    return { ...card, id };
  });
  if (!cards.length) throw new Error('The deck contains no cards.');
  const name = typeof deck.deck === 'string' && deck.deck ? deck.deck : fallback;
  return { ...deck, deck: name, cards, supplied_ids: suppliedIds };
}

export function normalizeDeck(input: unknown, fallback = 'Imported deck', positional = false) {
  const deck = normalizeNativeDeck(input, fallback, positional);
  const key = createHash('sha256').update(pythonKeyJson([deck.deck, deck.cards])).digest('hex').slice(0, 20);
  return { ...deck, key };
}

const separators = new Map([['tab', '\t'], ['comma', ','], ['semicolon', ';'], ['pipe', '|'], ['space', ' ']]);

function importRows(text: string, name: string) {
  const headers = new Map<string, string>();
  // Leading Anki directives are physical lines; the remaining input goes to
  // the CSV parser whole so quoted field line breaks survive byte-for-byte.
  const header = /#[^\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]*(?:\r\n|[\r\n\v\f\x1c-\x1e\u0085\u2028\u2029]|$)/y;
  let offset = 0;
  for (let line = header.exec(text); line; line = header.exec(text)) {
    offset = header.lastIndex;
    const directive = trim(line[0].slice(1));
    const colon = directive.indexOf(':');
    if (colon !== -1) headers.set(directive.slice(0, colon).toLowerCase(), trim(directive.slice(colon + 1)));
  }
  const content = text.slice(offset);
  const delimiter = headers.has('separator') ? separators.get(headers.get('separator')!.toLowerCase()) ?? '\t'
    : !content.includes('\t') && content.includes(',') ? ',' : '\t';
  const column = (key: string) => {
    const value = headers.get(key) ?? '';
    return /^\d+$/.test(value) ? Number(value) - 1 : undefined;
  };
  const tagsColumn = column('tags column');
  const deckColumn = column('deck column');
  const special = new Set([column('guid column'), column('notetype column'), deckColumn, tagsColumn]);
  const defaultDeck = headers.get('deck') || '';
  const format = headers.get('html')?.toLowerCase() === 'true' ? 'html' : 'markdown';
  const cards: RecordValue[] = [];
  let number = 0;
  parse(content, {
    delimiter, record_delimiter: ['\r\n', '\n', '\r'], relax_column_count: true, relax_quotes: true,
    on_record(row: string[]) {
      number++;
      if (!row.some(nonblank)) return null;
      const fields = row.filter((_field, index) => !special.has(index));
      if (!nonblank(fields[0]) || !nonblank(fields[1])) {
        throw new Error('Row ' + number + ' needs at least two non-empty fields (front and back).');
      }
      const card: RecordValue = { front: fields[0], back: fields[1], id: String(number), content_format: format };
      if (fields.length > 2) card.extra_fields = fields.slice(2);
      const tags = tagsColumn === undefined ? undefined : row.at(tagsColumn);
      if (tags !== undefined) card.tags = tags;
      const sourceDeck = (deckColumn !== undefined && deckColumn >= 0 && trim(row[deckColumn] ?? '')) || defaultDeck;
      if (sourceDeck) card.source_deck = sourceDeck;
      cards.push(card);
      return null;
    },
  });
  return normalizeDeck({ deck: defaultDeck || name, cards }, name, true);
}

export function importTextDeck(text: string, filename: string) {
  const name = posix.parse(filename.replace(/\/+$/, '')).name || 'Imported deck';
  const content = text.startsWith('\ufeff') ? text.slice(1) : text;
  if (filename.toLowerCase().endsWith('.json') || jsonStart.test(content)) {
    return normalizeDeck(parseNativeDeckJson(content), name);
  }
  return importRows(content, name);
}
