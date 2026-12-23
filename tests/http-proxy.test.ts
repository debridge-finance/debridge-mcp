import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import request from "supertest";
import http from "node:http";
import { gzipSync } from "node:zlib";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import { createHttpProxy, type HttpProxyOptions } from "../src/lib/http-proxy.js";

/**
 * The HTTP mode of src/lib/http-proxy.ts against a local upstream that records what reaches it. The upstream
 * answers by the `route` query parameter of the URL the proxy is pointed at: echo (default), sse (a stream
 * held open), redirect, gzip.
 */

interface Seen {
  method: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  closed: boolean;
}

let upstream: http.Server;
let base: string;
let seen: Seen[] = [];

function startUpstream(): Promise<void> {
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    const entry: Seen = { method: req.method ?? "", headers: req.headers, body: Buffer.alloc(0), closed: false };
    seen.push(entry);
    res.on("close", () => (entry.closed = true));
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      entry.body = Buffer.concat(chunks);
      const route = new URL(req.url ?? "/", "http://x").searchParams.get("route") ?? "echo";
      if (route === "sse") {
        res.writeHead(200, { "content-type": "text/event-stream", "mcp-session-id": "s1" });
        res.write(": open\n\n");
        return; // held open until the client goes away
      }
      if (route === "redirect") {
        res.writeHead(302, { location: "http://169.254.169.254/latest" });
        return res.end();
      }
      if (route === "gzip") {
        const body = gzipSync(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } }));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": body.length,
        });
        return res.end(body);
      }
      res.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": "s1",
        "mcp-protocol-version": "2025-11-25",
        "access-control-allow-origin": "*",
        "set-cookie": "a=b",
        "x-internal": "leak",
      });
      res.end(JSON.stringify({ jsonrpc: "2.0", id: 1, result: { bytes: entry.body.length } }));
    });
  });
  return new Promise((resolve) =>
    upstream.listen(0, "127.0.0.1", () => {
      base = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/mcp`;
      resolve();
    }),
  );
}

const proxy = (route = "echo", extra: Partial<HttpProxyOptions> = {}): Express =>
  createHttpProxy({
    upstream: new URL(`${base}?route=${route}`),
    allowedOrigins: [],
    allowedHosts: ["localhost", "127.0.0.1", "[::1]"],
    maxBodyBytes: 1024,
    log: () => {},
    ...extra,
  });

async function listen(app: Express): Promise<{ port: number; close: () => void }> {
  const server = app.listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  return { port: (server.address() as AddressInfo).port, close: () => server.close() };
}

const INIT = { jsonrpc: "2.0", id: 1, method: "initialize", params: {} };

beforeAll(startUpstream);
afterAll(() => upstream.close());
beforeEach(() => (seen = []));

describe("HTTP proxy: forwarding", () => {
  it("forwards a POST body and the Streamable HTTP headers, nothing else", async () => {
    const res = await request(proxy())
      .post("/mcp")
      .set("Host", "localhost:3000")
      .set("Accept", "application/json, text/event-stream")
      .set("Mcp-Session-Id", "s1")
      .set("Mcp-Protocol-Version", "2025-11-25")
      .set("Last-Event-Id", "7")
      .set("Cookie", "secret=1")
      .set("Authorization", "Bearer x")
      .set("X-Forwarded-For", "10.0.0.1")
      .send(INIT);
    expect(res.status).toBe(200);
    expect(res.body.result.bytes).toBe(Buffer.byteLength(JSON.stringify(INIT)));
    const h = seen[0].headers;
    expect([h.accept, h["mcp-session-id"], h["mcp-protocol-version"], h["last-event-id"]]).toEqual([
      "application/json, text/event-stream",
      "s1",
      "2025-11-25",
      "7",
    ]);
    expect([h.cookie, h.authorization, h["x-forwarded-for"]]).toEqual([undefined, undefined, undefined]);
  });

  it("does not invent an Accept header the client did not send", async () => {
    const { port, close } = await listen(proxy());
    await new Promise<void>((resolve) => {
      const req = http.request(
        { port, method: "DELETE", path: "/mcp", headers: { host: "localhost", "mcp-session-id": "s1" } },
        (res) => (res.resume(), res.on("end", resolve)),
      );
      req.end();
    });
    close();
    expect(seen[0].method).toBe("DELETE");
    expect(seen[0].headers.accept ?? "*/*").toBe("*/*");
  });

  it("passes back only the MCP response headers: no upstream CORS, cookies or others", async () => {
    const res = await request(proxy()).post("/mcp").set("Host", "localhost").send(INIT);
    expect(res.headers["mcp-session-id"]).toBe("s1");
    expect(res.headers["mcp-protocol-version"]).toBe("2025-11-25");
    expect(res.headers["access-control-allow-origin"]).toBeUndefined();
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["x-internal"]).toBeUndefined();
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  it("hands on a compressed upstream answer decoded, without its Content-Encoding", async () => {
    const res = await request(proxy("gzip")).post("/mcp").set("Host", "localhost").send(INIT);
    expect(res.headers["content-encoding"]).toBeUndefined();
    expect(res.body.result.ok).toBe(true);
  });

  it("keeps a multi-byte character split across chunks intact", async () => {
    const { port, close } = await listen(proxy("echo", { maxBodyBytes: 1024 * 1024 }));
    const body = Buffer.from(JSON.stringify({ ...INIT, params: { note: "Привет 🌉" } }));
    const cut = body.indexOf(Buffer.from("🌉")) + 2; // inside the 4-byte emoji
    await new Promise<void>((resolve, reject) => {
      const req = http.request(
        { port, method: "POST", path: "/mcp", headers: { "content-type": "application/json", host: "localhost" } },
        (res) => (res.resume(), res.on("end", resolve)),
      );
      req.on("error", reject);
      req.write(body.subarray(0, cut));
      setTimeout(() => req.end(body.subarray(cut)), 20);
    });
    close();
    expect(seen[0].body.equals(body)).toBe(true);
  });

  it("refuses an upstream redirect instead of following it", async () => {
    const res = await request(proxy("redirect")).post("/mcp").set("Host", "localhost").send(INIT);
    expect(res.status).toBe(502);
    expect(seen).toHaveLength(1);
  });

  it("answers 502 when the upstream is down", async () => {
    const app = createHttpProxy({
      upstream: new URL("http://127.0.0.1:1/mcp"),
      allowedOrigins: [],
      allowedHosts: undefined,
      maxBodyBytes: 1024,
      log: () => {},
    });
    const res = await request(app).post("/mcp").send(INIT);
    expect(res.status).toBe(502);
    expect(res.body.error.code).toBe(-32000);
  });

  it("closes the upstream stream when the client goes away, and keeps serving", async () => {
    const app = proxy("sse");
    const { port, close } = await listen(app);
    await new Promise<void>((resolve) => {
      const req = http.get(
        { port, path: "/mcp", headers: { accept: "text/event-stream", host: "localhost", "mcp-session-id": "s1" } },
        (res) => res.once("data", () => (req.destroy(), resolve())),
      );
      req.on("error", () => {});
    });
    await new Promise((r) => setTimeout(r, 100));
    expect(seen[0].closed).toBe(true);
    const again = await request(`http://127.0.0.1:${port}`).get("/health");
    close();
    expect(again.status).toBe(200);
  });

  it("allows only GET, POST, DELETE and OPTIONS on /mcp", async () => {
    const res = await request(proxy()).put("/mcp").set("Host", "localhost").send(INIT);
    expect(res.status).toBe(405);
    expect(res.headers.allow).toBe("GET, POST, DELETE, OPTIONS");
    expect(seen).toHaveLength(0);
  });
});

