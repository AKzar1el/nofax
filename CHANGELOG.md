# Changelog

All notable changes to Nofax will be documented here.

## 0.4.0 - 2026-12-31

### Added

- Local `request-status --handoff` and MCP `nofax_get_request` with `handoff: true` return the same metadata-only recovery receipt with guarded offline CLI and MCP call arguments. The receipt grants no authority, never returns decisions or transport secrets, and does not change request state or contact ntfy.

- Local `nofax mcp-config claude-desktop` previews and checks manual stdio registration, including installed npm launchers and redacted mismatch explanations. It does not install an extension, change client configuration, establish a native connection, or grant authorization.

- Local CLI `request-history --time-field resolved` and local MCP history `timeField: "resolved"` recover older requests by the time they were answered, with optional UTC bounds and newest-resolution ordering. The metadata-only view grants no approval and does not change request state or contact ntfy.

- `nofax doctor --publish-auth` checks the intended local process's publishing token format and HTTPS requirement offline, without exposing credentials or claiming server authentication, notification delivery, or human approval. The default configuration-only doctor remains unchanged.

- Remote MCP `nofax_notify` now returns a non-authorizing publication receipt matching the local interfaces, with bounded anonymous-provider quota diagnostics and explicit uncertain outcomes. Remote mode remains one-way notification plus read-only inspection.

- Local MCP `nofax_notify` exposes the same secret-free publication receipt as the CLI, preserving `status: sent` on endpoint acceptance and MCP tool-error semantics on failure. Phone delivery and authorization remain unverified and none, respectively.

- Local `nofax notify --json` and `nofax test --json` expose a secret-free one-way publication receipt, distinguishing endpoint acceptance, definite rejection and uncertain outcomes without claiming phone delivery or human approval. Existing text output and exit behavior remain unchanged.

- Local MCP registration previews and checks support `--installed` and `--nofax-cmd` for an already installed Nofax CLI, retaining exact launcher comparisons and bounded-wait client timeouts without installing or starting a native client.

- Local CLI `request-wait --expect-kind` and MCP `nofax_wait_for_response` with `expectedKind` let recovery callers require the original interaction kind from a creation receipt. Mismatches fail before polling or returning a stored decision; pending retry instructions preserve the guard. Exact request identity and existing authority remain required.

- The combined `nofax test --offline` qualification now independently checks installed CLI durable recovery, including metadata-only inspection and the distinct exit codes for pending, ordinary choices, and synthetic Allow/Deny responses. It uses disposable records and grants no authority.

- Local MCP creation receipts include the durable interaction kind, matching CLI `request-start` and local MCP wait results, including when phone delivery is uncertain. Pending receipts still grant no authority.

- `nofax test --offline` qualifies the installed local MCP server and bundled hook adapters in one command, with independent stage reports and no native registration, saved configuration changes, phone delivery, or human authorization.

- `nofax test --mcp` now reports a separate offline `recoveryCheck` for metadata-only history and inspection, pending approval recovery, and terminal-only choice recovery using disposable records. It verifies that the fixture state is unchanged and never grants authority.

- Local MCP `nofax_get_request` accepts `metadataOnly: true` for a known-ID status check matching CLI `request-status`, without exposing decisions or refinement text. Existing callers retain the default terminal-result projection.

- Local CLI and MCP request history accept optional UTC creation-time bounds to recover older durable request IDs without exposing decisions, contacting ntfy, or changing request state.

- `nofax test --hooks` checks the bundled Claude Code, Codex and Gemini CLI hook adapters using synthetic input and mock transport decisions, including fail-closed behavior and Gemini advisory notifications, without native registration, saved configuration or live delivery.

- Local CLI and MCP interactive requests accept optional notification priority (1-5), retaining the default of 4 and existing human-response gates, native hooks, and low-priority confirmation receipts.

- `nofax hook-config --check --explain` reports redacted per-event mismatch reasons for Claude Code, Codex and Gemini hook settings without changing the existing check result or native configuration.

- Local MCP `nofax_wait_for_response` accepts `localOnly: true` for offline recovery of recorded decisions in the normal wait result format, matching CLI `request-wait --local-only`. It never polls, writes state, or sends a confirmation; pending remains non-authorizing.

