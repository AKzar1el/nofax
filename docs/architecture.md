# Nofax Architecture

## Purpose

Nofax has two deliberately different surfaces:

- **Local Nofax:** a provider-neutral human-interaction bridge for coding agents and automations. It can notify a phone and return explicit human decisions through ntfy.
- **Remote Worker:** an optional self-deployed Cloudflare MCP endpoint for one-way phone notifications plus read-only inspection of existing durable request state.

The remote Worker is intentionally not a remote approval transport. It can publish one-way ntfy notifications, but it has no human-response callback route.

## Design principles

1. **Keep local interaction local.** The existing CLI/hooks/stdio MCP retain their human-response semantics without forcing a hosted backend.
2. **Remote mutation is narrow.** The only remote side effect is an explicitly requested one-way ntfy notification; request-state operations remain read-only.
3. **Enforce by reachability, not hints.** MCP annotations describe the tools, but the hard boundary is the absence of remote approval/callback/state-mutation handlers and routes.
4. **Minimize returned data.** Remote request projections omit callback capabilities, callback hashes, original request title/message content, and allowed-decision internals.
5. **No hidden writes in reads.** Listing pending requests filters expired rows in SQL without cleanup mutation.
6. **Private deployment.** `NOFAX_REMOTE_KEY` protects the remote MCP endpoint; the Worker is intended for one private user/deployment.
7. **Preserve upgrade compatibility.** The existing SQLite Durable Object schema remains available so prior experimental rows can still be inspected without destructive migration.

## High-level topology

```text
Local interactive path

agent / local MCP host
        |
        v
   Local Nofax
        |
        v
      ntfy
        |
        v
      phone
        |
        +---- explicit response ----> local durable request state


Remote notification + inspection path

remote MCP client
        |
        | authenticated Streamable HTTP
        v
Remote Worker
        |
        +---- nofax_notify ----------> ntfy ----------> phone
        |
        +---- nofax_get_request ----+
        |                           |
        +---- nofax_list_pending ---+
                                    v
                           SQLite Durable Object
```

The only remote messaging path is one-way publication to the configured ntfy topic. There is no remote Telegram, WhatsApp, SMS, approval callback, or human-response path.

## Local implementation

The root `src/` package remains the interactive implementation.

### Interaction kinds

- `notify`: one-way information.
- `approval`: Allow/Deny; generic local MCP and explicitly opted-in CLI flows can also support refinement.
- `choice`: one to three explicit choices.
- `refinement`: free-text human input.

Native Claude Code and Codex permission hooks remain Allow/Deny only. Gemini CLI `BeforeTool` is also synchronous Allow/Deny, while its `Notification` hook remains advisory.

### Local durable flow

1. Generate a request ID and one-time response topic.
2. Persist bounded request metadata under `~/.nofax/requests/`.
3. Publish through the configured ntfy server/topic.
4. Poll the one-time response topic for a matching terminal response.
5. Persist the first valid terminal result.
6. Return the result to the caller.

A pending request never implies approval. Timeout, malformed data, network errors, and client disconnects never synthesize Allow.

`nofax_wait_for_response` uses bounded waits and requires the caller to wait again while state remains pending.

The local CLI and stdio MCP support metadata-only request history for recovery
after a client interruption. `nofax_list_request_history` lists recent pending
and resolved durable handles without decisions, refinement text, or response
topics, including surviving terminal-only records. Match a recovered handle to
the original request before obtaining its response. The history list grants no
decision authority and is not exposed by the remote Worker.

`nofax test --mcp` exercises the installed local stdio entrypoint, tool discovery,
pending listing, metadata-only history and inspection, and offline recovery of
synthetic pending and terminal-only records against a fresh disposable home. It
checks that the records are unchanged and that a choice named `allow` remains a
choice, not approval. This verifies the local protocol surface separately from
native client registration, live notification delivery, and human decisions.

## Remote Worker

The optional `worker/` package uses stateless Streamable HTTP for MCP and a SQLite-backed Durable Object for existing request data.

### Public HTTP surface

The router intentionally exposes only:

```text
GET|HEAD /healthz
/mcp
/mcp/<NOFAX_REMOTE_KEY>
```

`/mcp` requires an exact bearer credential. The path form is a compatibility capability for clients that cannot attach a static Authorization header.

Former development callback/webhook paths are not routed and return 404.

### Remote MCP surface

Exactly three tools are registered:

- `nofax_notify` — one-way external notification side effect;
- `nofax_get_request` — read-only request inspection;
- `nofax_list_pending` — read-only request inspection.

The two inspection tools carry:

```text
readOnlyHint: true
destructiveHint: false
idempotentHint: true
openWorldHint: false
```

The annotations are not treated as enforcement. `nofax_notify` is explicitly marked side-effecting/non-idempotent/open-world, while `createRemoteToolHandlers()` exposes only that bounded notification operation plus the two inspection functions.

### Request projections

`nofax_get_request` may return:

- request ID;
- kind;
- status;
- creation timestamp;
- terminal decision/timestamp when historical state is already resolved;
- stored historical refinement text when present.

It does not return the original title/message, callback hash/capability, or internal allowed-decision list.

`nofax_list_pending` returns bounded public projections for unresolved, unexpired rows only.

### Observational list semantics

The list query uses an expiry predicate rather than deleting stale rows. This is intentional: a read-only MCP call must not cause state mutation as a cleanup side effect.

### Durable Object compatibility

The request table/schema and legacy internal methods are retained so deployments created during pre-release experimentation do not require destructive migration. Those mutation methods are not reachable through the Worker router or MCP handler surface.

## Authentication

`NOFAX_REMOTE_KEY` is a deployment-wide bearer credential intended for private single-user operation.

Preferred form:

```text
Authorization: Bearer <NOFAX_REMOTE_KEY>
```

Compatibility form:

```text
/mcp/<NOFAX_REMOTE_KEY>
```

Credential comparison is equal-length constant-time. Capability-path requests are normalized to `/mcp` before protocol handling.

A future shared/public service would need delegated per-user authentication/authorization rather than one deployment key.

## Security boundaries

### Local

- ntfy topics and one-time response URLs are capabilities.
- public ntfy is not application-level end-to-end encryption from the provider.
- secret-key redaction is best-effort; arbitrary free-form text may still contain secrets.
- the originating agent remains responsible for deciding which actions require approval.

### Remote

- Cloudflare receives authenticated MCP requests and returned request metadata.
- only explicit `nofax_notify` calls forward their bounded title/message to ntfy; request-inspection data is not forwarded automatically.
- the remote MCP key and full capability URL are secrets.
- MCP annotations improve client UX but are not considered a security control.
- hard capability boundaries come from the three-tool handler/router structure: one bounded notification side effect plus two read-only inspection tools, with no remote approval/callback/state-mutation route.

See [`../SECURITY.md`](../SECURITY.md) and [`remote-mcp.md`](remote-mcp.md) for operational guidance.
