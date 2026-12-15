import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { readFileSync } from 'node:fs';
import * as z from 'zod/v4';
import { createMcpToolHandlers, McpNotificationPublicationError } from './mcp-tools.mjs';

const PACKAGE_VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;

export const MCP_TOOL_NAMES = Object.freeze([
  'nofax_notify',
  'nofax_request_approval',
  'nofax_request_choice',
  'nofax_request_refinement',
  'nofax_wait_for_response',
  'nofax_get_request',
  'nofax_list_pending',
  'nofax_list_request_history'
]);

const SERVER_INSTRUCTIONS = [
  'Nofax is a human-attention and approval bridge.',
  'One-way nofax_notify calls do not require waiting and never grant authority. Do not automatically resend uncertain or unverified publications.',
  'Every nofax_request_* call returns a durable pending requestId and its interaction kind.',
  'If a pending result reports deliveryStatus uncertain, the phone notification may already have arrived. Do not resend the request automatically; recover using that exact requestId.',
  'For any pending request, you MUST call nofax_wait_for_response with that requestId and repeat whenever it returns pending.',
  'Use localOnly true only to inspect a recorded response without contacting ntfy; if pending, omit localOnly to collect the human response. Do not combine localOnly true with waitSeconds.',
  'Do not infer approval, continue a guarded action, claim completion, or substitute your own decision while a Nofax request is pending.',
  'Only a terminal human response authorizes the next step, and only within the authority the caller already had.',
  'A wait result includes its original interaction kind. Only a resolved approval with decision allow represents approval; a choice named allow is not approval. Match the requestId to the original action.',
  'Request history is metadata only. Match a recovered requestId to the original request before using its response; never reuse a decision for a different action or infer approval from resolved status.',
  'If the terminal response is refine, apply the supplied refinement and request a new approval if the resulting action still requires approval.'
].join(' ');

function result(value) {
  return {
    content: [{ type: 'text', text: JSON.stringify(value) }],
    structuredContent: value
  };
}

const OUTPUT_REQUEST_ID = z.string().min(24).max(84).describe('Durable Nofax request handle.');

const pendingOutputSchema = (kind) => z.object({
  status: z.literal('pending').describe('The request is unresolved and must not be treated as approval.'),
  requestId: OUTPUT_REQUEST_ID,
  kind: z.literal(kind).describe('Original durable interaction mode; match this and the requestId when recovering the response.'),
  mustWait: z.literal(true).describe('Signals that the caller must keep waiting for a terminal human response.'),
  deliveryStatus: z.literal('uncertain').optional().describe('Present if notification delivery could not be confirmed after the request was durably saved. Recover using this requestId; do not resend automatically.'),
  instruction: z.string().min(1).describe('Fail-closed next-step instruction for the caller.')
});

const WAIT_OUTPUT_SCHEMA = z.object({
  status: z.enum(['pending', 'resolved']).describe('Whether the human request is still pending or has reached a terminal response.'),
  requestId: OUTPUT_REQUEST_ID,
  kind: z.enum(['approval', 'choice', 'refinement']).describe('Original durable interaction mode. Only a resolved approval with decision allow represents approval; an ordinary choice named allow is not approval.'),
  mustWait: z.boolean().optional().describe('Present and true while the request remains pending.'),
  decision: z.string().min(1).max(80).optional().describe('Terminal human decision when resolved, such as allow, deny, refine, or an explicit choice value.'),
  text: z.string().min(1).max(2000).optional().describe('Human free-text refinement when the terminal decision is refine.'),
  confirmationStatus: z.literal('failed').optional().describe('Confirmation notification failed after an explicit human decision was durably recorded; this is never itself approval.'),
  instruction: z.string().min(1).describe('Safety-preserving instruction describing what the caller may do next.')
});

const PUBLIC_REQUEST_SCHEMA = z.object({
  requestId: OUTPUT_REQUEST_ID,
  kind: z.enum(['approval', 'choice', 'refinement']).describe('Interaction mode that created the durable request.'),
  status: z.enum(['pending', 'resolved']).describe('Current durable request state.'),
  createdAt: z.string().min(1).describe('ISO-8601 creation timestamp.'),
  resolvedAt: z.string().min(1).optional().describe('ISO-8601 terminal-response timestamp when resolved.'),
  decision: z.string().min(1).max(80).optional().describe('Terminal human decision when resolved.'),
  text: z.string().min(1).max(2000).optional().describe('Human refinement text when one was supplied.')
});