- `nofax test --mcp` verifies the installed local stdio server's protocol handshake, tool discovery and read-only request listing against disposable state, without sending a notification or claiming native-client qualification or human approval.

- Local MCP wait results include the originating request kind in both pending and resolved responses, so recovering an ordinary choice named `allow` cannot be confused with an approval by structured consumers.

- `nofax test --durable-round-trip` verifies a diagnostic phone choice through the local durable request path and provides its recovery handle before waiting. It never requests approval or grants authority.

- Blocking `nofax approve --allow-refine` can offer an optional third phone action for feedback. Refinement returns exit code 4, never approval; binary approval and native hooks remain unchanged.

- Local blocking and durable CLI choices accept repeatable `--labeled-option VALUE LABEL` arguments, keeping human-facing phone labels separate from exact script decision values without changing approval authority.
- `nofax test --round-trip` verifies a phone response through a dedicated diagnostic choice, without requesting approval or authorizing any action. The existing one-way test is unchanged.
- `nofax test --refinement-round-trip` checks the existing free-text phone shortcut and matching test phrase without exposing the returned text or authorizing an action.

### Fixed

- Local CLI and MCP one-way publication receipts classify authenticated publishing preflight rejection as `not_applied` with a bounded setup error code, without attempting a POST or implying phone delivery or approval.

- The Codex MCP registration preview specifies a 300-second tool timeout, leaving headroom for the default 240-second Nofax human-response wait. The offline check reports missing or different timeouts without changing native settings.

- Reject fixed choices that differ only by emoji presentation selectors, which can appear identical on phones, without changing valid emoji labels or decision values.
- The blocking JavaScript `requestChoice` API now rejects the reserved decision value `timeout` before sending a notification, so silence cannot be mistaken for an explicit human choice. Durable MCP choices still accept that value because their pending and resolved states are separate.
- Local MCP interactive requests now return their original durable pending handle with `deliveryStatus: "uncertain"` when notification publication has an ambiguous outcome. Callers must wait on that handle rather than automatically resend; definitive rejection, secret-topic protection, and explicit human decision authority remain unchanged.
- Local MCP waiters recover a concurrent durable terminal decision after an empty or failed poll without repolling unnecessarily or sending a duplicate confirmation. A transport failure still fails closed when the request remains pending.

## 0.3.0 - 2026-12-06

### Added

- Optional self-deployed Cloudflare Workers remote MCP transport using stateless Streamable HTTP.
- SQLite-backed Durable Object compatibility for reading request state created by earlier remote-development builds.
- Private remote MCP authentication through a bearer header, plus capability-URL compatibility mode for clients that cannot attach a static header.
- Remote MCP tools:
  - `nofax_notify` for one-way ntfy phone notifications;
  - `nofax_get_request`
  - `nofax_list_pending`
- Public deployment, security, and qualification documentation for bounded remote notification + inspection mode.

### Changed

- Gemini CLI integration can now use the current synchronous `BeforeTool` hook for explicit Nofax Allow/Deny decisions while retaining the advisory `Notification` path; timeout or transport failure leaves Gemini's native policy flow in control.
- Remote v0.3 is deliberately limited to **one-way notification plus inspection** rather than a remote human-approval transport.
- The remote MCP handler exposes one notification method plus two read methods.
- `nofax_list_pending` filters expired rows without performing lazy cleanup writes.
- The two remote inspection tools are annotated `readOnlyHint: true`, `destructiveHint: false`, `idempotentHint: true`, and `openWorldHint: false`; `nofax_notify` is explicitly side-effecting and non-idempotent.
- ntfy publish failures now preserve bounded provider diagnostics such as ntfy error codes and `Retry-After` values when available.
- Root CI continues to qualify both the local Node package and the Cloudflare Worker, including a Wrangler deployment dry-run.

### Removed

- Remote approval, choice, refinement, and wait tools.
- Telegram remote transport and webhook.
- Browser phone-callback/Refine routes.

These remote removals do not remove local interactive approval, choice, refinement, or wait tools.

### Security

