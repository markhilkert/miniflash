import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';

const root = new URL('../', import.meta.url);

async function start(data, port = 0, preview, clock) {
  const clockScript = 'import { readFileSync } from "node:fs";'
    + 'const NativeDate = globalThis.Date;'
    + 'const current = () => Number(readFileSync(' + JSON.stringify(clock) + ', "utf8"));'
    + 'globalThis.Date = class extends NativeDate { constructor(...args) { super(...(args.length ? args : [current()])); }'
    + 'static now() {return current();} };';
  const testClock = clock ? ['--import', 'data:text/javascript;base64,' + Buffer.from(clockScript).toString('base64')] : [];
  const server = spawn(process.execPath, [...testClock, 'server-node/main.ts', '--port', String(port),
    ...(data ? ['--study-data-dir', data] : [])], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: preview ? { ...process.env, FLASH_ME_SERVE_ORIGIN: preview.origin, FLASH_ME_SERVE_LOGIN: preview.login } : process.env });
  const ended = once(server, 'close').catch(() => []);
  async function stop() {
    if (server.exitCode === null && server.signalCode === null) server.kill();
    await ended;
  }
  try {
    let output = '';
    server.stderr.resume();
    const listenPort = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('Local server did not start')), 5000);
      const fail = error => { clearTimeout(timer); reject(error); };
      server.once('close', () => fail(new Error('Local server quit before listening')));
      server.once('error', fail);
      server.stdout.on('data', bytes => {
        output += bytes;
        const match = /http:\/\/localhost:(\d+)/.exec(output);
        if (match) { clearTimeout(timer); resolve(Number(match[1])); }
      });
    });
    return { port: listenPort, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}

async function visible(page, selector, text) {
  await page.locator(selector).filter({ hasText: text }).waitFor({ state: 'visible' });
}

test('a timestamped Cram snapshot fits its name and controls at 320px', { timeout: 25000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const state = {
    decks: [{ key: 'before', deck: 'Previously saved', cards: [{ id: 'one', front: '2 + 5', back: '7' }] }],
    active: 'before',
    progress: { before: { one: { seen: 4, got: 3, misses: 1, last: 'got' } } },
    settings: { topic: '', shuffle: false, missed: false },
    session: { active: 'before', queue: ['one'], position: 0, round: 2 },
  };
  let browser;
  let server;
  try {
    server = await start();
    const origin = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 320, height: 844 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    await page.goto(origin + '/');
    await page.evaluate(saved => localStorage.setItem('flash-me-v1', JSON.stringify(saved)), state);
    await page.reload();
    const [download] = await Promise.all([page.waitForEvent('download'), page.locator('#backup').click()]);
    const backupBytes = await readFile(await download.path());
    const backup = JSON.parse(backupBytes.toString('utf8'));
    assert.equal(backup.format, 'flash-me-backup-v1');
    const expectedName = `Previously saved · ${backup.exported_at}`;
    await page.locator('#file').setInputFiles({ name: download.suggestedFilename(), mimeType: 'application/json',
      buffer: backupBytes });
    await page.locator('#handoff-dialog [value="keep"]').click();
    await visible(page, '#message', 'Snapshot kept separately');
    await page.reload();
    assert.equal(await page.locator('#deck-title').textContent(), expectedName);
    const selectedName = page.locator('.deck-item.selected strong');
    assert.equal(await selectedName.textContent(), expectedName);
    const layout = await page.evaluate(() => {
      const measure = element => {
        const rect = element.getBoundingClientRect();
        return { left: rect.left, right: rect.right, scrollWidth: element.scrollWidth,
          clientWidth: element.clientWidth, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight };
      };
      return { viewport: innerWidth, pageWidth: document.documentElement.scrollWidth,
        title: measure(document.querySelector('#deck-title')),
        libraryName: measure(document.querySelector('.deck-item.selected strong')),
        edit: measure(document.querySelector('#edit')),
        restart: measure(document.querySelector('#restart')) };
    });
    assert.ok(layout.pageWidth <= layout.viewport + 1, JSON.stringify(layout));
    for (const name of ['title', 'libraryName']) {
      const bounds = layout[name];
      assert.ok(bounds.scrollWidth <= bounds.clientWidth + 1 &&
        bounds.scrollHeight <= bounds.clientHeight + 1, `${name} is clipped: ${JSON.stringify(layout)}`);
    }
    for (const name of ['edit', 'restart']) {
      assert.equal(await page.locator('#' + name).isVisible(), true);
      assert.ok(layout[name].left >= -1 && layout[name].right <= layout.viewport + 1,
        `${name} is off-screen: ${JSON.stringify(layout)}`);
    }
  } finally {
    await browser?.close();
    await server?.stop();
  }
});