describe("HTTP proxy: request body limit", () => {
  it("answers 413 to a declared Content-Length over the limit, without forwarding", async () => {
    const res = await request(proxy()).post("/mcp").set("Host", "localhost").send({ pad: "x".repeat(2000) });
    expect(res.status).toBe(413);
    expect(res.body.error.message).toMatch(/1024 bytes/);
    expect(seen).toHaveLength(0);
  });

  it("answers 413 to a chunked body that grows over the limit", async () => {
    const { port, close } = await listen(proxy());
    const status = await new Promise<number>((resolve, reject) => {
      const req = http.request(
        {
          port,
          method: "POST",
          path: "/mcp",
          headers: { "content-type": "application/json", host: "localhost", "transfer-encoding": "chunked" },
        },
        (res) => (res.resume(), resolve(res.statusCode ?? 0)),
      );
      req.on("error", reject);
      for (let i = 0; i < 4; i++) req.write("x".repeat(512));
      req.end();
    });
    close();
    expect(status).toBe(413);
    expect(seen).toHaveLength(0);
  });

  it("refuses a compressed request body with 415", async () => {
    const res = await request(proxy())
      .post("/mcp")
      .set("Host", "localhost")
      .set("Content-Type", "application/json")
      .set("Content-Encoding", "gzip")
      .send(gzipSync(JSON.stringify(INIT)));
    expect(res.status).toBe(415);
    expect(seen).toHaveLength(0);
  });
});

