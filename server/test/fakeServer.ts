import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface FakeServer {
  port: number;
  requests: string[];
  headers: http.IncomingHttpHeaders[];
  /** JSON body or HTTP error status by path */
  routes: Record<string, unknown>;
  isDown: boolean;
  dropsConnections: boolean;
  close: () => Promise<void>;
}

export async function startFakeServer(
  routes: Record<string, unknown> = {}
): Promise<FakeServer> {
  const fake: FakeServer = {
    port: 0,
    requests: [],
    headers: [],
    routes,
    isDown: false,
    dropsConnections: false,
    close: () =>
      new Promise((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url ?? '/', 'http://localhost');
    fake.requests.push(`${req.method} ${req.url}`);
    fake.headers.push(req.headers);

    if (fake.dropsConnections) {
      req.socket.destroy();
      return;
    }

    const body = fake.routes[pathname];
    const status = fake.isDown
      ? 503
      : body === undefined
        ? 404
        : typeof body === 'number'
          ? body
          : 200;

    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(status === 200 ? body : {}));
  });

  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve())
  );
  fake.port = (server.address() as AddressInfo).port;

  return fake;
}
