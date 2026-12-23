/**
 * Settings from the environment, checked once at start: a bad value stops the proxy with a message naming
 * the variable instead of failing later on the first request.
 */

export const DEFAULT_REMOTE_MCP_URL = "https://agents.debridge.com/mcp";
export const DEFAULT_MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_HOSTS = ["localhost", "127.0.0.1", "[::1]"];

export interface Settings {
  transport: "stdio" | "http";
  upstream: URL;
  port: number;
  host: string;
  /** Origins a browser page may call from; empty: no CORS, and any request carrying an Origin is refused. */
  allowedOrigins: string[];
  /** Host header hostnames accepted (DNS rebinding protection); undefined: not checked. */
  allowedHosts: string[] | undefined;
  maxBodyBytes: number;
}

/** localhost, 127.0.0.0/8 or [::1], as URL.hostname gives them. */
export function isLoopback(hostname: string): boolean {
  const name = hostname.toLowerCase();
  return name === "localhost" || name === "[::1]" || /^127(\.\d{1,3}){3}$/.test(name);
}

/**
 * The upstream MCP server: https, or http only to a loopback host (a local mcpd). No credentials in the URL,
 * so they are never printed.
 */
export function upstreamUrl(raw: string | undefined): URL {
  const value = raw?.trim() || DEFAULT_REMOTE_MCP_URL;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error("REMOTE_MCP_URL is not a valid URL");
  }
  if (url.username || url.password) throw new Error("REMOTE_MCP_URL must not carry credentials");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopback(url.hostname)) return url;
  throw new Error(`REMOTE_MCP_URL must use https (http only for localhost): ${url.protocol}//${url.host}`);
}

function integer(name: string, raw: string | undefined, fallback: number, max: number): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!/^\d+$/.test(raw.trim()) || !Number.isSafeInteger(value) || value < 1 || value > max) {
    throw new Error(`${name} must be an integer from 1 to ${max}, got ${JSON.stringify(raw)}`);
  }
  return value;
}

function list(raw: string | undefined): string[] {
  return (raw ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/** ALLOWED_ORIGINS entries as exact origins (scheme://host[:port]); `*` is refused. */
function origins(raw: string | undefined): string[] {
  return list(raw).map((entry) => {
    if (entry === "*") throw new Error("ALLOWED_ORIGINS must list origins; * is not allowed");
    let origin: string;
    try {
      origin = new URL(entry).origin;
    } catch {
      throw new Error(`ALLOWED_ORIGINS has an invalid origin: ${entry}`);
    }
    if (origin === "null") throw new Error(`ALLOWED_ORIGINS has an invalid origin: ${entry}`);
    return origin;
  });
}

/**
 * The HTTP-only variables (HOST, PORT, ALLOWED_ORIGINS, ALLOWED_HOSTS, MAX_BODY_BYTES) are read only in HTTP
 * mode: they are common names, and a stray one in a developer shell must not stop the stdio proxy.
 */
export function readSettings(env: NodeJS.ProcessEnv): Settings {
  const transport = env.MCP_TRANSPORT === "http" ? "http" : "stdio";
  if (transport === "stdio") env = { REMOTE_MCP_URL: env.REMOTE_MCP_URL };
  const host = env.HOST?.trim() || "127.0.0.1";
  const hostname = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const allowedHosts = env.ALLOWED_HOSTS !== undefined ? list(env.ALLOWED_HOSTS) : undefined;
  return {
    transport,
    upstream: upstreamUrl(env.REMOTE_MCP_URL),
    port: integer("PORT", env.PORT, 3000, 65535),
    host,
    allowedOrigins: origins(env.ALLOWED_ORIGINS),
    allowedHosts: allowedHosts?.length ? allowedHosts : isLoopback(hostname) ? LOOPBACK_HOSTS : undefined,
    maxBodyBytes: integer("MAX_BODY_BYTES", env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 64 * 1024 * 1024),
  };
}
