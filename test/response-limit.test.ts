// API and npm registry response bodies are read up to 1 MB; anything larger is dropped. No real network.
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { ApiClient, MAX_RESPONSE_BYTES } from "../src/api/client.js";
import { run, type Io } from "../src/cli.js";

const PATH = "/api/v1/cli/repos";

/** Answers every request with a JSON body padded to `size` bytes, with or without Content-Length. */
interface BigServer {
  readonly url: string;
  /** Bytes the server managed to write before the client stopped reading. */
  written: number;
  close(): Promise<void>;
}

let server: BigServer | undefined;

afterEach(async () => {
  await server?.close();
  server = undefined;
});

function jsonOfSize(size: number, fields: Record<string, unknown>): string {
  const head = JSON.stringify({ ...fields, pad: "" });
  return head.slice(0, -2) + "x".repeat(size - head.length) + '"}';
}

async function startBig(size: number, fields: Record<string, unknown>, declareLength: boolean): Promise<BigServer> {
  const body = Buffer.from(jsonOfSize(size, fields), "utf8");
  expect(body.length).toBe(size);
  const state = { written: 0 };
  const http: Server = createServer((_req, res) => {
    res.writeHead(200, {
      "Content-Type": "application/json",
      ...(declareLength ? { "Content-Length": String(body.length) } : {}),
    });
    // Sent in 64 KiB chunks, so a client that stops early leaves most of it unsent.
    let offset = 0;
    const next = (): void => {
      while (offset < body.length) {
        const chunk = body.subarray(offset, offset + 64 * 1024);
        offset += chunk.length;
        state.written = offset;
        if (!res.write(chunk)) {
          res.once("drain", next);
          return;
        }
      }
      res.end();
    };
    res.on("error", () => undefined);
    next();
  });
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", resolve));
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    get written() {
      return state.written;
    },
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

describe("API responses are capped at 1 MB", () => {
  it("the cap is 1 MB", () => {
    expect(MAX_RESPONSE_BYTES).toBe(1024 * 1024);
  });

  it("a body of exactly 1 MB is read", async () => {
    server = await startBig(MAX_RESPONSE_BYTES, { repos: [] }, false);
    const res = await new ApiClient(server.url, "0.0.0").request("GET", PATH);
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ repos: [] });
  });

  for (const declareLength of [false, true]) {
    it(`a larger body is dropped (${declareLength ? "Content-Length" : "chunked"})`, async () => {
      server = await startBig(MAX_RESPONSE_BYTES + 1, { repos: [] }, declareLength);
      const res = await new ApiClient(server.url, "0.0.0").request("GET", PATH);
      expect(res.status).toBe(200);
      expect(res.data).toBeNull();
    });
  }

  it("stops reading a huge body early", async () => {
    server = await startBig(64 * MAX_RESPONSE_BYTES, { repos: [] }, false);
    const res = await new ApiClient(server.url, "0.0.0").request("GET", PATH);
    expect(res.data).toBeNull();
    expect(server.written).toBeLessThan(16 * MAX_RESPONSE_BYTES);
  });
});

describe("npm registry responses are capped at 1 MB", () => {
  async function update(registryUrl: string): Promise<string> {
    let out = "";
    const io: Io = { out: (t) => (out += t + "\n"), err: (t) => (out += t + "\n"), interactive: false };
    const code = await run(["update"], io, { env: {}, registryUrl, timeoutMs: 5_000 });
    expect(code).toBe(0);
    return out;
  }

  it("a small answer is read", async () => {
    server = await startBig(1000, { version: "99.0.0" }, true);
    expect(await update(server.url)).toContain("A newer version is available");
  });

  for (const declareLength of [false, true]) {
    it(`a larger answer is dropped (${declareLength ? "Content-Length" : "chunked"})`, async () => {
      server = await startBig(MAX_RESPONSE_BYTES + 1, { version: "99.0.0" }, declareLength);
      const out = await update(server.url);
      expect(out).toContain("Couldn't check for updates right now.");
      expect(out).not.toContain("99.0.0");
    });
  }
});
