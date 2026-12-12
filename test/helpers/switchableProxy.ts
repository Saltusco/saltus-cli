// A local proxy in front of the fake API that can be switched "offline": it then drops every
// connection, so the CLI sees a network error on the same API address. No real network.
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface SwitchableProxy {
  readonly url: string;
  offline: boolean;
  close(): Promise<void>;
}

export async function startProxy(targetUrl: string): Promise<SwitchableProxy> {
  const target = new URL(targetUrl);
  const state = { offline: false };
  const server: Server = createServer((req, res) => {
    if (state.offline) {
      req.socket.destroy();
      return;
    }
    const upstream = request(
      { host: target.hostname, port: target.port, method: req.method, path: req.url, headers: req.headers },
      (answer) => {
        res.writeHead(answer.statusCode ?? 502, answer.headers);
        answer.pipe(res);
      },
    );
    upstream.on("error", () => req.socket.destroy());
    req.pipe(upstream);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get offline() {
      return state.offline;
    },
    set offline(value: boolean) {
      state.offline = value;
    },
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
