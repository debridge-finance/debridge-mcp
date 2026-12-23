import { describe, it, expect } from "vitest";
import { readSettings, upstreamUrl, DEFAULT_REMOTE_MCP_URL } from "../src/lib/config.js";

describe("settings", () => {
  it("HTTP defaults: agents.debridge.com, loopback with Host check, no browser origins, 1 MiB", () => {
    const s = readSettings({ MCP_TRANSPORT: "http" });
    expect(s.transport).toBe("http");
    expect(s.upstream.href).toBe(DEFAULT_REMOTE_MCP_URL);
    expect([s.host, s.port]).toEqual(["127.0.0.1", 3000]);
    expect(s.allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(s.allowedOrigins).toEqual([]);
    expect(s.maxBodyBytes).toBe(1024 * 1024);
  });

  it("checks Host on ::1 and localhost too, and not on 0.0.0.0 unless ALLOWED_HOSTS says", () => {
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "::1" }).allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "localhost" }).allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "LOCALHOST" }).allowedHosts).toEqual(["localhost", "127.0.0.1", "[::1]"]);
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "0.0.0.0" }).allowedHosts).toBeUndefined();
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "0.0.0.0", ALLOWED_HOSTS: "mcp.example, localhost" }).allowedHosts).toEqual([
      "mcp.example",
      "localhost",
    ]);
  });

  it("checks Host on every spelling of a loopback bind, and accepts the bound address itself", () => {
    const usual = ["localhost", "127.0.0.1", "[::1]"];
    for (const HOST of ["127.1", "2130706433", "0x7f.1", "0:0:0:0:0:0:0:1", "[::1]"]) {
      expect(readSettings({ MCP_TRANSPORT: "http", HOST }).allowedHosts).toEqual(usual);
    }
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "[::1]" }).host).toBe("::1");
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "127.0.0.2" }).allowedHosts).toEqual([...usual, "127.0.0.2"]);
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "::ffff:127.0.0.1" }).allowedHosts).toEqual([...usual, "[::ffff:7f00:1]"]);
    expect(readSettings({ MCP_TRANSPORT: "http", HOST: "127.0.0.2", ALLOWED_HOSTS: "127.0.0.2" }).allowedHosts).toEqual(["127.0.0.2"]);
  });

  it("takes ALLOWED_HOSTS as the SDK compares them and refuses a port or scheme", () => {
    expect(readSettings({ MCP_TRANSPORT: "http", ALLOWED_HOSTS: "MCP.Example, ::1" }).allowedHosts).toEqual(["mcp.example", "[::1]"]);
    expect(() => readSettings({ MCP_TRANSPORT: "http", ALLOWED_HOSTS: "localhost:3000" })).toThrow(/ALLOWED_HOSTS/);
    expect(() => readSettings({ MCP_TRANSPORT: "http", ALLOWED_HOSTS: "https://mcp.example" })).toThrow(/ALLOWED_HOSTS/);
  });

  it("takes ALLOWED_ORIGINS as exact origins and refuses * or garbage", () => {
    expect(readSettings({ MCP_TRANSPORT: "http", ALLOWED_ORIGINS: "https://a.example/, http://localhost:5173" }).allowedOrigins).toEqual([
      "https://a.example",
      "http://localhost:5173",
    ]);
    expect(() => readSettings({ MCP_TRANSPORT: "http", ALLOWED_ORIGINS: "*" })).toThrow(/\* is not allowed/);
    expect(() => readSettings({ MCP_TRANSPORT: "http", ALLOWED_ORIGINS: "not a url" })).toThrow(/invalid origin/);
  });

  it("refuses a PORT or MAX_BODY_BYTES that is not a positive integer in range", () => {
    for (const PORT of ["0", "-1", "80x", "70000", "1e3"]) expect(() => readSettings({ MCP_TRANSPORT: "http", PORT })).toThrow(/PORT/);
    expect(() => readSettings({ MCP_TRANSPORT: "http", MAX_BODY_BYTES: "0" })).toThrow(/MAX_BODY_BYTES/);
    expect(readSettings({ MCP_TRANSPORT: "http", PORT: "8080", MAX_BODY_BYTES: "2048" })).toMatchObject({ port: 8080, maxBodyBytes: 2048 });
  });
});

describe("stdio mode", () => {
  it("ignores the HTTP-only variables, whatever they hold", () => {
    const s = readSettings({ PORT: "0", ALLOWED_ORIGINS: "*", MAX_BODY_BYTES: "10mb", HOST: "x" });
    expect(s.transport).toBe("stdio");
    expect(s.upstream.href).toBe(DEFAULT_REMOTE_MCP_URL);
  });

  it("still checks REMOTE_MCP_URL", () => {
    expect(() => readSettings({ REMOTE_MCP_URL: "http://agents.example/mcp" })).toThrow(/must use https/);
  });
});

describe("REMOTE_MCP_URL", () => {
  it("accepts https anywhere and http only to a loopback host", () => {
    expect(upstreamUrl("https://agents.example/mcp").href).toBe("https://agents.example/mcp");
    for (const ok of ["http://localhost:3001/mcp", "http://127.0.0.1/mcp", "http://127.8.0.1/mcp", "http://[::1]:3001/mcp", "http://[::ffff:7f00:1]/mcp"]) {
      expect(upstreamUrl(ok).href).toBe(ok);
    }
    for (const bad of ["http://agents.example/mcp", "http://0.0.0.0/mcp", "http://169.254.169.254/", "file:///etc/passwd", "ftp://x/"]) {
      expect(() => upstreamUrl(bad)).toThrow(/must use https/);
    }
  });

  it("refuses credentials in the URL without printing them", () => {
    expect(() => upstreamUrl("https://user:s3cret@agents.example/mcp")).toThrow(/must not carry credentials/);
    try {
      upstreamUrl("https://user:s3cret@agents.example/mcp");
    } catch (err) {
      expect((err as Error).message).not.toMatch(/s3cret/);
    }
    expect(() => upstreamUrl("::not a url::")).toThrow(/not a valid URL/);
  });
});
