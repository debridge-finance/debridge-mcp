import express, { type Express, type NextFunction, type Request, type Response } from "express";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface HttpProxyOptions {
  upstream: URL;
  /** Origins a browser page may call from; empty: no CORS headers and any request with an Origin gets 403. */
  allowedOrigins: string[];
  /** Host header hostnames accepted; undefined: not checked. */
  allowedHosts: string[] | undefined;
  maxBodyBytes: number;
  log?: (message: string) => void;
}

/** What goes upstream: only the headers Streamable HTTP uses, never cookies, auth or the client's addresses. */
const REQUEST_HEADERS = ["accept", "content-type", "mcp-session-id", "mcp-protocol-version", "last-event-id"];
/**
 * What comes back: no upstream CORS (this proxy answers CORS itself), no Content-Encoding or Content-Length
 * (fetch has already decoded the body), no hop-by-hop headers or cookies.
 */
const RESPONSE_HEADERS = [
  "content-type",
  "mcp-session-id",
  "mcp-protocol-version",
  "cache-control",
  "retry-after",
  "x-accel-buffering",
];
const METHODS = ["GET", "POST", "DELETE"];

function rpcError(res: Response, status: number, message: string): void {
  res.status(status).json({ jsonrpc: "2.0", error: { code: -32000, message }, id: null });
}

/**
 * The HTTP mode: forwards /mcp to the upstream MCP server as it is, SSE streams included.
 *
 * Browser access is closed unless ALLOWED_ORIGINS opens it (the MCP spec: a server must check Origin against
 * DNS rebinding); a request without Origin (a non-browser client) passes. On a loopback host the Host header is
 * checked too, since a rebound page's same-origin GET may carry no Origin. A body over maxBodyBytes is refused
 * with 413 before it is read whole. When the client goes away the upstream request is aborted, so an open
 * stream or a running call does not stay open upstream.
 */
export function createHttpProxy(options: HttpProxyOptions): Express {
  const log = options.log ?? ((message: string) => console.error(message));
  const app = express();
  app.disable("x-powered-by");

  // Before the Host check, so the container's HEALTHCHECK works whatever ALLOWED_HOSTS says.
  app.get("/health", (_req, res) => {
    res.json({ status: "ok" });
  });

  if (options.allowedHosts) app.use(hostHeaderValidation(options.allowedHosts));

  app.all("/mcp", (req, res, next) => {
    const origin = req.headers.origin;
    if (origin !== undefined) {
      res.vary("Origin");
      if (!options.allowedOrigins.includes(origin)) {
        return rpcError(res, 403, `Origin ${origin} is not allowed (ALLOWED_ORIGINS)`);
      }
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
    }
    if (req.method === "OPTIONS") {
      res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
      if (origin !== undefined) {
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE");
        res.setHeader(
          "Access-Control-Allow-Headers",
          "Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-Id",
        );
        res.setHeader("Access-Control-Max-Age", "600");
      }
      return res.sendStatus(204);
    }
    if (!METHODS.includes(req.method)) {
      res.setHeader("Allow", "GET, POST, DELETE, OPTIONS");
      return rpcError(res, 405, `Method ${req.method} not allowed`);
    }
    next();
  });

  app.post("/mcp", express.raw({ type: () => true, inflate: false, limit: options.maxBodyBytes }));

  app.all("/mcp", async (req, res) => {
    const controller = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) controller.abort();
    });

    const headers = new Headers();
    for (const name of REQUEST_HEADERS) {
      const value = req.headers[name];
      if (typeof value === "string") headers.set(name, value);
    }
    const body = req.method === "POST" && Buffer.isBuffer(req.body) ? Uint8Array.from(req.body) : undefined;

    let upstream: globalThis.Response;
    try {
      upstream = await fetch(options.upstream, {
        method: req.method,
        headers,
        body,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) return;
      log(`Upstream ${options.upstream.origin} unreachable: ${(err as Error).message}`);
      return rpcError(res, 502, "Bad gateway: the upstream MCP server is unreachable");
    }

    res.status(upstream.status);
    for (const name of RESPONSE_HEADERS) {
      const value = upstream.headers.get(name);
      if (value !== null) res.setHeader(name, value);
    }
    if (!upstream.body) return void res.end();
    res.flushHeaders();
    try {
      await pipeline(Readable.fromWeb(upstream.body as never), res);
    } catch (err) {
      // The client went away (expected) or the upstream stream broke: either way this response is over.
      if (!controller.signal.aborted) log(`Upstream stream ended early: ${(err as Error).message}`);
      res.destroy();
    }
  });

  // Errors of the body reader: too large, compressed, or the client gave up mid-upload.
  app.use((err: { status?: number; type?: string }, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    if (err.status === 413) {
      res.setHeader("Connection", "close");
      return rpcError(res, 413, `Request body larger than ${options.maxBodyBytes} bytes`);
    }
    if (err.status === 415) return rpcError(res, 415, "Unsupported Content-Encoding: send the body uncompressed");
    if (err.status && err.status < 500) return rpcError(res, err.status, "Could not read the request body");
    log(`Proxy error: ${String((err as Error).message ?? err)}`);
    return rpcError(res, 500, "Internal proxy error");
  });

  return app;
}
