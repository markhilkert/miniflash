import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { admittedOrigin } from './local-http.ts';
import { importTextDeck, normalizeDeck, parseNativeDeckJson, record, UnsupportedDeckNumber } from './web-deck.ts';

const maxDeck = 20 * 1024 * 1024;
const maxEnvelope = 28 * 1024 * 1024;
const importPath = '/api/import';
const examplePath = '/api/example';
const root = new URL('../', import.meta.url);
const html = 'text/html; charset=utf-8';
const js = 'text/javascript; charset=utf-8';
const css = 'text/css; charset=utf-8';
const plain = 'text/plain; charset=utf-8';
const assets: [string, string][] = [
  ['index.html', html], ['renderer-tests.html', html],
  ['style.css', css], ['vendor/github-dark-editor.css', css],
  ...['app', 'deck-update', 'handoff', 'renderer', 'session', 'study-nav', 'validation',
      'vendor/highlight', 'vendor/marked', 'vendor/purify'].map(name => [name + '.js', js] as [string, string]),
  ...['DOMPURIFY-LICENSE', 'HIGHLIGHT-LICENSE', 'MARKED-LICENSE', 'README.txt']
    .map(name => ['vendor/' + name, plain] as [string, string]),
];

function fail(reply: FastifyReply, status: number, error: string) {
  return reply.code(status).send({ error });
}

async function readProjectFile(relative: string) {
  const path = fileURLToPath(new URL(relative, root));
  // The exact route list does not turn a requested URL into a disk path.
  // Refuse links anywhere below the repository root, including vendor/.
  if (await realpath(path) !== path) throw new Error('Linked asset.');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error('Not a regular file.');
    return await file.readFile();
  } finally {
    await file.close();
  }
}

export function registerWebRoutes(app: FastifyInstance, { studyEnabled, privatePreview }: {
  studyEnabled: boolean;
  privatePreview: boolean;
}) {
  app.register(async scope => {
    scope.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store').header('X-Content-Type-Options', 'nosniff');
      const expectedOrigin = admittedOrigin(request);
      const headers = request.raw.headersDistinct;
      const importing = request.method === 'POST';
      if (!expectedOrigin || (importing && (headers.origin?.length !== 1 || headers.origin[0] !== expectedOrigin))) {
        return fail(reply, 403, 'Use the current local MiniFlash origin.');
      }
      if (!importing) return;
      if (request.raw.url !== importPath) return fail(reply, 404, 'Not found.');
      const [media] = headers['content-type'] ?? [];
      if (headers['content-type']?.length !== 1 || media.split(';', 1)[0].trim().toLowerCase() !== 'application/json') {
        return fail(reply, 415, 'Use application/json.');
      }
      const [length] = headers['content-length'] ?? [];
      if (headers['transfer-encoding'] || headers['content-length']?.length !== 1 ||
          !/^\d{1,8}$/.test(length) || Number(length) < 1 || Number(length) > maxEnvelope) {
        return fail(reply, 413, 'Choose a deck file smaller than 20 MB.');
      }
    });

    scope.removeContentTypeParser('application/json');
    scope.addContentTypeParser('application/json', { parseAs: 'buffer', bodyLimit: maxEnvelope }, (_request, body, done) => {
      try {
        if (!Buffer.isBuffer(body)) throw new Error();
        const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(body);
        done(null, JSON.parse(raw));
      } catch {
        done(new Error('Invalid import request JSON.'));
      }
    });
    scope.setErrorHandler((error, _request, reply) => {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'FST_ERR_CTP_BODY_TOO_LARGE') {
        return fail(reply, 413, 'Choose a deck file smaller than 20 MB.');
      }
      return fail(reply, 400, 'Invalid import request JSON.');
    });

    const routes = assets.map(([asset, type]) => ({ path: '/' + asset, asset, type }));
    if (privatePreview) {
      scope.get('/', { exposeHeadRoute: true }, async (_request, reply) => reply.redirect('/due'));
    } else {
      routes.push({ path: '/', asset: 'index.html', type: html });
    }
    if (studyEnabled) {
      routes.push({ path: '/cram', asset: 'index.html', type: html },
        { path: '/study', asset: 'study.html', type: html },
        { path: '/study.js', asset: 'study.js', type: js },
        { path: '/study-deck.js', asset: 'study-deck.js', type: js },
        { path: '/due', asset: 'due.html', type: html },
        { path: '/miniflash.webmanifest', asset: 'miniflash.webmanifest', type: 'application/manifest+json' },
        { path: '/miniflash.svg', asset: 'miniflash.svg', type: 'image/svg+xml' },
        ...[180, 192, 512].map(size => ({
          path: `/miniflash-${size}.png`, asset: `miniflash-${size}.png`, type: 'image/png',
        })),
        { path: '/due.js', asset: 'due.js', type: js },
        { path: '/due-pacing.js', asset: 'due-pacing.js', type: js },
        { path: '/due-timer.js', asset: 'due-timer.js', type: js },
        { path: '/due-dialogs.js', asset: 'due-dialogs.js', type: js },
        { path: '/due-revisions.js', asset: 'due-revisions.js', type: js },
        { path: '/due-revisions.css', asset: 'due-revisions.css', type: css },
        { path: '/due-answer-feedback.js', asset: 'due-answer-feedback.js', type: js });
    }
    for (const { path, asset, type } of routes) {
      const handler = async (_request: unknown, reply: FastifyReply) => {
        try { return reply.type(type).send(await readProjectFile('static/' + asset)); }
        catch { return fail(reply, 404, 'Not found.'); }
      };
      scope.get(path, { exposeHeadRoute: true }, handler);
    }

    scope.get(examplePath, async (request, reply) => {
      if (request.raw.url !== examplePath) return fail(reply, 404, 'Not found.');
      try {
        return normalizeDeck(parseNativeDeckJson((await readProjectFile('example_cards.json')).toString('utf8')));
      } catch { return fail(reply, 503, 'The bundled example is unavailable.'); }
    });

    scope.post(importPath, { bodyLimit: maxEnvelope }, async (request, reply) => {
      const payload = request.body;
      if (!record(payload) || typeof payload.filename !== 'string' || !payload.filename.trim()) {
        return fail(reply, 400, 'A filename is required.');
      }
      if (/\.(?:apkg|colpkg)$/i.test(payload.filename)) {
        return fail(reply, 415, 'Use the Python server to import Anki .apkg or .colpkg files, or export them as Anki plain text.');
      }
      if (typeof payload.text !== 'string' || 'base64' in payload || !payload.text.isWellFormed()) {
        return fail(reply, 400, 'Send the UTF-8 contents of a JSON, CSV, TSV, or Anki plain-text export.');
      }
      if (Buffer.byteLength(payload.text) > maxDeck) return fail(reply, 413, 'Choose a deck file smaller than 20 MB.');
      try { return importTextDeck(payload.text, payload.filename); }
      catch (error) {
        if (error instanceof UnsupportedDeckNumber) {
          return fail(reply, 400, 'The Node importer accepts only safe integers in JSON. Use string IDs for larger identifiers, or use Python to import this deck.');
        }
        return fail(reply, 400, 'Invalid deck. Check that the file contains cards with non-empty front and back fields and valid metadata.');
      }
    });
  });
}
