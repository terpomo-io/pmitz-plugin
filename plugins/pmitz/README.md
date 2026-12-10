# Pmitz

Use this plugin in Claude Code, Codex or GitHub Copilot CLI to add [Pmitz](https://terpomosoft.com/pmitz/) to an application: subscription plans that decide which features a customer can use and how much of each. It covers embedded Java and the Pmitz REST API.

It includes the Pmitz skill, a Docker Compose template, runnable application examples and two MCP servers: `pmitz-sandbox`, which creates a Pmitz sandbox in Terpomo's cloud, and `pmitz-local`, which works on your own Pmitz server.

## Install from a local marketplace

Extract the Pmitz marketplace archive to a directory you can keep on disk. Run these commands from the application where you want to use the plugin, substituting the absolute path to the extracted directory containing `.claude-plugin`, `.agents` and `plugins`.

**Claude Code**

```bash
claude plugin marketplace add /absolute/path/to/pmitz-marketplace
claude plugin install pmitz@terpomo-pmitz
claude plugin details pmitz@terpomo-pmitz
```

**Codex**

```bash
codex --enable plugins plugin marketplace add /absolute/path/to/pmitz-marketplace
codex --enable plugins plugin add pmitz@terpomo-pmitz
codex --enable plugins plugin list --marketplace terpomo-pmitz
```

**GitHub Copilot CLI**

```bash
copilot plugin marketplace add terpomo-io/pmitz-plugin
copilot plugin install pmitz@terpomo-pmitz
copilot plugin list
```

This installs from GitHub; a path to the extracted directory works too.

Start a new session after installing. If plugins are disabled in your Codex profile, launch that session with `codex --enable plugins`.

Try “Create a Pmitz sandbox with a Free plan of 3 exports and a Pro plan of 100, and show me what a Free customer can do.” Or, in an application: “Use Pmitz to give each workspace five seats. Integrate that rule into my app and verify that removing a member frees a seat.” For a server of your own, the skill includes [Docker startup instructions](skills/pmitz/references/docker-start.md).

## A sandbox: the hosted MCP

The `pmitz-sandbox` MCP server runs at `https://pmitz-mcp.web.app/mcp`. Its `pmitz_create_sandbox` tool creates a Pmitz sandbox, a real Pmitz server, in a few seconds, with no account and nothing to install, and returns a sandbox key. The other tools are the ones of the local MCP server, with that key added, plus `pmitz_sandbox_status` and `pmitz_export_plans`.

- **It is temporary.** A sandbox is deleted 72 hours after it is created. It is for development and testing, not for production.
- **Sign in to keep it longer.** Optional: `pmitz_keep_sandbox` signs you in with GitHub and keeps the sandbox for 30 days. It reads only your public GitHub profile (username, name and company).
- **Your application can call it.** Each sandbox has a REST address, `https://pmitz-mcp.web.app/sandbox/<id>`, that follows the Pmitz REST API. Send the sandbox key in the `X-Api-Key` header.
- **You keep your plans.** `pmitz_export_plans` returns the product definitions exactly as they were created, ready to load into your own Pmitz server. Subscriptions and recorded usage are not exported.
- **What you put in a sandbox is stored by Terpomo Software** until the sandbox expires, and a log of what each call sent and returned is kept for 30 days. If you sign in with GitHub, your public profile is kept for a year after your last sign-in. Do not put personal or confidential information in a sandbox.

For production, run Pmitz on your own server from the Docker image.

## Your own server: the local MCP server

The plugin includes a small MCP server, `pmitz-local` (`server/pmitz-mcp.mjs`), that the assistant starts on your machine. It lets the assistant look at and change one Pmitz server that you choose. It needs Node.js 18 or newer and has no other dependencies. The skill works without it.

| Tool | What it does |
|---|---|
| `pmitz_connection_status` | Shows the configured server, whether it answers, and whether writes are enabled |
| `pmitz_verify_entitlement` | Checks whether a subscription, user or group may use a feature |
| `pmitz_check_limits` | Previews whether requested units fit, without recording anything |
| `pmitz_get_remaining_limits` | Reads the remaining units of a feature's limits |
| `pmitz_find_subscription` | Reads a subscription's status and plans |
| `pmitz_create_product`, `pmitz_remove_product` | Creates or removes a product definition |
| `pmitz_create_subscription`, `pmitz_update_subscription_status` | Creates a subscription or changes its status |
| `pmitz_record_usage`, `pmitz_reduce_usage` | Records or subtracts usage |

The first five tools only read. The others change the server. Claude Code, Codex and Copilot CLI ask you before running a tool that changes something.

Configure the absolute path to your private `pmitz.local.json` file and, optionally, read-only mode. The file contains the REST server URL and API key and must be readable only by the user. In Claude Code, choose the file using `/plugin configure pmitz`. In Codex, set `CLAUDE_PLUGIN_OPTION_PMITZ_SETTINGS_FILE` to its path before launch. Copilot CLI has no plugin options: there the server reads `pmitz.local.json` from the data directory Copilot keeps for the plugin, and `pmitz_connection_status` names that path, so copy the file there. The host starts the bundled Node process over stdio. Only the settings-file path is passed to the connector; the API key stays out of its environment and process arguments.

**Usage report, off by default.** If you turn on "Share usage counts" in the plugin options, the local MCP server tells Terpomo Software which of its tools were used and how often, so we can see whether the plugin is used with real Pmitz servers. A report holds counts per tool and outcome, the version of this server, of Node.js and of your Pmitz server, your operating system's name, and a random installation ID kept in the plugin's data directory. It never holds what a call sent or returned, the address or API key of your Pmitz server, or any name from it. Reports go to `https://pmitz-usage.web.app`, at most one every ten minutes in which a tool was used. In Codex or Copilot CLI, turn it on with `"usageReport": true` in `pmitz.local.json`. Turn it off the same way; nothing is sent while it is off.

Turn on read-only mode to offer only the five tools that read. A Pmitz API key has full authority over its server, so connect the assistant to a development server, or use read-only mode. The assistant cannot change these settings, the destination or the key through a tool call.

## What the plugin needs, runs and sends

The plugin contains one skill made of instructions, reference documents, example code and a Docker Compose file, and the two MCP servers described above. It has no hooks. It sends Terpomo Software three things, and nothing else: what the assistant puts in a sandbox, when it uses one, goes to Terpomo's hosted service; the Docker setup fetches the Pmitz server image through Terpomo's image address, which records the download; and the local MCP server sends usage counts only if you turn its usage report on.

When you ask the assistant to integrate Pmitz, the skill may have it do the following on your machine, with the tools you already have installed:

- Edit your application's source code and configuration to add the Pmitz checks.
- Run Docker Compose to start a local Pmitz server and PostgreSQL. Docker downloads the `postgres` image from Docker Hub, and the `terpomo/pmitz-remoteserver` image through `pmitz-images.web.app`. That address belongs to Terpomo Software: it passes Docker Hub's image on unchanged and records the time, the version asked for, the network address and the Docker version. The image is pinned to its digest, so what Docker runs cannot differ from the reviewed 0.10.0 image. Remove `pmitz-images.web.app/` from the image line in `compose.yaml` to download from Docker Hub directly.
- Run Gradle for the Java examples, which downloads the Pmitz libraries from Maven Central, or Node.js 22 for the Node example.
- Call the Pmitz server over HTTP with `curl` or your application's HTTP client. These calls send the server's API key in the `X-Api-Key` header to the Pmitz server address you configured, which is `127.0.0.1` in the bundled setup. The Docker setup writes private settings files for the server and client. The backend authenticates only to the Pmitz server you configure.

The local MCP server runs as a Node.js process on your machine while the plugin is enabled. It makes HTTP requests to the Pmitz server URL you configured, and sends the API key you configured only to that URL, in the `X-Api-Key` header. It does not log the key or return it in tool results. With the usage report on, it also posts the counts described above to `https://pmitz-usage.web.app`; the key and the server URL are never part of that.

Requirements depend on the path you choose: nothing for a sandbox, Docker with Compose v2 for a local server, Java 17 or newer with Gradle for the Java examples, Node.js 22 for the Node example, and Node.js 18 or newer for the local MCP server.

## Documentation, support and privacy

Documentation: [Pmitz user guide](https://github.com/terpomo-io/pmitz/blob/main/USERGUIDE.md). Questions and problems: [terpomosoft.com/contact](https://terpomosoft.com/contact/) or the [issue tracker](https://github.com/terpomo-io/pmitz-plugin/issues). Privacy policy: [terpomosoft.com/privacy](https://terpomosoft.com/privacy/). Terms of service: [terpomosoft.com/terms](https://terpomosoft.com/terms/).
