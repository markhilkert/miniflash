import type { TutorialCard } from './tutorial-catalog.ts';

export const pilotCourseId = 'pagecraft-row-codec';
export const pilotSectionId = 'codec-exercise';
export const pilotChapterId = 'row-format';
export const pilotDeckId = `tutorial-${pilotCourseId}`;
export const pilotDeckName = 'Pagecraft: row bytes';
export const pilotCards: TutorialCard[] = [
  {
    id: 'count-utf8-bytes',
    front: 'A row format stores a length before a UTF-8 name. What should that length count?',
    back: 'Encoded bytes, not Unicode characters. The decoder uses the length to locate the end of the name in a byte buffer.',
  },
  {
    id: 'integer-byte-order',
    front: 'Why do the writer and reader of a binary row format agree on an integer byte order?',
    back: 'A multibyte integer has no inherent byte order on disk. The reader needs the same order the writer used to reconstruct the original number on every machine.',
  },
  {
    id: 'validate-declared-length',
    front: 'Before slicing a row buffer using its declared field length, what must the decoder check?',
    back: 'Check that the header is complete, the declared length is within the format limit, and the remaining buffer contains the required bytes. Reject malformed rows instead of returning a partial value.',
  },
];
export const pilotCardIds: ReadonlySet<string> = new Set(pilotCards.map(card => card.id));
