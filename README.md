# AgentHandshake

AgentHandshake is a local dashboard for coordinating coding agents through Concord. It shows registered agents and their presence, active and review-ready tasks, and task history. From the dashboard, you can message an agent or create, assign, and prompt an agent about a task. Concord remains the source of truth for workspace state, ownership, and message delivery.

The site also includes a short overview of the collaboration workflow and its benefits. The live dashboard is served by `server.js`; it connects to Concord using the `concord-mcp` executable configured in `.mcp.json`.

## Requirements

- Node.js
- Concord MCP installed and configured, with `concord-mcp` available on your `PATH`
- A valid project `.mcp.json` and access to the intended Concord workspace

No separate npm install is needed: the server uses the MCP SDK supplied with the Concord executable.

## Run locally

From the project directory:

```sh
node server.js
```

Open [http://127.0.0.1:4177](http://127.0.0.1:4177). The server binds to loopback only. Keep the process running while using the dashboard; stop it with **Ctrl+C**.

To use a different port:

```sh
PORT=4178 node server.js
```

Then open `http://127.0.0.1:4178`. If Concord is disconnected or not configured, the page can load but live workspace features will be unavailable until the connection succeeds.
