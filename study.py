"""Durable progress through the bundled, one-pass study queue."""

import sqlite3
from contextlib import closing, contextmanager
from pathlib import Path


class InvalidReview(ValueError):
    pass


class StudyConflict(Exception):
    pass


def database_path(directory, root):
    try:
        directory = Path(directory).expanduser().resolve()
    except (OSError, RuntimeError):
        raise ValueError('Cannot resolve the study data directory.') from None
    if directory.is_relative_to(root.resolve()) or directory.is_relative_to((root / 'static').resolve()):
        raise ValueError('Choose a study data directory outside the repository.')
    if (directory / 'miniflash-server-backup.json').exists():
        raise ValueError('This is a backup or unfinished restore. Restore it into a new study directory first.')
    database = directory / 'study.sqlite3'
    if any(database.with_name(database.name + suffix).is_symlink()
           for suffix in ('', '-journal', '-wal', '-shm')):
        raise ValueError('The study database and its sidecars must not be symbolic links.')
    return database


class StudyQueue:
    def __init__(self, database, deck):
        if not deck.get('deck_id') or not deck['supplied_ids']:
            raise ValueError('The example deck must have stable deck and card IDs.')
        self.database = database
        self.deck_id = deck['deck_id']
        self.deck_key = deck['key']
        self.cards = [card for card in deck['cards'] if not card.get('archived')]

    @contextmanager
    def _transaction(self):
        self.database.parent.mkdir(parents=True, exist_ok=True)
        with closing(sqlite3.connect(self.database)) as connection, connection:
            # Another client must wait until the current revision has been checked and recorded.
            connection.execute('BEGIN IMMEDIATE')
            connection.execute("""
                CREATE TABLE IF NOT EXISTS study_queue (
                    slot INTEGER PRIMARY KEY CHECK (slot = 1),
                    deck_id TEXT NOT NULL,
                    deck_key TEXT NOT NULL
                )
            """)
            connection.execute("""
                CREATE TABLE IF NOT EXISTS study_reviews (
                    revision INTEGER PRIMARY KEY,
                    request_id TEXT NOT NULL UNIQUE,
                    card_id TEXT NOT NULL UNIQUE,
                    rating TEXT NOT NULL
                )
            """)
            queue = (self.deck_id, self.deck_key)
            connection.execute('INSERT OR IGNORE INTO study_queue VALUES (1, ?, ?)', queue)
            saved = connection.execute('SELECT deck_id, deck_key FROM study_queue').fetchone()
            if saved != queue:
                raise StudyConflict('The bundled queue changed. Choose a separate study data directory.')
            yield connection

    def _current(self, connection):
        revision, = connection.execute('SELECT COALESCE(MAX(revision), 0) FROM study_reviews').fetchone()
        card = self.cards[revision] if revision < len(self.cards) else None
        return revision, card

    def next_card(self):
        with self._transaction() as connection:
            revision, card = self._current(connection)
            return {'deck_id': self.deck_id, 'revision': revision, 'card': card}

    def record_review(self, payload):
        fields = ('deck_id', 'card_id', 'request_id', 'rating', 'revision')
        if not isinstance(payload, dict) or payload.keys() != set(fields):
            raise InvalidReview('A review needs deck_id, card_id, request_id, rating, and revision.')
        deck_id, card_id, request_id, rating, revision = (payload[field] for field in fields)
        if (not all(isinstance(value, str) and value.strip() for value in (deck_id, card_id, request_id))
                or rating not in ('wrong', 'hard', 'medium', 'easy')
                or type(revision) is not int or revision < 0):
            raise InvalidReview('Invalid review fields.')
        try:
            request_id.encode('utf-8')
        except UnicodeEncodeError:
            raise InvalidReview('Invalid review request_id.') from None

        receipt = {'request_id': request_id, 'revision': revision + 1}
        with self._transaction() as connection:
            if deck_id != self.deck_id:
                raise StudyConflict('The review does not match the bundled queue.')
            previous = connection.execute(
                'SELECT revision, card_id, rating FROM study_reviews WHERE request_id = ?',
                (request_id,),
            ).fetchone()
            if previous is not None:
                if previous != (receipt['revision'], card_id, rating):
                    raise StudyConflict('This request_id already belongs to a different review.')
                return receipt

            current_revision, card = self._current(connection)
            if current_revision != revision or card is None or card['id'] != card_id:
                raise StudyConflict('The review is stale. Fetch the current card before rating.')
            connection.execute(
                'INSERT INTO study_reviews (revision, request_id, card_id, rating) VALUES (?, ?, ?, ?)',
                (receipt['revision'], request_id, card_id, rating),
            )
            return receipt
