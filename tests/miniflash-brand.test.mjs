import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Handoff from '../static/handoff.js';

async function serve() {
  const data = await mkdtemp(join(tmpdir(), 'miniflash-brand-'));
  const server = spawn(process.execPath, ['server-node/main.ts', '--port', '0', '--study-data-dir', data], {
    cwd: new URL('../', import.meta.url),
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const closed = once(server, 'close');
  server.stderr.resume();
  try {
    const origin = await new Promise((resolve, reject) => {
      let output = '';
      const timeout = setTimeout(() => reject(new Error('Study server did not start')), 5000);
      server.once('error', reject);
      server.once('close', () => reject(new Error('Study server closed before listening')));
      server.stdout.on('data', chunk => {
        output += chunk;
        const port = /http:\/\/localhost:(\d+)/.exec(output)?.[1];
        if (port) {
          clearTimeout(timeout);
          resolve(`http://127.0.0.1:${port}`);
        }
      });
    });
    return { origin, async stop() { server.kill(); await closed; await rm(data, { recursive: true, force: true }); } };
  } catch (error) {
    server.kill();
    await closed;
    await rm(data, { recursive: true, force: true });
    throw error;
  }
}

test('Cram, Due Today and Server study serve the MiniFlash identity', async () => {
  const server = await serve();
  try {
    for (const path of ['/', '/due', '/study']) {
      const response = await fetch(server.origin + path);
      assert.equal(response.status, 200, path);
      const html = await response.text();
      assert.ok(/<title>[^<]*MiniFlash[^<]*<\/title>/.test(html), `${path} has a MiniFlash title`);
      assert.ok(/<a class="brand"[^>]*>[^<]*<span>MiniFlash<\/span><\/a>/.test(html), `${path} has a MiniFlash brand`);
      assert.ok(!/Flash Me|flash me/i.test(html), `${path} has no legacy visible brand`);
    }
  } finally {
    await server.stop();
  }
});

test('a legacy snapshot retains its format and ratings after restore', () => {
  const state = {
    decks: [{ key: 'legacy', deck: 'Synthetic', cards: [{ id: 'card-1', front: 'Q', back: 'A' }] }],
    active: 'legacy',
    progress: { legacy: { 'card-1': { seen: 1, got: 1, misses: 0, last: 'got' } } },
    settings: { topic: '', shuffle: false, missed: false },
    session: { active: 'legacy', queue: ['card-1'], position: 0, round: 2 },
  };
  const restored = Handoff.parseBackup({ format: 'flash-me-backup-v1', state });
  assert.equal(restored.progress.legacy['card-1'].seen, 1);
  assert.deepEqual(restored.session.queue, ['card-1']);
  assert.equal(Handoff.makeBackup(restored).format, 'flash-me-backup-v1');
});
