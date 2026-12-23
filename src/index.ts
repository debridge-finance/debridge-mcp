#!/usr/bin/env node
import { readSettings, type Settings } from "./lib/config.js";
import { createHttpProxy } from "./lib/http-proxy.js";
import { startStdioProxy } from "./lib/stdio-proxy.js";

// Everything goes to stderr: in stdio mode stdout carries the MCP protocol.
let settings: Settings;
try {
  settings = readSettings(process.env);
} catch (err) {
  console.error(`debridge-mcp: ${(err as Error).message}`);
  process.exit(1);
}

if (settings.transport === "http") {
  startHttpProxy(settings);
} else {
  startStdioProxy(settings.upstream).catch((err: Error) => {
    console.error(`debridge-mcp: cannot connect to ${settings.upstream.origin}: ${err.message}`);
    process.exit(1);
  });
}

function startHttpProxy(s: Settings) {
  const url = s.upstream.href;
  const app = createHttpProxy(s);
  const server = app.listen(s.port, s.host, (err?: Error) => {
    if (err) {
      console.error(`Failed to start proxy: ${err.message}`);
      process.exit(1);
    }
    console.error(`deBridge MCP proxy running on http://${s.host}:${s.port}/mcp → ${url}`);
    if (!s.allowedHosts) {
      console.error(`Host header not checked on ${s.host}: set ALLOWED_HOSTS to the names clients use.`);
    }
    console.error(`Tip: if your agent supports Streamable HTTP, connect directly to ${url} — no proxy needed.`);
  });
  const stop = () => {
    server.close(() => process.exit(0));
    server.closeAllConnections();
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
