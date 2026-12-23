# Changelog

## 0.1.5 — 2026-12-23

**MCP tool approvals** in Create and agent Settings let you choose which servers’ tool prompts Sparkle approves for each agent. Servers come from Antigravity CLI’s global and workspace MCP configs. Switches default to off, stay on this device and take effect on the next turn.

- Use `request-review` without matching CLI `allow` rules. Switches control only prompts Antigravity sends to Sparkle. Antigravity still starts configured servers and shows their tools to every agent. CLI `allow` rules and `always-proceed` bypass the switches.
- Sparkle declines calls covered by `ask` or `deny` rules, calls to disabled servers and calls to names defined in both configs. Server names with underscores require the lazy `call_mcp_tool` route.
- Approvals follow server names even if you replace a server or switch workspaces.

The `manifest.json` file and host grants are unchanged from v0.1.4, so Buzz can update Sparkle without prompting for new permissions.

[Install from Git](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.5/README.md#install-from-git) · [Update an existing installation](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.5/README.md#update)

## 0.1.4 — 2026-12-22

**Per-agent environment variables** are available on Buzz Desktop 1.0.22 (preview) and later. Use Buzz’s **Environment variables** editor in agent settings to set values for each Sparkle agent.

- Turns, model discovery and saved Activity reads use device-wide variables plus only the saved agent’s own values. Credential checks, agent creation and staged harness switches use only device-wide variables.
- When the agent restarts, Sparkle discards its old workers and clears its cached model catalog so the new values take effect.
- On Buzz Desktop 1.0.21 (stable) and earlier, Sparkle automatically runs without Buzz’s saved variables.

Updating to v0.1.4 prompts a one-time Buzz permission review because `manifest.json` adds `"agentEnv": true` to the `agy` process grant.

[Install from Git](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.4/README.md#install-from-git) · [Update an existing installation](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.4/README.md#update)

## 0.1.3 — 2026-12-22

- Usage refreshes faster by reusing verified Antigravity transcripts and links between sessions and their subagents.
- Buzz now includes the active conversation in the system prompt for each turn. Standalone timers and watches stay independent of any conversation.
- On Buzz Desktop [1.0.21](https://github.com/block/buzz-app/releases/tag/v1.0.21) (stable) and later, Sparkle reports when Antigravity is signed out, closes workers with expired credentials and tells Buzz when it can resume the turn after sign-in.

Buzz Desktop [1.0.22-preview.4](https://github.com/block/buzz-app/releases/tag/v1.0.22-preview.4) adds two more features for Sparkle.

- When Antigravity rejects an unavailable model, Buzz offers an inline model picker. Sparkle filters sensitive error details and explains how to switch models on older versions of Buzz.
- When you’re waiting for a turn, Sparkle asks Buzz for room to start a worker. It releases idle Antigravity workers as Buzz approaches its shared process limit.

`manifest.json` and host grants are unchanged from v0.1.2, so Buzz can update Sparkle without prompting for new permissions. [Install from Git](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.3/README.md#install-from-git) · [Update an existing installation](https://github.com/panosdigital/sparkle-buzz-plugin/blob/v0.1.3/README.md#update)

## 0.1.2

Buzz Desktop 1.0.22 is in preview ([1.0.22-preview.4](https://github.com/block/buzz-app/releases/tag/v1.0.22-preview.4)). [1.0.21](https://github.com/block/buzz-app/releases/tag/v1.0.21) remains the latest stable release.

- Keep workspace tools scoped to the active conversation in DMs and owner-only private Solo chats on the Buzz Desktop 1.0.22 preview. Sparkle passes `workspaceAccess: true` to `kit.tools(...)`. Standalone timers and watches remain unbound to any conversation. The manifest and host grants are unchanged, and Buzz 1.0.21 and earlier ignore the new option.
- Decode gzip-compressed Vertex requests from Antigravity CLI 1.6.1 in the local smoke test while continuing to accept plain JSON from 1.5.30 and 1.5.31. The fixture simulates a disabled service at `businessaicode.googleapis.com` so the CLI falls back to its bundled defaults, checks TLS SNI and the HTTP Host against each CONNECT destination, and closes tunnel sockets on shutdown.
- Link to the changelog from the [README](README.md).

## 0.1.1

- Support tools that Antigravity CLI 1.5.30 loads on demand through `call_mcp_tool`. Sparkle still checks Buzz calls against the active bridge and external MCP grants against the exact server and tool.
- Preserve message IDs and reply focus in live and saved Activity when Buzz 1.0.18 includes a message link in the send receipt.
- If updates for the same tool call disagree about a Buzz post, Activity hides that post for the rest of the turn. Later turns can reuse the same tool call ID.
- Update the Buzz community directory listing metadata and setup instructions.
- Reorganize the README so installation, configuration, and troubleshooting are easier to find.

## 0.1.0

First release of Sparkle, a Buzz plugin for Antigravity.

- Select any model your local Antigravity CLI offers over ACP. Set a thinking level when the model offers one, in the agent profile or for the next mention.
- Install Sparkle under plugin ID `digital.panos.sparkle-buzz-plugin`. [Installation instructions](README.md#install-from-git)
- Sync the saved model, thinking level and session scope across updated Buzz runners. A model picker that times out during startup can be retried.
- Resume conversations by thread or channel, view live and saved Activity, and use **Stop** and **New session**.
- Use Buzz tools as the agent and use configured Antigravity MCP tools under the applicable policy. The plug-in supports exact grants for eligible HTTP servers in Default and Accept edits modes with local review enabled.
- Opt in to **Accept workspace edits** per agent on this runner. Buzz tags the owner when a declined permission ends a turn without a final reply.
- **Settings → Allow shell commands** is off by default and saved per agent on this runner. Under Antigravity’s `request-review` preset, Sparkle approves ordinary `run_command` requests one at a time. Approved commands can access files and services available to your OS user. Local Antigravity profiles outside `request-review` can preapprove actions independently of the switch.
- Approve built-in reads of eligible global skill files and the current turn's exact Buzz media downloads on Antigravity CLI 1.5.18, subject to local read restrictions.
- Run standalone Attention timers and watches with a fresh session and an explicit reporting destination.

The public [Sparkle repository](https://github.com/panosdigital/sparkle-buzz-plugin) has the `v0.1.0` release tag. The declared process, file, and MCP grants make this a high-tier entry under the [Buzz directory audit rules](https://github.com/block/buzz-plugins/blob/main/SPEC.md#audit).

See the [verification instructions](README.md#development-and-verification) for local checks.
