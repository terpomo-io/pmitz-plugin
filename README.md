# Pmitz plugin

The [Pmitz](https://github.com/terpomo-io/pmitz) plugin for AI coding assistants, and the service behind its sandboxes. Pmitz adds subscription plans, feature access and usage limits to an application.

| Folder | What it is |
|---|---|
| [`plugins/pmitz`](plugins/pmitz) | The plugin for Claude Code, Codex and GitHub Copilot CLI: the Pmitz skill, application examples and the local MCP server, published on npm as `@terpomosoft/pmitz-mcp`. |
| [`hosted-mcp`](hosted-mcp) | The service at `https://pmitz-mcp.web.app`, which gives an assistant a temporary Pmitz sandbox for development and testing. |
| [`plugins/tools`](plugins/tools) | Scripts that build the plugin archives and test the local MCP server. |

`.claude-plugin/marketplace.json` and `.agents/plugins/marketplace.json` list the plugin for Claude Code and Codex. GitHub Copilot CLI reads the first one too, and the plugin's `plugin.json` and `mcp.json`.

Pmitz itself, its documentation and its issue tracker are in [terpomo-io/pmitz](https://github.com/terpomo-io/pmitz).

Licensed under the [Apache License 2.0](LICENSE). Made by [Terpomo Software](https://terpomosoft.com/).
