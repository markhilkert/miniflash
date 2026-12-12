import { createHash } from 'node:crypto';
import { chmodSync, constants, copyFileSync, createReadStream, lstatSync, mkdirSync, readFileSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { backup, DatabaseSync } from 'node:sqlite';
import { backupManifest, checkedDatabase, checkLiveDirectory } from './study-sqlite.ts';

const databases = ['custom-study.sqlite3', 'study.sqlite3'] as const;
type DatabaseName = typeof databases[number];
const format = 'miniflash-server-v1';
const usage = `Usage: node server-node/study-backup.ts create STUDY_DIR NEW_BACKUP_DIR
       node server-node/study-backup.ts verify BACKUP_DIR
       node server-node/study-backup.ts restore BACKUP_DIR NEW_STUDY_DIR`;

class BackupError extends Error {}

function existingDatabases(directory: string, snapshot = false) {
  const names = databases.filter(name => {
    const path = checkedDatabase(directory, name);
    const exists = lstatSync(path, { throwIfNoEntry: false }) !== undefined;
    if (snapshot || !exists) {
      for (const suffix of ['-journal', '-wal', '-shm']) {
        if (lstatSync(path + suffix, { throwIfNoEntry: false })) {
          throw new BackupError('Unexpected SQLite sidecar. Choose a complete, unmodified backup or study directory.');
        }
      }
    }
    return exists;
  });
  if (!names.length) throw new BackupError('No MiniFlash study databases found.');
  return names;
}

async function digest(path: string) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest('hex');
}

function checkSnapshot(directory: string, name: DatabaseName, created = false) {
  const db = new DatabaseSync(checkedDatabase(directory, name), { readOnly: !created, defensive: true });
  try {
    // A snapshot must stand alone even when its source uses a write-ahead log.
    if (created) db.exec('PRAGMA journal_mode = DELETE');
    const result = db.prepare('PRAGMA integrity_check').all();
    const expectedTable = name === 'study.sqlite3' ? 'study_reviews' : 'custom_decks';
    if (result.length !== 1 || result[0].integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get() ||
        !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(expectedTable)) {
      throw new BackupError('The snapshot failed MiniFlash database checks.');
    }
  } finally {
    db.close();
  }
}

async function verify(directory: string) {
  const names = existingDatabases(directory, true);
  const path = join(dirname(checkedDatabase(directory)), backupManifest);
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat?.isFile() || stat.nlink !== 1 || stat.size > 4096) throw new BackupError('Missing or invalid backup manifest.');
  const manifest = JSON.parse(readFileSync(path, 'utf8'));
  if (manifest?.format !== format || !manifest.files || Object.keys(manifest.files).length !== names.length) {
    throw new BackupError('Unknown or incomplete MiniFlash backup.');
  }
  // Only the two known database names are paths. Nothing in the manifest chooses what to open.
  for (const name of names) {
    if (manifest.files[name] !== await digest(checkedDatabase(directory, name))) {
      throw new BackupError('Backup checksum mismatch. The files may have changed.');
    }
    checkSnapshot(directory, name);
  }
  return names.map(name => ({ name, hash: manifest.files[name] as string }));
}

async function newDirectory(directory: string, write: (path: string, created: string[]) => Promise<void>) {
  const path = dirname(checkedDatabase(directory));
  if (lstatSync(path, { throwIfNoEntry: false })) throw new BackupError('Choose a new destination directory. Existing data stays untouched.');
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  mkdirSync(path, { mode: 0o700 });
  const created: string[] = [];
  try {
    // Both servers refuse to open a backup or interrupted restore as a live study directory.
    const marker = join(path, backupManifest);
    writeFileSync(marker, '{}', { flag: 'wx', mode: 0o600 });
    created.push(marker);
    await write(path, created);
  } catch (error) {
    // Never recursively remove a user-supplied path, even after a partial write.
    for (const file of created.reverse()) unlinkSync(file);
    rmdirSync(path);
    throw error;
  }
}

async function create(source: string, destination: string) {
  checkLiveDirectory(source);
  const names = existingDatabases(source);
  await newDirectory(destination, async (directory, created) => {
    const files: Partial<Record<DatabaseName, string>> = {};
    for (const name of names) {
      const path = checkedDatabase(directory, name);
      writeFileSync(path, '', { flag: 'wx', mode: 0o600 });
      created.push(path);
      const db = new DatabaseSync(checkedDatabase(source, name), { readOnly: true, defensive: true, timeout: 3000 });
      try {
        await backup(db, path);
      } finally {
        db.close();
      }
      checkSnapshot(directory, name, true);
      files[name] = await digest(path);
    }
    writeFileSync(join(directory, backupManifest), JSON.stringify({
      format, created_at: new Date().toISOString(), files,
    }, null, 2) + '\n');
    await verify(directory);
  });
  return names.length;
}

async function restore(source: string, destination: string) {
  const files = await verify(source);
  await newDirectory(destination, async (directory, created) => {
    for (const { name, hash } of files) {
      const path = checkedDatabase(directory, name);
      copyFileSync(checkedDatabase(source, name), path, constants.COPYFILE_EXCL);
      created.push(path);
      chmodSync(path, 0o600);
      if (await digest(path) !== hash) throw new BackupError('The backup changed during restore.');
      checkSnapshot(directory, name);
    }
    unlinkSync(join(directory, backupManifest));
  });
  return files.length;
}

async function main(args: string[]) {
  const [action, source, destination] = args;
  if (action === '--help' && args.length === 1) return console.log(usage);
  if (!source || args.length > 3) throw new BackupError(usage);
  let count: number;
  if (action === 'verify' && args.length === 2) count = (await verify(source)).length;
  else if (action === 'create' && destination) count = await create(source, destination);
  else if (action === 'restore' && destination) count = await restore(source, destination);
  else throw new BackupError(usage);
  console.log(`MiniFlash ${action} complete. Verified ${count} database${count === 1 ? '' : 's'}.`);
}

if (import.meta.main) {
  try { await main(process.argv.slice(2)); }
  catch (error) {
    console.error(error instanceof BackupError ? error.message :
      'Could not complete the backup operation. Check files, space and permissions. Use directories outside the repository with no linked database files.');
    process.exitCode = 1;
  }
}
