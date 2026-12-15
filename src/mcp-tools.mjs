import { loadConfig, validateTopic } from './config.mjs';
import {
  createRemoteRequest,
  normalizeOptions,
  pollRemoteResponse,
  publishOneWayReceipt,
  sendNotification,
  sendResponseConfirmation,
  validateNotificationPriority
} from './ntfy.mjs';
import {
  discardPendingRequest,
  listPendingRequests,
  listRequestHistory,
  loadRequest,
  resolveRequestWithClaim,
  savePendingRequest,
  validateRequestHistoryFilters
} from './requests.mjs';

const MAX_WAIT_SECONDS = 240;
const DEFAULT_WAIT_SECONDS = 240;

export class McpNotificationPublicationError extends Error {
  constructor(receipt) {
    super(receipt.errorCode);
    this.receipt = receipt;
    if (receipt.publication === 'not_applied') this.deliveryState = 'not_applied';
    if (receipt.publication === 'uncertain') this.deliveryState = 'ambiguous';
  }
}

export const WAIT_REQUIRED = (requestId, expectedKind) =>
  `WAIT REQUIRED: human response for ${requestId} is still pending. Do not continue, infer approval, or complete the guarded action. Call nofax_wait_for_response with requestId "${requestId}"${expectedKind === undefined ? '' : ` and expectedKind "${expectedKind}"`} and repeat whenever it returns pending until a terminal response is returned.`;

function pendingResult(requestId, expectedKind) {
  return {
    status: 'pending',
    requestId,
    mustWait: true,
    instruction: WAIT_REQUIRED(requestId, expectedKind)
  };
}

function terminalResult(request) {
  if (request.kind === 'choice') {
    return {
      status: 'resolved',
      requestId: request.requestId,
      decision: request.decision,
      instruction: 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.'
    };
  }
  if (request.kind === 'refinement') {
    return {
      status: 'resolved',
      requestId: request.requestId,
      decision: request.decision,
      ...(request.text === undefined ? {} : { text: request.text }),
      instruction: 'Apply the human refinement. If the resulting action still requires approval, create a new approval request and wait for that new terminal response before acting.'
    };
  }
  if (request.decision === 'allow') {
    return {
      status: 'resolved',
      requestId: request.requestId,
      decision: 'allow',
      instruction: 'Human approved this request. The caller may continue only within its existing authority.'
    };
  }
  if (request.decision === 'deny') {
    return {
      status: 'resolved',
      requestId: request.requestId,
      decision: 'deny',
      instruction: 'Human denied this request. Do not perform the guarded action.'
    };
  }
  if (request.decision === 'refine') {
    return {
      status: 'resolved',
      requestId: request.requestId,
      decision: 'refine',
      text: request.text,
      instruction: 'Apply the human refinement. If the resulting action still requires approval, create a new approval request and wait for that new terminal response before acting.'
    };
  }
  return {
    status: 'resolved',
    requestId: request.requestId,
    decision: request.decision,
    instruction: 'Human choice received. Apply only that explicit choice within the caller\'s existing authority.'
  };
}

function requestMetadata(request) {
  const result = {
    requestId: request.requestId,
    kind: request.kind,
    status: request.status,
    createdAt: request.createdAt
  };
  if (request.status === 'resolved') {
    result.resolvedAt = request.resolvedAt;
  }
  return result;
}

export function requestHandoff({ requestId, kind }) {
  return {
    authorization: 'none',
    cli: { command: 'nofax', args: ['request-wait', requestId, '--expect-kind', kind, '--local-only'] },
    mcp: { name: 'nofax_wait_for_response', arguments: { requestId, expectedKind: kind, localOnly: true } },
    instruction: 'Match this ID and kind to the original request in the same local Nofax home before using either recovery call. This receipt is not a decision, even for resolved status. Pending is never approval. Collect a phone response separately if needed; do not resend the original request automatically.'
  };
}

function publicRequest(request) {
  const result = requestMetadata(request);
  if (request.status === 'resolved') {
    result.decision = request.decision;
    if (request.text !== undefined) result.text = request.text;
  }
  return result;
}

const notificationGraphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function safeSliceEnd(text, end) {
  // Keep the original display cluster intact before the ntfy renderer sees it.
  for (const { segment, index } of notificationGraphemeSegmenter.segment(text)) {
    if (index + segment.length > end) return index;
  }
  return text.length;
}

function validateText(value, name, max = 2200) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`NOFAX_${name}_REQUIRED`);
  const text = value.trim();
  // Replacing an ill-formed code unit could change the request the human sees.
  if (!text.isWellFormed()) throw new Error(`NOFAX_${name}_INVALID_UTF8`);
  if (text.length <= max) return text;
  const end = safeSliceEnd(text, max - 14);
  return `${text.slice(0, end)}…[truncated]`;
}

function validateWaitSeconds(value) {
  const seconds = value ?? DEFAULT_WAIT_SECONDS;
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > MAX_WAIT_SECONDS) {
    throw new Error('NOFAX_MCP_WAIT_SECONDS_INVALID');
  }
  return seconds;
}

function validateChoiceOptions(options) {
  if (!Array.isArray(options) || options.length < 1 || options.length > 3) throw new Error('NOFAX_CHOICE_LIMIT');
  // Prevalidate the same rendered labels that ntfy will show on the phone.
  return normalizeOptions(options);
}

export function createMcpToolHandlers(overrides = {}) {
  const deps = {
    home: overrides.home,
    env: overrides.env ?? process.env,
    loadConfigImpl: overrides.loadConfigImpl ?? loadConfig,
    sendNotificationImpl: overrides.sendNotificationImpl ?? sendNotification,
    createRemoteRequestImpl: overrides.createRemoteRequestImpl ?? createRemoteRequest,
    pollRemoteResponseImpl: overrides.pollRemoteResponseImpl ?? pollRemoteResponse,
    sendResponseConfirmationImpl: overrides.sendResponseConfirmationImpl ?? sendResponseConfirmation,
    discardPendingRequestImpl: overrides.discardPendingRequestImpl ?? discardPendingRequest,
    savePendingRequestImpl: overrides.savePendingRequestImpl ?? savePendingRequest,
    loadRequestImpl: overrides.loadRequestImpl ?? loadRequest,
    resolveRequestWithClaimImpl: overrides.resolveRequestWithClaimImpl ?? resolveRequestWithClaim,
    listPendingRequestsImpl: overrides.listPendingRequestsImpl ?? listPendingRequests,
    listRequestHistoryImpl: overrides.listRequestHistoryImpl ?? listRequestHistory,
    nowImpl: overrides.nowImpl ?? Date.now,
    // Wall-clock adjustments must not extend a human-approval polling window.
    // Existing callers that inject nowImpl for tests keep their virtual clock.
    elapsedNowImpl: overrides.elapsedNowImpl ?? (overrides.nowImpl ?? (() => performance.now())),
    sleepImpl: overrides.sleepImpl ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)))
  };

  async function config() {
    return deps.loadConfigImpl({ home: deps.home, env: deps.env });
  }

  async function persistRemote({ kind, remote, requestConfig }) {
    const request = {
      version: 1,
      requestId: remote.requestId,
      kind,
      responseTopic: remote.responseTopic,
      allowed: remote.allowed,
      server: requestConfig.server,
      topic: requestConfig.topic,
      status: 'pending',
      createdAt: new Date(deps.nowImpl()).toISOString()
    };
    await deps.savePendingRequestImpl({ home: deps.home, env: deps.env, request });
    return { ...pendingResult(remote.requestId, kind), kind };
  }

  async function createDurableRemote(kind, input) {
    let persisted;
    try {
      const remote = await deps.createRemoteRequestImpl({
        ...input,
        beforePublish: async (prepared) => {
          persisted = await persistRemote({ kind, remote: prepared, requestConfig: input.config });
        }
      });
      return persisted ?? persistRemote({ kind, remote, requestConfig: input.config });
    } catch (error) {
      if (persisted && error?.deliveryState === 'ambiguous') {
        // The publish may have succeeded. Keep the exact durable handle and
        // prevent callers from silently creating a duplicate approval request.
        return {
          ...persisted,
          deliveryStatus: 'uncertain',
          instruction: `Phone notification delivery is uncertain. Do not resend this request automatically. ${persisted.instruction}`
        };
      }
      if (persisted && error?.deliveryState === 'not_applied') {
        try {
          await deps.discardPendingRequestImpl({ home: deps.home, env: deps.env, requestId: persisted.requestId });
        } catch (cleanupError) {
          error.cleanupError = cleanupError;
        }
      }
      throw error;
    }
  }

  return {
    async notify({ title = 'Nofax', message, priority }) {
      if (priority !== undefined) validateNotificationPriority(priority);
      const current = await config();
      const receipt = await publishOneWayReceipt(deps.sendNotificationImpl, {
        config: current,
        title: validateText(title, 'TITLE', 120),
        message: validateText(message, 'MESSAGE'),
        ...(priority === undefined ? {} : { priority })
      });
      if (receipt.publication !== 'accepted') throw new McpNotificationPublicationError(receipt);
      return { status: 'sent', ...receipt };
    },

    async requestApproval({ title = 'Nofax approval', message, allowRefine = false, priority }) {
      if (priority !== undefined) validateNotificationPriority(priority);
      const current = await config();
      return createDurableRemote('approval', {
        config: current,
        title: validateText(title, 'TITLE', 120),
        message: validateText(message, 'MESSAGE'),
        options: [
          { value: 'allow', label: 'Allow' },
          { value: 'deny', label: 'Deny' }
        ],
        includeRefine: allowRefine === true,
        ...(priority === undefined ? {} : { priority })
      });
    },

    async requestChoice({ title = 'Nofax choice', message, options, priority }) {
      if (priority !== undefined) validateNotificationPriority(priority);
      const current = await config();
      const normalized = validateChoiceOptions(options);
      return createDurableRemote('choice', {
        config: current,
        title: validateText(title, 'TITLE', 120),
        message: validateText(message, 'MESSAGE'),
        options: normalized,
        includeRefine: false,
        ...(priority === undefined ? {} : { priority })
      });
    },

    async requestRefinement({ title = 'Nofax refinement', message, priority }) {
      if (priority !== undefined) validateNotificationPriority(priority);
      const current = await config();
      return createDurableRemote('refinement', {
        config: current,
        title: validateText(title, 'TITLE', 120),
        message: validateText(message, 'MESSAGE'),
        options: [],
        includeRefine: true,
        ...(priority === undefined ? {} : { priority })
      });
    },

    async waitForResponse({ requestId, waitSeconds, expectedKind }, { includeKind = false, localOnly = false } = {}) {
      const seconds = validateWaitSeconds(waitSeconds);
      if (expectedKind !== undefined && !['approval', 'choice', 'refinement'].includes(expectedKind)) {
        throw new Error('NOFAX_REQUEST_KIND_INVALID');
      }
      const verifyKind = (request) => {
        if (expectedKind !== undefined && request.kind !== expectedKind) throw new Error('NOFAX_REQUEST_KIND_MISMATCH');
        return request;
      };
      const load = async () => verifyKind(await deps.loadRequestImpl({ home: deps.home, env: deps.env, requestId }));
      // The local CLI and MCP server request the originating kind to distinguish
      // approval from an ordinary choice named "allow". Keep the direct handler
      // default compatible for programmatic consumers.
      const withKind = (result, request) => {
        if (expectedKind !== undefined && result.status === 'pending') {
          result = { ...result, instruction: `${result.instruction} Keep expectedKind "${expectedKind}" on subsequent waits.` };
        }
        return includeKind ? { ...result, kind: request.kind } : result;
      };
      const terminal = (request) => withKind(terminalResult(request), request);
      let request = await load();
      if (request.status === 'resolved') return terminal(request);
      // Local inspection never loads transport configuration or polls ntfy.
      if (localOnly) return withKind({
        ...pendingResult(request.requestId),
        instruction: `No terminal response is recorded locally. Do not infer approval or resend the request. Call nofax_wait_for_response with requestId "${request.requestId}" and omit localOnly to collect the human response; repeat while pending.`
      }, request);

      const current = request.server && request.topic
        ? { server: request.server, topic: request.topic }
        : await config();
      // Historical records remain readable, but a weak saved topic must never
      // become a live approval-response transport after topic rules tighten.
      validateTopic(current.topic);
      const deadline = deps.elapsedNowImpl() + seconds * 1000;
      while (true) {
        const remainingBeforePoll = deadline - deps.elapsedNowImpl();
        if (remainingBeforePoll <= 0) break;
        let response;
        try {
          response = await deps.pollRemoteResponseImpl({
            config: current,
            responseTopic: request.responseTopic,
            requestId: request.requestId,
            allowed: request.allowed,
            kind: request.kind,
            timeoutMs: remainingBeforePoll
          });
        } catch (error) {
          // A concurrent waiter may have persisted the terminal decision while
          // this transport failed. Only the durable decision can supersede it.
          request = await load();
          if (request.status === 'resolved') return terminal(request);
          throw error;
        }
        // A poll transport can return after its deadline despite a timeout
        // hint. Do not turn that late result into an accepted human decision.
        if (response !== null && deps.elapsedNowImpl() < deadline) {
          // A wall-clock correction after request creation must not make a
          // genuine terminal decision invalid or erase the human's denial.
          const createdAtMs = Date.parse(request.createdAt);
          const nowMs = deps.nowImpl();
          const resolvedAtMs = Number.isFinite(createdAtMs) ? Math.max(nowMs, createdAtMs) : nowMs;
          const resolution = await deps.resolveRequestWithClaimImpl({
            home: deps.home,
            env: deps.env,
            requestId: request.requestId,
            response,
            resolvedAt: new Date(resolvedAtMs).toISOString()
          });
          request = verifyKind(resolution.request);
          // A new terminal claim is authoritative even when durable storage
          // trims or bounds the human's raw refinement text.
          const acceptedResponse = resolution.claimed && request.decision === response.decision;
          let confirmationStatus;
          if (acceptedResponse) {
            try {
              const confirmationDelivered = await deps.sendResponseConfirmationImpl({
                config: current,
                response: { ...response, text: request.text },
                kind: request.kind,
                title: request.kind === 'approval' ? 'Approval' : request.kind === 'refinement' ? 'Refinement' : 'Choice'
              });
              if (confirmationDelivered === false) confirmationStatus = 'failed';
            } catch {
              confirmationStatus = 'failed';
            }
          }
          const result = terminal(request);
          return confirmationStatus ? { ...result, confirmationStatus } : result;
        }
        request = await load();
        if (request.status === 'resolved') return terminal(request);
        const remaining = deadline - deps.elapsedNowImpl();
        if (remaining <= 0) break;
        await deps.sleepImpl(Math.min(1000, remaining));
        request = await load();
        if (request.status === 'resolved') return terminal(request);
      }
      request = await load();
      if (request.status === 'resolved') return terminal(request);
      return withKind(pendingResult(request.requestId), request);
    },

    async getRequest({ requestId, metadataOnly = false, handoff = false }) {
      if (typeof metadataOnly !== 'boolean') throw new Error('NOFAX_REQUEST_METADATA_MODE_INVALID');
      if (typeof handoff !== 'boolean') throw new Error('NOFAX_REQUEST_HANDOFF_MODE_INVALID');
      const request = await deps.loadRequestImpl({ home: deps.home, env: deps.env, requestId });
      if (handoff) return { status: 'ok', request: requestMetadata(request), handoff: requestHandoff(request) };
      return { status: 'ok', request: metadataOnly ? requestMetadata(request) : publicRequest(request) };
    },

    async listPending({ limit = 20 } = {}) {
      const requests = await deps.listPendingRequestsImpl({ home: deps.home, env: deps.env, limit });
      return { status: 'ok', requests: requests.map(publicRequest) };
    },

    async listRequestHistory({ limit = 20, kind, status, since, before, timeField } = {}) {
      validateRequestHistoryFilters({ kind, status, since, before, timeField });
      const requests = await deps.listRequestHistoryImpl({
        home: deps.home, env: deps.env, limit,
        ...(kind === undefined ? {} : { kind }),
        ...(status === undefined ? {} : { status }),
        ...(since === undefined ? {} : { since }),
        ...(before === undefined ? {} : { before }),
        ...(timeField === undefined ? {} : { timeField })
      });
      return { status: 'ok', requests };
    }
  };
}
