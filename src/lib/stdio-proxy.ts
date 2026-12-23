import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { pkg } from "./pkg.js";

/**
 * The local server a stdio client sees: the upstream's tools and resources, its instructions, each request
 * forwarded with the client's cancellation. Capabilities are advertised without listChanged or subscribe,
 * because the proxy forwards no notifications.
 */
export function createProxyServer(upstream: Client): Server {
  const caps = upstream.getServerCapabilities() ?? {};
  const server = new Server(
    { name: pkg.name, version: pkg.version },
    {
      capabilities: {
        ...(caps.tools ? { tools: {} } : {}),
        ...(caps.resources ? { resources: {} } : {}),
      },
      instructions: upstream.getInstructions(),
    },
  );

  if (caps.tools) {
    server.setRequestHandler(ListToolsRequestSchema, (request, extra) =>
      upstream.listTools(request.params, { signal: extra.signal }),
    );
    server.setRequestHandler(CallToolRequestSchema, (request, extra) =>
      upstream.callTool(request.params, undefined, { signal: extra.signal }),
    );
  }
  if (caps.resources) {
    server.setRequestHandler(ListResourcesRequestSchema, (request, extra) =>
      upstream.listResources(request.params, { signal: extra.signal }),
    );
    server.setRequestHandler(ReadResourceRequestSchema, (request, extra) =>
      upstream.readResource(request.params, { signal: extra.signal }),
    );
    server.setRequestHandler(ListResourceTemplatesRequestSchema, (request, extra) =>
      upstream.listResourceTemplates(request.params, { signal: extra.signal }),
    );
  }
  return server;
}

/**
 * The stdio mode: one upstream session for the life of the process, ended upstream (DELETE) when the client
 * closes stdin or the process is told to stop, so a restarted IDE does not leave sessions behind on the server.
 */
export async function startStdioProxy(url: URL): Promise<void> {
  const upstream = new Client({ name: `${pkg.name}-proxy`, version: pkg.version }, { capabilities: {} });
  const upstreamTransport = new StreamableHTTPClientTransport(url);
  await upstream.connect(upstreamTransport);

  const server = createProxyServer(upstream);
  let stopping = false;
  const stop = async () => {
    if (stopping) return;
    stopping = true;
    await Promise.race([
      upstreamTransport.terminateSession().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 2000)),
    ]);
    await upstream.close().catch(() => {});
    process.exit(0);
  };
  server.onclose = () => void stop();
  process.stdin.on("end", () => void stop());
  process.on("SIGINT", () => void stop());
  process.on("SIGTERM", () => void stop());

  await server.connect(new StdioServerTransport());
}