- Remote side effects are structurally limited to authenticated one-way ntfy publication; approval/callback/state mutation remains unreachable.
- Former `/telegram/webhook` and `/r/*` routes are absent and return 404.
- Remote result projections omit callback hashes/capabilities, original request title/message content, and allowed-decision internals.
- MCP bearer/capability authentication uses equal-length constant-time comparison.
- The capability-path form is normalized to `/mcp` before MCP protocol handling.
- Remote read operations perform no external messaging/provider calls; only explicit `nofax_notify` invokes ntfy.

### Compatibility

- Direct JavaScript callers of `sendResponseConfirmation` must pass `kind: "choice"` for custom choice values; omitted kind now means approval. Invalid receipt combinations fail before publication. This is a pre-1.0 minor-version compatibility change, not a change to the MCP tool protocol.
- Self-hosted remote Workers require an exact `NOFAX_MCP_HOSTNAME` before authenticated MCP routing. Configure it for the intended host before deployment; this package release does not deploy or reconfigure any Worker.

### Fixed and hardened

- Mask split credential-command arguments and preserve visible notification control escapes.
- Reject duplicate CLI flags, invalid notification server values, malformed response topics, and unsupported hook adapters before stdin or configuration reads.
- Preserve distinct choice-caption provenance, reject blank filler-only labels, and provide bounded configuration recovery diagnostics.
- Pin the Gemini CLI extension to this release without installing hooks or overriding permissions.
- Fail closed on foreign or malformed MCP authorities and replace the unused Agents dependency with the official MCP HTTP handler.

## 0.2.51 - 2026-11-24

### Security and reliability

- Includes accumulated credential-redaction, approval-label visibility, request-timestamp, and notification cancellation fixes from the local 0.2.x development line.
- Adds a local desktop extension manifest, privacy notice, and installation/verification guide. The MCPB does not install hooks or alter permission policy.

## 0.2.49 - 2026-10-30

### Security

- Redact Azure Blob Storage SAS sig query signatures from agent approval summaries; synthetic regression covers both message and tool input without expanding human consent.

## 0.2.48 - 2026-10-30

### Security

- Redact legacy AWS S3 V2 and Google Cloud Storage V2 signed-URL `Signature` query tokens from agent approval summaries; synthetic regression verifies protection without changing explicit human consent.

## 0.2.47 - 2026-10-30

### Security

- Redact credential-bearing URL query parameters in agent approval summaries, including dotted API keys and AWS/Google signed URL signature values. Synthetic regression covers the leak; explicit human consent remains mandatory.

## 0.2.46 - 2026-10-29

### Fixed

- Bound ntfy notification bodies to the 4,096-byte UTF-8 inline-message limit while preserving Unicode-safe truncation, the existing character cap, and the explicit truncation marker.
- Reject custom ntfy topics longer than the provider's 64-character maximum during configuration validation.

### Documentation

- Clarified iOS notification dismissal and web-browser HTTP action limitations: neither substitutes for explicit NoFax approval.
- Documented native Pi MCP setup and fail-closed polling behavior without promising automatic idle-session wake-up.

Pending, timeout, disconnect, notification delivery, and absent human response never approve any operation. The remote Worker's limited authority is unchanged.

## 0.2.45 - 2026-10-25

### Fixed

- Initial approval, choice, and refinement notification publication now has a bounded transport deadline when ntfy does not settle.
- Standalone CLI, MCP, and advisory hook notifications now abort stalled ntfy publication after 15 seconds and report ambiguous delivery rather than hanging indefinitely.

Pending requests, transport timeouts, uncertain notification delivery, and disconnects never constitute human approval. No automatic publication retry or remote Worker authority expansion is introduced.

## 0.2.44 - 2026-10-24

### Security

- Updated the local MCP server and Zod runtime dependencies to patched, audited versions. The remote Worker MCP, Agents, and Zod dependency manifests were also updated; their production deployment is a separate operation.

### Fixed

- Response polling now bounds fetch and response-body reads by each CLI/MCP caller's remaining deadline, so a stalled ntfy response stream cannot indefinitely extend a pending wait.
- Best-effort notification confirming an already-persisted human response now has a bounded transport deadline rather than potentially blocking the caller indefinitely.

Pending, timeout, disconnect, transport errors, and notification delivery never mean approval. Durable human-decision ownership, response-topic secrecy, and the intentionally narrower remote Worker authority remain unchanged.

## 0.2.43 - 2026-09-24