const NOTIFY_OUTPUT_SCHEMA = z.object({
  status: z.enum(['sent', 'failed']).describe('Whether the notification endpoint accepted publication; this is never approval.'),
  publication: z.enum(['accepted', 'not_applied', 'uncertain', 'unverified']).describe('Endpoint publication outcome, not phone delivery. Do not automatically resend an uncertain or unverified publication.'),
  notificationDelivery: z.literal('not_tested').describe('Phone receipt or display was not verified.'),
  humanApproval: z.literal('not_tested').describe('A one-way notification does not request or verify human approval.'),
  authorization: z.literal('none').describe('No decision authority is granted.'),
  errorCode: z.string().regex(/^NOFAX_(?:NTFY_PUBLISH_(?:[1-5][0-9]{2}|NETWORK|TIMEOUT)|NTFY_AUTH_(?:TOKEN_INVALID|SERVER_INVALID|REQUIRES_HTTPS)|NOTIFICATION_PUBLICATION_UNVERIFIED)$/).optional().describe('Bounded publication error code, without private provider details.')
}).refine(value => value.status === 'sent'
  ? value.publication === 'accepted' && value.errorCode === undefined
  : value.publication !== 'accepted' && value.errorCode !== undefined
);

const GET_REQUEST_OUTPUT_SCHEMA = z.object({
  status: z.literal('ok').describe('The durable request was read successfully.'),
  request: PUBLIC_REQUEST_SCHEMA.describe('Request metadata and optional terminal decision/text; metadataOnly and handoff omit decision and text. Secret response topics are omitted.'),
  handoff: z.object({
    authorization: z.literal('none').describe('The receipt grants no authority.'),
    cli: z.object({
      command: z.literal('nofax').describe('Local CLI executable.'),
      args: z.array(z.string()).length(5).describe('Exact arguments for guarded offline recovery.')
    }).describe('Local CLI recovery call.'),
    mcp: z.object({
      name: z.literal('nofax_wait_for_response').describe('Local MCP recovery tool.'),
      arguments: z.object({
        requestId: OUTPUT_REQUEST_ID,
        expectedKind: z.enum(['approval', 'choice', 'refinement']).describe('Original durable interaction kind.'),
        localOnly: z.literal(true).describe('Recover without contacting ntfy.')
      }).describe('Guarded offline recovery arguments.')
    }).describe('Local MCP recovery call.'),
    instruction: z.string().min(1).describe('Safety boundaries for using the receipt.')
  }).optional().describe('Metadata-only handoff receipt when explicitly requested.')
});

const LIST_PENDING_OUTPUT_SCHEMA = z.object({
  status: z.literal('ok').describe('The pending-request scan completed successfully.'),
  requests: z.array(PUBLIC_REQUEST_SCHEMA).describe('Bounded unresolved request projections with no secret response topics.')
});

const LIST_REQUEST_HISTORY_OUTPUT_SCHEMA = z.object({
  status: z.literal('ok').describe('The local metadata scan completed successfully; never approval.'),
  requests: z.array(PUBLIC_REQUEST_SCHEMA.omit({ decision: true, text: true }).strict()).max(100)
    .describe('Newest local durable request metadata, including pending and resolved IDs, without decisions or refinement text.')
});

