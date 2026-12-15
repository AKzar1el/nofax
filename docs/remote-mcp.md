# Remote Notification + Inspection MCP on Cloudflare Workers

Nofax v0.3 adds an optional, self-deployed remote MCP endpoint for **one-way phone notifications plus request inspection**.

It does not replace the local Nofax CLI/stdio server and it does not expose local phone-approval or callback capabilities remotely.

## Architecture

```text
MCP client
   |
   | private Streamable HTTP
   v
Cloudflare Worker
   |
   +--> authenticated MCP router
            |
            +--> nofax_notify --> ntfy --> phone
            |
            +--> nofax_get_request
            |
            +--> nofax_list_pending
                     |
                     v
             SQLite Durable Object
```

The Worker can publish one-way notifications to ntfy. It has no human-response callback route.

## Public routes

Only these paths are intentional:

```text
GET|HEAD /healthz
/mcp
/mcp/<NOFAX_REMOTE_KEY>
```

The `/mcp` routes still enforce the deployment key. The capability-path form exists only for MCP clients that cannot attach a static Authorization header.

Former experimental routes such as `/telegram/webhook` and `/r/<token>` are not registered and return 404.

## MCP tools

The remote server exposes exactly three tools.

### `nofax_notify`

Input:

```json
{
  "title": "Optional title",
  "message": "Required message",
  "priority": 2
}
```

It publishes a one-way notification to the configured `NTFY_TOPIC`. It does not create durable request state and does not imply or wait for human approval.

The optional integer `priority` ranges from 1 (minimum) to 5 (maximum).
Omitting it preserves the default of 4. Use 2 for routine updates and reserve
5 for urgent attention. Invalid priorities are rejected before publication.
Actual alert behavior depends on your ntfy client and device settings.

The remote MCP response retains `status: "sent"` when the endpoint accepts
publication and reports `publication: "accepted"`. It never verifies phone
delivery or human approval, and always reports `authorization: "none"`.
Publication failures return an MCP tool error with `status: "failed"`, a
bounded `errorCode`, and a `publication` outcome of `not_applied`, `uncertain`,
or `unverified`. Anonymous-provider diagnostics may also include numeric
`providerCode` and `retryAfterSeconds`; honor provider cooldowns. Do not
automatically resend uncertain or unverified publications. No notification
contents or callback capabilities are included in the receipt.

### `nofax_get_request`

Input:

```json
{
  "requestId": "nfx_..."
}
```

It retrieves the safe public projection for one existing durable request.
On a new remote deployment without earlier persisted experimental records,
request IDs are not present and the tool reports not found. Local Nofax
request IDs do not become available here automatically.

The response may include:

- request ID;
- interaction kind;
- status;
- creation timestamp;
- terminal timestamp/decision when already resolved;
- terminal refinement text when it exists in historical state.

It does not return the original title/message, callback hash, callback capability, or allowed-decision list.

### `nofax_list_pending`

Optional input:

```json
{
  "limit": 20
}
```

It lists a bounded set of unresolved, unexpired request projections. The limit is 1-100.

The query is observational only. It filters expired rows but does not delete them or perform lazy cleanup as a side effect of the read.
For a fresh remote Worker deployment, the expected result is an empty list;
`nofax_notify` does not populate this list, and local CLI/stdio approvals are
not synchronized into the Worker's Durable Object.

## Remote side-effect boundary

The two inspection tools declare MCP annotations equivalent to:

```json
{
  "readOnlyHint": true,
  "destructiveHint": false,
  "idempotentHint": true,
  "openWorldHint": false
}
```

Those annotations improve client risk/confirmation UX, but Nofax does not treat them as enforcement.

The actual boundary is structural:

- only `nofax_notify` plus the two read tools are registered with MCP;
- the handler object exposes only one-way notify plus two read methods;
- the Worker router has no approval, choice, refinement, wait, callback, or webhook route;
- ntfy publication is the only remote messaging transport;
- list operations do not perform hidden state cleanup.

The existing Durable Object schema is preserved to avoid destructive migration of deployments that previously created request rows during development. Legacy storage methods are not reachable from the public Worker route or MCP tool surface.

## MCP authentication

The v0.3 Worker is intended for a private single-user deployment.

### Preferred: Authorization header

```text
https://<worker>.workers.dev/mcp
Authorization: Bearer <NOFAX_REMOTE_KEY>
```

### Compatibility: capability URL

```text
https://<worker>.workers.dev/mcp/<NOFAX_REMOTE_KEY>
```

The complete capability URL is equivalent to a password. Do not publish it, paste it into issues, expose it to analytics, or include it in screenshots.

After successful authentication, Nofax normalizes the request internally to `/mcp` before protocol handling.

For a future shared/multi-user service, a single deployment-wide bearer key is not sufficient; use delegated authentication/authorization instead.

## Deployment

### 1. Generate a remote key

Generate a high-entropy secret outside the repository. For example:

```bash
node -e "console.log(require('node:crypto').randomBytes(32).toString('base64url'))"
```

The Worker rejects obviously weak or malformed remote keys: after trimming, the
key must have 32–128 URL-safe ASCII characters (`A-Z`, `a-z`, `0-9`, `_`,
`-`) and at least eight distinct characters. These checks **cannot prove
entropy**. Use cryptographic randomness as above; do not use memorable tokens,
repeated patterns, or values copied from example configurations.