### Changed

- CLI value-taking flags now reject a following `--flag` token as a missing value instead of consuming that flag as data and potentially reaching a notification side effect under malformed arguments.
- `nofax_wait_for_response` now performs a final authoritative durable-state check before reporting pending, so a terminal first-wins response already persisted by another waiter/process is returned instead of stale pending.

Pending, timeout, disconnect, setup/config failure, ambiguous transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, durable first-terminal-wins semantics, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.42 - 2026-09-24

### Changed

- Local MCP choice-label normalization now preserves valid UTF-16 at the existing 32-code-unit human-facing boundary before ntfy transport, so an astral Unicode character cannot be split before durable request creation while duplicate-visible-label rejection and full decision values remain unchanged.
- Pending-request recovery now fails closed when a valid durable request file is malformed or otherwise unreadable instead of silently omitting it from `nofax_list_pending`; requests that genuinely disappear during enumeration remain safely skippable.

Pending, timeout, disconnect, setup/config failure, ambiguous transport failure, corrupt durable state, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.41 - 2026-09-24

### Changed

- Durable MCP requests created before ntfy publication are now removed only when ntfy authoritatively rejects that publish with a validation or rate-limit response; network and other delivery-ambiguous failures keep the pending record for safe recovery, and an already-terminal human response is never discarded.
- Human-visible choice labels now preserve valid UTF-16 at the existing 32-code-unit ntfy action-label boundary, so an astral Unicode character is never split into an unpaired surrogate while the full decision value and duplicate-label safeguards remain unchanged.

Pending, timeout, disconnect, setup/config failure, ambiguous transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.40 - 2026-09-24

### Changed

- CLI commands now reject recognized flags that the selected command does not support before loading configuration or performing any notification/approval side effect, preventing ignored routing or timing flags from making a malformed invocation look valid.
- Commands that do not accept positional input now reject unexpected trailing arguments before configuration loading, transport, MCP startup, or hook approval work, while message-bearing commands keep their documented positional behavior.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.39 - 2026-09-24

### Changed

- Choice requests that expose the dedicated refinement shortcut now reject an ordinary option whose normalized decision value is `refine`, preventing two actions from resolving to the same reserved refinement decision before persistence or notification transport.
- The same refinement shortcut now rejects an ordinary option whose human-visible action label is `Refine`, preventing indistinguishable phone actions from mapping to different semantics.
- Bounded approval summaries now append an explicit truncation marker when array items or object fields are omitted, including collision-safe object marking, so compact human context cannot silently appear complete after content was dropped.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Secret redaction, explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.
## 0.2.38 - 2026-09-24

### Changed

- The npm package now includes the local changelog, contribution guide, architecture guide, and remote-MCP guide linked from its README, so installed/offline package documentation no longer points to missing files.
- Redacted strings now show the existing truncation marker when secret replacement expands an originally short value beyond the per-string bound, preventing bounded human/agent context from looking complete after it was shortened.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Secret redaction, Unicode-safe slicing, explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.37 - 2026-09-24

### Changed

- Durable local MCP approval, choice, and refinement requests now retain the exact ntfy server/topic used at publication, so later waits and confirmations remain bound to the original transport even if local configuration changes while a request is pending. Legacy pending records without transport affinity remain compatible.
- Choice requests now reject option sets whose normalized 32-character human-facing labels collide, preventing indistinguishable phone actions from mapping to different terminal decision values before transport or persistence.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.
## 0.2.36 - 2026-09-24

### Changed

- Local approval titles, messages, and refinement responses now preserve valid UTF-16 at truncation boundaries, so astral Unicode characters are never split into unpaired surrogate code units before human review or agent consumption.
- Redacted string values, serialized tool-input summaries, and final agent/hook summaries now use the same surrogate-safe truncation rule, preventing malformed Unicode in bounded approval context while preserving existing size ceilings and truncation markers.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.35 - 2026-09-24

### Changed

- Overlong MCP/direct-library approval titles and messages remain within their existing bounds but now end with an explicit truncation marker, so human reviewers can distinguish clipped request context from complete context.
- Overlong local human refinement responses remain within the existing 2,000-character ceiling but now end with the same explicit truncation marker before the agent consumes or persists them.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.
## 0.2.34 - 2026-09-24

