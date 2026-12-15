import { createMcpHandler, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { Env } from "./env";
import { createRemoteToolHandlers, RemoteNotificationPublicationError, type RemoteToolHandlers } from "./mcp-tools";
import workerPackage from "../package.json";

export const REMOTE_MCP_TOOL_NAMES = Object.freeze([
  "nofax_notify",
  "nofax_get_request",
  "nofax_list_pending"
] as const);

const SERVER_INSTRUCTIONS = [
  "Nofax remote mode can send one-way phone notifications and inspect durable request metadata.",
  "nofax_notify is informational only and does not create a human-response wait.",
  "The remaining remote tools are read-only inspection operations.",
  "Remote mode cannot create approvals or choices, request refinements, wait for human responses, resolve requests, or accept callback/webhook mutations."
].join(" ");

function result(value: Record<string, unknown>) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(value) }],
    structuredContent: value
  };
}

const REQUEST_OUTPUT_SCHEMA = z.object({
  requestId: z.string().min(24).max(84),
  kind: z.enum(["approval", "choice", "refinement"]),
  status: z.enum(["pending", "resolved"]),
  createdAt: z.string().min(1),
  resolvedAt: z.string().min(1).optional(),
  decision: z.string().min(1).max(80).optional(),
  text: z.string().min(1).max(2000).optional()
});

const NOTIFY_OUTPUT_SCHEMA = z.object({
  status: z.enum(["sent", "failed"]),
  publication: z.enum(["accepted", "not_applied", "uncertain", "unverified"]).describe("Endpoint publication outcome, not phone delivery. Do not automatically resend uncertain or unverified publications."),
  notificationDelivery: z.literal("not_tested"),
  humanApproval: z.literal("not_tested"),
  authorization: z.literal("none"),
  errorCode: z.string().regex(/^NOFAX_(?:NTFY_PUBLISH_(?:[1-5][0-9]{2}|NETWORK|TIMEOUT)|NOTIFICATION_PUBLICATION_UNVERIFIED)$/).optional(),
  providerCode: z.number().int().min(100).max(999_999).optional(),
  retryAfterSeconds: z.number().int().min(0).max(86_400).optional()
}).refine(value => value.status === "sent"
  ? value.publication === "accepted" && value.errorCode === undefined && value.providerCode === undefined && value.retryAfterSeconds === undefined
  : value.publication !== "accepted" && value.errorCode !== undefined
);
const GET_REQUEST_OUTPUT_SCHEMA = z.object({
  status: z.literal("ok"),
  request: REQUEST_OUTPUT_SCHEMA
});
const LIST_PENDING_OUTPUT_SCHEMA = z.object({
  status: z.literal("ok"),
  requests: z.array(REQUEST_OUTPUT_SCHEMA)
});

export function buildRemoteMcpServer({ handlers }: { handlers: RemoteToolHandlers }): McpServer {
  const server = new McpServer(
    { name: "nofax", version: workerPackage.version },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.registerTool(
    "nofax_notify",
    {
      title: "Send Nofax notification",
      description: "Send a one-way phone notification with optional priority (1-5, default 4). This tool is informational and does not create a human-response wait. Notification transport success never counts as approval.",
      inputSchema: z.object({
        title: z.string().min(1).max(120).optional(),
        message: z.string().min(1).max(2200),
        priority: z.number().int().min(1).max(5).optional().describe("Notification urgency from 1 (minimum) to 5 (maximum); defaults to 4. Use lower values for routine updates. Does not grant approval.")
      }),
      outputSchema: NOTIFY_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args) => {
      try {
        return result(await handlers.notify(args));
      } catch (error) {
        if (!(error instanceof RemoteNotificationPublicationError)) throw error;
        return { ...result(error.receipt), isError: true };
      }
    }
  );

  server.registerTool(
    "nofax_get_request",
    {
      title: "Get Nofax request",
      description: "Read safe metadata and terminal state for an existing durable Nofax request. Callback capabilities are never returned.",
      inputSchema: z.object({ requestId: z.string().min(24).max(84) }),
      outputSchema: GET_REQUEST_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => result(await handlers.getRequest(args))
  );

  server.registerTool(
    "nofax_list_pending",
    {
      title: "List pending Nofax requests",
      description: "Read a bounded list of unresolved, unexpired Nofax request handles. Callback capabilities are never returned.",
      inputSchema: z.object({ limit: z.number().int().min(1).max(100).optional() }),
      outputSchema: LIST_PENDING_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => result(await handlers.listPending(args))
  );

  return server;
}

export function createRemoteMcpHandler(env: Env, origin: string) {
  return createMcpHandler(() =>
    buildRemoteMcpServer({ handlers: createRemoteToolHandlers(env, origin) })
  );
}
