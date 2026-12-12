import { parseArgs } from 'node:util';
import fastify from 'fastify';
import { registerWebRoutes } from './web-http.ts';
import { registerCustomStudyRoutes } from './custom-study-http.ts';
import { registerStudyRoutes } from './study-http.ts';
import { checkLiveDirectory } from './study-sqlite.ts';
import { installServePreview, parseServePreview } from './local-http.ts';
import { registerDueStudyRoutes } from './due-study-http.ts';
import { companionPath, parseCompanionOrigin, registerTutorialCompanions } from './tutorial-companion.ts';
import { parseTutorialCatalogDirectory } from './tutorial-catalog.ts';

const { values } = parseArgs({
  options: { port: { type: 'string', default: '8765' }, 'study-data-dir': { type: 'string' } },
});
const port = Number(values.port);
if (!/^\d+$/.test(values.port) || !Number.isInteger(port) || port > 65535) {
  throw new Error('Choose a port from 0 to 65535.');
}
const app = fastify({
  logger: false, trustProxy: false, exposeHeadRoutes: false,
  connectionTimeout: 5000, requestTimeout: 5000,
});
const studyDirectory = values['study-data-dir'];
if (studyDirectory !== undefined) checkLiveDirectory(studyDirectory);
const preview = parseServePreview(process.env.FLASH_ME_SERVE_ORIGIN, process.env.FLASH_ME_SERVE_LOGIN);
const tutorialOrigin = parseCompanionOrigin(process.env.FLASH_ME_TUTORIAL_ORIGIN, preview !== undefined);
const tutorialCatalogDirectory = parseTutorialCatalogDirectory(process.env.FLASH_ME_TUTORIAL_CATALOG_DIR);
if (tutorialCatalogDirectory && !tutorialOrigin) {
  throw new Error('Tutorial catalog delivery requires FLASH_ME_TUTORIAL_ORIGIN.');
}
if (tutorialOrigin && !studyDirectory) throw new Error('Tutorial companions require a separate study data directory.');
if (preview) {
  if (!studyDirectory) throw new Error('Serve preview requires a separate study data directory.');
  installServePreview(app, preview, tutorialOrigin ? { origin: tutorialOrigin, path: companionPath } : undefined);
}
registerWebRoutes(app, { studyEnabled: studyDirectory !== undefined, privatePreview: preview !== undefined });
if (studyDirectory !== undefined) {
  registerStudyRoutes(app, studyDirectory);
  registerCustomStudyRoutes(app, studyDirectory);
  registerDueStudyRoutes(app, studyDirectory, () => new Date(), { tutorialOrigin });
  if (tutorialOrigin) registerTutorialCompanions(app, studyDirectory, tutorialOrigin, tutorialCatalogDirectory);
}
await app.listen({ host: '127.0.0.1', port });
const address = app.server.address();
if (typeof address !== 'object' || address === null) throw new Error('No TCP listener.');
console.log(`MiniFlash Server → http://localhost:${address.port}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close(); });
}