### Changed

- Parsed terminal response decisions now normalize surrounding whitespace before exact allowed-value matching, aligning the exported parser with durable/direct resolution while still rejecting empty or unallowed decisions.
- Choice decision sets now reject duplicate values after normalization before custom transport or durable persistence, preventing ambiguous human choices such as `ship` and ` ship ` from representing the same terminal decision.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.33 - 2026-09-24

### Changed

- Durable allowed decision values and already-resolved terminal decisions now normalize surrounding whitespace before persistence and membership validation, keeping semantically equivalent choices canonical.
- Exported direct-library terminal resolution now applies the same normalization to incoming response decisions before allowed-value matching, so padded-but-valid decisions resolve to their canonical value instead of failing early.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, first-terminal-wins semantics, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.32 - 2026-09-24

### Changed

- Durable request-state validation now rejects whitespace-only allowed decision values instead of persisting semantically empty choices.
- Direct-library MCP choice handlers now reject decision values longer than 80 characters instead of silently truncating and changing the caller's intended choice value.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.31 - 2026-09-23

### Changed

- Durable non-choice `refine` terminal decisions now require non-empty refinement text, preventing semantically incomplete resolved requests while preserving `refine` as an ordinary explicit choice value.
- Direct-library string choice options are now trimmed and validated like object-form choices: empty/whitespace-only and over-80-character values are rejected, and generated phone labels are bounded consistently to 32 characters.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.
## 0.2.30 - 2026-09-23

### Security

- Agent-hook summary redaction now removes passwords from curl `-u`, `--user`, and `--proxy-user` `user:password` command arguments before outbound summaries are produced, while preserving usernames and ordinary username-only forms.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.29 - 2026-09-23

### Security

- Agent-hook summary redaction now applies the existing secret-key classifier to URL fragment parameters as well as query parameters, preventing OAuth-style `#access_token=` and `#id_token=` values from escaping through outbound summaries while preserving benign fragment metadata.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.28 - 2026-09-23

### Security

- Agent-hook summary redaction now treats `authHeaderValue`, prefixed `*AuthHeaderValue`, and their plural `*AuthHeaderValues` object-field forms as credential-bearing secrets, preventing bearer/basic credentials from escaping through common header-value aliases while preserving non-secret metadata such as `authHeaderName`, `authMode`, and `authentication`.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.27 - 2026-09-23

### Security

- Agent-hook summary redaction now removes folded or multiline `Authorization` and `Proxy-Authorization` continuation values as one credential-bearing header, preventing Digest-, AWS-, Bearer-, Basic-, or similar continuation parameters from surviving after only the first line was redacted.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.26 - 2026-09-23

### Security

- Agent-hook summary redaction now fully removes `Authorization` and `Proxy-Authorization` credential values when parameterized headers appear after structural punctuation or use quoted header keys with unquoted Digest-, AWS-, Bearer-, or Basic-style values, preventing secret credential parameters from surviving in outbound agent summaries.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.25 - 2026-09-23

### Security

- Agent-hook summary redaction now fully removes unquoted inline parameterized `Authorization` and `Proxy-Authorization` credential values, including Digest- and AWS-style forms, instead of allowing later credential parameters on the same line to survive a partial redaction.

### Fixed

- Canonical npm `bin.nofax` metadata now matches the normalized path npm publishes, avoiding publish-time metadata self-correction without changing the executable entry point.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.24 - 2026-09-23

### Security

- Agent-hook summary redaction now treats credential-bearing `authHeader` and prefixed `*AuthHeader` object fields as secrets, preventing bearer/basic credentials from escaping through common aliases while preserving non-secret metadata such as `authHeaderName`, `authMode`, and `authentication`.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.23 - 2026-09-23

### Security

- Agent-hook summary redaction now treats structured secret-bearing HTTP header entries case-insensitively across `name`/`key`/`header` label fields and sibling `value`/`values` payload fields, preventing credentials from escaping through case variants such as `{name: "Authorization", Value: secret}` or `{Header: "X-Api-Key", Values: [secret]}` while preserving benign header values.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit Allow/Deny behavior, response-topic secrecy, notification authority, and the narrower remote Worker boundary are unchanged.

