# Sparkle

<p><img src="icon.png" alt="Sparkle" width="96" height="96" /></p>

Run local [Antigravity](https://antigravity.google) agents in [Buzz](https://buzz.xyz) Desktop using your local Antigravity CLI. Buzz supplies the agent identity, conversation context, and messaging tools; Antigravity supplies the models, account, and external MCP configuration.

Sparkle is an independent **panosdigital** project and is not affiliated with, sponsored by, or endorsed by Google, Block, or the Buzz maintainers.

See [CHANGELOG.md](CHANGELOG.md) for release history.

## Features

- Choose a model and thinking level from your local Antigravity CLI, with per-message thinking overrides in Buzz’s composer.
- Reply through Buzz messaging and collaboration tools under the agent’s own identity and permissions.
- Use MCP servers configured in Antigravity CLI under its tool permissions ([Antigravity MCP setup](https://antigravity.google/docs/mcp/)).
- Keep separate conversations by thread or channel, view live and saved Activity, and use **Stop** and **New session** controls.
- Run agents from Buzz Attention timers and watches.
- Set a workspace and opt in to file edit and shell command approvals per agent on this device.
- See token usage in Buzz’s **Usage** plugin like the native harnesses.
- Sync model, thinking level, and conversation scope through Buzz; instructions use Buzz’s separate instructions artifact.

## Requirements

- **Buzz Desktop** with Plugin API 1 and harness support.
- **Antigravity CLI** (`agy`) on Buzz Desktop’s PATH, with ACP v1, HTTP MCP, and session-loading support ([Antigravity ACP guide](https://antigravity.google/docs/ide/extensions/acp/)).
- **Antigravity authentication** for the models you want to use ([Authentication options](#authentication)).

There is no dependency-install or build step. The plugin loads directly from `manifest.json`, `plugin.js`, `README.md`, and `icon.png`.

## Installation

### Install from Git

1. In Buzz Desktop, open **Settings → Plugins → Manage plugins → Add**.
2. In **Git or GitHub repository**, enter `https://github.com/panosdigital/sparkle-buzz-plugin`.
3. Leave **Branch or tag** blank to follow `main`, or enter a published tag from [GitHub Releases](https://github.com/panosdigital/sparkle-buzz-plugin/releases). Leave **Folder** blank.
4. Choose **Find**, select **Sparkle**, and review the process, file, and MCP access. Install and enable the plugin.
5. [Set up an agent](#set-up-an-agent).

### Install from a local folder

1. Download and extract a reviewed source folder containing `manifest.json`, `plugin.js`, `README.md`, and `icon.png`.
2. In Buzz Desktop, open **Settings → Plugins → Manage plugins → Add → Browse** and select that folder. **Browse** retains a reloadable source-folder link.
3. Review the process, file, and MCP grants, then install and enable the plugin.
4. [Set up an agent](#set-up-an-agent).

### Set up an agent

1. In Buzz, open **Agents → New agent**.
2. In **Harness**, choose **Sparkle** under **Local**. This makes Antigravity’s models available in the **Model** picker.
3. Give the agent a name, choose its **Model**, **Workspace**, and **Instructions**, and select **Create agent**.
4. Mention the agent in a conversation to verify that it replies.

### Update

These steps apply to installations of `digital.panos.sparkle-buzz-plugin` (agent type `digital.panos.sparkle-buzz-plugin/sparkle`). To switch from an earlier preview, follow [Install from Git](#install-from-git).

- **Git install.** Open **Sparkle** in **Settings → Plugins → Manage plugins** and choose **Check for updates**. To follow a different branch or tag, remove the plugin and add it again with that ref.
- **Folder install.** Replace the files in the linked source folder with the reviewed release, then open the plugin in **Manage plugins** and choose **Update** (or browse to the replacement folder for a snapshot import). Review any grant changes.

Before saving a shared model, confirm it appears in **Identity → Model** on every runner.

## Configuration

### Authentication

Sparkle uses the Antigravity CLI on the machine running Buzz. You can authenticate it in either of these ways:

- **Google account.** Sign in to Antigravity CLI; it reuses that sign-in when Sparkle starts it ([Antigravity sign-in](https://antigravity.google/docs/ide/extensions/acp/#authentication)).
- **Gemini API key.** Configure Antigravity for API key mode and make the key available in the environment that starts Buzz ([Antigravity API key setup](https://antigravity.google/docs/install/#using-a-gemini-api-key)).

### Agent settings

- **Model** and **Thinking** set the default Antigravity model and thinking level when available. You can also override thinking level per mention in Buzz’s composer.
- **Instructions** give the agent standing guidance.
- **Workspace** sets Antigravity’s working folder. The default is `~/.buzz`.
- **Sessions** groups conversations by thread or by channel.
- **Accept workspace edits** lets Antigravity’s built-in file tools edit inside the workspace without prompting. Defaults to off and stays local to this device; outside writes, shell commands, hooks, and MCP servers follow their usual policies.
- **Allow shell commands** lets Sparkle approve eligible shell commands for the agent on this device. Defaults to off and stays local to this device. Approved commands run with the desktop user’s OS access.

### MCP tool approvals

In Create or the agent’s Settings, turn on **MCP tool approvals** for each server whose tools Sparkle may approve automatically. Selections start empty and stay on this device for this agent. Changes apply on the next turn. Sparkle lists names from the global `~/.gemini/config/mcp_config.json` and the workspace’s `.agents/mcp_config.json`. A saved name stays selected if it disappears. Remove the selection if you don’t want approval to resume when that name becomes eligible again, including in another workspace.

Use `"toolPermission": "request-review"` in `~/.gemini/antigravity-cli/settings.json` and remove matching MCP `allow` rules for servers you want Sparkle to review. Sparkle declines matching `ask` and `deny` calls, disabled entries, reserved Buzz names and names defined in both files. Eager calls like `mcp_records_read_all` need an unambiguous server prefix. For instance, defining `records_team` makes eager calls for `records` ambiguous too. Names containing underscores require the lazy `call_mcp_tool` route.

**Turning a switch off only declines prompts sent to Sparkle.** Antigravity can still start configured servers and show their tools to every agent. CLI `allow` rules and `always-proceed` can run calls without a prompt. Existing exact CLI grants for static HTTP tools still work through Sparkle’s additional route. To prevent access across agents, change the server or CLI permissions directly.

## Permissions and data handling

The manifest requests:

- **Process access:** launch `agy acp --process-per-session`.
- **Environment variables (Buzz Desktop 1.0.22+):** Buzz passes device-wide variables to every Sparkle CLI process. For a saved Sparkle agent, it also passes that agent’s variables to turns, model discovery, and saved Activity reads. Credential checks use only device-wide variables. Review the grant before updating. Only share values you trust Sparkle and its child processes to access.
- **File access:** resolve the workspace and read files for host-authorized operations such as attachments, Antigravity settings, and Usage reads.
- **MCP access:** serve a loopback Buzz bridge bound to the admitted agent and conversation.

Buzz authorizes and signs its own operations. External MCP servers follow Antigravity’s own tool permissions and policy.

Use **Environment variables** in the agent’s settings to edit its local values. When switching to Sparkle from another harness, Buzz keeps the previous list private until you choose **Share**. Choose **Clear** to remove it. Older hosts that refuse this grant run Sparkle without Buzz’s saved variables.

Sparkle stores session bindings, timing/event metadata, and daily usage-start indexes locally. It does not collect or send telemetry. Buzz, Antigravity, and connected services retain their own storage and data-handling policies; prompts, files, and tool calls may reach the configured model provider and connected services.

## Limitations and troubleshooting

- **Unsupported Buzz features:** Protected agents are unsupported (Sparkle does not implement protected-agent containment).
- **Local-only approval toggles:** **Accept workspace edits** and **Allow shell commands** stay local to each runner; only **Model**, **Thinking**, and **Sessions** sync through Buzz.
- **Shell approval behavior:** Under Antigravity’s `request-review` preset, **Allow shell commands** approves ordinary `run_command` requests one at a time. Local Antigravity profiles outside `request-review` can preapprove actions independently of this switch. When a declined permission ends a turn without a final reply, Buzz tags the owner.
- **Sessions and shared models:** Each harness keeps separate sessions; switching harnesses carries over workspace and instructions. If Antigravity CLI cannot load a saved session, retry or choose **New session** to start fresh. Confirm a shared model appears in **Identity → Model** on every runner before saving it.

When reporting an issue, include the plugin version, Buzz and Antigravity CLI (`agy`) versions, operating system, approval settings, and a minimal reproduction. Remove credentials and private conversation content from shared diagnostics.

## Development and verification

Use an already installed Node.js and Antigravity CLI with no package installation required:

```sh
npm run check
npm test
npm run smoke
```

The test suite uses Node’s built-in test runner (`node --test`). `npm run smoke` exercises the installed Antigravity CLI with local model and MCP fixtures and a synthetic API key.

The smoke test uses workspace MCP settings by default. Set `AGY_SMOKE_MCP_SCOPE=global` to use global settings, `AGY_SMOKE_BIN` to specify the `agy` executable, or `AGY_SMOKE_USAGE_WHOLE_FILE=1` to exercise whole-file usage reads.

## License

Sparkle’s original code and documentation are licensed under the [MIT License](LICENSE), copyright 2026 panosdigital.

The Buzz Desktop test fixture is licensed under [Apache License 2.0](scripts/fixtures/LICENSE-APACHE-2.0); see [fixture attribution](scripts/fixtures/README.md).

The plugin is provided **as is**, without warranty; it does not guarantee model output, tool behavior, compatibility, availability, or third-party service access. Review the access you grant and use it only with resources you are authorized to access. Product names and marks belong to their respective owners.
