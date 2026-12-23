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

/** localhost, 127.0.0.0/8, [::1] or 127.0.0.0/8 mapped into IPv6 ([::ffff:7f00:1]), as URL.hostname gives them. */
export function isLoopback(hostname: string): boolean {
  const name = hostname.toLowerCase();
  return (
    name === "localhost" ||
    name === "[::1]" ||
    /^127(\.\d{1,3}){3}$/.test(name) ||
    /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(name)
  );
}

/**
 * A host as URL.hostname gives it, the form the SDK's Host check compares: lowercased, IPv6 in brackets, IPv4
 * short forms spelled out (127.1, 2130706433 and 0x7f.1 are 127.0.0.1, as the socket binds them). Undefined
 * when it is not a bare host: a port, path or scheme in it.
 */
function canonicalHost(raw: string): string | undefined {
  const bracketed = raw.includes(":") && !raw.startsWith("[") ? `[${raw}]` : raw;
  try {
    const url = new URL(`http://${bracketed}`);
    if (url.port || url.username || url.password || url.pathname !== "/" || url.search || url.hash) return undefined;
    return url.hostname;
  } catch {
    return undefined;
  }
}

/** ALLOWED_HOSTS entries as the SDK compares them; a port or scheme in one would refuse every request, so it stops the start. */
function hosts(raw: string | undefined): string[] {
  return list(raw).map((entry) => {
    const host = canonicalHost(entry);
    if (!host) throw new Error(`ALLOWED_HOSTS has an invalid host name: ${entry} (names only, no scheme or port)`);
    return host;
  });
}

/** On a loopback bind: the usual loopback names and the bound address itself (HOST=127.0.0.2 answers to its own name). */
function loopbackHosts(host: string): string[] | undefined {
  const name = canonicalHost(host);
  if (!name || !isLoopback(name)) return undefined;
  return LOOPBACK_HOSTS.includes(name) ? [...LOOPBACK_HOSTS] : [...LOOPBACK_HOSTS, name];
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
  // listen() takes IPv6 without brackets: HOST=[::1] would fail with ENOTFOUND.
  const host = (env.HOST?.trim() || "127.0.0.1").replace(/^\[(.*)\]$/, "$1");
  const allowedHosts = hosts(env.ALLOWED_HOSTS);
  return {
    transport,
    upstream: upstreamUrl(env.REMOTE_MCP_URL),
    port: integer("PORT", env.PORT, 3000, 65535),
    host,
    allowedOrigins: origins(env.ALLOWED_ORIGINS),
    allowedHosts: allowedHosts.length ? allowedHosts : loopbackHosts(host),
    maxBodyBytes: integer("MAX_BODY_BYTES", env.MAX_BODY_BYTES, DEFAULT_MAX_BODY_BYTES, 64 * 1024 * 1024),
  };
}
