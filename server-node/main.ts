import { parseArgs } from 'node:util';
import fastify from 'fastify';
import { registerWebRoutes } from './web-http.ts';
import { registerCustomStudyRoutes } from './custom-study-http.ts';
import { registerStudyRoutes } from './study-http.ts';
import { installServePreview, parseServePreview } from './local-http.ts';
import { registerDueStudyRoutes } from './due-study-http.ts';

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
const preview = parseServePreview(process.env.FLASH_ME_SERVE_ORIGIN, process.env.FLASH_ME_SERVE_LOGIN);
if (preview) {
  if (!studyDirectory) throw new Error('Serve preview requires a separate study data directory.');
  installServePreview(app, preview);
}
registerWebRoutes(app, { studyEnabled: studyDirectory !== undefined, privatePreview: preview !== undefined });
if (studyDirectory !== undefined) {
  registerStudyRoutes(app, studyDirectory);
  registerCustomStudyRoutes(app, studyDirectory);
  registerDueStudyRoutes(app, studyDirectory);
}
await app.listen({ host: '127.0.0.1', port });
const address = app.server.address();
if (typeof address !== 'object' || address === null) throw new Error('No TCP listener.');
console.log(`Flash Me Node → http://localhost:${address.port}`);
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => { void app.close(); });
}
