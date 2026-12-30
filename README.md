# Nofax

[![CI](https://github.com/AKzar1el/nofax/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/AKzar1el/nofax/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js >=20](https://img.shields.io/badge/node-%3E%3D20-339933?logo=node.js&logoColor=white)](package.json)
[![MCP](https://img.shields.io/badge/MCP-compatible-6f42c1)](https://modelcontextprotocol.io/)
[![npm version](https://img.shields.io/npm/v/nofax.svg)](https://www.npmjs.com/package/nofax)

**Human-in-the-loop approvals and notifications for AI coding agents, without running a Nofax SaaS.**

Nofax is a small open-source bridge between an agent and a human. Local mode can pause an AI workflow, notify your phone, and return an explicit decision. An optional self-deployed Cloudflare Worker exposes a deliberately narrower remote MCP surface for one-way notifications and safe request inspection.

No Nofax account. No paid model API. No inbound port on your machine. MIT licensed.

> **Distribution:** Nofax's local npm package, desktop extension, and optional self-hosted Cloudflare Worker are separate distribution paths. See [GitHub Releases](https://github.com/AKzar1el/nofax/releases) for published local versions. The remote Worker must be configured and deployed separately; a local release does not deploy it.

**Start here:** [Install and test locally](#quick-start) · [MCP configuration](#mcp) · [Agent integrations](#agent-integrations) · [Optional Worker](#optional-remote-cloudflare-worker) · [Security model](#security-model).

The npm version badge identifies the published local CLI package. The source branch can contain newer changes; use [release notes](CHANGELOG.md) for the corresponding version.

## Why Nofax

Agent workflows increasingly need a clean answer to one question: **when automation reaches a human decision boundary, how does it ask without pretending that silence means approval?**

Nofax keeps that boundary explicit:

- pending is never approval;
- timeout and transport failure fail closed;
- the first accepted terminal response wins;
- agent-specific hook schemas stay isolated in adapters;
- remote access is intentionally narrower than local access;
- Nofax does not grant authority the calling agent did not already have.

## Two operating modes

| Capability | Local Nofax | Remote Worker |
| --- | --- | --- |
| Transport | stdio / CLI hooks | MCP Streamable HTTP |
| One-way notification | Yes | Yes |
| Allow / Deny | Yes | No |
| Explicit choices | Yes | No |
| Free-text refinement | Yes | No |
| Wait for human response | Yes | No |
| Read request metadata | Yes | Yes |
| Durable state | Local files | Existing SQLite Durable Object rows |
| Hosted by Nofax | No | No — self-deployed Worker |
| Remote authentication | Local process boundary | Private bearer key |

The remote Worker is **not** a hosted remote-approval service. It can send an informational notification and inspect existing request state, but it has no approval callback, choice, refinement, wait, webhook, or arbitrary remote-write endpoint.

## Quick start

### 1. Install

```bash
npm install -g nofax
```

Requires Node.js 20 or newer.

### 2. Initialize

```bash
nofax init
```

Nofax creates `~/.nofax/config.json` and generates a high-entropy notification topic. With the default transport, subscribe to the displayed topic in the ntfy mobile app.

To check local setup without contacting ntfy or exposing the private topic,
run `nofax doctor`. It reports whether the saved configuration is valid,
missing, invalid, or requires legacy topic rotation. Exit code `0` means
**local configuration only** is valid; `1` means it needs attention. Its JSON
output never includes the topic or private server URL. A successful local
check does **not** prove the phone receives notifications or that anyone has
approved a request; use the next step to test delivery explicitly.
If the saved server is invalid or the configuration cannot be read, the
diagnostic reminds you to choose your intended server explicitly if replacing
the configuration with `nofax init --force --server URL`. Replace `URL` with
your trusted endpoint; `--force` rotates the subscription topic. The doctor
command itself never changes your configuration.

### 3. Test

To qualify the installed local MCP server, CLI recovery and all bundled hook
adapters in one offline setup check, run:

```bash
nofax test --offline
```

The JSON contains separate `mcp`, `hooks` and `cli` reports, even if one check fails.
The CLI stage exercises the installed `request-history`, `request-status` and
`request-wait --local-only` commands on disposable records. It verifies metadata
redaction and exit codes for pending, choice named `allow`, and explicit
synthetic approval and denial. Exit code `0` requires all three stages to be
verified; otherwise it returns `1`. These synthetic decisions authorize nothing.
This works before initialization, does not read or change your saved configuration
or requests, and does not send notifications or register native clients.
`nativeClient`, `notificationDelivery` and `humanApproval` remain `not_tested`,
and `authorization` is always `none`. Use the individual checks below to
diagnose a particular component, and the explicit phone tests for delivery.

For an offline check of the installed local MCP server, run:

```bash
nofax test --mcp
```

This launches the bundled stdio entrypoint, negotiates the MCP protocol, checks
the advertised local tools, and calls the read-only pending-list tool against
fresh synthetic request records. The `recoveryCheck` stage also verifies local
history, metadata-only inspection, an unresolved approval that must keep waiting,
and a recorded terminal choice that must not be interpreted as approval. It works
before `nofax init` and does not read or alter your real request records, contact
ntfy, or register a native client. The disposable records must remain unchanged.
The JSON reports each stage separately; exit code `0` requires all checks to pass.
Exit code `1` means the offline check did not succeed. Native client registration,
notification delivery and human approval are explicitly `not_tested`, and
`authorization` is always `none`. Use the client-specific registration checks
below to inspect your native settings and the phone tests separately for delivery.

For a separate offline check of the bundled Claude Code, Codex and Gemini CLI
hook adapters, run `nofax test --hooks`. It exercises the CLI hook dispatcher
with synthetic input and mocked transport decisions: Allow, Deny, timeout,
malformed response/input, transport failure, and Gemini's advisory notification
path. It needs no initialization, reads no saved configuration, sends no phone
notification, and does not register or launch a native client. The JSON reports
each adapter and case separately; exit code `0` requires all cases to pass.
Exit code `1` means a case failed. Native client, notification delivery and
human approval remain `not_tested`, and `authorization` is always `none`.
Use the native settings checks and explicit phone diagnostics separately.

For scripts that only use durable CLI requests, run `nofax test --cli-recovery`
to qualify the recovery commands independently of MCP stdio and hook adapters.
It uses the same disposable fixtures as the CLI stage of `test --offline`,
checking metadata-only history/status, pending waits, a choice named `allow`,
and the distinct exit codes for synthetic approval and denial. Exit 0 means
the CLI recovery check passed; exit 1 means it failed. Native client,
notification delivery and human approval remain `not_tested`, and authorization
is always `none`. It never reads real configuration or requests, sends a
notification, or registers a client. Do not combine this mode with other test modes.

```bash
nofax test
```

The default test sends a one-way notification. To also check that the phone can
send a response back to Nofax, explicitly run:

```bash
nofax test --round-trip
```

Tap **Confirm test** on the phone within your configured timeout. The command
uses the local interactive choice transport, not an approval request. It returns
`{"roundTrip":"verified","authorization":"none"}` with exit code `0` only after
receiving the matching test response. A timeout returns `roundTrip: "timeout"`
and exit code `3`; transport or invalid-response errors return `1`. A successful
test verifies this diagnostic response only, not approval of any real action or
installation of agent hooks. It may also send a response confirmation to the
phone. If the test times out, check your ntfy app's HTTP action support and
connection before explicitly trying again. Do not retry automatically.

To also verify the durable local request path used by MCP clients and
`request-start`, run:

```bash
nofax test --durable-round-trip
```

Tap **Confirm test** on the phone. This creates a durable diagnostic choice,
not an approval request, and prints its request ID and recovery command to
stderr before waiting. It waits once for up to your configured timeout (at
most 240 seconds). A matching response returns `durableRoundTrip: "verified"`,
the request ID and `authorization: "none"` as JSON with exit code `0`.
If the wait ends without a response, the same JSON fields report
`durableRoundTrip: "pending"` and exit code `3`. Errors return `1`.

If delivery is uncertain, the wait fails, or the terminal closes, recover the
same diagnostic with `nofax request-wait REQUEST_ID` rather than resending it.
The recovered choice has decision `confirm-test` and exit code `4` (not an
approval). Use `nofax request-history --kind choice` to locate recent request
IDs if needed. A successful diagnostic verifies only this phone response and
the local durable request path; it grants no authority and does not verify
agent hook installation. This mode is separate from the other test modes.

If you use the free-text iOS Shortcut, test its separate callback path with:

```bash
nofax test --refinement-round-trip
```

Tap **Refine** on the phone and enter `nofax-test` in the configured
`Nofax Refine` shortcut (or your custom shortcut). A matching response after
the normal refinement text normalization returns
`{"refinementRoundTrip":"verified","authorization":"none"}` with exit code
0. A different phrase returns `refinementRoundTrip: "mismatch"` and exit
code 1; a timeout returns `refinementRoundTrip: "timeout"` and exit code 3.
Transport and invalid-response errors also return 1. The diagnostic does not
print the returned text or callback URL, create a durable approval request,
or grant authority. Do not enter secrets. It uses the existing local
refinement transport, including its best-effort confirmation notification.
If it fails, check the shortcut name, callback setup, and phone connectivity
before explicitly trying again. This mode is separate from `--round-trip`.

To inspect local outstanding approval requests without sending a notification or
granting a decision, run `nofax pending` (or `nofax pending --limit 10`). It
prints only request IDs, kinds, statuses, and creation times as JSON; it does
not print request prompts or the ntfy subscription topic. This is a read-only
local diagnostic, not an approval interface.

If a request ID is known but no longer appears in the pending list, inspect
its durable local status with `nofax request-status REQUEST_ID`. This prints
JSON containing the request ID, kind, status and creation time, plus the
resolution time when resolved. It reads only local request records and never
contacts ntfy, sends a notification, exposes the decision or refinement text,
or modifies request state. Exit code `0` means the record was read successfully;
missing or invalid records return `1`. A resolved request may have been denied:
neither this command's exit code nor its status grants approval. MCP callers
must use the existing explicit decision workflow.

If you lost the ID, run `nofax request-history` (or
`nofax request-history --limit 10`). It returns the newest local durable
requests by creation time, including pending and resolved records, with the
same metadata-only fields as `request-status`. The default limit is 20 and the
accepted range is 1–100. It never contacts ntfy or changes request state.
To find an older matching request without retrieving unrelated entries, use
`nofax request-history --kind approval --status resolved --limit 5`.
All filters are optional; kinds are `approval`, `choice` and `refinement`,
and states are `pending` and `resolved`. To recover a request from a known
time window, use `--since 2026-09-09T18:00:00Z --before 2026-09-09T20:00:00Z`.
By default these bounds use creation time, and accept UTC timestamps
with seconds and optional three-digit milliseconds. The lower bound is
inclusive, the upper bound exclusive, and the limit applies after filtering.
If you remember when a response was recorded rather than when the request
was created, use `nofax request-history --time-field resolved --since 2026-09-09T18:00:00Z`.
This selects only resolved requests, ordered by resolution time (newest first),
even without time bounds. It cannot be combined with `--status pending`.
The result is still metadata only; match the recovered ID to the original action.
Resolved does not mean approved, and an empty history is not proof that no
notification was sent: blocking `approve`, `choice` and `refine` commands do
not create durable request records.

For scripts and terminal sessions that need to survive interruption, start a
durable request instead of a blocking command:

```bash
nofax request-start approval --title "Deploy?" "Release 1.4.0 is ready"
nofax request-start approval --allow-refine --title "Review?" "Review the proposed changes"
nofax request-start choice --option "Retry" --option "Skip" "Build failed"
nofax request-start choice --labeled-option retry_build "Retry build" --labeled-option skip_build "Skip build" "Build failed"
nofax request-start refinement "Review this draft"
```

Durable approvals offer Allow and Deny by default. Opt in to a third Refine
action with `--allow-refine` if the phone has the configured Nofax Refine iOS
Shortcut. A refinement returned by `request-wait` exits with code 4, not 0:
apply the feedback and request a new explicit approval if still required.
The blocking `approve` command also accepts this explicit opt-in (see below).

For multiline messages or script-generated context, pipe UTF-8 text instead of
passing the message as a command-line argument:

```bash
cat review-summary.txt | nofax request-start approval --title "Review build" --stdin
```

In PowerShell, set the native-command pipe encoding explicitly:

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Get-Content -Raw -Encoding utf8 review-summary.txt | nofax request-start approval --title "Review build" --stdin
```

`--stdin` is also supported by `notify`, `approve`, `choice` and `refine`.
It reads until EOF, rejects empty, malformed UTF-8 or larger-than-1-MiB input,
and cannot be combined with a positional message. Existing notification
length limits and visible-text safeguards still apply. Piping keeps the
message out of Nofax's process arguments, but does not hide it from the
notification provider or recipients. Never send secrets.

All three `request-start` modes and the blocking `approve`, `choice` and
`refine` commands accept `--priority 1-5` to control phone notification urgency.
For example, `nofax request-start approval --priority 5 "Urgent review"`.
Omitting the flag preserves priority 4. Priority affects notification delivery
presentation only, not the approval gate, wait duration, or confirmation priority.
Native hooks keep their existing default.

Each `request-start` command records the request before publishing its phone notification and
returns JSON with `status: "pending"`, `requestId`, `kind` and `mustWait: true`.
Exit code `3` means a pending request, never approval; `1` means an error.
Save the returned ID and kind together. The receipt includes a ready-to-use
`request-wait` command with `--expect-kind` for that kind. If delivery is uncertain,
the pending JSON also includes `deliveryStatus: "uncertain"`: do not
automatically resend or create another request. Use the same ID, or recover it
with `request-history` if the terminal was interrupted before printing it.
Match each ID to the original action; do not infer consent from notification
delivery. These are local-only commands using the same durable state and
decision handling as local MCP. Existing blocking commands are unchanged.

If a terminal, agent or MCP client was interrupted, recover the original durable
request ID using the history and resume its existing wait from a terminal:

```bash
nofax request-wait REQUEST_ID --wait-seconds 30
```

Replace `REQUEST_ID` with the exact ID of the original request. The wait is
bounded to 1-240 seconds (default 240), does not create or resend an approval
request, and uses the existing local durable response transport. It may send
a best-effort confirmation when it first records a human response. A pending
result (exit code 3) means repeat the wait for the same ID; it never grants
permission. Exit codes: 0 = explicit approval allow, 2 = explicit approval
deny, 4 = resolved choice or refinement (not approval), 1 = error. JSON
includes the request ID, interaction kind, status and explicit terminal
decision, including human refinement text when applicable. Treat that
output as private. Even a choice named `allow` is not approval. Match the ID
to the original action and respect existing authority; a previous approval
does not authorize a different action. For metadata only, continue using
`request-status` or `request-history`. The remote Worker is unchanged.

When recovering a wait from a creation receipt, scripts can require its
original interaction kind using `--expect-kind approval` (or `choice` or
`refinement`), for example `nofax request-wait REQUEST_ID --expect-kind approval`.
This works with either wait mode. A mismatch exits 1 before contacting ntfy
or returning a decision; pending retry instructions preserve the kind guard.
It is an additional check, not a substitute for matching the exact ID to
the original action.

For scripts that need to inspect a previously recorded decision without
waiting for or contacting the phone, use:

```bash
nofax request-wait REQUEST_ID --local-only
```

This reads the existing local durable record once, without contacting ntfy,
creating or changing requests, or sending confirmations. Resolved requests
return the same private decision JSON and exit codes as `request-wait`.
An unresolved local record returns pending (exit code 3), which is not an
approval and does not prove that the phone has not responded. Use the normal
`request-wait` command to collect a response that has not been recorded yet.
`--local-only` cannot be combined with `--wait-seconds`.

### 4. Use it

```bash
nofax notify --title "Build finished" "All tests passed"
nofax notify --priority 2 --title "Build finished" "All tests passed"
nofax notify --priority 5 --title "Build failed" "Manual attention needed"
nofax notify --json --title "Build finished" "All tests passed"
nofax approve --title "Deploy?" "Release 1.4.0 is ready"
nofax approve --timeout 90 --title "Deploy?" "Release 1.4.0 is ready"
nofax approve --allow-refine --title "Review?" "Review the proposed changes"
nofax choice --title "Build failed" --option "Retry" --option "Skip" "What should happen next?"
nofax refine --title "Refine draft" "Tell me what to change"
```

For local one-way notifications, `--priority` accepts a single digit from
1 (minimum) to 5 (maximum). Omitting it preserves Nofax's existing high
priority (4); use 2 for routine updates and reserve 5 for urgent attention.
Actual alert behavior depends on your ntfy client and device settings.
See [ntfy message priorities](https://docs.ntfy.sh/publish/#message-priority).
Interactive CLI requests also accept priority as described above; native hooks
retain their default. Notification delivery never authorizes an action.

For scripts, `nofax notify --json` and `nofax test --json` use the same one-way
publication path but return a structured receipt instead of the usual text.
An accepted publication exits 0 and returns `publication: "accepted"`, meaning
the ntfy endpoint acknowledged the POST, not that a phone received or displayed
it. Both `notificationDelivery` and `humanApproval` remain `not_tested`, and
`authorization` is always `none`. A provider rejection known not to have applied
returns `publication: "not_applied"`; ambiguous transport outcomes return
`publication: "uncertain"`, and unclassified failures return `"unverified"`.
Authenticated publication preflight failures (invalid token or missing HTTPS)
also return `not_applied` with a bounded `NOFAX_NTFY_AUTH_*` error code:
no POST was attempted. Use `nofax doctor --publish-auth` to diagnose the
local setup; this does not verify server authentication. These publication
failures exit 1 with a bounded error code and no provider
message, notification contents or capabilities. Do not automatically resend an
uncertain or unverified publication; check the provider/device first and honor
any rate limit or cooldown. Argument and configuration errors before publication
retain the usual stderr diagnostic and exit 1. `test --json` sends a notification;
it is not an offline check and cannot be combined with other test modes.

For the blocking `approve`, `choice` and `refine` commands, use
`--timeout SECONDS` (an integer from 5 to 3600) to override the saved
response timeout for a single invocation. Without the flag, the saved timeout
still applies. This changes only the response wait after notification publishing;
publishing and any best-effort confirmation have their own bounded deadlines.
The override does not modify configuration or rotate the phone topic, and a
timeout remains a non-approval (exit code 3). Durable requests instead use
`request-wait --wait-seconds` to limit an individual wait without abandoning
the request. Native hooks and the remote Worker are unchanged.

An approval resolves to stable terminal JSON:

```json
{"decision":"allow"}
```

or:

```json
{"decision":"deny"}
```

If the request is still pending, times out, disconnects, or hits a transport error, Nofax never converts that condition into approval.

For scripts using `nofax approve`, exit status `0` means explicit **allow**, `2` means explicit **deny**, `3` means **timeout**, and `1` means an error or unrecognized decision. The terminal JSON `decision` remains unchanged. Never treat a denied request as successful based solely on receipt of a response.

With `--allow-refine`, the blocking approval also offers Refine using the
configured Nofax Refine iOS Shortcut. Valid feedback returns
`{"decision":"refine","text":"Use a smaller rollout"}` with exit code **4**,
never 0. Treat the text as private feedback, revise the proposal, and request
a new explicit approval if still required. Without this flag the phone offers
only Allow and Deny, as before. Native agent hooks remain binary.

Use `nofax choice` for one to three explicit phone actions without needing an MCP
client. Repeat `--option` for each distinct choice (up to 80 characters per
value; keep labels short enough for phone display). The value `timeout` is
reserved. Exit code `0` returns JSON such as
`{"status":"selected","choice":"Retry"}`, code `3` returns
`{"status":"timeout"}`, and code `1` indicates an error. A choice is not
an approval, even if its value is named `allow` or `deny`; branch on the
exact returned choice and obtain a separate explicit approval when required.
This is a blocking local command, not a durable MCP request or a remote
Worker capability.

For both `nofax choice` and `nofax request-start choice`, use
`--labeled-option VALUE LABEL` when a script needs a stable decision value
that differs from the human-facing phone button:

```bash
nofax choice --labeled-option retry_build "Retry build" --labeled-option skip_build "Skip build" "What should happen next?"
```

The phone shows "Retry build" and "Skip build"; the returned choice is
`retry_build` or `skip_build`. You may mix labeled options with `--option`
up to three distinct choices in total. Keep labels short (32 characters
for phone display); duplicate rendered labels and duplicate decision
values are rejected before publication. A labeled choice is still not
an approval. Durable choices retain their existing pending and resolved
exit codes, including exit code 4 for a resolved choice.

**ntfy client compatibility:** On iOS, the ntfy app may leave an HTTP action notification visible after you tap Allow or Deny, even when the action requests `clear: true` ([upstream ntfy issue #1728](https://github.com/binwiederhier/ntfy/issues/1728)). A still-visible notification does not prove whether Nofax recorded a decision: rely on Nofax's terminal `allow`/`deny` response or pending/timeout state, not on whether the notification disappears. If you use the ntfy web app instead of the mobile app, HTTP action buttons in notifications are supported in Chrome, Edge, and Opera but not Firefox or Safari; cross-origin callbacks also need the target server to allow CORS ([ntfy web-app support](https://docs.ntfy.sh/subscribe/web/)).

### Windows PowerShell with restricted script execution

If PowerShell reports that `npm.ps1` or `npx.ps1` cannot be loaded because
scripts are disabled, invoke npm's Windows `.cmd` launchers explicitly.
The usual global install creates a `nofax.cmd` launcher too:

```powershell
npm.cmd install --global nofax
nofax.cmd init
nofax.cmd test
```

For a one-off local MCP launch without a global Nofax installation, use
`npx.cmd -y nofax mcp` (the final `mcp` argument is required). An MCP client
that launches `npx` through PowerShell can set its command to `npx.cmd` with
arguments `["-y", "nofax", "mcp"]`. These are executable launchers, not a
request to disable or bypass your organization's PowerShell execution policy.
If executable launches themselves are restricted, follow your administrator's
policy instead. See Microsoft's [PowerShell execution policy reference](https://learn.microsoft.com/powershell/module/microsoft.powershell.core/about/about_execution_policies).

## MCP

For Claude Desktop, see the [desktop extension setup and verification guide](docs/desktop-extension.md) and the [local privacy notice](PRIVACY.md).

Start the local stdio MCP server:

```bash
nofax mcp
```

### Connect an MCP client

Claude Code can launch the published local MCP server directly:

```bash
claude mcp add nofax -- npx -y nofax mcp
```

Codex CLI can register the same stdio server:

```bash
codex mcp add nofax -- npx -y nofax mcp
```

After registration, review the `[mcp_servers.nofax]` section in your Codex
configuration and set `tool_timeout_sec = 300` as shown in the preview below.
Codex defaults to 60 seconds, shorter than Nofax's default 240-second wait.

Gemini CLI can install the local MCP extension from this public repository:

```bash
gemini extensions install https://github.com/AKzar1el/nofax
```

The extension manifest pins the published Nofax package version. Review the extension at install time and keep Gemini's native permission and workspace-trust controls enabled. Complete the Quick start configuration for your own ntfy transport before requesting notifications or approvals. The extension does not install hooks or change approval policy; the existing hook setup below remains separate and opt-in. Use either the extension or manual registration, not both.

Alternatively, Gemini CLI can register the MCP server in user settings:

```bash
gemini mcp add --scope user --transport stdio nofax npx -- -y nofax mcp
```

Gemini CLI may mark configured servers **Disabled** when the current workspace is untrusted. Review and trust only workspaces you control through Gemini's normal trust flow; do not use `--trust` to bypass MCP tool-call confirmations. Registering an MCP server does not automatically install the separate permission hooks documented below.

VS Code can register Nofax in its user-profile MCP configuration. Open the Command Palette, choose `MCP: Open User Configuration`, and add this entry to `mcp.json`:

```json
{
  "servers": {
    "nofax": {
      "type": "stdio",
      "command": "npx",
      "args": ["-y", "nofax", "mcp"]
    }
  }
}
```

Merge the `nofax` entry with any existing servers rather than replacing them. Review VS Code's normal server-trust prompt before starting it; MCP registration does not install separate permission hooks.

To preview the JSON entry for a manual VS Code, Gemini CLI, Claude Code, Claude Desktop, or Pi registration, run:

```bash
nofax mcp-config vscode
nofax mcp-config gemini
nofax mcp-config claude-code
nofax mcp-config claude-desktop
nofax mcp-config pi
```

For Codex, preview the TOML fragment instead:

```bash
nofax mcp-config codex
```

Merge only the `[mcp_servers.nofax]` section into your Codex configuration
(`~/.codex/config.toml` by default), or use the `codex mcp add` command
above instead. Do not register Nofax twice. To check the effective
registration that Codex reports, pipe its native JSON output into Nofax:

```bash
codex mcp get nofax --json | nofax mcp-config codex --check
```

On Windows, append `--npx-cmd` to both the preview and the check if the
registration uses that command shim. The check expects an enabled stdio
server with the previewed command and arguments and no custom environment,
working directory, tool restrictions or startup timeout override, and the
previewed 300-second `tool_timeout_sec`. The explicit tool timeout leaves
headroom for a bounded Nofax wait and response confirmation. See the
[Codex configuration reference](https://developers.openai.com/codex/config-reference).
An omitted or different tool timeout is reported as `timeout_mismatch` with
`--explain`; custom settings, including a larger timeout,
may be valid but will be reported as different. Missing registrations
produce no usable JSON from Codex and must be configured first. The check
does not print the input, edit configuration, launch a server, verify a
live connection, or grant approval.

The Pi preview includes a 300-second MCP request timeout to cover Nofax's
bounded waits. For Windows clients that require the command shim, append
`--npx-cmd` to the preview and the corresponding check. These commands do not
install an extension, launch MCP, read Nofax credentials, or change settings.
For Gemini, use this manual registration only if you are not using the extension.

For Claude Code, the preview is for a project-scoped `.mcp.json` at your
project root. Merge only the `nofax` entry, preserve other registrations, and
review the exact server in Claude Code's native trust and approval flow.
It is an alternative to the `claude mcp add` command above, not an instruction
to duplicate an existing registration. Keep notification credentials and
private configuration out of the shared project file.

After merging the generated entry, check your saved strict JSON settings
without printing their other entries:

```bash
cat mcp.json | nofax mcp-config vscode --check
```

In PowerShell:

```powershell
Get-Content -Raw -Encoding utf8 mcp.json | nofax mcp-config vscode --check
```

For Claude Desktop manual registration, generate and check the entry as
described in the [desktop setup guide](docs/desktop-extension.md#manual-stdio-registration-alternative).
Use the corresponding client name and settings file for Gemini or Pi. For
Claude Code, use `cat .mcp.json | nofax mcp-config claude-code --check`
(or `Get-Content -Raw -Encoding utf8 .mcp.json | nofax mcp-config claude-code --check`
in PowerShell). This checks the project file only, not the effective server
registration from other Claude Code scopes or its trust state. The check
returns exit code 0 for an exact match and 1 for missing, different, or invalid
settings. It compares only the `nofax` entry to the generated preview; valid
custom registrations may differ. Inputs with comments or duplicate keys must be
converted to unambiguous JSON first. A match does not establish that the client
has loaded the registration, the executable is available, or any human action
has been authorized. Keep native trust and permission controls enabled, and
verify the connection in the client before using the tools.

If the check reports `different` or `missing`, add `--explain` to identify the
reason without printing any saved command, argument, environment value, or
unrelated setting. For example:

```bash
cat mcp.json | nofax mcp-config vscode --check --explain
codex mcp get nofax --json | nofax mcp-config codex --check --explain
```

The optional `reasons` array uses fixed categories such as
`registration_missing`, `command_mismatch`, `arguments_mismatch`,
`transport_mismatch`, `timeout_mismatch`, and `custom_settings`. Codex can also
report `registration_name_mismatch`, `registration_disabled`,
`tool_restrictions`, `custom_environment`, and `custom_working_directory`.
An empty array means the preview matches. Review any custom settings yourself;
the diagnostic does not tell you to remove intentional tool restrictions or
enable a disabled server. Exit codes and `authorization: "none"` are unchanged,
and malformed input is still rejected without revealing its contents.

For other stdio MCP clients, set the command to `npx` with arguments `["-y", "nofax", "mcp"]`. The final `mcp` argument is required: running `npx -y nofax` without it prints the CLI usage and exits instead of starting a server. On Windows, use `npx.cmd` when a PowerShell script-execution policy prevents the `.ps1` shim from running. Complete the Quick start configuration before using notification or approval tools.

If you already installed and qualified Nofax locally, all six preview and
check targets also support `--installed` (command `nofax`, arguments `["mcp"]`)
or `--nofax-cmd` (the Windows `nofax.cmd` shim). This avoids an `npx` package
resolution step when the MCP client starts. For example:

```bash
nofax mcp-config vscode --installed
cat mcp.json | nofax mcp-config vscode --installed --check --explain
```

Use the same launcher flag for preview and check; these flags are mutually
exclusive with each other and with `--npx-cmd`. Replace the existing entry
rather than registering a second server. The client must be able to resolve
the installed executable on its own PATH. A matching preview does not verify
the executable, its version, client trust, native handshake, phone delivery,
or human approval. Run `nofax test --offline` against your installed version
and follow the client's normal trust and connection checks separately.

Local MCP exposes:

- `nofax_notify`
- `nofax_request_approval`
- `nofax_request_choice`
- `nofax_request_refinement`
- `nofax_wait_for_response`
- `nofax_get_request`
- `nofax_list_pending`
- `nofax_list_request_history` (local only)

Local `nofax_notify` and all three `nofax_request_*` tools accept an optional
integer `priority` (1-5), for example `{"message":"Build finished","priority":2}`
for a routine notification or `{"message":"Urgent review","priority":5}` for
an approval request. The default is 4. Urgency never changes decision authority.
The remote Worker notification interface is unchanged.

Local `nofax_notify` returns the same publication receipt fields as
`nofax notify --json`, retaining `status: "sent"` for endpoint acceptance.
It never verifies phone delivery or grants authorization. Publication failures
return `status: "failed"` as an MCP tool error, with a bounded `errorCode` and
`publication` of `not_applied`, `uncertain`, or `unverified`. Do not automatically
resend uncertain or unverified publications; check the provider/device first.
The receipt contains no notification contents, private topics, or capabilities.
Local authenticated publication preflight errors also report `not_applied`
with a bounded authentication setup error code, without attempting a POST.

Interactive requests return a durable request ID. `nofax_wait_for_response` performs a bounded wait; callers must repeat the wait while the request remains pending rather than infer approval.

Each local MCP creation receipt and wait result includes the original request
`kind` (`approval`, `choice`, or `refinement`), including uncertain delivery
and recovery. Keep the `requestId` and `kind` together when handing off a wait
between clients. Treat only a resolved
result with `kind: "approval"` and `decision: "allow"` as human approval of
the matching original request, within the caller's existing authority. A
choice value named `allow` is not approval. The remote Worker is unchanged.

The creation receipt's wait instruction includes both the ID and expected kind.
When handing the receipt to another local MCP client, pass its original kind
as `expectedKind`, for example `{"requestId":"REQUEST_ID","expectedKind":"approval"}`.
A mismatch fails before transport or disclosure of any recorded decision.
Repeat with the same ID and kind while pending. This also works with
`localOnly: true` and does not authorize a different action with the same kind.

For offline recovery using the same structured wait result, call the local MCP
tool with `{"requestId":"REQUEST_ID","localOnly":true}` (replace the placeholder
with the original durable ID). This reads the recorded decision once without
contacting ntfy, sending a confirmation, or changing the request. It returns
pending if no terminal decision is stored locally; this does not prove that the
phone has not responded. Omit `localOnly` to collect the response and repeat
while pending. Do not combine `localOnly: true` with `waitSeconds`. The default
wait and the remote Worker are unchanged.

After an interruption, `nofax_list_pending` recovers unresolved request IDs.
If the request may already have resolved, use `nofax_list_request_history`
with optional `kind` (approval, choice, refinement), `status` (pending,
resolved), `since` (inclusive UTC creation time), `before` (exclusive UTC
creation time) and `limit` (1-100, default 20). Set `timeField: "resolved"`
to apply the bounds to resolution time and return only resolved records, ordered
newest by resolution time; this cannot be combined with `status: "pending"`.
The time format and filtering semantics match the CLI. The limit applies to matching requests. It reads the same local metadata
as the CLI's `request-history`, newest first, without contacting ntfy or
returning decisions, refinement text, or subscription topics. Match the ID
to the original request before using `nofax_wait_for_response` to obtain
its explicit response. Resolved does not mean approved; never reuse a
previous decision for a different action. The remote Worker tool set is
unchanged.

When you already know the request ID but only need its status, call local
`nofax_get_request` with `{"requestId":"REQUEST_ID","metadataOnly":true}`.
This matches CLI `request-status`: it returns the ID, kind, status and
timestamps, without a decision, refinement text, transport call or state
change. A resolved status is not approval. Omitting `metadataOnly` preserves
the existing local terminal-result projection. The remote Worker is unchanged.

For a cross-client recovery handoff, run `nofax request-status REQUEST_ID --handoff`
or call local `nofax_get_request` with `{"requestId":"REQUEST_ID","handoff":true}`.
Replace `REQUEST_ID` with the original handle. Both return metadata and the
same `handoff` receipt with CLI `command`/`args`, local MCP `name`/`arguments`,
and `authorization: "none"`. The generated calls always include the original
kind and use offline recovery (`--local-only` / `localOnly: true`). Both clients
must use the same local Nofax home. Match the ID to the original guarded action
before using the receipt. Neither obtaining it nor a resolved status grants
approval; pending means keep waiting. To collect an outstanding response, use
the existing guarded wait without the offline flag, rather than resending the
request. Handoff mode does not disclose decisions or refinement text, change
state, contact ntfy, or extend the remote Worker.

If the initial phone notification has an uncertain delivery outcome (for example, a network timeout after the request was saved), the local MCP request tool returns `status: "pending"`, `mustWait: true`, `deliveryStatus: "uncertain"`, and the original `requestId`. Use that exact ID with `nofax_wait_for_response`; do not automatically send a duplicate request. Uncertain delivery is not approval. Definitively rejected publications still return errors.

## Agent integrations

After running `nofax init`, preview the documented hook settings for your agent:

```bash
nofax hook-config claude
nofax hook-config codex
nofax hook-config gemini
```

On Windows, if the agent's hook shell requires the installed `nofax.cmd`
launcher instead of `nofax`, generate the corresponding preview explicitly:

```powershell
nofax.cmd hook-config claude --nofax-cmd
```

This option works for Claude, Codex and Gemini. Replace the existing Nofax
entry when changing launchers; do not install both forms. Keep your native
permission controls and administrator's execution policy unchanged.

Each command prints JSON for review and manual merging into the corresponding
settings file below. It does not install hooks, edit settings, send notifications,
or expose your notification topic or server. Review the matcher, preserve your
existing hooks, and keep the agent's native permission and trust controls enabled.
For Codex, follow the reviewer and hook-trust guidance below before enabling the
previewed hook. Gemini's preview budgets the saved Nofax decision timeout plus
30 seconds for publishing, confirmation and startup; regenerate it after changing
that timeout. Run the preview with the same Nofax configuration (including
`NOFAX_HOME`, if set) that the hook process will use. Missing or invalid local
configuration produces no snippet; use `nofax doctor` for recovery guidance.

After manually merging the preview, check the saved JSON without changing it:

```bash
nofax hook-config claude --check < ~/.claude/settings.json
nofax hook-config codex --check < ~/.codex/hooks.json
nofax hook-config gemini --check < ~/.gemini/settings.json
```

In PowerShell, for example:

```powershell
$OutputEncoding = [System.Text.UTF8Encoding]::new($false)
Get-Content -Raw -Encoding UTF8 ~/.gemini/settings.json | nofax.cmd hook-config gemini --check
```

If the generated settings use `nofax.cmd` as the hook command, include
`--nofax-cmd` in the corresponding check. The check flags both generated
launcher forms in the same event as duplicate Nofax hooks, and a single
alternate launcher as different from the selected preview.

The check reads at most 1 MiB from standard input. It reports the expected
events as `matches`, `missing`, `different`, or `duplicate`. Exit code
`0` means the exact generated entries were found once per expected event;
`1` means attention is needed or the input/configuration was invalid.
For Gemini this catches a stale preview timeout after a configuration change.
Add `--explain` to `--check` for per-event reason codes (for example,
`timeout_mismatch`, `launcher_mismatch`, `matcher_mismatch`, or
`duplicate_entries`). Only reason codes are returned, never actual settings
values. The check and exit codes are unchanged, and custom launchers are
still not interpreted. Use the generated preview to inspect the expected
entry before editing your own configuration.
Equivalent custom commands, matchers or additional fields may be reported as
missing or different; the check intentionally does not interpret them.
It never echoes your settings, edits files, contacts ntfy, or grants approval.
A match is not proof that the host loaded or trusted the settings, that other
hooks are safe, or that the phone can respond. Keep native permission controls
enabled and use the explicit round-trip test separately.

### Claude Code

Use Nofax as a local `PermissionRequest` hook in `~/.claude/settings.json`:

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "nofax hook claude"
          }
        ]
      }
    ]
  }
}
```

### Codex

Codex hooks are enabled by default. Configure `~/.codex/hooks.json`:

```json
{
  "hooks": {
    "PermissionRequest": [
      {
        "matcher": ".*",
        "hooks": [
          {
            "type": "command",
            "command": "nofax hook codex",
            "statusMessage": "Waiting for Nofax approval"
          }
        ]
      }
    ]
  }
}
```

Restart Codex, run `/hooks`, and review/trust the exact Nofax hook definition before relying on it. Codex skips non-managed hooks until they are trusted, and a changed hook definition must be reviewed again. If an administrator or local policy has explicitly disabled hooks, re-enable them with `[features] hooks = true` in `~/.codex/config.toml`.

Codex currently evaluates `PermissionRequest` hooks before its configured approval reviewer. A terminal Nofax Allow/Deny therefore resolves the request before Codex can route it to `approvals_reviewer = "auto_review"` (or the legacy `guardian_subagent` value). If you want Nofax to be the human approval surface, use `approvals_reviewer = "user"`; do not combine this Nofax approval hook with Auto-review/Guardian expecting both reviewers to run. Current Codex hook input does not expose the effective reviewer, so Nofax cannot safely distinguish a user-routed approval from one that Codex intended to auto-review.

`PermissionRequest` hooks are also serial with Codex's native approval UI: while Nofax is waiting, the normal Codex approval prompt is not simultaneously available. If Nofax returns no decision (for example after timeout or transport failure), Codex falls back to its normal approval flow. Nofax never converts that fallback condition into approval.

### Gemini CLI

Current Gemini CLI builds expose a synchronous `BeforeTool` hook that can allow or deny a tool call. Route selected tools through Nofax in `~/.gemini/settings.json`:

```json
{
  "hooks": {
    "BeforeTool": [
      {
        "matcher": "run_shell_command|write_file|replace",
        "hooks": [
          {
            "name": "nofax-approval",
            "type": "command",
            "command": "nofax hook gemini",
            "timeout": 330000
          }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "ToolPermission",
        "hooks": [
          {
            "name": "nofax-notification",
            "type": "command",
            "command": "nofax hook gemini"
          }
        ]
      }
    ]
  }
}
```

`BeforeTool` waits for an explicit Nofax Allow/Deny result. A Nofax timeout or transport failure returns Gemini's `ask` decision, forcing the native interactive confirmation instead of allowing an auto-approval policy to treat the missing Nofax decision as permission. The `Notification` hook remains advisory and is forwarded only as a phone notification.

Adjust the matcher to the tools you want Nofax to gate. Gemini's hook `timeout` is in milliseconds and must cover more than the configured human-decision window: Nofax can spend up to 15 seconds publishing the request, 300 seconds waiting for a decision by default (`timeoutSeconds`), and another 5 seconds on best-effort confirmation. The example allows 330 seconds, including 10 seconds of startup/scheduling headroom. If you increase `timeoutSeconds`, increase the Gemini hook timeout by the same amount; otherwise Gemini may terminate the hook before Nofax finishes. A missing decision still falls back to native confirmation, never automatic approval.

### Pi (native MCP support)

Pi 1.x has built-in MCP support for local stdio servers; see [Pi's official MCP documentation](https://pi.dev/docs/latest/mcp). After `nofax init`, register and check the Nofax server:

```bash
pi mcp add nofax -- npx -y nofax mcp
pi mcp list
```

Pi's default MCP request timeout is 60 seconds. If you use `nofax_wait_for_response` with waits longer than that (up to Nofax's 240-second maximum), add `"timeout": 300` to the existing `nofax` entry in `~/.pi/agent/mcp.json`. Do not replace unrelated server entries or settings:

```json
{
  "mcpServers": {
    "nofax": {
      "command": "npx",
      "args": ["-y", "nofax", "mcp"],
      "timeout": 300
    }
  }
}
```

Pi's built-in MCP configuration lives in `~/.pi/agent/mcp.json`. Third-party extensions that replace `/mcp` (such as `pi-mcp-adapter`) take over the interactive MCP integration and may not load that built-in configuration. Verify which MCP implementation your Pi session is using before adding or changing a server; do not disable Pi's permission gates or install a second MCP runtime just for Nofax.

This registers MCP tools, **not an automatic permission hook or idle-session wake-up**. While a request is pending, the agent must call `nofax_wait_for_response` again; a missing reply, timeout, or disconnect is never approval. Use Pi's normal trust/permission workflow and verify your installed Pi build exposes `pi mcp` before applying these instructions.

## Optional remote Cloudflare Worker

The `worker/` package provides a private, self-deployed MCP endpoint:

```text
remote MCP client
       |
       | authenticated Streamable HTTP
       v
Cloudflare Worker
       |
       +--> nofax_notify ------> ntfy ------> phone
       |
       +--> SQLite Durable Object
              |
              +--> get request metadata
              +--> list pending requests
```

It exposes exactly three tools:

- `nofax_notify` — one-way notification only;
- `nofax_get_request` — read one safe request projection;
- `nofax_list_pending` — read unresolved, unexpired request projections.

**Fresh deployments have no requests to inspect.** These two inspection tools
read only historical records already stored in that Worker's Durable Object,
such as rows preserved from earlier experimental builds. `nofax_notify` does
not create a request record, and local Nofax approvals are not synchronized
with the remote Worker. On a new Worker, `nofax_list_pending` therefore
returns an empty list and `nofax_get_request` reports not found until a
historical row exists. Use the local CLI/stdio MCP for actual phone approvals.

Remote `nofax_notify` supports the same optional integer `priority` (1-5)
as local MCP notifications, with the existing default of 4. For routine
updates, use e.g. `{"message":"Build finished","priority":2}`.

Remote MCP also returns the publication receipt fields from local MCP,
including `authorization: "none"`. A provider acceptance does not verify
phone delivery. Failed publications remain MCP tool errors; do not retry an
uncertain or unverified outcome automatically. See [remote MCP details](docs/remote-mcp.md)
for the bounded provider quota diagnostics and receipt contract.
Notification delivery never authorizes an action.

Deploy from `worker/`:

```bash
npm ci
npx wrangler login
npx wrangler secret put NOFAX_REMOTE_KEY
npx wrangler secret put NTFY_TOPIC
npm run check
npm run deploy
```

Preferred MCP connection:

```text
https://<worker>.workers.dev/mcp
Authorization: Bearer <NOFAX_REMOTE_KEY>
```

Clients that cannot attach a static authorization header can use the compatibility capability path:

```text
https://<worker>.workers.dev/mcp/<NOFAX_REMOTE_KEY>
```

Treat the complete capability URL like a password.

See [`docs/remote-mcp.md`](docs/remote-mcp.md) for deployment, threat boundaries, and qualification details.

### Important: public ntfy + serverless egress

The default public `ntfy.sh` service applies publisher quotas. Serverless platforms such as Cloudflare Workers may use shared outbound IP space, so a Worker can receive an ntfy `42908` daily-quota response even when that individual Worker has sent very little traffic. That limit is imposed by ntfy, not by the Cloudflare Workers request quota.

For reliability-sensitive deployments, use a notification provider whose quota is tied to your own authenticated account/identity, or operate a trusted self-hosted transport. Do not build a critical workflow around anonymous public-topic quota assumptions.

## Security model

Nofax is a transport and human-interaction component, **not an authorization policy engine**.

Local mode:

- pending, timeout, disconnect, malformed state, and network failure never mean approval;
- the first valid terminal response wins;
- notification topics and one-time response topics are capabilities;
- public ntfy is not end-to-end encrypted from the provider;
- redaction is best-effort and cannot reliably identify secrets embedded in arbitrary free-form text.

Remote mode:

- only explicit `nofax_notify` performs an external messaging side effect;
- request-inspection operations are read-only and do not perform hidden cleanup writes;
- remote approval, callback, webhook, refinement, choice, and wait surfaces are absent;
- `NOFAX_REMOTE_KEY` is a bearer credential;
- remote projections omit callback capabilities, prompt/message text, and internal allowed-decision lists.

Read [`SECURITY.md`](SECURITY.md) before using Nofax with sensitive information.

## Configuration

Default local config lives at `~/.nofax/config.json`:

```json
{
  "version": 1,
  "server": "https://ntfy.sh",
  "topic": "nofax_<random>",
  "timeoutSeconds": 300
}
```

Override the home directory with `NOFAX_HOME`:

```bash
NOFAX_HOME=/path/to/nofax-home nofax config
```

`nofax config` masks the notification topic by default because the topic grants
access to notification content and may be captured in terminal or agent logs.
Use `nofax config --show-topic` only when you deliberately need to view or copy
the topic locally, and keep that output private. A legacy repeated topic is
always shown as `[ROTATION_REQUIRED]`, even with `--show-topic`.
The initial `nofax init` and explicit `nofax init --force` setup outputs still
print the subscription URL needed to connect your phone.

Use another ntfy-compatible server with:

```bash
nofax init --server https://ntfy.example.com --force
```

Running `nofax init` again without options reuses the existing configuration
without printing the saved notification topic. Use `nofax config --show-topic`
privately if you need to resubscribe an existing phone.
When a configuration already exists, supplying `--server`, `--topic`, or
`--timeout` requires `--force`; otherwise Nofax stops instead of silently
ignoring the requested change. `--force` rotates the phone topic while keeping
the existing valid server and timeout unless you override them. If the saved
configuration is invalid, `--force` can recover the phone topic and use safe
defaults for invalid timeout settings. If the saved server is malformed or the
saved file is unreadable, oversized, or has an unsupported version, provide an
explicit `--server URL` with `--force`: Nofax refuses to silently switch a
possibly private endpoint to public `ntfy.sh`. Confirm the new displayed
subscription in your ntfy app after each rotation.

Notification content and one-time response-topic callbacks can carry sensitive
capabilities. Custom servers require HTTPS; HTTP is supported only for local
development on `localhost`, IPv4 loopback (`127.0.0.0/8`) or `[::1]`.
Specify a literal server origin, not a percent-encoded hostname or one with
hidden Unicode characters. Internationalized domain names can be supplied as
their visible Unicode hostname or as Punycode.
Previously configured non-loopback HTTP endpoints must be moved to HTTPS
before notifications or approval polling will work. This is not an approval
fallback: transport failures always remain pending, denied or timed out.

### Optional authenticated ntfy publishing

If your ntfy server requires an access token to publish to the phone's topic,
set `NOFAX_NTFY_TOKEN` in the environment of the **local NoFax process**
(CLI, MCP server, or agent hook). Use an ntfy access token with the minimum
necessary publish permission. NoFax adds `Authorization: Bearer` only to
notification publication requests. See [ntfy access tokens](https://docs.ntfy.sh/publish/#access-tokens).

Authenticated publishing requires an HTTPS ntfy server; invalid credentials
or HTTP transport fail before publishing or persisting a new pending approval.
Do **not** put the token in `config.json`, Git, command arguments or logs.
`nofax config` does not print the environment token.

Run `nofax doctor --publish-auth` from the intended local process environment
to check the token format and HTTPS requirement without publishing. This mode
returns exit code 0 only when the local configuration is valid and the token
passes the publication preconditions (`publishAuth.status: "syntax_valid"`).
Missing or invalid tokens return exit code 1 with a redacted diagnostic;
invalid local configuration leaves this stage `not_tested`. The default
`nofax doctor` remains suitable for anonymous publishing. Neither command
reveals the token, topic or server, checks server-side authentication or
permissions, sends a notification, or verifies a human response.

This does **not** authenticate the phone's HTTP action callbacks or the
temporary response-topic polling endpoint. Keep response-topic callbacks
reachable using the standard NoFax workflow; server-wide access rules that
block these callbacks will cause approval to remain pending or time out,
**never** auto-approve. Configure the ntfy phone app separately for access
to the protected notification topic. The remote Cloudflare Worker is not
configured by this local-only setting.

## Development

Local package:

```bash
npm ci
npm run check
npm test
npm pack --dry-run
```

Remote Worker:

```bash
cd worker
npm ci
npm run check
```

CI qualifies Node.js 20, 22, and 24 for the local package on Linux. A separate Windows Node.js 22 job runs the installed npm package smoke test, including the actual `.cmd` launcher, offline MCP and CLI recovery, and synthetic hook fixtures. This does not qualify native client registration, live notification delivery, or human approval. The Worker gate runs TypeScript, Vitest, a production-dependency audit, and a Wrangler deployment dry-run.

## Project docs

- [`docs/architecture.md`](docs/architecture.md) — trust boundaries and data flow
- [`docs/remote-mcp.md`](docs/remote-mcp.md) — remote Worker deployment and qualification
- [`SECURITY.md`](SECURITY.md) — security assumptions and vulnerability reporting
- [`CONTRIBUTING.md`](CONTRIBUTING.md) — contribution and test expectations
- [`CHANGELOG.md`](CHANGELOG.md) — release history

## Non-goals

Nofax deliberately does not provide:

- a Nofax-operated approval SaaS;
- a paid model API dependency;
- persistent `always approve` policy;
- an arbitrary remote shell endpoint;
- a public multi-user Worker behind one shared deployment key;
- a claim that MCP annotations themselves are a security boundary.

## License

MIT © Tomi Šeregi. See [`LICENSE`](LICENSE).
