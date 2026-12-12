import { describe, expect, it } from "vitest";
import { McpServer } from "@modelcontextprotocol/server";
import { buildRemoteMcpServer, REMOTE_MCP_TOOL_NAMES } from "../src/mcp";
import workerPackage from "../package.json";

const EXPECTED = [
  "nofax_notify",
  "nofax_get_request",
  "nofax_list_pending"
] as const;

describe("remote MCP server", () => {
  it("exposes one-way notification plus the two read-only inspection tools", () => {
    expect(REMOTE_MCP_TOOL_NAMES).toEqual(EXPECTED);
  });

  it("constructs an official MCP v2 server with injected handlers", () => {
    const handlers = {
      notify: async () => ({ status: "sent" }),
      getRequest: async () => ({ status: "ok", request: {} }),
      listPending: async () => ({ status: "ok", requests: [] })
    };
    expect(buildRemoteMcpServer({ handlers: handlers as never })).toBeInstanceOf(McpServer);
  });

  it("advertises the actual remote Worker package version", () => {
    const handlers = {
      notify: async () => ({ status: "sent" }),
      getRequest: async () => ({ status: "ok", request: {} }),
      listPending: async () => ({ status: "ok", requests: [] })
    };
    const server = buildRemoteMcpServer({ handlers: handlers as never });
    const advertised = server.server as unknown as { _serverInfo: { version: string } };
    expect(advertised._serverInfo.version).toBe(workerPackage.version);
  });

  it("advertises output contracts for every remote tool", () => {
    const handlers = {
      notify: async () => ({ status: "sent" }),
      getRequest: async () => ({ status: "ok", request: {} }),
      listPending: async () => ({ status: "ok", requests: [] })
    };
    const server = buildRemoteMcpServer({ handlers: handlers as never });
    const tools = (server as unknown as {
      _registeredTools: Record<string, { outputSchema?: unknown }>;
    })._registeredTools;
    for (const name of REMOTE_MCP_TOOL_NAMES) {
      expect(tools[name]?.outputSchema, `${name} must expose a structured output schema`).toBeDefined();
    }
  });

  it("advertises optional bounded integer urgency only for one-way notifications", () => {
    const handlers = {
      notify: async () => ({ status: "sent" }),
      getRequest: async () => ({ status: "ok", request: {} }),
      listPending: async () => ({ status: "ok", requests: [] })
    };
    const server = buildRemoteMcpServer({ handlers: handlers as never });
    const tools = (server as unknown as {
      _registeredTools: Record<string, {
        inputSchema: { shape: Record<string, unknown>; safeParse(input: unknown): { success: boolean; data?: unknown } };
      }>;
    })._registeredTools;
    const schema = tools.nofax_notify.inputSchema;
    for (const priority of [undefined, 1, 2, 3, 4, 5]) {
      const parsed = schema.safeParse({ message: "Build update", priority });
      expect(parsed.success).toBe(true);
      if (priority !== undefined) expect(parsed.data).toMatchObject({ priority });
    }
    for (const priority of [0, 6, 2.5, "2", null, NaN, Infinity]) {
      expect(schema.safeParse({ message: "Build update", priority }).success).toBe(false);
    }
    for (const name of ["nofax_get_request", "nofax_list_pending"]) {
      expect(Object.hasOwn(tools[name].inputSchema.shape, "priority")).toBe(false);
    }
  });
});