## 0.2.22 - 2026-09-23

### Fixed

- Claude Code and Codex `PermissionRequest` hook setup/configuration failures now decline cleanly to the host's native approval flow with exit 0, empty stdout, and diagnostics on stderr instead of surfacing a hook error boundary when Nofax cannot establish a remote decision.
- Gemini CLI `Notification` setup/configuration and ntfy transport failures now remain advisory with valid empty JSON plus diagnostics, while synchronous `BeforeTool` failures continue to return strict `{\"decision\":\"ask\"}` native-confirmation fallback JSON.

Pending, timeout, disconnect, setup/config failure, transport failure, and notification delivery still never mean approval. Explicit remote Allow/Deny decisions, response-topic secrecy, and the narrower remote Worker authority boundary are unchanged.

## 0.2.21 - 2026-09-23

### Fixed

- Gemini CLI hook setup, input-parse, configuration, or unexpected adapter failures now return strict `{"decision":"ask"}` hook JSON with a diagnostic on stderr instead of escaping the CLI boundary with empty stdout, preserving native confirmation when Nofax cannot produce a remote decision.
- Asynchronous failures from other hook adapters are now contained by the normal CLI error boundary instead of escaping as rejected promises.

Pending, timeout, disconnect, setup/config failure, and transport failure still never mean approval. Remote Worker authority, response-topic secrecy, and notification scope are unchanged.

## 0.2.20 - 2026-09-23

### Fixed

- Phone confirmations for an ordinary `nofax_request_choice` option whose value is `refine` now keep choice semantics in the message body (`Nofax recorded: refine`) instead of claiming that free-text refinement was sent back to the agent.

### Security

- Agent-hook summary redaction now recognizes structured HTTP header entries shaped as `{ header, value }`, redacting credential values for `Authorization`, `Cookie`, `X-Api-Key`, and other recognized secret-bearing header names while preserving ordinary header values such as `Accept`.

Pending, timeout, disconnect, and transport failure still never mean approval. Remote Worker authority, response-topic secrecy, and notification scope are unchanged.

## 0.2.19 - 2026-09-23

### Fixed

- Ordinary `nofax_request_choice` results and ntfy confirmations now honor the durable request kind even when a selected option value is named `allow`, `deny`, or `refine`, avoiding approval/denial/refinement wording for ordinary explicit choices.
- The ntfy response parser now accepts `refine` as a normal selected value for `choice` requests without requiring refinement text, while true approval-with-refine and dedicated refinement requests still require a non-empty human refinement.

Pending, timeout, disconnect, and transport failure still never mean approval. Remote Worker authority, response-topic secrecy, and notification scope are unchanged.

## 0.2.18 - 2026-09-23

### Security

- Agent-hook summary redaction now treats standalone `auth` fields as credential-bearing while preserving non-secret auth metadata such as `authMode` and `authentication`.
- Passphrase credential fields, including standalone and suffix-style forms such as `passphrase`, `keyPassphrase`, and `signingPassphrase`, are now redacted before notification text leaves the local process while benign metadata such as `passphraseHint` remains visible.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.17 - 2026-09-23

### Security

- Flat alternating secret key/value arrays now redact valid secret pairs even when the array has an odd trailing element or another key slot is malformed/non-string, preventing one malformed sibling from disabling redaction for otherwise recognizable Authorization, Cookie, API-key, and similar secret-bearing pairs.
- Ordinary non-secret pairs and malformed sibling values remain visible/processed normally so approval context stays useful.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.16 - 2026-09-22

### Security

- Agent-hook summary redaction now recognizes flat alternating secret key/value arrays such as Node-style `rawHeaders`, redacting paired Authorization, Cookie, API-key, and other secret-like values before notification text leaves the local process.
- Ordinary non-secret pairs remain visible so approval context stays useful.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.15 - 2026-09-22

### Security

- Agent-hook summary redaction now covers structured secret-header entries that store one or more values under a plural `values` field, including Authorization, Cookie, and API-key entry objects.
- Ordinary non-secret multi-value header entries remain visible so approval context stays useful.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.14 - 2026-09-22

### Security

