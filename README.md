<img src="./icon.png" alt="Sparkle icon" width="96">

# Sparkle

Buzz plugin for Antigravity

Sparkle runs agents in Buzz Desktop using your local Antigravity CLI. Buzz supplies the agent identity, conversation context and messaging tools. Antigravity supplies the models, account and external MCP configuration.

Sparkle is an independent project and is not affiliated with Buzz or Google.

## Features

- Choose a model and thinking level from Antigravity, with per-message overrides in Buzz.
- Use Buzz messaging and collaboration tools with the agent’s own permissions.
- Use MCP servers configured in Antigravity CLI under its tool permissions. [Antigravity MCP setup](https://antigravity.google/docs/mcp/)
- Resume conversations by thread or channel, view live and saved Activity, and use **Stop** and **New session**.
- Run agents from Buzz Attention timers and watches.
- Set a workspace and choose how Sparkle handles file edit and shell command approvals.
- Sparkle supports Buzz’s **Usage** plugin like the native harnesses.

Sparkle does not collect or send telemetry. Buzz, Antigravity, and connected services have their own data policies.

## Requirements

- Buzz Desktop with Plugin API 1 and harness support.
- Antigravity CLI (`agy`) on Buzz Desktop’s PATH, with ACP support. [Antigravity ACP guide](https://antigravity.google/docs/ide/extensions/acp/)
- Antigravity authentication for the models you want to use. [Authentication options](#authentication)

## Install from Git

1. In Buzz Desktop, open **Settings → Plugins → Manage plugins → Add**.
2. In **Git or GitHub repository**, enter `https://github.com/panosdigital/sparkle-buzz-plugin`.
3. Leave **Branch or tag** blank to follow `main`, or enter a published tag from [GitHub Releases](https://github.com/panosdigital/sparkle-buzz-plugin/releases). Leave **Folder** blank.
4. Choose **Find**, select **Sparkle**, and review the process, file, and MCP access. Install and enable the plugin.
5. [Set up a Sparkle agent](#set-up-a-sparkle-agent).

To update a Git installation, open Sparkle in **Manage plugins** and choose **Check for updates**.

## Install from a local folder

1. Obtain a reviewed source folder containing `manifest.json`, `plugin.js`, `README.md`, and `icon.png`. The plugin is ready to load from source and has no dependency-install or build step.
2. Open **Settings → Plugins → Manage plugins → Add → Browse** in Buzz Desktop and select that folder. Browse gives Buzz a folder it can reload when you update the source.
3. Review the process, file, and MCP grants, install the plugin, and enable it if needed.
4. [Set up a Sparkle agent](#set-up-a-sparkle-agent).

## Set up a Sparkle agent

1. In Buzz, open **Agents → New agent**.
2. In **Harness**, choose **Sparkle** under **Local**. This makes Antigravity’s models available in the **Model** picker.
3. Give the agent a name, choose its **Model** and **Workspace**, and select **Create agent**.
4. Mention the agent in a conversation to check that it replies.

## Update

These update steps apply to installations of `digital.panos.sparkle-buzz-plugin`. To switch from an earlier preview, follow the [installation instructions](#install-from-git).

- **Folder install.** Update the files in the linked source folder with the reviewed release. In **Settings → Plugins → Manage plugins**, open the installed plug-in and choose **Update** when Buzz offers it. Review the grants. For a build imported as a snapshot, use **Update** and browse to the replacement folder.
- **Git install.** To follow a different branch or tag, remove the plugin and add it again with that ref.

Before saving a shared model, confirm it appears in **Identity → Model** on every runner.

## Authentication

Sparkle uses the Antigravity CLI on the machine running Buzz. You can authenticate it in either of these ways.

- **Google account.** Sign in to Antigravity CLI. It reuses that sign-in when Sparkle starts it. [Antigravity sign-in](https://antigravity.google/docs/ide/extensions/acp/#authentication)
- **Gemini API key.** Configure Antigravity for API key mode and make the key available in the environment that starts Buzz. [Antigravity API key setup](https://antigravity.google/docs/install/#using-a-gemini-api-key)

## Agent settings

- **Model** and **Thinking** set the default Antigravity model and thinking level when available.
- **Instructions** give the agent standing guidance.
- **Workspace** sets Antigravity’s working folder. The default is `~/.buzz`.
- **Sessions** groups conversations by thread or by channel.
- **Accept workspace edits** lets Antigravity’s built-in file tools edit inside the workspace without prompting. It defaults to off.
- **Allow shell commands** lets Sparkle approve eligible shell commands for the agent on this device. It defaults to off. Approved commands run with the desktop user’s access.

## Verify

Run `npm test` and `npm run check` without installing dependencies. Run `node scripts/smoke.mjs` to exercise the installed Antigravity CLI with local model and MCP fixtures and a synthetic API key.

The smoke uses workspace MCP settings by default. Set `AGY_SMOKE_MCP_SCOPE=global` to use global settings, `AGY_SMOKE_BIN` to specify the `agy` executable, or `AGY_SMOKE_USAGE_WHOLE_FILE=1` to exercise whole-file usage reads.

## License

Sparkle’s original code and documentation are licensed under the [MIT License](LICENSE).

The Buzz Desktop test fixture is licensed under [Apache License 2.0](scripts/fixtures/LICENSE-APACHE-2.0). [Fixture attribution](scripts/fixtures/README.md)
