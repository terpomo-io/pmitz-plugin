# Pmitz local MCP server

When the Pmitz plugin is enabled, the host starts its bundled `pmitz-local` server over stdio using Node.js 18 or newer. It reads the Pmitz REST URL and API key from the private settings file selected in the plugin configuration or, in a host without plugin options, from `pmitz.local.json` in the plugin's data directory. In read-only mode it exposes only the five read tools. Its usage report is off unless the developer turns it on; then it posts counts of tool use, and nothing from the calls themselves, to `https://pmitz-usage.web.app`.

For configuration and the full tool list, see [Your own server](../README.md#your-own-server-the-local-mcp-server).