Generate a separate random ntfy topic (32 URL-safe characters from 24 random
bytes) on your own machine:

```bash
node -e "console.log(require('node:crypto').randomBytes(24).toString('base64url'))"
```

The Worker requires the ntfy topic to contain 24–64 URL-safe ASCII characters
and at least eight distinct characters. It rejects path separators, dots and
query characters rather than publishing to an unexpected topic. The topic is
a bearer-like secret; neither length nor character checks establish secrecy.

**Existing deployment migration:** Before updating the Worker, check that
your current `NOFAX_REMOTE_KEY` and `NTFY_TOPIC` meet these requirements.
Rotate weak values using `wrangler secret put`, and update MCP client
credentials and ntfy subscriptions as needed. A weak remote key now causes
MCP authentication to fail closed (401/404); a weak topic blocks publication.
No migration, secret rotation, or deployment is automatic.

### 2. Store the secret and deploy

From `worker/`:

```bash
npm ci
npx wrangler login
npx wrangler secret put NOFAX_REMOTE_KEY
npx wrangler secret put NTFY_TOPIC
npm run check
npm run deploy
```

`NTFY_TOPIC` is a bearer-like capability and should be stored as a Worker secret. The publisher defaults to `https://ntfy.sh` unless `NTFY_SERVER` is configured.

`NTFY_SERVER` must be an **HTTPS origin only** (for example,
`https://ntfy.example`), without userinfo, paths other than `/`, query strings
or fragments. Percent-encoded hostname characters and default-ignorable
Unicode characters are rejected; visible internationalized domain names and
Punycode are supported. Cleartext `http://` is deliberately rejected for remote Worker
publishing. Before upgrading a deployment that uses a custom ntfy server,
configure a trusted HTTPS endpoint with a valid certificate; otherwise
notifications will fail closed. Do not embed credentials in the server URL.

### Optional authenticated ntfy publishing

For an ntfy topic requiring an access token, configure the **separate** Worker
secret from the `worker/` directory:

```bash
npx wrangler secret put NOFAX_NTFY_TOKEN
```

The Worker uses `Authorization: Bearer <NOFAX_NTFY_TOKEN>` only when publishing
to the configured HTTPS ntfy origin. This is not `NOFAX_REMOTE_KEY`, an MCP
credential, an approval response, or an option to read phone decisions.
Do not put the token in the server URL, topic, client configuration, source,
logs, or versioned Wrangler settings. Unset it for unprotected topics.
Invalid configured tokens fail before sending, and redirects are never
followed. No credential provisioning, rotation or Worker deployment is automatic.

Do not place the remote key in `wrangler.jsonc`, source files, `.env`, `.dev.vars`, screenshots, or issue text.

### Public ntfy quota caveat

The hosted `ntfy.sh` service enforces its own publish quotas independently of Cloudflare. Cloudflare Workers may share outbound IP space with unrelated workloads, so ntfy can return `42908` (`daily message quota reached`) even when one Worker has sent very little traffic.

This is an upstream ntfy availability/quota boundary, not exhaustion of the Cloudflare Worker request allowance. For reliability-sensitive remote notifications, prefer an authenticated provider with account-scoped quota or a trusted self-hosted transport.

## Qualification checklist

A release-quality remote deployment should verify all of the following:

1. `/healthz` returns only `{ "status": "ok" }`.
2. `/mcp` rejects missing/wrong credentials.
3. An authenticated MCP client discovers exactly:
   - `nofax_notify`
   - `nofax_get_request`
   - `nofax_list_pending`
4. `nofax_notify` is non-destructive but side-effecting/open-world; the two inspection tools carry accurate read-only/non-destructive/idempotent/closed-world annotations.
5. `/telegram/webhook` returns 404.
6. `/r/anything` returns 404.
7. `nofax_list_pending` does not delete expired state while serving a read.
8. MCP results do not expose callback hashes, callback capabilities, original prompt/message text, or allowed-decision internals.
9. Worker TypeScript/tests/Wrangler dry-run pass.
10. Production dependency audit has no findings.

MCP Inspector or another protocol-level MCP client should be used for the final deployed tool scan. A ChatGPT custom-app scan is useful compatibility evidence but is not a substitute for protocol qualification.

## Local versus remote

| Capability | Local Nofax | Remote Worker |
| --- | --- | --- |
| MCP transport | stdio | Streamable HTTP |
| Phone notifications | ntfy | ntfy |
| Create approval/choice/refinement | yes | no |
| Wait for human response | yes | no |
| Read one request | yes | yes |
| List unresolved requests | yes | yes |
| Human-response state | local files | existing SQLite Durable Object rows |
| Inbound port on PC | none | none |
| Nofax-operated backend | none | none; self-deployed Worker |
| Authentication | local process boundary | private bearer key |

## Threat boundaries

Remote mode adds Cloudflare and ntfy trust boundaries for notification calls: Cloudflare receives authenticated MCP requests and ntfy receives the bounded title/message published to the configured topic. Request-inspection calls remain within Cloudflare/Durable Object state.

The Worker sends only explicit `nofax_notify` title/message content to ntfy. Request-inspection results are not forwarded to the phone provider automatically.

Treat these as sensitive:

- `NOFAX_REMOTE_KEY`;
- the complete `/mcp/<key>` capability URL;
- request metadata returned by read tools.

Read [`../SECURITY.md`](../SECURITY.md) before using the remote endpoint with sensitive metadata.