export function buildMcpServer({ handlers = createMcpToolHandlers() } = {}) {
  const server = new McpServer(
    { name: 'nofax', version: PACKAGE_VERSION },
    { instructions: SERVER_INSTRUCTIONS }
  );

  server.registerTool(
    'nofax_notify',
    {
      title: 'Send Nofax notification',
      description: 'Send a one-way phone notification with optional priority (1-5, default 4). This tool is informational and does not create a human-response wait. Notification transport success never counts as approval or verified phone delivery. Do not automatically resend an uncertain or unverified publication.',
      inputSchema: z.object({
        title: z.string().min(1).max(120).optional().describe('Optional notification title shown to the human; defaults to "Nofax".'),
        message: z.string().min(1).max(2200).describe('Notification body shown to the human.'),
        priority: z.number().int().min(1).max(5).optional().describe('Notification urgency from 1 (minimum) to 5 (maximum); defaults to 4. Use lower values for routine updates. Does not grant approval.')
      }),
      outputSchema: NOTIFY_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args) => {
      try {
        return result(await handlers.notify(args));
      } catch (error) {
        if (!(error instanceof McpNotificationPublicationError)) throw error;
        return { ...result({ status: 'failed', ...error.receipt }), isError: true };
      }
    }
  );

  server.registerTool(
    'nofax_request_approval',
    {
      title: 'Request human approval',
      description: 'Send Allow/Deny to the phone and return a durable pending requestId. IMPORTANT: after this tool returns pending, call nofax_wait_for_response and repeat while it remains pending. Never continue the guarded action without a terminal Allow response. Set allowRefine when the human should also be able to send refinement text.',
      inputSchema: z.object({
        title: z.string().min(1).max(120).optional().describe('Optional approval prompt title shown to the human; defaults to "Nofax approval".'),
        message: z.string().min(1).max(2200).describe('Guarded action or decision context shown to the human.'),
        allowRefine: z.boolean().optional().describe('When true, also let the human return free-text refinement instead of only Allow or Deny.'),
        priority: z.number().int().min(1).max(5).optional().describe('Phone notification urgency from 1 to 5; defaults to 4. Does not change decision authority.')
      }),
      outputSchema: pendingOutputSchema('approval'),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args) => result(await handlers.requestApproval(args))
  );

  server.registerTool(
    'nofax_request_choice',
    {
      title: 'Request human choice',
      description: 'Send up to three explicit options to the phone and return a durable pending requestId. IMPORTANT: call nofax_wait_for_response and repeat while pending; do not choose on the human\'s behalf.',
      inputSchema: z.object({
        title: z.string().min(1).max(120).optional().describe('Optional choice prompt title shown to the human; defaults to "Nofax choice".'),
        message: z.string().min(1).max(2200).describe('Question or decision context shown to the human.'),
        options: z.array(z.union([
          z.string().min(1).max(80).describe('String shorthand for a choice value. The decision value remains exact; the phone label is bounded to 32 UTF-16 units using whole graphemes and a visible clipping marker.'),
          z.object({
            value: z.string().min(1).max(80).describe('Choice value returned as the terminal human decision.'),
            label: z.string().min(1).max(32).describe('Short human-facing label displayed for this choice.')
          })
        ])).min(1).max(3).describe('One to three explicit choices to present to the human.'),
        priority: z.number().int().min(1).max(5).optional().describe('Phone notification urgency from 1 to 5; defaults to 4. Does not change decision authority.')
      }),
      outputSchema: pendingOutputSchema('choice'),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args) => result(await handlers.requestChoice(args))
  );

  server.registerTool(
    'nofax_request_refinement',
    {
      title: 'Request human refinement',
      description: 'Ask the human for free-text refinement through the configured Nofax Refine iOS Shortcut. Use this when free-text edits are needed; use nofax_request_approval for Allow/Deny or nofax_request_choice for predefined options. Returns a durable pending requestId; call nofax_wait_for_response and repeat while pending.',
      inputSchema: z.object({
        title: z.string().min(1).max(120).optional().describe('Optional refinement prompt title shown to the human; defaults to "Nofax refinement".'),
        message: z.string().min(1).max(2200).describe('Context or draft the human should refine with free text.'),
        priority: z.number().int().min(1).max(5).optional().describe('Phone notification urgency from 1 to 5; defaults to 4. Does not change decision authority.')
      }),
      outputSchema: pendingOutputSchema('refinement'),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
    },
    async (args) => result(await handlers.requestRefinement(args))
  );

  server.registerTool(
    'nofax_wait_for_response',
    {
      title: 'Wait for Nofax human response',
      description: 'Long-poll a durable Nofax request for up to 240 seconds, or use localOnly true to inspect an already recorded response without contacting ntfy. If the result is pending, you MUST call this tool again with the same requestId (omit localOnly to collect a phone response). Repeat indefinitely until a terminal response is returned or the user explicitly changes/cancels the goal. Do not continue the guarded action while pending. Only a resolved result with kind approval and decision allow represents approval; match the requestId to the original action.',
      inputSchema: z.object({
        requestId: z.string().min(24).max(84).describe('Durable request handle returned by a nofax_request_* tool.'),
        expectedKind: z.enum(['approval', 'choice', 'refinement']).optional().describe('Require the original interaction kind from the creation receipt. A mismatch fails before transport or decision disclosure; keep the same expectedKind on repeated waits. Does not replace matching the exact requestId to the original action.'),
        waitSeconds: z.number().int().min(1).max(240).optional().describe('Maximum seconds to long-poll during this call; defaults to 240. A timeout still returns pending, never approval. Do not combine with localOnly true.'),
        localOnly: z.boolean().optional().describe('When true, read the local durable result once without polling, sending confirmations or changing state. Pending is never approval. Omit this flag to collect a response; do not combine true with waitSeconds.')
      }),
      outputSchema: WAIT_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
    },
    async ({ localOnly, ...args }) => {
      if (localOnly === true && args.waitSeconds !== undefined) throw new Error('NOFAX_REQUEST_WAIT_MODE_CONFLICT');
      return result(await handlers.waitForResponse(args, { includeKind: true, localOnly: localOnly === true }));
    }
  );

  server.registerTool(
    'nofax_get_request',
    {
      title: 'Get Nofax request',
      description: 'Inspect metadata and terminal state for one known durable requestId without waiting. Use metadataOnly true to omit decisions and refinement text, or handoff true for metadata-only guarded offline recovery arguments. A resolved status alone is never approval. Use nofax_wait_for_response when the caller must wait for a human decision, nofax_list_pending for unresolved IDs, or nofax_list_request_history to recover recent IDs after interruption. Secret response topics are never returned.',
      inputSchema: z.object({
        requestId: z.string().min(24).max(84).describe('Durable Nofax request handle to inspect without exposing its secret response topic.'),
        metadataOnly: z.boolean().optional().describe('When true, return only the request ID, kind, status and timestamps, never the decision or refinement text. Defaults to false for compatibility.'),
        handoff: z.boolean().optional().describe('When true, return metadata only plus guarded offline CLI and local MCP recovery arguments, never the decision or refinement text. Grants no authority.')
      }),
      outputSchema: GET_REQUEST_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => result(await handlers.getRequest(args))
  );

  server.registerTool(
    'nofax_list_pending',
    {
      title: 'List pending Nofax requests',
      description: 'List a bounded set of unresolved Nofax request handles for recovery after client or conversation interruption. Secret response topics are never returned.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional().describe('Maximum number of unresolved requests to return; defaults to 20.')
      }),
      outputSchema: LIST_PENDING_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => result(await handlers.listPending(args))
  );

  server.registerTool(
    'nofax_list_request_history',
    {
      title: 'List recent local Nofax requests',
      description: 'Recover recent pending and resolved local durable request IDs after interruption, without exposing decisions, refinement text, or secret response topics. A resolved status is never approval. Match the ID to the original request before calling nofax_wait_for_response; never reuse an old decision for a different action.',
      inputSchema: z.object({
        limit: z.number().int().min(1).max(100).optional().describe('Maximum matching requests to return, ordered by the selected time field newest first; defaults to 20.'),
        kind: z.enum(['approval', 'choice', 'refinement']).optional().describe('Filter by the original interaction kind before applying the limit.'),
        status: z.enum(['pending', 'resolved']).optional().describe('Filter by durable request state before applying the limit. Resolved does not imply approval.'),
        since: z.string().max(24).optional().describe('Inclusive lower bound on the selected time field in UTC (YYYY-MM-DDTHH:mm:ss[.sss]Z), before applying the limit.'),
        before: z.string().max(24).optional().describe('Exclusive upper bound on the selected time field in UTC (YYYY-MM-DDTHH:mm:ss[.sss]Z), before applying the limit.'),
        timeField: z.enum(['created', 'resolved']).optional().describe('Defaults to created. Choose resolved to find terminal records by response time, newest first; incompatible with pending status. Resolved never implies approval.')
      }),
      outputSchema: LIST_REQUEST_HISTORY_OUTPUT_SCHEMA,
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false }
    },
    async (args) => result(await handlers.listRequestHistory(args))
  );

  return server;
}

export async function runMcpServer() {
  await serveStdio(() => buildMcpServer());
}
