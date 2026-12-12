import type { FastifyInstance, FastifyRequest } from 'fastify';

const servedOrigins = new WeakMap<FastifyRequest, string>();

type ServePreview = Readonly<{ origin: string; authority: string; login: string }>;

export function parseServePreview(origin: string | undefined, login: string | undefined): ServePreview | undefined {
  if (origin === undefined && login === undefined) return;
  const address = origin === undefined ? null : URL.parse(origin);
  // Require the exact canonical HTTPS origin, not a wildcard, URL path, or user info.
  if (!address || address.protocol !== 'https:' || !address.hostname.endsWith('.ts.net') ||
      address.username || address.password || address.origin !== origin ||
      !login || !/^[\x21-\x7e]{1,254}$/.test(login)) {
    throw new Error('Set both an exact Tailscale HTTPS origin and one Tailscale login for Serve preview.');
  }
  return { origin: address.origin, authority: address.host, login };
}

export function installServePreview(app: FastifyInstance, preview: ServePreview, tutorial?: {
  origin: string;
  path: string;
}) {
  app.addHook('onRequest', async (request, reply) => {
    const headers = request.raw.headersDistinct;
    const one = (name: string, value: string) =>
      headers[name]?.length === 1 && headers[name][0] === value;
    // Tailscale Serve's TCP proxy preserves Host, overwrites forwarded fields,
    // and supplies the login. This trust is restricted to the local proxy.
    // It is never an internet-facing or generic reverse-proxy admission mode.
    const origin = headers.origin;
    const expectedOrigin = tutorial && request.raw.url === tutorial.path &&
      (request.method === 'OPTIONS' || request.method === 'POST') ? tutorial.origin : preview.origin;
    if (request.raw.socket.remoteAddress !== '127.0.0.1' ||
        !one('host', preview.authority) || !one('x-forwarded-host', preview.authority) ||
        !one('x-forwarded-proto', 'https') || !one('tailscale-user-login', preview.login) ||
        headers['tailscale-funnel-request'] !== undefined ||
        ((request.method === 'POST' || origin !== undefined) && !one('origin', expectedOrigin))) {
      return reply.code(403).header('Cache-Control', 'no-store').send({ error: 'Use the configured private MiniFlash preview.' });
    }
    servedOrigins.set(request, preview.origin);
  });
}

export function admittedOrigin(request: FastifyRequest): string | undefined {
  const served = servedOrigins.get(request);
  if (served !== undefined) return served;
  const [host] = request.raw.headersDistinct.host ?? [];
  const port = request.raw.socket.localPort;
  if (port === undefined || request.raw.headersDistinct.host?.length !== 1) return;
  if (host === `localhost:${port}` || host === `127.0.0.1:${port}` ||
      (port === 80 && (host === 'localhost' || host === '127.0.0.1'))) return 'http://' + host;
}
