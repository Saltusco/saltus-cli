// A local fake of the Saltus CLI API on 127.0.0.1 for hermetic tests.
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface RecordedRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: IncomingHttpHeaders;
  readonly body: unknown;
}

export interface FakeResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly headers?: Record<string, string>;
}

/** A route answers with a fixed response, or a queue of responses (the last one repeats). */
export type Route = FakeResponse | FakeResponse[] | ((req: RecordedRequest) => FakeResponse);

export interface FakeApi {
  readonly url: string;
  readonly requests: RecordedRequest[];
  /** Routes are keyed by "METHOD /path". */
  readonly routes: Map<string, Route>;
  close(): Promise<void>;
}

export async function startFakeApi(routes: Record<string, Route> = {}): Promise<FakeApi> {
  const requests: RecordedRequest[] = [];
  const table = new Map(Object.entries(routes));
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body: unknown;
      try {
        body = raw ? JSON.parse(raw) : null;
      } catch {
        body = raw;
      }
      const recorded: RecordedRequest = { method: req.method ?? "", path: req.url ?? "", headers: req.headers, body };
      requests.push(recorded);
      const route = table.get(`${recorded.method} ${recorded.path}`);
      let answer: FakeResponse;
      if (route === undefined) answer = { status: 404, body: { detail: "Not Found" } };
      else if (typeof route === "function") answer = route(recorded);
      else if (Array.isArray(route)) answer = (route.length > 1 ? route.shift() : route[0]) ?? { status: 500 };
      else answer = route;
      res.writeHead(answer.status, { "Content-Type": "application/json", ...answer.headers });
      res.end(answer.body === undefined ? "" : JSON.stringify(answer.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    routes: table,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

/** A URL on 127.0.0.1 where nothing is listening. */
export async function deadUrl(): Promise<string> {
  const api = await startFakeApi();
  const url = api.url;
  await api.close();
  return url;
}