test('server study passes one real rating between independent Chrome profiles, with Cram unchanged', { timeout: 45000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core index.mjs and a Chrome executable with FLASH_ME_PLAYWRIGHT_MODULE and FLASH_ME_CHROME.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  const data = join(scratch, 'study');
  let browser;
  let server;
  try {
    server = await start(data);
    const origin = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    console.log('Chrome ' + browser.version());
    const pageErrors = [];
    const external = [];
    const studyRequests = [];
    async function profile() {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      const page = await context.newPage();
      page.setDefaultTimeout(4000);
      await context.route('**/*', route => {
        if (new URL(route.request().url()).origin !== origin) {
          external.push(new URL(route.request().url()).protocol);
          return route.abort();
        }
        return route.continue();
      });
      page.on('pageerror', error => pageErrors.push(error.message));
      page.on('request', request => {
        const path = new URL(request.url()).pathname;
        if (path.startsWith('/api/srs/') || path === '/api/check-answer') studyRequests.push(path);
      });
      assert.equal((await page.goto(origin + '/')).status(), 200);
      return { context, page };
    }
    const a = await profile();
    const b = await profile();
    const sample = JSON.parse(await readFile(new URL('../example_cards.json', import.meta.url), 'utf8'));
    const [first, second] = sample.cards.filter(card => !card.archived);
    assert.ok(first && second);
    const cramDeck = { deck: 'Synthetic browser-only practice', deck_id: 'qa-browser-only',
      cards: [{ id: 'local-only', front: 'Local-only practice question', back: 'Local-only practice answer' }] };
    const chosen = a.page.waitForEvent('filechooser');
    await a.page.getByRole('button', { name: '+ Import', exact: true }).click();
    await (await chosen).setFiles({ name: 'synthetic-cram.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(cramDeck)) });
    await visible(a.page, '#front', cramDeck.cards[0].front);
    await a.page.getByRole('button', { name: /Show answer/ }).click();
    await a.page.getByRole('button', { name: /^Easy/ }).click();
    await visible(a.page, '#message', 'rated Easy');
    const snapshot = await a.page.evaluate(() => localStorage.getItem('flash-me-v1'));
    const original = JSON.parse(snapshot);
    assert.equal(original.progress[original.active]['local-only'].events.length, 1);
    assert.equal(await b.page.evaluate(() => localStorage.getItem('flash-me-v1')), null);
    assert.deepEqual(studyRequests, []);
    assert.equal(existsSync(data), false);

    async function openStudy({ page }) {
      await page.getByRole('link', { name: 'Server study', exact: true }).waitFor({ state: 'visible' });
      await page.getByRole('link', { name: 'Server study', exact: true }).click();
      await page.waitForURL(origin + '/study');
      await visible(page, '#study-question', first.front);
      const reveal = page.getByRole('button', { name: 'Show answer', exact: true });
      await reveal.focus();
      await page.keyboard.press('Enter');
      await visible(page, '#study-answer', first.back);
      assert.equal(await page.evaluate(() => document.activeElement.id), 'study-answer');
      await page.keyboard.press('Tab');
      assert.equal(await page.evaluate(() => document.activeElement.dataset.studyRating), 'wrong');
    }
    await openStudy(a);
    await openStudy(b);

    // The server commits, but the first browser loses the acknowledgement.
    let sent;
    await a.page.route('**/api/srs/reviews', async route => {
      sent = route.request().postDataJSON();
      const response = await route.fetch();
      assert.equal(response.status(), 200);
      await route.abort('failed');
    }, { times: 1 });
    await a.page.getByRole('button', { name: 'Medium', exact: true }).click();
    const retry = a.page.getByRole('button', { name: 'Retry rating', exact: true });
    await retry.waitFor({ state: 'visible' });
    const retryPosted = a.page.waitForRequest(request => new URL(request.url()).pathname === '/api/srs/reviews' && request.method() === 'POST');
    await retry.click();
    assert.deepEqual((await retryPosted).postDataJSON(), sent);
    await visible(a.page, '#study-question', second.front);

    // Profile B still has its old card and cannot overwrite A's result.
    const conflict = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/reviews');
    await b.page.getByRole('button', { name: 'Wrong', exact: true }).click();
    assert.equal((await conflict).status(), 409);
    await visible(b.page, '#study-status', /changed|moved on|stale/i);
    await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).click();
    await visible(b.page, '#study-question', second.front);

    const port = server.port;
    await server.stop();
    server = await start(data, port);
    await b.page.reload();
    await visible(b.page, '#study-question', second.front);
    await a.page.getByRole('link', { name: 'Back to Cram', exact: true }).click();
    await visible(a.page, '#deck-title', cramDeck.deck);
    assert.equal(await a.page.evaluate(() => localStorage.getItem('flash-me-v1')), snapshot);
    assert.equal(await b.page.evaluate(() => localStorage.getItem('flash-me-v1')), null);

    const db = new DatabaseSync(join(data, 'study.sqlite3'), { readOnly: true });
    try {
      const rows = db.prepare('SELECT revision, card_id, rating FROM study_reviews').all();
      assert.equal(rows.length, 1);
      assert.equal(rows[0].revision, 1);
      assert.equal(rows[0].card_id, String(first.id));
      assert.equal(rows[0].rating, 'medium');
    } finally { db.close(); }
    await server.stop();
    // A changed bundled queue must not offer an endless refresh loop. This is
    // exclusively the temporary synthetic database, after checking its true rating.
    const divergent = new DatabaseSync(join(data, 'study.sqlite3'));
    try { divergent.prepare('UPDATE study_queue SET deck_key = ?').run('synthetic-different-queue'); }
    finally { divergent.close(); }
    server = await start(data, port);
    const mismatch = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/next');
    await b.page.reload();
    assert.equal((await mismatch).status(), 409);
    await visible(b.page, '#study-status', 'does not match the bundled sample');
    assert.equal(await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).isVisible(), false);

    await server.stop();
    server = await start(undefined, port);
    const disabled = await profile();
    assert.equal((await disabled.context.request.head(origin + '/study')).status(), 404);
    assert.equal(await disabled.page.getByRole('link', { name: 'Server study', exact: true }).isVisible(), false);
    assert.deepEqual(pageErrors, []);
    assert.deepEqual(external, []);
    assert.equal(studyRequests.includes('/api/check-answer'), false);
    console.log('Two isolated profiles; one SQLite rating; retry reused payload; stale write rejected; restart retained next card; Cram unchanged.');
  } finally {
    try { await browser?.close(); }
    finally {
      await server?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('server custom deck can be imported once, updated with stable IDs, and studied from a second Chrome profile', { timeout: 50000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  const data = join(scratch, 'study');
  let browser;
  let server;
  try {
    server = await start(data);
    const origin = 'http://127.0.0.1:' + server.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    async function profile() {
      const context = await browser.newContext({ serviceWorkers: 'block' });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      assert.equal((await page.goto(origin + '/')).status(), 200);
      return { context, page };
    }
    const a = await profile();
    const b = await profile();
    const body = { deck: 'Synthetic server import QA', deck_id: 'qa-custom-1', cards: [
      { id: 'a', front: 'QA custom first question: café ☕', back: 'QA custom first answer' },
      { id: 'b', front: 'QA custom second question', back: 'QA custom second answer' },
    ] };
    const added = { id: 'c', front: 'QA custom third question', back: 'QA custom third answer' };
    const cram = { deck: 'Independent browser QA', deck_id: 'qa-separate-cram', cards: [
      { id: 'local', front: 'Separate Cram question', back: 'Separate Cram answer' },
    ] };
    async function chooseFile(page, label, value) {
      const button = page.getByRole('button', { name: label, exact: true });
      await button.waitFor({ state: 'visible' });
      const dialog = page.waitForEvent('filechooser');
      await button.click();
      await (await dialog).setFiles({ name: 'synthetic-qa.json', mimeType: 'application/json',
        buffer: Buffer.isBuffer(value) ? value : Buffer.from(JSON.stringify(value)) });
    }
    const state = page => page.evaluate(() => localStorage.getItem('flash-me-v1'));
    await chooseFile(a.page, '+ Import', cram);
    await visible(a.page, '#front', cram.cards[0].front);
    await a.page.getByRole('button', { name: /Show answer/ }).click();
    await a.page.getByRole('button', { name: /^Easy/ }).click();
    await visible(a.page, '#message', 'rated Easy');
    const before = await state(a.page);
    assert.equal(await state(b.page), null);
    for (const { page } of [a, b]) {
      await page.getByRole('link', { name: 'Server study', exact: true }).click();
      await page.waitForURL(origin + '/study');
    }

    async function importDeck(value, expected = 200) {
      const button = a.page.getByRole('button', { name: 'Import server deck', exact: true });
      await button.waitFor({ state: 'visible' });
      const response = a.page.waitForResponse(result => new URL(result.url()).pathname === '/api/srs/decks' && result.request().method() === 'POST');
      await chooseFile(a.page, 'Import server deck', value);
      assert.equal((await response).status(), expected);
    }
    const pick = page => page.getByRole('combobox', { name: 'Study deck', exact: true });
    const card = (page, value) => visible(page, '#study-question', value.front);
    async function selectCustom(page) {
      await pick(page).selectOption(body.deck_id);
    }
    async function rate(page, name) {
      await page.getByRole('button', { name: 'Show answer', exact: true }).click();
      const result = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/reviews'));
      await page.getByRole('button', { name, exact: true }).click();
      return result;
    }
    async function snapshot(context) {
      const response = await context.request.get(origin + '/api/srs/custom/next?deck_id=' + body.deck_id);
      assert.equal(response.status(), 200);
      return response.json();
    }

    const badUtf8 = Buffer.concat([
      Buffer.from('{"deck_id":"qa-malformed","deck":"Synthetic malformed","cards":[{"id":"invalid-'),
      Buffer.from([0xff]),
      Buffer.from('","front":"Q","back":"A"}]}'),
    ]);
    await importDeck(badUtf8, 400);
    const catalogue = await b.context.request.get(origin + '/api/srs/decks');
    assert.deepEqual(await catalogue.json(), { decks: [] });
    assert.equal(existsSync(join(data, 'custom-study.sqlite3')), false);

    await importDeck(body);
    await selectCustom(a.page);
    await card(a.page, body.cards[0]);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, body.cards[0]);
    assert.equal((await rate(a.page, 'Medium')).status(), 200);
    await card(a.page, body.cards[1]);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, body.cards[1]);
    const beforeUpdate = await snapshot(b.context);

    const update = { ...body, cards: [{ ...body.cards[0], tags: ['reviewed'] },
      { ...body.cards[1], archived: true }, added] };
    await importDeck(update);
    await card(a.page, added);
    const afterUpdate = await snapshot(a.context);
    assert.equal(afterUpdate.card.id, 'c');
    assert.ok(afterUpdate.revision > beforeUpdate.revision);
    assert.equal((await rate(b.page, 'Wrong')).status(), 409);
    await b.page.getByRole('button', { name: 'Refresh server card', exact: true }).click();
    await card(b.page, added);
    await importDeck(update);
    assert.deepEqual(await snapshot(a.context), afterUpdate);

    const omitArchive = { ...body, cards: [body.cards[1]] };
    await importDeck(omitArchive);
    assert.deepEqual(await snapshot(a.context), afterUpdate);
    const port = server.port;
    await server.stop();
    server = await start(data, port);
    await b.page.reload();
    await selectCustom(b.page);
    await card(b.page, added);
    assert.deepEqual(await snapshot(b.context), afterUpdate);

    const disallowed = { ...body, cards: [{ ...body.cards[0], back: 'Do not mutate rated content' }] };
    await importDeck(disallowed, 409);
    assert.deepEqual(await snapshot(b.context), afterUpdate);
    const restore = { ...body, cards: [{ ...body.cards[1], archived: false }] };
    await importDeck(restore);
    await card(a.page, body.cards[1]);
    assert.equal((await rate(a.page, 'Easy')).status(), 200);
    await card(a.page, added);
    assert.equal((await rate(a.page, 'Hard')).status(), 200);
    await visible(a.page, '#study-status', /complete|no more/i);
    const done = await snapshot(b.context);
    assert.equal(done.card, null);

    await a.page.getByRole('link', { name: 'Back to Cram', exact: true }).click();
    await visible(a.page, '#deck-title', cram.deck);
    assert.equal(await state(a.page), before);
    assert.equal(await state(b.page), null);
    console.log('One upload shared across profiles; rated card, metadata, archive omission, and next-card order survived updates/restart; restore and replay safe; Cram unchanged.');
  } finally {
    try { await browser?.close(); }
    finally {
      await server?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today imports directly, reveals keyboard-accessible rating guidance, and preserves the shared queue', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    async function profile(viewport) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(5000);
      await page.goto(origin + '/study');
      const firstDue = page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due');
      await page.getByRole('link', { name: 'Due Today', exact: true }).click();
      await page.getByRole('heading', { name: 'Due Today', exact: true }).waitFor({ state: 'visible' });
      assert.equal((await firstDue).status(), 200);
      return { context, page };
    }
    async function due(context) {
      const response = await context.request.get(origin + '/api/srs/due?source=bundled');
      assert.equal(response.status(), 200);
      return response.json();
    }
    const a = await profile({ width: 390, height: 844 });
    const upload = a.page.getByRole('button', { name: 'Import deck', exact: true });
    const importState = a.page.locator('#due-import-status');
    await upload.waitFor({ state: 'visible', timeout: 1000 });
    assert.equal(await a.page.getByRole('group', { name: 'Session length' }).count(), 0);
    assert.equal(await a.page.locator('#due-grade-guide').isVisible(), false);
    assert.equal((await due(a.context)).card, null);
    const firstCard = { id: 'one', front: 'Synthetic mobile question', back: 'Synthetic mobile answer' };
    const deck = { deck: 'Synthetic direct deck', deck_id: 'qa-direct-due', cards: [
      firstCard, { id: 'two', front: 'Second independent card?', back: 'Synthetic reference.' },
    ] };
    async function choose(value) {
      const opening = a.page.waitForEvent('filechooser');
      await upload.click();
      await (await opening).setFiles({ name: 'synthetic.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify(value)) });
    }
    await choose({ cards: [] });
    await importState.filter({ hasText: /valid deck JSON/i }).waitFor();
    assert.equal(await a.page.getByLabel('Study deck').inputValue(), '');
    await choose(deck);
    await importState.filter({ hasText: /saved/i }).waitFor();
    assert.equal(await a.page.getByLabel('Study deck').inputValue(), deck.deck_id);
    await choose(deck);
    await importState.filter({ hasText: /up to date/i }).waitFor();
    assert.equal(await a.page.getByRole('option', { name: deck.deck, exact: true }).count(), 1);
    const startNew = a.page.getByRole('button', { name: 'Start studying', exact: true });
    await startNew.click();
    await visible(a.page, '#due-question', firstCard.front);
    const b = await profile({ width: 1280, height: 900 });
    await b.page.getByLabel('Study deck').selectOption(deck.deck_id);
    await visible(b.page, '#due-question', firstCard.front);
    assert.equal(await a.page.locator('#due-grade-guide').isVisible(), false);
    const revealAnswer = a.page.getByRole('button', { name: 'Show answer', exact: true });
    await revealAnswer.focus();
    await a.page.keyboard.press('Enter');
    await visible(a.page, '#due-answer', firstCard.back);
    const guide = a.page.getByText('How to rate', { exact: true });
    assert.equal(await guide.isVisible(), true);
    await guide.focus();
    await a.page.keyboard.press('Enter');
    await visible(a.page, '#due-grade-guide', 'recognized it only after seeing the answer');
    assert.match(await a.page.locator('#due-grade-guide').innerText(), /recalled it correctly, with effort/);
    for (const { page } of [a, b]) {
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    }
    const review = a.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due/reviews');
    await a.page.getByRole('button', { name: 'Wrong', exact: true }).click();
    assert.equal((await review).status(), 200);
    const customPath = '/api/srs/due?source=custom&deck_id=' + deck.deck_id;
    await visible(a.page, '#due-question', deck.cards[1].front);
    const waiting = await (await a.context.request.get(origin + customPath)).json();
    assert.equal(waiting.card.id, 'two');
    assert.ok(Date.parse(waiting.next_due_at) > Date.now());
    await b.page.getByRole('button', { name: 'Show answer', exact: true }).click();
    const stale = b.page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due/reviews');
    await b.page.getByRole('button', { name: 'Easy', exact: true }).click();
    assert.equal((await stale).status(), 409);
    await b.page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await visible(b.page, '#due-question', deck.cards[1].front);
    assert.equal(await b.page.getByRole('button', { name: 'Show answer', exact: true }).isVisible(), true);
    assert.deepEqual(await (await b.context.request.get(origin + customPath)).json(), waiting);
    console.log('Chrome ' + browser.version() + ' phone/desktop profiles share direct imports, rating and stale handling.');
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

async function dueTestPage(t, time) {
  const { chromium } = await import(pathToFileURL(process.env.FLASH_ME_PLAYWRIGHT_MODULE).href);
  const scratch = await mkdtemp(join(tmpdir(), 'miniflash-due-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const clock = time === undefined ? undefined : join(scratch, 'clock');
  if (clock) await writeFile(clock, String(time));
  const server = await start(join(scratch, 'study'), 0, undefined, clock);
  t.after(() => server.stop());
  const origin = 'http://127.0.0.1:' + server.port;
  const browser = await chromium.launch({ executablePath: process.env.FLASH_ME_CHROME, headless: true,
    chromiumSandbox: true, args: ['--disable-background-networking'] });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 320, height: 640 }, serviceWorkers: 'block' });
  page.setDefaultTimeout(4000);
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  return { page, browser, origin, clock };
}

test('Due Today previews real intervals, pauses at the new-card limit and reports delayed recall', { timeout: 35000 }, async t => {
  const now = Date.parse('2026-08-19T12:00:00Z');
  const { page, origin, clock } = await dueTestPage(t, now);
  const posts = [];
  page.on('request', request => {
    if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
  });
  // A fast phone clock must not turn the foreground check into an immediate, premature read.
  await page.clock.install({ time: new Date(now) });
  await page.clock.pauseAt(new Date(now + 3_600_000));
  await page.goto(origin + '/');
  await page.getByRole('link', { name: /Due Today/ }).click();
  const pace = page.getByLabel('New cards', { exact: true });
  const begin = page.locator('#due-start');
  await begin.waitFor();
  assert.equal(await pace.inputValue(), '5');
  await pace.selectOption('0');
  assert.equal(await begin.isVisible(), false);
  await pace.selectOption('1');
  await begin.click();
  const reveal = page.locator('#due-reveal');
  await reveal.waitFor();
  await page.keyboard.press('1');
  assert.equal(await page.locator('#due-answer').isVisible(), false);
  await page.keyboard.press('Space');
  await visible(page, '#due-wrong small', '1 min');
  await visible(page, '#due-hard small', '5.5 min');
  await visible(page, '#due-medium small', '10 min');
  await visible(page, '#due-easy small', '54 days');
  assert.equal(await page.evaluate(() => {
    const bottom = document.querySelector('[data-due-rating="easy"]').getBoundingClientRect().bottom;
    return document.documentElement.scrollWidth <= innerWidth && bottom <= innerHeight;
  }), true, 'rating actions fit the narrow viewport on reveal');
  const draft = page.getByLabel('Your answer');
  await draft.press('4');
  assert.equal(await draft.inputValue(), '4');
  await page.locator('#due-answer').focus();
  await page.keyboard.press('Shift+3');
  assert.equal(posts.length, 1);
  await page.keyboard.press('3');
  await visible(page, '#due-rest-title', 'Batch complete');
  await visible(page, '#due-countdown', 'Next review in 10:00');
  await visible(page, '#due-count', '1 rated');
  assert.equal(await begin.textContent(), 'Start next batch');
  const stats = page.getByRole('button', { name: 'Study stats' });
  await stats.click();
  await visible(page, '#due-recall', 'No reviews after a 24-hour gap');
  assert.equal(await page.locator('#due-comparison').isVisible(), false);
  await visible(page, '#due-forecast', '1 more scheduled');
  assert.equal(await page.locator('#due-days li').count(), 7);
  assert.equal(await page.locator('#due-stats-dialog').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  await page.keyboard.press('Escape');
  assert.deepEqual(posts, ['/api/srs/due/start', '/api/srs/due/reviews']);
  await pace.selectOption('0');
  await writeFile(clock, String(now + 600_000));
  await page.clock.fastForward(601_000);
  await reveal.waitFor();
  await reveal.click();
  await visible(page, '#due-medium small', '10 days');
  await page.keyboard.press('3');
  await visible(page, '#due-count', '2 rated');
  assert.equal(await begin.isVisible(), false);
  const queue = await (await page.request.get(origin + '/api/srs/due?source=bundled')).json();
  const next = Date.parse(queue.next_due_at);
  await writeFile(clock, String(next));
  await page.clock.setSystemTime(new Date(next + 3_600_000));
  await page.locator('#due-refresh').click();
  await reveal.click();
  await visible(page, '#due-wrong small', '10 min');
  await page.keyboard.press('1');
  await visible(page, '#due-count', '3 rated');
  await stats.click();
  await visible(page, '#due-recall', '0% · 0 of 1 recalled');
  await visible(page, '#due-observed + span', '0%');
  await visible(page, '#due-predicted + span', '90%');
  await visible(page, '#due-comparison-note', '0 reviews were at least a day late');
  await visible(page, '#due-forecast', '1 more scheduled');
  assert.equal(posts.filter(path => path.endsWith('/start')).length, 1, 'review-only sessions never add a card');
});

test('Due Today timers count visible time, protect drafts and pause before another automatic start', { timeout: 35000 }, async t => {
  const { page, origin } = await dueTestPage(t);
  const writes = [];
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname.split('/').pop());
  });
  const due = id => page.locator('#due-' + id);
  const ready = () => page.locator('#due-timer:enabled').waitFor();
  const chooseTimer = async minutes => {
    await due('timer').click();
    await page.locator('#due-timer-dialog [value="' + minutes + '"]').click();
    await visible(page, '#due-timer-label', minutes ? minutes + ':00' : 'Timer');
  };
  const visibility = value => page.evaluate(visibilityState => {
    Object.defineProperty(document, 'visibilityState', { value: visibilityState, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  }, value);
  await page.clock.install({ time: new Date('2026-07-02T10:00:00Z') });
  await page.clock.pauseAt(new Date('2026-07-02T10:00:10Z'));
  await page.goto(origin + '/due');
  await due('start').click();
  await due('draft').fill('A local answer in progress');
  await chooseTimer(2);
  assert.equal(await due('deck').isVisible(), false);
  await due('options-toggle').click();
  assert.equal(await due('deck').isVisible(), true);
  await due('options-toggle').click();
  await page.clock.fastForward(30_000);
  await visible(page, '#due-timer-label', '1:30');
  await visibility('hidden');
  await page.clock.fastForward(300_000);
  await visibility('visible');
  await ready();
  await visible(page, '#due-timer-label', '1:30');
  await due('stop').click();
  await page.clock.fastForward(120_000);
  await due('resume').click();
  await ready();
  await visible(page, '#due-timer-label', '1:30');
  await page.clock.fastForward(90_000);
  await visible(page, '#due-time-note', 'Finish this card');
  assert.equal(await due('draft').inputValue(), 'A local answer in progress');
  assert.equal(await due('answer').isVisible(), false);
  assert.deepEqual(writes, ['start']);
  await due('reveal').click();
  await page.getByRole('button', { name: 'Easy', exact: true }).click();
  await visible(page, '#due-rest-title', '2-minute session complete');
  await visible(page, '#due-rest-note', '1 rating recorded');
  assert.equal(await due('card').isVisible(), false);
  assert.deepEqual(writes, ['start', 'reviews']);
  await due('repeat').click();
  await ready();
  await visible(page, '#due-timer-label', '2:00');
  await chooseTimer(0);
  await chooseTimer(30);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await due('start').click();
  await due('reveal').click();
  await page.clock.fastForward(1_799_000);
  await visible(page, '#due-timer-label', '0:01');
  const rating = page.getByRole('button', { name: 'Easy', exact: true });
  const before = await rating.boundingBox();
  await page.clock.fastForward(1000);
  await visible(page, '#due-time-note', 'Finish this card');
  assert.deepEqual(await rating.boundingBox(), before, 'time-up notice must not move the grading controls');
  await chooseTimer(2);
  await page.clock.fastForward(119_000);
  let release;
  const wait = new Promise(resolve => { release = resolve; });
  let received;
  const accepted = new Promise(resolve => { received = resolve; });
  await page.route('**/api/srs/due/reviews?*', async route => {
    const response = await route.fetch();
    received(response.status());
    await wait;
    await route.fulfill({ response });
  }, { times: 1 });
  await page.getByRole('button', { name: 'Easy', exact: true }).click();
  try {
    assert.equal(await accepted, 200);
    await page.clock.fastForward(2000);
    assert.equal(await due('resume').isVisible(), false, 'wait for confirmation before pausing');
  } finally {
    release();
  }
  await visible(page, '#due-rest-title', '2-minute session complete');
  await visible(page, '#due-rest-note', '1 rating recorded');
  await due('resume').click();
  await ready();
  await visible(page, '#due-timer-label', 'Timer');
  await chooseTimer(2);
  await page.clock.fastForward(120_000);
  await visible(page, '#due-rest-note', '0 ratings recorded');
  assert.deepEqual(writes, ['start', 'reviews', 'start', 'reviews']);
});

test('All due finds new cards by name without introducing them or resetting a running timer', { timeout: 25000 }, async t => {
  const { page, origin } = await dueTestPage(t);
  const writes = [];
  page.on('request', request => {
    if (request.method() === 'POST') writes.push(new URL(request.url()).pathname);
  });
  const due = id => page.locator('#due-' + id);
  const card = { id: 'one', front: 'Which river flows through Vienna?', back: 'The Danube' };
  const city = { deck_id: 'cities', deck: 'Géographie', cards: [card, { ...card, id: 'old', archived: true }] };
  const empty = { deck_id: 'alphabet', deck: 'Alphabet', cards: [{ ...card, archived: true }] };
  await page.clock.install({ time: new Date('2026-05-01T12:00:00Z') });
  await page.clock.pauseAt(new Date('2026-05-01T12:00:05Z'));
  await page.goto(origin + '/due#queue=all');
  await visible(page, '#due-rest-title', 'Create your first deck');
  for (const data of [empty, city]) {
    const response = await page.request.post(origin + '/api/srs/decks', { data, headers: { origin } });
    assert.equal(response.status(), 200);
  }
  await due('refresh').click();
  await due('browse').waitFor();
  await due('timer').click();
  await page.locator('#due-timer-dialog [value="30"]').click();
  await visible(page, '#due-timer-label', '30:00');
  await page.clock.fastForward(25_000);
  await due('browse').click();
  const rows = due('library-list').getByRole('button');
  await rows.first().waitFor();
  assert.equal(await rows.count(), 2);
  assert.match(await rows.first().textContent(), /Géographie.*0 ready · 1 new/);
  assert.equal(await due('library').evaluate(node => node.scrollWidth <= node.clientWidth), true);
  const position = await due('filter').boundingBox();
  await due('filter').fill('unknown');
  await visible(page, '#due-library-message', 'No matching decks');
  assert.deepEqual(await due('filter').boundingBox(), position);
  await due('filter').fill('GEO');
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await due('start').waitFor();
  await visible(page, '#due-queue-name', 'Géographie');
  await visible(page, '#due-timer-label', '29:35');
  assert.deepEqual(writes, []);
  await due('start').click();
  await visible(page, '#due-question', card.front);
  assert.deepEqual(writes, ['/api/srs/due/start']);
});

test('Due Today card editor and rating correction survive lost confirmations without duplicating a write', { timeout: 35000 }, async t => {
  const now = Date.parse('2026-07-09T12:00:00Z');
  const { page, browser, origin, clock } = await dueTestPage(t, now);
  const decks = '/api/srs/decks';
  const corrections = '/api/srs/due/corrections';
  const loseConfirmation = new Set([decks, corrections]);
  const posts = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', async route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    if (request.method() === 'POST') {
      posts.push({ path: url.pathname, body: request.postData() });
      if (loseConfirmation.delete(url.pathname)) {
        const saved = await route.fetch();
        assert.equal(saved.status(), 200);
        return route.abort('failed');
      }
    }
    return route.continue();
  });
  const due = id => page.locator('#due-' + id);
  const button = name => page.getByRole('button', { name, exact: true });
  const idle = () => page.locator('#due-add:enabled').waitFor();
  const bodies = path => posts.filter(post => post.path === path).map(post => post.body);
  const queue = async () => (await page.request.get(origin + '/api/srs/due?source=all')).json();
  await page.goto(origin + '/due#queue=all');
  await visible(page, '#due-rest-note', 'Add a card or import a deck');
  assert.equal(await due('start').isVisible(), false);
  await button('Add card').click();
  assert.equal(await due('target').locator('option').count(), 1, 'the sample is read-only');
  await due('name').fill('Sums');
  await due('front').fill('<script>document.body.remove()</script>');
  await due('back').fill('13');
  await button('Save card').click();
  await visible(page, '#due-editor [role=status]', 'Enter a visible question');
  assert.equal(posts.length, 0);
  await due('front').fill('What is **5 + 8**?');
  await page.locator('#due-preview summary').click();
  await visible(page, '#due-preview-front strong', '5 + 8');
  await visible(page, '#due-preview-back', '13');
  assert.ok(await due('editor').evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.ok(await button('Save card').evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
  await button('Save card').click();
  await button('Retry save').waitFor();
  assert.equal(await due('front').isEnabled(), false);
  await button('Retry save').click();
  await visible(page, '#due-status', '1 new available');
  assert.equal(bodies(decks).length, 2);
  assert.equal(bodies(decks)[0], bodies(decks)[1]);
  const id = JSON.parse(bodies(decks)[0]).deck_id;
  assert.equal(await due('deck').inputValue(), id);
  await page.reload();
  await visible(page, '#due-status', '1 new available');
  assert.equal(await due('deck').inputValue(), id);
  assert.equal((await queue()).card, null, 'All due cannot introduce a new card');
  await due('start').click();
  await visible(page, '#due-question strong', '5 + 8');
  await due('draft').fill('Local first draft');
  await due('reveal').click();
  await button('Add card').click();
  assert.equal(await due('target').inputValue(), id);
  assert.equal(await due('name').isVisible(), false);
  await due('front').fill('What is 6 + 8?');
  await due('back').fill('14');
  await button('Save card').click();
  await visible(page, '#due-status', '1 ready now. 1 new available');
  assert.equal(await due('draft').inputValue(), 'Local first draft');
  await visible(page, '#due-answer', '13');
  await button('Easy').click();
  await visible(page, '#due-question', '6 + 8');
  await due('draft').fill('Local second draft');
  await due('reveal').click();
  await writeFile(clock, String(now + 30_000));
  await button('Change last rating').click();
  await visible(page, '#due-previous-question strong', '5 + 8');
  assert.equal(await due('replacement').locator('[value=easy]').count(), 0);
  await due('replacement').selectOption('wrong');
  await button('Save change').click();
  await button('Retry change').click();
  await visible(page, '#due-change-status', 'Rating changed');
  await idle();
  assert.equal(bodies(corrections).length, 2);
  assert.equal(bodies(corrections)[0], bodies(corrections)[1]);
  assert.equal(await due('change').isVisible(), false);
  await visible(page, '#due-count', '1 rated');
  assert.equal(await due('draft').inputValue(), 'Local second draft');
  await visible(page, '#due-answer', '14');
  assert.equal(Date.parse((await queue()).next_due_at), now + 60_000);
  assert.equal(posts.some(post => post.body.includes('Local ')), false);

  await due('deck').selectOption({ label: 'All due · saved decks' });
  await visible(page, '#due-from', 'Sums');
  await visible(page, '#due-status', 'Reviews only across saved decks');
  assert.equal(await due('pace').isVisible(), false);
  assert.equal(await due('draft').inputValue(), 'Local second draft');
  await visible(page, '#due-answer', '14');
  await due('deck').selectOption('');
  await visible(page, '#due-status', 'Your answer is still here');
  assert.equal(await button('Medium').isEnabled(), false);
  await due('deck').selectOption({ label: 'All due · saved decks' });
  await idle();
  assert.equal(await due('draft').inputValue(), 'Local second draft');
  assert.equal(await button('Medium').isEnabled(), true);
  assert.equal(await page.evaluate(() => JSON.stringify(history.state).includes('Local ')), false);
  await page.reload();
  await visible(page, '#due-from', 'Sums');
  assert.equal(await due('draft').inputValue(), '');
  assert.equal(await due('answer').isVisible(), false);
  await due('reveal').click();
  await button('Easy').click();
  await visible(page, '#due-rest-note', 'Choose a deck to learn new cards');
  assert.equal(await due('early').isVisible(), false);
  assert.equal(await due('start').isVisible(), false);
  await button('Study stats').click();
  await visible(page, '#due-forecast', '0 ready now · 1 more scheduled');
  await page.keyboard.press('Escape');
  assert.equal(bodies('/api/srs/due/start').length, 2);
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));

  // A different device grades the next due card while this tab still offers a correction.
  await writeFile(clock, String(now + 61_000));
  const other = await browser.newPage({ serviceWorkers: 'block' });
  other.setDefaultTimeout(4000);
  await other.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await other.goto(origin + '/due#queue=all');
  await visible(other, '#due-question', '5 + 8');
  await other.locator('#due-reveal').click();
  await other.getByRole('button', { name: 'Medium', exact: true }).click();
  await visible(other, '#due-count', '1 rated');
  const latest = await queue();
  await page.bringToFront();
  await button('Change last rating').click();
  await visible(page, '#due-previous-question', '6 + 8');
  await due('replacement').selectOption('wrong');
  await button('Save change').click();
  await visible(page, '#due-correction [role=status]', 'can no longer be changed');
  await button('Close').click();
  await visible(page, '#due-change-status', 'Rating unchanged');
  await idle();
  assert.equal(await due('change').isVisible(), false);
  assert.deepEqual(await queue(), latest);
  assert.deepEqual(errors, []);
});

test('Revise cards protects drafts and study time and safely retries a flag and a rewrite', { timeout: 45000 }, async t => {
  const now = Date.parse('2026-07-10T12:00:00Z');
  const { page, origin } = await dueTestPage(t, now);
  const due = id => page.locator('#due-' + id);
  const button = name => page.getByRole('button', { name, exact: true });
  const idle = () => page.locator('#due-revise:enabled').waitFor();
  const deck = { deck_id: 'cities', deck: 'Géographie', cards: [
    { id: 'river', front: 'Which river flows through **Vienna**?', back: 'The Danube.' },
  ] };
  assert.equal((await page.request.post(origin + '/api/srs/decks', { data: deck, headers: { origin } })).status(), 200);
  const queue = async () => (await page.request.get(origin + '/api/srs/due?source=custom&deck_id=cities')).json();
  const path = '/api/srs/due/revisions';
  const dropped = new Set([path, path + '/replace']);
  const writes = [];
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/api/srs/due/**', async route => {
    const request = route.request();
    if (request.method() === 'POST') {
      const key = new URL(request.url()).pathname;
      writes.push({ key, body: request.postData() });
      if (dropped.delete(key)) {
        const saved = await route.fetch();
        assert.equal(saved.status(), 200);
        return route.abort('failed');
      }
    }
    return route.continue();
  });
  await page.clock.install({ time: new Date(now - 5000) });
  await page.clock.pauseAt(new Date(now));
  await page.goto(origin + '/due#deck=cities');
  await due('start').click();
  const flag = button('Flag for revision');
  await flag.waitFor();
  const before = await queue();
  await due('draft').fill('Local draft only');
  await flag.click();
  await visible(page, '#due-flag-status', 'Could not confirm');
  await flag.click();
  await page.locator('#due-flag[aria-pressed=true]').waitFor();
  const flagChanges = writes.filter(write => write.key === path);
  assert.equal(flagChanges.length, 2);
  assert.equal(flagChanges[0].body, flagChanges[1].body);
  assert.equal((await queue()).revision, before.revision);
  const note = 'Add the country to the prompt. <em>Check the phrasing.</em>';
  await due('note').click();
  await due('note-text').fill(note);
  await button('Save note').click();
  await visible(page, '#due-note', 'Edit note');
  assert.equal((await queue()).revision, before.revision);
  await due('reveal').click();
  await due('timer').click();
  await page.locator('#due-timer-dialog [value="2"]').click();
  await visible(page, '#due-timer-label', '2:00');
  await due('revise').click();
  const row = due('revisions-list').getByRole('button');
  await row.waitFor();
  assert.match(await row.textContent(), /river flows through Vienna\?/);
  assert.ok(await due('revisions').evaluate(node => node.scrollWidth <= node.clientWidth));
  await due('revisions-search').fill('nothing');
  await visible(page, '#due-revisions-empty', 'No matching');
  await due('revisions-search').fill('vienna GEO');
  await row.click();
  await visible(page, '#due-revisions-answer', deck.cards[0].back);
  assert.equal(await due('revisions-note-text').textContent(), note);
  assert.equal(await due('revisions-note-text').locator('em').count(), 0);
  await page.clock.fastForward(180_000);
  await page.keyboard.press('3');
  await due('revisions-back').click();
  await row.waitFor();
  await page.keyboard.press('Escape');
  await idle();
  await visible(page, '#due-timer-label', '2:00');
  assert.equal(await due('draft').inputValue(), 'Local draft only');
  assert.equal(await due('answer').isVisible(), true);
  assert.equal(writes.filter(write => write.key.endsWith('/reviews')).length, 0);
  await button('Medium').click();
  await visible(page, '#due-revision-count', '1');
  await due('stop').click();
  await due('revise').click();
  await row.click();
  await due('revisions-recent').locator('summary').click();
  await visible(page, '#due-revisions-history', 'Medium');
  await button('Rewrite card').click();
  const save = button('Archive and replace');
  await visible(page, '#due-editor-reminder', 'Add the country');
  assert.equal(await due('front').inputValue(), deck.cards[0].front);
  assert.equal(await due('name').isVisible(), false);
  await save.click();
  await visible(page, '#due-editor [role=status]', 'Change the question');
  await due('front').fill('<script>document.body.remove()</script>');
  await save.click();
  await visible(page, '#due-editor [role=status]', 'Enter a visible question');
  const revised = 'Which river flows through **Vienna, Austria**?';
  await due('front').fill(revised);
  assert.equal(await due('learn-next').isChecked(), false);
  await due('learn-next').check();
  await due('preview').locator('summary').click();
  await visible(page, '#due-preview-front strong', 'Vienna, Austria');
  assert.ok(await due('editor').evaluate(node => node.scrollWidth <= node.clientWidth));
  assert.ok(await save.evaluate(node => node.getBoundingClientRect().bottom <= innerHeight));
  await save.click();
  await button('Retry save').click();
  await visible(page, '#due-revisions-message', 'Original archived');
  const replacements = writes.filter(write => write.key === path + '/replace');
  assert.equal(replacements.length, 2);
  assert.equal(replacements[0].body, replacements[1].body);
  assert.equal(JSON.parse(replacements[0].body).learn_next, true);
  assert.ok(!replacements[0].body.includes('Add the country'));
  assert.ok(!writes.some(write => write.body.includes('Local draft only')));
  const replaced = await queue();
  assert.equal(replaced.new_remaining, 1);
  assert.equal(replaced.next_due_at, null);
  await due('revisions-archived').click();
  await row.click();
  await visible(page, '#due-revisions-question strong', 'Vienna');
  assert.equal(await due('revisions-note-text').textContent(), note);
  await due('revisions-edit-note').click();
  await due('note-text').fill('');
  await button('Save note').click();
  await due('revisions-note').waitFor({ state: 'hidden' });
  await button('Restore card').click();
  await visible(page, '#due-revisions-message', 'Card restored');
  await due('revisions-close').click();
  await idle();
  assert.equal(await due('resume').isVisible(), true);
  await due('resume').click();
  await idle();
  assert.equal(await due('change').isVisible(), false);
  assert.equal((await queue()).next_due_at, new Date(now + 600_000).toISOString());
  await due('start').click();
  await visible(page, '#due-question strong', 'Vienna, Austria');
  assert.equal((await queue()).attempt_id, 'first');
  assert.equal((await queue()).new_remaining, 0);
  assert.equal(await flag.getAttribute('aria-pressed'), 'false');
  assert.deepEqual(errors, []);
});

test('Revise cards surfaces spaced misses, respects corrections and lets the learner dismiss a suggestion', { timeout: 35000 }, async t => {
  const now = Date.parse('2026-06-05T11:00:00Z');
  const { page, origin, clock } = await dueTestPage(t, now);
  const due = id => page.locator('#due-' + id);
  const card = { id: 'one', front: 'What is six squared?', back: '36' };
  const deck = { deck_id: 'arithmetic', deck: 'Squares', cards: [card] };
  await page.request.post(origin + '/api/srs/decks', { data: deck, headers: { origin } });
  await page.goto(origin + '/due#deck=arithmetic');
  await due('start').click();
  const grade = async () => {
    await due('reveal').click();
    await page.getByRole('button', { name: 'Wrong' }).click();
    await due('refresh').waitFor();
  };
  await grade();
  await due('early').click();
  await grade();
  await due('revise').click();
  await visible(page, '#due-revisions-empty', 'No cards to revise');
  await due('revisions-close').click();
  await page.locator('#due-refresh:enabled').waitFor();
  const suggestions = async () => (await (await page.request.get(origin + '/api/srs/due/revisions?source=all')).json()).cards;
  assert.deepEqual(await suggestions(), []);
  await writeFile(clock, String(now + 86_400_000));
  await due('refresh').click();
  await grade();
  await visible(page, '#due-revision-count', '1');
  await due('change').click();
  await due('replacement').selectOption('hard');
  await page.getByRole('button', { name: 'Save change' }).click();
  await visible(page, '#due-change-status', 'Rating changed');
  await page.locator('#due-refresh:enabled').waitFor();
  assert.deepEqual(await suggestions(), []);
  await due('revision-count').waitFor({ state: 'hidden' });
  await writeFile(clock, String(now + 2 * 86_400_000));
  await due('refresh').click();
  await grade();
  await visible(page, '#due-revision-count', '1');
  await due('revise').click();
  await visible(page, '#due-revisions-list', '3 misses in 30 days');
  await due('revisions-scope').selectOption('source=all');
  const entry = due('revisions-list').getByRole('button');
  await entry.waitFor();
  assert.match(await entry.textContent(), /3 misses in 30 days/);
  await entry.click();
  await visible(page, '#due-revisions-hint', 'Two correct reviews');
  await due('revisions-recent').locator('summary').click();
  await visible(page, '#due-revisions-history', 'Hard');
  assert.equal(await due('revisions-history').locator('li').count(), 4);
  await due('revisions-edit-note').click();
  await due('note-text').fill('Try drawing a square.');
  await page.getByRole('button', { name: 'Save note' }).click();
  await visible(page, '#due-revisions-note-text', 'Try drawing a square.');
  assert.equal((await suggestions())[0].flagged, false);
  await due('revisions-keep').click();
  await visible(page, '#due-revisions-empty', 'No cards to revise');
  await due('revisions-close').click();
  await page.locator('#due-refresh:enabled').waitFor();
  assert.deepEqual(await suggestions(), []);
  await due('revision-count').waitFor({ state: 'hidden' });
  await visible(page, '#due-count', '4 rated');
  assert.equal(await due('change').isVisible(), true, 'dismissal does not count as grading or invalidate a correction');
});

test('Revise cards preserves a conflicting draft and lets an old card be archived without grading it', { timeout: 35000 }, async t => {
  const { page, origin } = await dueTestPage(t);
  const due = id => page.locator('#due-' + id);
  const deck = { deck_id: 'capitals', deck: 'Capitals',
    cards: [{ id: 'one', front: '<p>Capital of <b>Peru</b>?</p>', back: '<i>Lima</i>', content_format: 'html' }] };
  const save = data => page.request.post(origin + '/api/srs/decks', { data, headers: { origin } });
  await save(deck);
  await page.goto(origin + '/due#deck=capitals');
  await due('start').click();
  await due('draft').press('f');
  assert.equal(await due('flag').getAttribute('aria-pressed'), 'false');
  await due('draft').fill('My private answer');
  await save({ ...deck, cards: [{ ...deck.cards[0], topic: 'Cities' }] });
  await due('reveal').press('f');
  await visible(page, '#due-flag-status', 'Check the flag');
  assert.equal(await due('draft').inputValue(), 'My private answer');
  assert.equal(await due('flag').getAttribute('aria-pressed'), 'false');
  await due('reveal').press('f');
  await page.locator('#due-flag[aria-pressed=true]').waitFor();
  await due('deck').selectOption({ label: 'All due · saved decks' });
  await visible(page, '#due-from', deck.deck);
  await due('revise').click();
  const row = due('revisions-list').getByRole('button');
  await row.waitFor();
  assert.match(await row.textContent(), /Capital of Peru\?/);
  await row.click();
  await visible(page, '#due-revisions-answer i', 'Lima');
  await due('revisions-rewrite').click();
  await visible(page, '#due-editor-note', 'HTML');
  const revision = '<p>What is the capital city of <b>Peru</b>?</p>';
  await due('front').fill(revision);
  await due('learn-next').check();
  await save({ ...deck, deck: 'National capitals', cards: [{ ...deck.cards[0], topic: 'South America' }] });
  await page.getByRole('button', { name: 'Archive and replace' }).click();
  await visible(page, '#due-editor [role=status]', 'Your draft will stay in this tab');
  assert.equal(await due('front').inputValue(), revision);
  assert.equal(await due('front').isEnabled(), true);
  await due('editor').getByRole('button', { name: 'Close' }).click();
  await visible(page, '#due-revisions-list', 'National capitals');
  await due('revisions-close').click();
  await due('revise').click();
  await visible(page, '#due-revisions-drafts', 'Drafts in this tab');
  await due('revisions-search').fill('no results');
  await due('revisions-drafts').locator('summary').click();
  await due('revisions-drafts').getByRole('button', { name: 'Review card' }).click();
  await visible(page, '#due-revisions-question', 'Capital of Peru?');
  await page.getByRole('button', { name: 'Resume rewrite' }).click();
  assert.equal(await due('front').inputValue(), revision);
  assert.equal(await due('front').isEditable(), true);
  assert.equal(await due('learn-next').isChecked(), true);
  await page.keyboard.press('Escape');
  await due('revisions-archive').click();
  await due('revisions-cancel').click();
  await due('revisions-archive').click();
  await due('revisions-confirm').click();
  await visible(page, '#due-revisions-message', 'Card archived');
  await due('revisions-drafts').locator('summary').click();
  const savedDraft = due('revisions-drafts').getByLabel('Question');
  assert.equal(await savedDraft.inputValue(), revision);
  assert.equal(await savedDraft.isEditable(), false);
  assert.ok(await due('revisions').evaluate(node => node.scrollWidth <= node.clientWidth));
  await page.getByRole('button', { name: 'Discard draft' }).click();
  await page.getByRole('button', { name: 'Confirm discard' }).click();
  await due('revisions-drafts').waitFor({ state: 'hidden' });
  await due('revisions-close').click();
  await visible(page, '#due-status', 'Your answer is still here');
  assert.equal(await due('draft').inputValue(), 'My private answer');
  assert.equal(await due('reveal').isEnabled(), false);
  await due('refresh').click();
  await due('browse').waitFor();
  assert.equal(await due('count').isVisible(), false);
  const queue = await (await page.request.get(origin + '/api/srs/due?source=custom&deck_id=capitals')).json();
  assert.equal(queue.new_remaining, 0);
  assert.equal(queue.due_now, 0);
});

test('Revise cards lets a rewritten card go next after due reviews even when another card is graded elsewhere', { timeout: 40000 }, async t => {
  const now = Date.parse('2026-07-15T12:00:00Z');
  const { page, origin, clock } = await dueTestPage(t, now);
  const due = id => page.locator('#due-' + id);
  const button = name => page.getByRole('button', { name, exact: true });
  const deck = { deck_id: 'numbers', deck: 'Numbers', cards: [
    { id: 'one', front: '2 + 2?', back: '4' },
    { id: 'two', front: '3 + 3?', back: '6' },
    { id: 'three', front: '4 + 4?', back: '8' },
  ] };
  const send = (path, data) => page.request.post(origin + '/api/srs/' + path, { data, headers: { origin } });
  const query = '?source=custom&deck_id=numbers';
  const queue = async () => (await page.request.get(origin + '/api/srs/due' + query)).json();
  assert.equal((await send('decks', deck)).status(), 200);
  await page.goto(origin + '/due#deck=numbers');
  await due('start').click();
  await due('flag').click();
  await due('reveal').click();
  await button('Medium').click();
  await visible(page, '#due-question', '3 + 3?');
  await due('pace').selectOption('0');
  await due('revise').click();
  await due('revisions-list').getByRole('button').click();
  await button('Rewrite card').click();
  const revised = 'What is twice two?';
  await due('front').fill(revised);
  await due('learn-next').check();
  const other = await queue();
  assert.equal((await send('due/reviews' + query, {
    deck_id: deck.deck_id, card_id: 'two', revision: other.revision, request_id: 'remote-grade', rating: 'wrong',
  })).status(), 200);
  await writeFile(clock, String(now + 60_000));
  await button('Archive and replace').click();
  await visible(page, '#due-revisions-message', 'next new card in Numbers');
  assert.equal(await due('revisions-drafts').isVisible(), false);
  await due('revisions-close').click();
  await page.locator('#due-reveal:enabled').waitFor();
  assert.equal((await queue()).card.id, 'two');
  await due('reveal').click();
  await button('Medium').click();
  await page.locator('#due-refresh:enabled').waitFor();
  assert.equal(await due('start').isVisible(), false, 'Reviews only is respected');
  await due('deck').selectOption({ label: 'All due · saved decks' });
  await due('browse').click();
  await visible(page, '#due-library-list', 'Rewrite next');
  await due('library-list').getByRole('button').click();
  await due('pace').selectOption('1');
  await visible(page, '#due-rest-note', 'Your rewrite is the next new card');
  await due('start').click();
  await visible(page, '#due-question', revised);
  assert.equal((await queue()).attempt_id, 'first');
  await due('reveal').click();
  await button('Medium').click();
  await visible(page, '#due-rest-title', 'Batch complete');
  await due('start').click();
  await visible(page, '#due-question', '4 + 4?');
});

test('Revise cards keeps conflicting notes in this tab for comparison until saved or reloaded', { timeout: 35000 }, async t => {
  const { page, origin } = await dueTestPage(t);
  const due = id => page.locator('#due-' + id);
  const button = name => page.getByRole('button', { name, exact: true });
  await page.goto(origin + '/due');
  await due('start').click();
  await due('flag').click();
  await due('note').click();
  const mine = 'My unsaved wording';
  await due('note-text').fill(mine);
  const path = origin + '/api/srs/due';
  const current = await (await page.request.get(path + '?source=bundled')).json();
  const remote = 'Other device note';
  const response = await page.request.post(path + '/revisions?source=bundled', { headers: { origin }, data: {
    deck_id: current.deck_id, card_id: current.card.id, revision: current.edit_revision, action: 'note', note: remote,
  } });
  assert.equal(response.status(), 200);
  await button('Save note').click();
  await visible(page, '#due-note-dialog [role=status]', 'The card changed');
  await due('note-dialog').getByRole('button', { name: 'Close' }).click();
  await button('Resume note').click();
  await visible(page, '#due-note-current', remote);
  assert.equal(await due('note-text').inputValue(), mine);
  await page.keyboard.press('Escape');
  await due('revise').click();
  await due('revisions-scope').selectOption('source=all');
  await visible(page, '#due-revisions-empty', 'No cards to revise');
  assert.equal(await due('revisions-drafts').isVisible(), false);
  await due('revisions-scope').selectOption('source=bundled');
  await due('revisions-list').getByRole('button').click();
  await visible(page, '#due-revisions-note-text', remote);
  await due('revisions').getByRole('button', { name: 'Resume note' }).click();
  assert.equal(await due('note-text').inputValue(), mine);
  await button('Save note').click();
  await visible(page, '#due-revisions-note-text', mine);
  await due('revisions-back').click();
  assert.equal(await due('revisions-drafts').isVisible(), false);
  await due('revisions-close').click();
  await button('Edit note').click();
  await due('note-text').fill('Temporary scratch text');
  await page.keyboard.press('Escape');
  await button('Resume note').waitFor();
  assert.deepEqual(await page.evaluate(() => [localStorage.length, sessionStorage.length]), [0, 0]);
  await page.reload();
  await button('Edit note').click();
  assert.equal(await due('note-text').inputValue(), mine);
});

test('Revise cards makes an independent copy of the read-only sample and leaves Cram untouched', { timeout: 30000 }, async t => {
  const { page, origin } = await dueTestPage(t);
  const due = id => page.locator('#due-' + id);
  await page.goto(origin + '/due');
  await due('start').click();
  await due('flag').click();
  await page.locator('#due-flag[aria-pressed=true]').waitFor();
  await page.reload();
  await page.locator('#due-flag[aria-pressed=true]').waitFor();
  const original = await due('question').textContent();
  await due('revise').click();
  await due('revisions-list').getByRole('button').click();
  await visible(page, '#due-revisions-hint', 'read-only');
  assert.equal(await due('revisions-archive').isVisible(), false);
  await page.getByRole('button', { name: 'Make a copy' }).click();
  assert.equal(await due('learn-next').isVisible(), false);
  await due('name').fill('Practice');
  await due('front').fill('How many days are in a week?');
  await due('back').fill('Seven');
  await page.getByRole('button', { name: 'Save copy' }).click();
  await visible(page, '#due-revisions-message', 'Copy saved in Practice');
  await due('revisions-keep').click();
  await visible(page, '#due-revisions-empty', 'No cards');
  await due('revisions-close').click();
  await page.locator('#due-flag[aria-pressed=false]').waitFor();
  assert.equal(await due('question').textContent(), original);
  assert.equal(await due('answer').isVisible(), false);
  await due('deck').selectOption({ label: 'Practice' });
  await due('start').click();
  await visible(page, '#due-question', 'How many days');
  assert.equal(await page.evaluate(() => localStorage.getItem('flash-me-v1')), null);
});

test('Due Today renders fenced code with explicit language only and confines long lines on phones', { timeout: 40000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-study-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    const external = [];
    await context.route('**/*', route => {
      if (new URL(route.request().url()).origin === origin) return route.continue();
      external.push(route.request().url());
      return route.abort();
    });
    const page = await context.newPage();
    page.setDefaultTimeout(5000);
    const fence = String.fromCharCode(96).repeat(3);
    const ruby = 'def hello' + '\n' + '  puts "' + 'x'.repeat(110) + '"' + '\nend';
    const plain = 'def untouched\n  puts "plain"\nend';
    const markdown = language => fence + language + '\n' + (language === 'ruby' ? ruby : plain) + '\n' + fence;
    const fixture = { deck: 'Synthetic code', deck_id: 'qa-code-due', cards: [{
      id: 'code', front: markdown('ruby') + '\n\n' + markdown('') + '\n\n' + markdown('unknown-language'),
      back: markdown('ruby') + '\n\n<img src="https://external.invalid/fixture.png" alt="fixture">',
      content_format: 'markdown',
    }] };
    const loaded = await context.request.post(origin + '/api/srs/decks', { data: fixture, headers: { origin } });
    assert.equal(loaded.status(), 200);
    await page.goto(origin + '/due');
    await page.getByLabel('Study deck').selectOption(fixture.deck_id);
    await page.getByRole('button', { name: 'Start studying', exact: true }).click();
    const front = page.locator('#due-question pre code');
    await front.first().waitFor({ state: 'visible', timeout: 1000 });
    assert.equal(await front.count(), 3);
    assert.match(await front.nth(0).locator('.hljs-keyword').first().textContent(), /def/);
    assert.equal((await front.nth(0).textContent()).trimEnd(), ruby);
    for (const index of [1, 2]) {
      assert.equal(await front.nth(index).locator('span[class^="hljs-"]').count(), 0);
      assert.equal((await front.nth(index).textContent()).trimEnd(), plain);
    }
    const block = page.locator('#due-question pre').first();
    assert.equal(await block.evaluate(node => node.scrollWidth > node.clientWidth), true);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true);
    await page.getByRole('button', { name: 'Show answer', exact: true }).press('Enter');
    const back = page.locator('#due-answer pre code');
    await back.waitFor({ state: 'visible' });
    assert.match(await back.locator('.hljs-keyword').first().textContent(), /def/);
    assert.equal((await back.textContent()).trimEnd(), ruby);
    assert.equal(await page.locator('#due-answer img').count(), 0);
    assert.deepEqual(external, []);
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today reconciles a returning tab without discarding an unconfirmed rating', { timeout: 45000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-foreground-browser-'));
  let app;
  let browser;
  let release;
  try {
    const data = join(scratch, 'study');
    app = await start(data);
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const keys = query => new URL(query).pathname;
    async function profile(viewport) {
      const context = await browser.newContext({ serviceWorkers: 'block', viewport });
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
      const page = await context.newPage();
      page.setDefaultTimeout(3500);
      const loaded = page.waitForResponse(response => keys(response.url()) === '/api/srs/due');
      await page.goto(origin + '/due');
      assert.equal((await loaded).status(), 200);
      return page;
    }
    async function visibility(page, value) {
      await page.evaluate(state => {
        Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      }, value);
    }
    const a = await profile({ width: 390, height: 844 });
    const b = await profile({ width: 1280, height: 900 });
    const reveal = page => page.getByRole('button', { name: 'Show answer', exact: true });
    const startOne = page => page.getByRole('button', { name: 'Start studying', exact: true });
    const grade = page => page.getByRole('button', { name: 'Easy', exact: true });
    await startOne(b).click();
    await reveal(b).waitFor();
    const first = await b.locator('#due-question').innerText();
    await a.reload(); // Initial synchronization only; returns below cannot reload.
    await reveal(a).click();
    assert.equal(await a.locator('#due-question').innerText(), first);
    await visibility(a, 'hidden');
    await reveal(b).click();
    await grade(b).click();
    await reveal(b).waitFor();
    const next = await b.locator('#due-question').innerText();
    assert.notEqual(first, next);

    await visibility(a, 'visible');
    await visible(a, '#due-question', next);
    assert.equal(await a.locator('#due-answer').isVisible(), false);
    await reveal(a).click();
    const confirmedReads = [];
    a.on('request', request => {
      if (request.method() === 'GET' && keys(request.url()) === '/api/srs/due') confirmedReads.push(request.url());
    });
    // An unchanged history restore must not unreveal the answer.
    const restored = a.waitForResponse(response => keys(response.url()) === '/api/srs/due');
    await a.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    assert.equal((await restored).status(), 200);
    await a.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(await a.locator('#due-answer').isVisible(), true);

    const posts = [];
    let acknowledgeCommit;
    const committed = new Promise(resolve => { acknowledgeCommit = resolve; });
    const lost = new Promise(resolve => { release = resolve; });
    await a.route('**/api/srs/due/reviews**', async route => {
      posts.push(route.request().postData());
      const real = await route.fetch();
      if (posts.length === 1) {
        acknowledgeCommit(real.status());
        await lost;
        return route.abort('failed');
      }
      return route.fulfill({ response: real });
    });
    const readsBefore = confirmedReads.length;
    await grade(a).click();
    assert.equal(await committed, 200); // Server persisted it but the page has no receipt.
    await visibility(a, 'hidden');
    await visibility(a, 'visible');
    assert.equal(confirmedReads.length, readsBefore);
    release();
    const retry = a.getByRole('button', { name: 'Retry rating', exact: true });
    await retry.waitFor();
    await visibility(a, 'hidden');
    await visibility(a, 'visible');
    assert.equal(await retry.isVisible(), true);
    assert.equal(confirmedReads.length, readsBefore);
    const response = a.waitForResponse(result => keys(result.url()) === '/api/srs/due/reviews' && result.ok());
    await retry.click();
    assert.equal((await response).status(), 200);
    await reveal(a).waitFor();
    assert.notEqual(await a.locator('#due-question').innerText(), next);
    assert.equal(posts.length, 2);
    assert.equal(posts[0], posts[1]);
    const db = new DatabaseSync(join(data, 'custom-study.sqlite3'), { readOnly: true });
    try {
      const { count } = db.prepare('SELECT count(*) AS count FROM fsrs_reviews').get();
      assert.equal(count, 2);
    } finally { db.close(); }
    console.log('Chrome ' + browser.version() + ': two profiles, injected foreground events, genuine persisted lost receipt and identical retry.');
  } finally {
    release?.();
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today does not lose a native file selection when the tab returns', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-chooser-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(origin + '/due');
    await page.evaluate(() => {
      const fetchNetwork = window.fetch.bind(window);
      window.foregroundFixture = { hold: true, reads: 0 };
      window.fetch = (path, options) => {
        if (String(path).startsWith('/api/srs/due?') && !options.method) {
          window.foregroundFixture.reads++;
          if (window.foregroundFixture.hold) return new Promise(resolve => {
            window.foregroundFixture.release = () => resolve(fetchNetwork(path, options));
          });
        }
        return fetchNetwork(path, options);
      };
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    });
    const upload = page.getByRole('button', { name: 'Import deck', exact: true });
    const choose = page.waitForEvent('filechooser');
    await upload.click();
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    const deck = { deck: 'Synthetic chooser fixture', deck_id: 'qa-chooser-foreground',
      cards: [{ id: 'one', front: 'Synthetic question', back: 'Synthetic answer' }] };
    await (await choose).setFiles({ name: 'synthetic.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(deck)) });
    await visible(page, '#due-import-status', 'Server deck saved.');
    assert.equal(await page.getByLabel('Study deck').inputValue(), deck.deck_id);
    // Only the fetch owned by the successful import ran, not a competing return refresh.
    assert.equal(await page.evaluate(() => window.foregroundFixture.reads), 1);
    await page.evaluate(() => {
      window.foregroundFixture.hold = false;
      window.foregroundFixture.release?.();
    });
    await upload.waitFor();
    const cancelling = page.waitForEvent('filechooser');
    await upload.click();
    await cancelling;
    await page.evaluate(() => {
      document.dispatchEvent(new Event('visibilitychange'));
      document.getElementById('due-import-file').dispatchEvent(new Event('cancel', { bubbles: true }));
    });
    assert.equal(await page.evaluate(() => window.foregroundFixture.reads), 1);
    const refreshed = page.waitForResponse(response => new URL(response.url()).pathname === '/api/srs/due');
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })));
    assert.equal((await refreshed).status(), 200);
    assert.equal(await page.evaluate(() => window.foregroundFixture.reads), 2);
    assert.equal(await page.getByLabel('Study deck').inputValue(), deck.deck_id);
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('private preview lands on Due Today and keeps Cram a separate path', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-front-door-browser-'));
  let preview;
  let local;
  let browser;
  let proxy;
  try {
    const host = 'pilot.example.ts.net:10000';
    const login = 'synthetic-owner@example.test';
    preview = await start(join(scratch, 'private-study'), 0, { origin: 'https://' + host, login });
    local = await start();
    // A real loopback adapter preserves the synthetic HTTPS/identity envelope
    // on every hop, including Chromium's redirect, with no Tailscale changes.
    proxy = createServer((incoming, response) => {
      const headers = { ...incoming.headers, host, 'x-forwarded-host': host,
        'x-forwarded-proto': 'https', 'tailscale-user-login': login, connection: 'close' };
      if (headers.origin !== undefined || incoming.method === 'POST') headers.origin = 'https://' + host;
      const upstream = httpRequest({ hostname: '127.0.0.1', port: preview.port, path: incoming.url,
        method: incoming.method, headers, timeout: 5000 }, result => {
        response.writeHead(result.statusCode, result.headers);
        result.pipe(response);
      });
      upstream.on('timeout', () => upstream.destroy(new Error('Synthetic proxy timed out')));
      upstream.on('error', () => {
        if (!response.headersSent) response.writeHead(502);
        response.end();
      });
      incoming.pipe(upstream);
    });
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    const previewUrl = 'http://127.0.0.1:' + proxy.address().port;
    const localUrl = 'http://127.0.0.1:' + local.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    await context.route('**/*', route => new URL(route.request().url()).origin === previewUrl ? route.continue() : route.abort());
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    const untrusted = await context.request.get('http://127.0.0.1:' + preview.port + '/', { maxRedirects: 0 });
    assert.equal(untrusted.status(), 403);
    assert.equal((await page.goto(previewUrl + '/')).status(), 200);
    await page.waitForURL(previewUrl + '/due');
    await page.getByRole('heading', { name: 'Due Today', exact: true }).waitFor();
    const newCard = page.getByRole('button', { name: 'Start studying', exact: true });
    await newCard.waitFor();
    const choose = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Import deck', exact: true }).click();
    const fixture = { deck: 'Synthetic front door', deck_id: 'qa-front-door',
      cards: [{ id: 'one', front: 'Synthetic question', back: 'Synthetic answer' }] };
    await (await choose).setFiles({ name: 'synthetic.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify(fixture)) });
    await visible(page, '#due-import-status', 'Server deck saved.');
    assert.equal(await page.getByLabel('Study deck').inputValue(), fixture.deck_id);
    await newCard.click();
    await visible(page, '#due-question', fixture.cards[0].front);

    const manifestUrl = await page.locator('link[rel=manifest]').getAttribute('href');
    const response = await context.request.get(previewUrl + manifestUrl);
    assert.equal(response.status(), 200);
    assert.match(response.headers()['content-type'], /application\/manifest\+json/);
    const manifest = await response.json();
    assert.equal(manifest.display, 'standalone');
    assert.equal(manifest.start_url, '/due#queue=all');
    assert.equal(JSON.stringify(manifest).includes(fixture.deck_id), false);
    const icons = await page.evaluate(async icons => {
      const apple = document.querySelector('link[rel=apple-touch-icon]').href;
      return Promise.all([apple, ...icons].map(async url => {
        const image = new Image();
        image.src = url;
        await image.decode();
        return image.naturalWidth + 'x' + image.naturalHeight;
      }));
    }, manifest.icons.map(icon => icon.src));
    assert.deepEqual(icons, ['180x180', ...manifest.icons.map(icon => icon.sizes)]);

    const launch = await context.newPage();
    launch.setDefaultTimeout(3500);
    const writes = [];
    launch.on('request', request => { if (request.method() === 'POST') writes.push(request.url()); });
    await launch.goto(previewUrl + manifest.start_url);
    await visible(launch, '#due-from', fixture.deck);
    await visible(launch, '#due-question', fixture.cards[0].front);
    assert.equal(await launch.locator('#due-answer').isVisible(), false);
    await launch.addInitScript(() => Object.defineProperty(navigator, 'standalone', { value: true }));
    await launch.goto(previewUrl + '/study');
    await launch.goto(previewUrl + '/due');
    await visible(launch, '#due-from', fixture.deck);
    await launch.goto(previewUrl + '/study');
    await launch.goto(previewUrl + '/due#deck=' + fixture.deck_id);
    await visible(launch, '#due-question', fixture.cards[0].front);
    assert.equal(await launch.locator('#due-deck').inputValue(), fixture.deck_id, 'explicit deck links win over the launch default');
    assert.deepEqual(writes, [], 'launching the app does not introduce or rate cards');
    await launch.close();

    await page.getByRole('link', { name: 'Back to Cram', exact: true }).click();
    await page.waitForURL(previewUrl + '/index.html');
    await page.getByRole('button', { name: '+ Import', exact: true }).waitFor();
    await page.getByRole('link', { name: /miniflash/i }).click();
    await page.waitForURL(previewUrl + '/due');
    await page.goto(previewUrl + '/due');
    await page.getByRole('heading', { name: 'Due Today', exact: true }).waitFor();

    const ungated = await browser.newContext({ serviceWorkers: 'block' });
    await ungated.route('**/*', route => new URL(route.request().url()).origin === localUrl ? route.continue() : route.abort());
    const localPage = await ungated.newPage();
    localPage.setDefaultTimeout(3500);
    assert.equal((await localPage.goto(localUrl + '/')).status(), 200);
    assert.equal(localPage.url(), localUrl + '/');
    await localPage.getByRole('button', { name: '+ Import', exact: true }).waitFor();
    assert.equal((await ungated.request.get(localUrl + manifestUrl)).status(), 404);
  } finally {
    try { await browser?.close(); }
    finally {
      if (proxy) {
        const closed = once(proxy, 'close');
        proxy.close();
        proxy.closeAllConnections();
        await closed;
      }
      await Promise.all([preview?.stop(), local?.stop()]);
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today keeps optional typed answers local, visible on reveal and safe on return', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-draft-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    const posts = [];
    const external = [];
    await context.route('**/*', route => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== origin) { external.push(url.protocol); return route.abort(); }
      if (request.method() === 'POST') posts.push({ path: url.pathname, body: request.postData() });
      return route.continue();
    });
    const deck = { deck: 'Synthetic draft deck', deck_id: 'qa-draft', cards: [
      { id: 'one', front: 'What is the first answer?', back: 'Expected first answer.' },
      { id: 'two', front: 'What is the second answer?', back: 'Expected second answer.' },
      { id: 'three', front: 'What is the third answer?', back: 'Expected third answer.' },
    ] };
    const install = input => context.request.post(origin + '/api/srs/decks', { headers: { origin }, data: input });
    assert.equal((await install(deck)).status(), 200);
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(origin + '/due');
    await page.getByLabel('Study deck').selectOption(deck.deck_id);
    const draft = page.getByRole('textbox', { name: 'Your answer', exact: true });
    await page.getByRole('button', { name: 'Start studying', exact: true }).click();
    await draft.waitFor({ state: 'visible' });
    const response = '  Synthetic typed answer\n  def example; end';
    await draft.fill(response);
    await draft.press('Space');
    await draft.press('Enter');
    await draft.press('3');
    const typed = response + ' \n3';
    assert.equal(await page.locator('#due-answer').isVisible(), false);
    assert.equal(await draft.inputValue(), typed);
    await page.getByRole('button', { name: 'Show answer', exact: true }).click();
    await visible(page, '#due-answer', deck.cards[0].back);
    assert.equal(await draft.inputValue(), typed);
    assert.equal(await draft.isVisible(), true);
    assert.equal(posts.length, 1, 'typing and revealing only should not post feedback or a rating');
    assert.equal(await page.evaluate(() => Object.values(localStorage).some(value => value.includes('Synthetic typed answer'))), false);

    assert.equal((await install({ ...deck, deck: 'Updated synthetic title' })).status(), 200);
    let failDueRead = false;
    await page.route('**/api/srs/due?*', route => failDueRead ?
      route.fulfill({ status: 503, json: { error: 'Synthetic read failure' } }) : route.continue());
    async function foreground(expected = 200) {
      const result = page.waitForResponse(r => new URL(r.url()).pathname === '/api/srs/due' && r.request().method() === 'GET');
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      assert.equal((await result).status(), expected);
      await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    }
    await foreground();
    assert.equal(await draft.inputValue(), typed);
    assert.equal(await page.locator('#due-answer').isVisible(), true);
    async function reimportSelected(label) {
      const opening = page.waitForEvent('filechooser');
      await page.getByRole('button', { name: 'Import deck', exact: true }).click();
      await (await opening).setFiles({ name: 'synthetic-draft.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ ...deck, deck: label })) });
      await visible(page, '#due-import-status', 'Server deck saved.');
      await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    }
    await reimportSelected('Another synthetic title');
    assert.equal(await draft.inputValue(), typed, 'same-deck file import keeps the current draft');
    failDueRead = true;
    await reimportSelected('Synthetic title during a failed read');
    assert.equal(await draft.inputValue(), typed, 'same-deck import with a failed read keeps the current draft');
    assert.equal(await page.locator('#due-answer').isVisible(), true);
    failDueRead = false;
    await foreground();
    failDueRead = true;
    await foreground(503);
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(await draft.inputValue(), typed, 'failed explicit refresh leaves the draft in place');
    assert.equal(await page.locator('#due-answer').isVisible(), true);
    failDueRead = false;
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(await draft.inputValue(), typed, 'successful same-card refresh leaves the draft in place');
    await page.getByRole('button', { name: 'Stop session', exact: true }).click();
    failDueRead = true;
    await page.getByRole('button', { name: 'Resume session', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).waitFor();
    failDueRead = false;
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await draft.waitFor({ state: 'visible' });
    assert.equal(await draft.inputValue(), typed, 'draft survives a failed Resume and a successful retry');
    if (!(await page.locator('#due-answer').isVisible())) {
      await page.getByRole('button', { name: 'Show answer', exact: true }).click();
    }
    await page.getByRole('button', { name: 'Easy', exact: true }).click();
    await visible(page, '#due-question', deck.cards[1].front);
    await draft.waitFor({ state: 'visible' });
    assert.equal(await draft.inputValue(), '');
    await draft.fill('Keep this while I return');

    // Another client advances the server queue. Never silently lose a visible draft.
    const path = origin + '/api/srs/due';
    const query = '?source=custom&deck_id=' + deck.deck_id;
    const live = await (await context.request.get(path + query)).json();
    const otherGrade = await context.request.post(path + '/reviews' + query, { headers: { origin }, data: {
      deck_id: live.deck_id, card_id: live.card.id, revision: live.revision, request_id: 'qa-other-browser', rating: 'easy',
    } });
    assert.equal(otherGrade.status(), 200);
    const waiting = await (await context.request.get(path + query)).json();
    assert.equal((await context.request.post(path + '/start' + query, {
      headers: { origin }, data: { revision: waiting.revision },
    })).status(), 200);
    await page.getByRole('button', { name: 'Show answer', exact: true }).click();
    const conflicted = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/reviews'));
    await page.getByRole('button', { name: 'Easy', exact: true }).click();
    assert.equal((await conflicted).status(), 409);
    await visible(page, '#due-status', 'Refresh due cards');
    assert.equal(await draft.inputValue(), 'Keep this while I return');
    await foreground();
    await visible(page, '#due-status', 'Refresh due cards');
    assert.equal(await draft.inputValue(), 'Keep this while I return');
    assert.equal(await page.locator('#due-reveal').isEnabled(), false);
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await visible(page, '#due-question', deck.cards[2].front);
    assert.equal(await draft.inputValue(), '');
    assert.equal(await page.evaluate(() => document.activeElement.id !== 'due-draft'), true, 'mobile must not focus the editor automatically');
    await page.getByRole('button', { name: 'Show answer', exact: true }).click();
    await visible(page, '#due-answer', deck.cards[2].back);
    assert.deepEqual(Object.keys(JSON.parse(posts.find(post => post.path === '/api/srs/due/reviews').body)).sort(),
      ['card_id', 'deck_id', 'rating', 'request_id', 'revision']);
    assert.equal(posts.some(post => post.body.includes('Synthetic typed answer') || post.body.includes('Keep this while I return')), false);
    assert.deepEqual(external, []);

    await reimportSelected('Title-only import with a blank answer');
    const revealSurvived = await page.locator('#due-answer').isVisible();
    if (!revealSurvived) await page.getByRole('button', { name: 'Show answer', exact: true }).click();
    const declinedDraft = 'Synthetic answer to keep after a rejection.';
    await draft.fill(declinedDraft);
    const beforeDecline = await (await context.request.get(path + query)).json();
    await page.route('**/api/srs/due/reviews?*', route =>
      route.fulfill({ status: 403, json: { error: 'Synthetic privacy gate' } }), { times: 1 });
    await page.getByRole('button', { name: 'Easy', exact: true }).click();
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).waitFor();
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.deepEqual(await (await context.request.get(path + query)).json(), beforeDecline, 'declined grade never changed the queue');
    assert.deepEqual({ revealSurvived, afterDecline: await page.locator('#due-draft').inputValue() },
      { revealSurvived: true, afterDecline: declinedDraft }, 'preserve the current attempt until a successful grade or explicit advance');
    const gradeAfterDecline = page.getByRole('button', { name: 'Easy', exact: true });
    assert.equal(await gradeAfterDecline.isEnabled(), false);
    await page.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(await draft.inputValue(), declinedDraft);
    assert.equal(await gradeAfterDecline.isEnabled(), true, 'a successful refresh can resume the same attempt');
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today refreshes new-card availability when an empty open deck changes', { timeout: 30000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable);
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-empty-draft-browser-'));
  let app;
  let browser;
  try {
    app = await start(join(scratch, 'study'));
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext();
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const card = { id: 'one', front: 'Synthetic unavailable question', back: 'Synthetic answer' };
    const deck = { deck: 'Synthetic availability', deck_id: 'qa-availability', cards: [{ ...card, archived: true }] };
    const update = async archived => {
      const reply = await context.request.post(origin + '/api/srs/decks', {
        headers: { origin }, data: { ...deck, cards: [{ ...card, archived }] },
      });
      assert.equal(reply.status(), 200);
    };
    await update(true);
    const page = await context.newPage();
    page.setDefaultTimeout(3500);
    await page.goto(origin + '/due');
    await page.getByLabel('Study deck').selectOption(deck.deck_id);
    await visible(page, '#due-status', '0 new available');
    const activate = page.getByRole('button', { name: /Start (studying|one new card)/ });
    assert.equal(await activate.isVisible(), false);
    async function foreground() {
      await page.evaluate(() => {
        Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
    }
    await update(false);
    await foreground();
    await visible(page, '#due-status', '1 new available');
    assert.equal(await activate.isVisible(), true);
    await update(true);
    await foreground();
    await visible(page, '#due-status', '0 new available');
    assert.equal(await activate.isVisible(), false);
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today continues an active session, offers an early retry, and then waits for the learning step', { timeout: 35000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-session-browser-'));
  let app;
  let browser;
  try {
    const clock = join(scratch, 'clock');
    let time = Date.parse('2030-01-02T03:00:00Z');
    await writeFile(clock, String(time));
    app = await start(join(scratch, 'study'), 0, undefined, clock);
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, timeout: 10000, args: ['--disable-background-networking'] });
    const context = await browser.newContext({ serviceWorkers: 'block', viewport: { width: 390, height: 844 } });
    const posts = [];
    await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const fixture = { deck: 'Synthetic study session', deck_id: 'qa-continue', cards: [
      { id: 'one', front: 'First new card in session?', back: 'First reference.' },
      { id: 'two', front: 'Second new card in session?', back: 'Second reference.' },
      { id: 'three', front: 'Third new card in session?', back: 'Third reference.' },
    ] };
    assert.equal((await context.request.post(origin + '/api/srs/decks', { headers: { origin }, data: fixture })).status(), 200);
    const path = origin + '/api/srs/due?source=custom&deck_id=' + fixture.deck_id;
    const queue = async () => (await context.request.get(path)).json();
    const page = await context.newPage();
    page.on('request', request => {
      if (request.method() === 'POST') posts.push(new URL(request.url()).pathname);
    });
    page.setDefaultTimeout(3500);
    await page.clock.install({ time: new Date(time - 60_000) });
    await page.clock.pauseAt(new Date(time));
    await page.goto(origin + '/due');
    await page.getByLabel('Study deck').selectOption(fixture.deck_id);
    const beginStudy = page.getByRole('button', { name: /Start (studying|one new card)/ });
    await beginStudy.waitFor();
    assert.equal((await queue()).card, null);
    assert.deepEqual(posts, [], 'opening the deck does not introduce cards');
    await beginStudy.click();
    const card = n => visible(page, '#due-question', fixture.cards[n].front);
    const show = page.getByRole('button', { name: 'Show answer', exact: true });
    async function grade(name) {
      await show.click();
      await page.getByRole('button', { name, exact: true }).click();
    }
    async function holdNextQueueRead() {
      let captured, release;
      const sampled = new Promise(resolve => { captured = resolve; });
      const permit = new Promise(resolve => { release = resolve; });
      await page.route('**/api/srs/due?*', async route => {
        const sent = await route.fetch();
        captured();
        await permit;
        await route.fulfill({ response: sent });
      }, { times: 1 });
      return { sampled, release };
    }
    const visibility = value => page.evaluate(state => {
      Object.defineProperty(document, 'visibilityState', { value: state, configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    }, value);
    await card(0);
    const hiddenGrade = await holdNextQueueRead();
    await grade('Wrong');
    await hiddenGrade.sampled;
    await visibility('hidden');
    hiddenGrade.release();
    await visible(page, '#due-status', 'No reviews are ready.');
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(posts.filter(path => path.endsWith('/start')).length, 1, 'no hidden automatic write');
    await visibility('visible');
    await card(1); // A not-yet-due miss must not displace a new card.
    assert.equal(await beginStudy.isVisible(), false);
    // Advance the server clock between the authoritative empty GET and the
    // automatic POST. The server must reject new-card introduction in this gap.
    const rejectedStart = page.waitForResponse(r => new URL(r.url()).pathname === '/api/srs/due/start' && r.status() === 409);
    await page.route('**/api/srs/due/start?*', async route => {
      time += 60_000;
      await writeFile(clock, String(time));
      await route.continue();
    }, { times: 1 });
    await grade('Easy');
    assert.equal((await rejectedStart).status(), 409);
    await card(0); // Current client reconciles once; due card wins without another click.
    await page.clock.setSystemTime(new Date(time));
    assert.equal((await queue()).new_remaining, 1);
    await grade('Easy');
    await card(2);
    await grade('Wrong');
    const early = page.getByRole('button', { name: 'Retry early', exact: true });
    await early.waitFor();
    await visible(page, '#due-countdown', 'Next review in');
    assert.equal(await show.isVisible(), false, 'a miss is not automatically presented again');
    assert.equal(await page.locator('#due-question').isVisible(), false);
    assert.equal((await queue()).due_now, 0);
    await early.click();
    await card(2);
    await visible(page, '#due-status', 'Retrying a missed card early.');
    assert.equal((await queue()).learn_ahead, true);
    await grade('Wrong');
    await visible(page, '#due-status', 'Next review:');
    assert.equal(await early.isVisible(), false, 'a second miss waits for the scheduled time');
    const waiting = await queue();
    assert.equal(waiting.card, null);
    assert.equal(waiting.new_remaining, 0);
    assert.equal(Date.parse(waiting.next_due_at), time + 60_000);
    assert.equal(await show.isVisible(), false);
    await page.getByRole('button', { name: 'Stop session', exact: true }).click();
    await page.getByRole('button', { name: 'Resume session', exact: true }).click();
    await visible(page, '#due-status', 'Next review:');
    assert.equal(posts.filter(path => path.endsWith('/start')).length, 4, 'Resume does not start a new card');
    const beforeDue = time + 59_000;
    const pageNow = await page.evaluate(() => Date.now());
    assert.ok(pageNow < beforeDue, 'resume must finish before the next review deadline');
    await writeFile(clock, String(beforeDue));
    await page.clock.fastForward(beforeDue - pageNow);
    assert.equal((await queue()).card, null);
    assert.equal(await show.isVisible(), false);
    await writeFile(clock, String(time + 60_000));
    await page.clock.fastForward(1500);
    await card(2); // Resumed foreground timer, no manual reload or extra start.
    assert.equal(posts.filter(path => path.endsWith('/start')).length, 4);
    assert.equal(posts.filter(path => path.endsWith('/reviews')).length, 5);

    // If the response was sampled before the retry deadline but reaches the tab
    // after it, don't leave the empty view stuck until manual refresh.
    const overdueRead = await holdNextQueueRead();
    await grade('Wrong');
    await overdueRead.sampled;
    const overdue = await queue();
    const readyAt = Date.parse(overdue.next_due_at);
    assert.equal(overdue.card, null);
    assert.ok(Number.isFinite(readyAt));
    await writeFile(clock, String(readyAt + 1000));
    await page.clock.setSystemTime(new Date(readyAt + 1000));
    overdueRead.release();
    await page.waitForFunction(() => !document.getElementById('due-stop').disabled);
    await page.clock.fastForward(1500);
    await card(2);
    assert.equal(posts.filter(path => path.endsWith('/start')).length, 4);
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});

test('Due Today never carries an earlier reveal into a same-card retry graded on another device', { timeout: 30000 }, async () => {
  const module = process.env.FLASH_ME_PLAYWRIGHT_MODULE;
  const executable = process.env.FLASH_ME_CHROME;
  assert.ok(module && executable, 'Provide Playwright-core and Chrome as described in README.');
  const { chromium } = await import(pathToFileURL(module).href);
  const scratch = await mkdtemp(join(tmpdir(), 'flash-me-attempt-browser-'));
  let app;
  let browser;
  try {
    const clock = join(scratch, 'clock');
    await writeFile(clock, String(Date.parse('2030-01-02T03:00:00Z')));
    app = await start(join(scratch, 'study'), 0, undefined, clock);
    const origin = 'http://127.0.0.1:' + app.port;
    browser = await chromium.launch({ executablePath: executable, headless: true,
      chromiumSandbox: true, args: ['--disable-background-networking'] });
    const first = await browser.newContext({ serviceWorkers: 'block' });
    const second = await browser.newContext({ serviceWorkers: 'block' });
    for (const context of [first, second]) {
      await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    }
    const deck = { deck: 'Synthetic single-card deck', deck_id: 'qa-single-card', cards: [
      { id: 'only', front: 'Was there another attempt?', back: 'The latest rating matters.' },
    ] };
    assert.equal((await first.request.post(origin + '/api/srs/decks', { headers: { origin }, data: deck })).status(), 200);
    const path = origin + '/api/srs/due?source=custom&deck_id=' + deck.deck_id;
    const a = await first.newPage();
    const b = await second.newPage();
    const parked = await first.newPage();
    const choose = async page => {
      page.setDefaultTimeout(3500);
      await page.goto(origin + '/due');
      await page.getByLabel('Study deck').selectOption(deck.deck_id);
    };
    await choose(a);
    await a.getByRole('button', { name: 'Start studying' }).click();
    await choose(b);
    const draft = a.getByLabel('Your answer');
    await draft.fill('Draft from the earlier attempt.');
    const show = a.getByRole('button', { name: 'Show answer', exact: true });
    const easy = a.getByRole('button', { name: 'Easy', exact: true });
    await show.click();
    await easy.waitFor();
    await choose(parked);
    const parkedDraft = parked.getByLabel('Your answer');
    await parkedDraft.fill('A draft I stopped on.');
    await parked.getByRole('button', { name: 'Stop session', exact: true }).click();
    assert.equal(await parkedDraft.isVisible(), false);
    await b.getByRole('button', { name: 'Show answer', exact: true }).click();
    await b.getByRole('button', { name: 'Wrong', exact: true }).click();
    await b.getByRole('button', { name: 'Retry early', exact: true }).click();
    await visible(b, '#due-status', 'Retrying a missed card early.');
    assert.equal((await (await second.request.get(path)).json()).card.id, 'only', 'server offers the same card again');
    const observed = a.waitForResponse(response => response.url() === path && response.request().method() === 'GET');
    await a.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await observed;
    await a.waitForFunction(() => !document.getElementById('due-stop').disabled);
    assert.equal(await draft.inputValue(), 'Draft from the earlier attempt.');
    assert.equal(await easy.isEnabled(), false, 'an old reveal cannot grade the replacement attempt');
    await a.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    const offer = a.getByRole('button', { name: 'Retry early', exact: true });
    await offer.waitFor();
    assert.equal(await show.isVisible(), false, 'choosing an early retry in one tab does not open it in another');
    await offer.click();
    await show.waitFor();
    assert.equal(await easy.isVisible(), false, 'a fresh reveal is required');
    assert.equal(await draft.inputValue(), '');

    await parked.getByRole('button', { name: 'Resume session', exact: true }).click();
    await parkedDraft.waitFor();
    assert.equal(await parkedDraft.inputValue(), 'A draft I stopped on.', 'Resume must not silently discard a replaced draft');
    assert.equal(await parkedDraft.isEditable(), false, 'a stale draft is available to copy, not to submit');
    const parkedShow = parked.getByRole('button', { name: 'Show answer', exact: true });
    assert.equal(await parkedShow.isEnabled(), false);
    await parked.getByRole('button', { name: 'Refresh due cards', exact: true }).click();
    await parked.getByRole('button', { name: 'Retry early', exact: true }).click();
    await parkedShow.waitFor();
    assert.equal(await parkedShow.isEnabled(), true);
    assert.equal(await parkedDraft.inputValue(), '');
  } finally {
    try { await browser?.close(); }
    finally {
      await app?.stop();
      await rm(scratch, { recursive: true, force: true });
    }
  }
});