describe("HTTP proxy: browser access and DNS rebinding", () => {
  it("sends no CORS headers and refuses any Origin by default", async () => {
    const pre = await request(proxy())
      .options("/mcp")
      .set("Host", "localhost")
      .set("Origin", "https://evil.example")
      .set("Access-Control-Request-Method", "POST");
    expect(pre.status).toBe(403);
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    const post = await request(proxy()).post("/mcp").set("Host", "localhost").set("Origin", "null").send(INIT);
    expect(post.status).toBe(403);
    expect(seen).toHaveLength(0);
  });

  it("lets a non-browser client without Origin through", async () => {
    const res = await request(proxy()).post("/mcp").set("Host", "127.0.0.1:3000").send(INIT);
    expect(res.status).toBe(200);
  });

  it("opens CORS for exactly the configured origins", async () => {
    const app = proxy("echo", { allowedOrigins: ["https://app.example"] });
    const pre = await request(app)
      .options("/mcp")
      .set("Host", "localhost")
      .set("Origin", "https://app.example")
      .set("Access-Control-Request-Method", "POST")
      .set("Access-Control-Request-Headers", "content-type, mcp-protocol-version, last-event-id");
    expect(pre.status).toBe(204);
    expect(pre.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(pre.headers["access-control-allow-headers"]).toMatch(/Mcp-Protocol-Version.*Last-Event-Id/);
    expect(pre.headers.vary).toMatch(/Origin/);
    expect(seen).toHaveLength(0);

    const post = await request(app)
      .post("/mcp")
      .set("Host", "localhost")
      .set("Origin", "https://app.example")
      .send(INIT);
    expect(post.headers["access-control-allow-origin"]).toBe("https://app.example");
    expect(post.headers["access-control-expose-headers"]).toMatch(/Mcp-Session-Id/);

    const other = await request(app)
      .post("/mcp")
      .set("Host", "localhost")
      .set("Origin", "https://app.example.evil")
      .send(INIT);
    expect(other.status).toBe(403);
  });

  it("refuses a rebound Host on GET and POST, but /health answers whatever the Host", async () => {
    const app = proxy();
    expect((await request(app).get("/mcp").set("Host", "evil.test:3000")).status).toBe(403);
    expect((await request(app).post("/mcp").set("Host", "evil.test").send(INIT)).status).toBe(403);
    expect(seen).toHaveLength(0);
    const health = await request(app).get("/health").set("Host", "evil.test");
    expect([health.status, health.body.status]).toEqual([200, "ok"]);
  });

  it("does not check Host when no list is given (bound to all interfaces without ALLOWED_HOSTS)", async () => {
    const res = await request(proxy("echo", { allowedHosts: undefined }))
      .post("/mcp")
      .set("Host", "mcp.internal")
      .send(INIT);
    expect(res.status).toBe(200);
  });
});

describe("HTTP proxy: paths", () => {
  it("serves /mcp only, not paths under it", async () => {
    const app = proxy("echo", { allowedOrigins: ["https://app.example"] });
    const pre = await request(app).options("/mcp/x").set("Host", "localhost").set("Origin", "https://app.example");
    expect(pre.status).toBe(404);
    expect(pre.headers["access-control-allow-origin"]).toBeUndefined();
    expect((await request(app).put("/mcp/x").set("Host", "localhost")).status).toBe(404);
    expect(seen).toHaveLength(0);
  });
});