- Agent-hook summary redaction now recognizes common structured header-entry objects such as `{ name: 'Authorization', value: '…' }` and `{ key: 'X-Api-Key', value: '…' }`, redacting only the secret-bearing value while preserving benign header context.
- Secret-key normalization now uses deterministic linear-time ASCII scanning instead of the previously flagged polynomial regular-expression path, closing GitHub CodeQL `js/polynomial-redos` alert #1 on uncontrolled tool-input keys.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.13 - 2026-09-22

### Security

- Agent-hook summary redaction now treats exact two-element secret-key entry tuples such as `['Authorization', 'Bearer …']`, `['Cookie', '…']`, and `['X-Api-Key', '…']` as secret-bearing structured fields and redacts their value side before notification text leaves the local process.
- Ordinary non-secret tuples remain visible so human approval context stays useful.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.12 - 2026-09-22

### Security

- Agent-hook summary redaction now removes complete inline quoted parameterized `Authorization` / `Proxy-Authorization` values, including Digest and AWS-style credentials embedded in shell commands, instead of leaving trailing credential parameters visible.
- Line-start assignment forms such as `Authorization = Digest ...` are now fully redacted as well. Existing Bearer/Basic formatting remains intact.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.11 - 2026-09-22

### Security

- Agent-hook summary redaction now covers URI userinfo passwords, including password-only forms such as Redis-style URLs, before notification text leaves the local process.
- Secret detection now runs before the per-string summary bound, so credentials whose closing delimiter falls beyond the truncation boundary cannot leak a visible prefix.
- Complete and unterminated PEM/OpenSSH/PGP private-key blocks are redacted while public certificates and unrelated `BEGIN`/`END` blocks remain visible.
- Complete `Cookie:` and `Set-Cookie:` header values are redacted so credentials in later semicolon-delimited cookie pairs cannot survive after an earlier pair is removed.
- Complete line-start and multiline `Authorization:` / `Proxy-Authorization:` header values are redacted so parameterized Digest/AWS-style nonce, response, credential, and signature material cannot survive partial scheme redaction.

Approval decisions, pending-never-means-approval semantics, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.10 - 2026-09-22

### Security

- Agent-hook summaries now redact high-confidence secret values embedded inside ordinary strings, including Authorization bearer/basic credentials, secret-bearing URL query parameters, environment-style key assignments, quoted JSON-like fields, and CLI secret flags before notification text leaves the local process.
- Benign lookalikes such as `safeTokenizedValue`, `apiKeynote`, and non-secret CLI flags remain visible so approval context stays useful.

This remains best-effort redaction rather than a credential scanner; sensitive notification content should still use a trusted authenticated/self-hosted ntfy server as documented in `SECURITY.md`. Approval semantics, pending-never-means-approval behavior, response-topic secrecy, notification authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.9 - 2026-09-22

### Fixed

- Free-text refinement responses now preserve the full trimmed human response through the documented 2,000-character ceiling instead of passing through the generic 500-character notification-summary bound.
- Gemini CLI `BeforeTool` timeout or transport failure now returns `decision: "ask"`, forcing Gemini's native interactive confirmation instead of allowing host auto-approval policy to interpret a missing Nofax decision as permission.

Explicit Nofax Allow/Deny behavior, pending-never-means-approval semantics, response-topic secrecy, notification transport authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.8 - 2026-09-22

### Security

- Agent-hook summaries now redact camelCase, PascalCase, acronym-style, snake_case, and kebab-case variants of the existing secret-key vocabulary consistently, preventing values under keys such as `accessToken`, `clientSecret`, and `dbPassword` from being serialized into outbound Nofax notification text.

Approval semantics, response-topic secrecy, notification transport authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.7 - 2026-09-22

### Fixed

- Concurrent local MCP waiters that observe the same accepted terminal response now emit only one best-effort phone confirmation while every waiter still converges on the same durable first-terminal winner.
- Bounded pending-request recovery now returns the newest unresolved requests first by durable creation time, so a recent request is not omitted merely because random requestId ordering filled the limit first.

Fail-closed pending/timeout/transport-failure semantics, response-topic secrecy, tool authority, agent hooks, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.6 - 2026-09-22

### Fixed

