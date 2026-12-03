# Pmitz MCP server (local)

A local MCP server that lets a coding assistant read and change your own [Pmitz](https://github.com/terpomo-io/pmitz) server through its REST API. It needs Node.js 18 or newer and has no dependencies.

## Over HTTP, started by you

```bash
PMITZ_BASE_URL=http://127.0.0.1:8080 npx -y @terpomosoft/pmitz-mcp@0.2.0 --http
```

It listens at `http://127.0.0.1:8090/mcp`. The assistant sends the API key of your Pmitz server with each request, in the `X-Api-Key` header or as a bearer token. The MCP server keeps no key and passes it only to `PMITZ_BASE_URL`. The [Pmitz plugin](https://github.com/terpomo-io/pmitz-plugin/tree/main/plugins/pmitz#your-own-server-the-local-mcp-server) for Claude Code and Codex connects to this address, and its Docker setup starts this server for you.

## Over stdio, started by the assistant

```bash
codex mcp add pmitz-local -- npx -y @terpomosoft/pmitz-mcp@0.2.0
claude mcp add pmitz-local -- npx -y @terpomosoft/pmitz-mcp@0.2.0
```

Here the API key comes from the environment the assistant starts from.

## Settings

| Variable | Meaning |
|---|---|
| `PMITZ_BASE_URL` | Base URL of your Pmitz server, for example `http://127.0.0.1:8080` |
| `PMITZ_API_KEY` | For stdio only: API key of that server. It is sent only to that URL, in the `X-Api-Key` header. |
| `PMITZ_MCP_READ_ONLY` | Optional. Set to `true` to offer only the tools that read. |
| `PMITZ_MCP_PORT` | Optional, for `--http`. Port to listen on, `8090` by default. |
| `PMITZ_MCP_HOST` | Optional, for `--http`. Address to listen on, `127.0.0.1` by default. |

The server offers eleven tools: it checks entitlements and limits, reads subscriptions, creates and removes products and subscriptions, and records or reduces usage. A Pmitz API key has full authority over its server, so connect a development server, or use read-only mode. Over HTTP it refuses requests that a web page on another site makes from your browser.

Licensed under the [Apache License 2.0](https://github.com/terpomo-io/pmitz-plugin/blob/main/LICENSE).
