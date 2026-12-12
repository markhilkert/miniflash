import { constants } from 'node:fs';
import { fstatSync, lstatSync, openSync, readFileSync, realpathSync, closeSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export type TutorialCard = { id: string; front: string; back: string; archived?: boolean };
export type TutorialSection = {
  chapter_id: string; section_id: string; trigger: 'check' | 'manual'; cards: TutorialCard[];
};
export type TutorialCatalog = {
  version: 1; course_id: string; deck: string; sections: TutorialSection[];
};

const maxCatalogBytes = 1024 * 1024;
const identifier = /^[a-z0-9][a-z0-9-]{0,63}$/;
const reservedIdentifiers = new Set(['__proto__', 'constructor', 'prototype']);
const applicationRoot = realpathSync(fileURLToPath(new URL('../', import.meta.url)));
const staticRoot = realpathSync(join(applicationRoot, 'static'));

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, required: string[], optional: string[] = []) {
  const keys = Object.keys(value);
  return required.every(key => Object.hasOwn(value, key)) &&
    keys.every(key => required.includes(key) || optional.includes(key));
}

function text(value: unknown): value is string {
  return typeof value === 'string' && value.isWellFormed() && value.trim().length > 0 && !value.includes('\0');
}

function validIdentifier(value: unknown): value is string {
  return typeof value === 'string' && identifier.test(value) && !reservedIdentifiers.has(value);
}

function assertNoDuplicateKeys(source: string) {
  const objects: Array<{ keys: Set<string>; expectingKey: boolean }> = [];
  for (let index = 0; index < source.length; index++) {
    const character = source[index];
    const current = objects.at(-1);
    if (character === '"') {
      let end = index + 1;
      for (; end < source.length; end++) {
        if (source[end] === '\\') end++;
        else if (source[end] === '"') break;
      }
      if (end >= source.length) return;
      let following = end + 1;
      while (/[\t\n\r ]/.test(source[following] ?? '')) following++;
      if (current?.expectingKey && source[following] === ':') {
        const key = JSON.parse(source.slice(index, end + 1)) as string;
        if (current.keys.has(key)) throw new Error('Catalog objects cannot repeat a field.');
        current.keys.add(key);
        current.expectingKey = false;
      }
      index = end;
    } else if (character === '{') {
      objects.push({ keys: new Set(), expectingKey: true });
    } else if (character === '}') {
      objects.pop();
    } else if (character === ',' && current) {
      current.expectingKey = true;
    }
  }
}

export function parseTutorialJson(source: string): unknown {
  assertNoDuplicateKeys(source);
  return JSON.parse(source);
}

export function parseTutorialCatalog(source: string, expectedCourseId: string): TutorialCatalog {
  const value = parseTutorialJson(source);
  if (!object(value) || !exactKeys(value, ['version', 'course_id', 'deck', 'sections']) ||
      value.version !== 1 || value.course_id !== expectedCourseId || !validIdentifier(value.course_id) ||
      !text(value.deck) || !Array.isArray(value.sections) || value.sections.length === 0) {
    throw new Error('Invalid tutorial course catalog.');
  }

  const sectionIds = new Set<string>();
  const cardIds = new Set<string>();
  const sections = value.sections.map((candidate): TutorialSection => {
    if (!object(candidate) || !exactKeys(candidate, ['chapter_id', 'section_id', 'trigger', 'cards']) ||
        !validIdentifier(candidate.chapter_id) || !validIdentifier(candidate.section_id) ||
        (candidate.trigger !== 'check' && candidate.trigger !== 'manual') ||
        !Array.isArray(candidate.cards) || candidate.cards.length === 0 || sectionIds.has(candidate.section_id)) {
      throw new Error('Invalid tutorial section catalog.');
    }
    sectionIds.add(candidate.section_id);
    const cards = candidate.cards.map((entry): TutorialCard => {
      if (!object(entry) || !exactKeys(entry, ['id', 'front', 'back'], ['archived']) ||
          !validIdentifier(entry.id) || cardIds.has(entry.id) || !text(entry.front) || !text(entry.back) ||
          ('archived' in entry && typeof entry.archived !== 'boolean')) {
        throw new Error('Invalid tutorial card catalog.');
      }
      cardIds.add(entry.id);
      return { id: entry.id, front: entry.front, back: entry.back,
        ...(typeof entry.archived === 'boolean' ? { archived: entry.archived } : {}) };
    });
    return { chapter_id: candidate.chapter_id, section_id: candidate.section_id,
      trigger: candidate.trigger, cards };
  });

  return { version: 1, course_id: value.course_id, deck: value.deck, sections };
}

function isInside(path: string, parent: string) {
  const relativePath = relative(parent, path);
  return relativePath === '' || (relativePath !== '..' && !relativePath.startsWith('..' + sep) && !isAbsolute(relativePath));
}

export function parseTutorialCatalogDirectory(value: string | undefined) {
  if (value === undefined) return;
  const configured = resolve(value);
  const directory = realpathSync(configured);
  if (!lstatSync(directory).isDirectory() || isInside(directory, applicationRoot) || isInside(directory, staticRoot)) {
    throw new Error('Choose a trusted tutorial catalog directory outside the MiniFlash checkout and static files.');
  }
  return directory;
}

export function readTutorialCatalog(directory: string, courseId: string): TutorialCatalog {
  if (!validIdentifier(courseId)) throw new Error('Invalid course ID.');
  if (realpathSync(directory) !== directory) throw new Error('The tutorial catalog directory changed.');
  const filename = join(directory, courseId + '.json');
  const before = lstatSync(filename);
  if (!before.isFile() || before.nlink !== 1 || before.size > maxCatalogBytes) {
    throw new Error('Invalid tutorial catalog file.');
  }
  const descriptor = openSync(filename, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.nlink !== 1 || opened.size > maxCatalogBytes ||
        opened.ino !== before.ino || opened.dev !== before.dev) {
      throw new Error('Tutorial catalog file changed while opening.');
    }
    const bytes = readFileSync(descriptor);
    if (bytes.length > maxCatalogBytes) throw new Error('Tutorial catalog is too large.');
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    return parseTutorialCatalog(source, courseId);
  } finally {
    closeSync(descriptor);
  }
}