- Concurrent local MCP waiters now send a phone confirmation only for the authoritative first terminal response; a contradictory response that loses the durable terminal claim can no longer produce a misleading confirmation.
- `nofax_wait_for_response` now advertises `readOnlyHint: false`, accurately reflecting that a terminal wait can persist resolved state and send a best-effort external confirmation while retaining non-destructive, idempotent, open-world hints.

First-terminal-response-wins behavior, pending/timeout/transport-failure-never-approval semantics, response-topic secrecy, tool authority, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.5 - 2026-09-22

### Fixed

- Durable local MCP requests now replay the full cached one-time ntfy response topic instead of only the last ten minutes, so a terminal human response can still be recovered after a longer client or conversation interruption while the provider retains it.
- Local MCP approval, choice, and refinement requests now persist their generated request handle and response capability before publishing the phone notification, preventing a delivered response action from being orphaned if local persistence fails afterward.

Exact request/decision validation, response-topic secrecy, first-terminal-response-wins behavior, fail-closed approval semantics, and the deliberately narrower remote Worker surface are unchanged.

## 0.2.4 - 2026-09-22

### Added

- Semantic JSON Schema descriptions for every local MCP input parameter, including nested choice fields, so clients and agents can understand parameter intent directly from `tools/list`.
- Object-root MCP `outputSchema` contracts for all seven local tools, covering notification results, durable pending handles, terminal wait results, safe request projections, and bounded pending lists.
- Regression coverage that validates representative structured results through the MCP SDK's production output validator and rejects malformed output contracts.

### Changed

- `nofax_notify` now states explicitly that successful notification transport never counts as human approval.
- Package README release status now uses the stable `0.2.x` line instead of an obsolete exact patch reference.

Local approval, choice, refinement, waiting, persistence, and fail-closed semantics are unchanged.

## 0.2.3 - 2026-09-21

### Fixed

- Terminal sidecar claims are now the authoritative resolved record and are read before the original pending projection, eliminating the remaining Windows read/replace race between concurrent waiters.
- Resolving a request no longer rewrites the original projection after claiming terminal state, while historical main-only resolved records remain readable.

## 0.2.2 - 2026-09-21

### Added

- Side-effect-free `nofax --version` and `nofax -v` reporting from installed package metadata.

### Fixed

- Concurrent contradictory responses to the same durable local request now converge on one exclusive terminal claim, preserving the first-terminal-response-wins invariant across competing waiters.
- A terminal claim remains authoritative if a process stops before the ordinary request projection is refreshed, so recovery does not regress a resolved request back to pending.

## 0.2.1 - 2026-09-21

### Changed

- Public package onboarding now uses `npm install -g nofax` instead of the obsolete pre-registry GitHub install path.
- Release and MCP metadata now report local package version `0.2.1` consistently.

Local runtime behavior and the fail-closed human-approval boundary are unchanged from `0.2.0`.

## 0.2.0 - 2026-09-09

### Added

- Provider-neutral stdio MCP server using the stable MCP TypeScript server SDK v2.
- Durable local human-response requests that survive MCP/client disconnects.
- Bounded `nofax_wait_for_response` long-poll with an explicit repeat-until-terminal model contract.
- MCP recovery tools for reading one request and listing unresolved requests without exposing secret response topics.
- Free-text refinement through the `Nofax Refine` iOS Shortcut and one-time ntfy callback topics.
- Best-effort phone confirmation after accepted approvals, denials, choices, and refinements.
- Generic `nofax refine` CLI command.
- Codexify stdio MCP configuration and live-test documentation.

### Changed

- Package now depends on the official `@modelcontextprotocol/server` v2 runtime and Zod v4.
- The interaction protocol can return structured refinement text while preserving the v0.1 decision parser for hook compatibility.

### Security

- Pending MCP requests never imply approval.
- One-time response topics remain local and are omitted from MCP tool results.
- Durable request files use user-only permissions where supported.

## 0.1.0 - 2026-09-09

### Added

- Provider-neutral ntfy notification and approval transport.
- Generic `notify` and `approve` CLI commands.
- Bidirectional Claude Code `PermissionRequest` adapter.
- Bidirectional Codex `PermissionRequest` adapter.
- Notification-only Gemini CLI adapter.
- Bounded secret-key redaction and high-entropy one-time response topics.
- Public security, architecture, contribution, and CI documentation.
