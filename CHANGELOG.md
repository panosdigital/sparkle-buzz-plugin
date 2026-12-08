# Changelog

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
