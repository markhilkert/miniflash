import type { FastifyRequest } from 'fastify';

export function admittedHost(request: FastifyRequest): string | undefined {
  const [host] = request.raw.headersDistinct.host ?? [];
  const port = request.raw.socket.localPort;
  if (port === undefined || request.raw.headersDistinct.host?.length !== 1) return;
  if (host === `localhost:${port}` || host === `127.0.0.1:${port}` ||
      (port === 80 && (host === 'localhost' || host === '127.0.0.1'))) return host;
}
