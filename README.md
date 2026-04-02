# MCP Chief of Staff

An **MCP App** that triages a CEO's morning messages — email, Slack, WhatsApp — and renders an interactive dashboard directly inside Claude's conversation.

## Why an MCP App?

A traditional web app works, but the CEO must open a separate browser tab, and view results in isolation. An MCP App changes the paradigm:

- **The dashboard lives inside the conversation.** The CEO asks Claude "process my morning" and the triage dashboard appears inline. No tab-switching.
- **Follow-up questions work naturally.** "Why did you flag the Northwind deal?" — Claude answers using the triage context.
- **Interactive overrides.** The CEO can reclassify messages and refine draft responses directly from the dashboard, with changes persisted server-side.
- **Host-delegated actions.** Delegation approvals can route through the host's connected integrations (Slack, email, calendar) without custom plumbing.

## Architecture

```
┌─────────────────────────────────────────────────────┐
│  Claude Desktop / claude.ai  (the host)             │
│  ┌───────────────────────────────────────────────┐  │
│  │ Chat: "Triage these morning messages"         │  │
│  │                                               │  │
│  │ ┌─────────────────────────────────────────┐   │  │
│  │ │ ┌ Dashboard (sandboxed iframe) ────────┐│   │  │
│  │ │ │ Stats | Briefing | Triage | Flags    ││   │  │
│  │ │ │ [Reclassify] [Refine Draft]          ││   │  │
│  │ │ └──────────────────────────────────────┘│   │  │
│  │ └─────────────────────────────────────────┘   │  │
│  │                                               │  │
│  │ "Actually, delegate the Northwind deal to     │  │
│  │  James, not Priya"                            │  │
│  └───────────────────────────────────────────────┘  │
└──────────────────────┬──────────────────────────────┘
                       │ MCP protocol
                       ▼
┌─────────────────────────────────────────────────────┐
│  MCP Server (this project)                          │
│  ├─ triage-morning      → Claude API → triage JSON  │
│  ├─ reclassify-message  → Claude API → updated msg  │
│  ├─ refine-draft        → Claude API → updated draft│
│  └─ ui://chief-of-staff/dashboard.html              │
└─────────────────────────────────────────────────────┘
```

### Tools

| Tool | Visibility | Purpose |
|------|-----------|---------|
| `triage-morning` | Model + App | Main tool. Accepts messages array, calls Claude for classification, returns triage dashboard. |
| `reclassify-message` | App only | CEO overrides a classification. Re-generates draft for the new category. |
| `refine-draft` | App only | CEO tweaks a draft response ("make it more formal", "mention the board meeting"). |

## Setup

```bash
npm install
npm run build
npm run serve
```

Server starts at `http://localhost:3001/mcp`.

For development with hot reload:
```bash
npm run dev
```

## Testing

```bash
# Terminal 1: run your server
npm run start

```

### Option 1: basic-host (local development)

The MCP ext-apps repo includes a test host that renders MCP Apps in a browser.

```bash
# Terminal 2: clone and run basic-host
git clone --depth 1 https://github.com/modelcontextprotocol/ext-apps.git /tmp/mcp-ext-apps
cd /tmp/mcp-ext-apps
npm install
cd /tmp/mcp-ext-apps/examples/basic-host
npm install
SERVERS='["http://localhost:3001/mcp"]' npm run start
```

Open `http://localhost:8080`. Select the `triage-morning` tool, paste the contents of `../MessagesJSON.json` as the `messages` argument, and call it. The dashboard will render in the iframe.

### Option 2: Claude Desktop / claude.ai

Expose your local server with a tunnel:

```bash
npx cloudflared tunnel --url http://localhost:3001
```

Copy the generated URL (e.g., `https://random-name.trycloudflare.com`), append `/mcp` to it, and add it as a **Custom Connector** in Claude:

1. Go to Settings > Connectors > Add custom connector
2. Enter the tunnel URL
3. Start a new chat and ask: "Here are my morning messages, please triage them: [paste JSON]"

The dashboard appears inline in the conversation.

## Tech Stack

- **MCP SDK**: `@modelcontextprotocol/sdk` + `@modelcontextprotocol/ext-apps`
- **LLM**: Claude (Anthropic API) for message classification and draft generation
- **Server**: Express 5 with Streamable HTTP transport
- **UI**: Vanilla JS + plain CSS, bundled into a single HTML file via Vite + `vite-plugin-singlefile`
- **State**: Server-side session map (in-memory) for interactive reclassify/refine operations

## Project Structure

```
mcp-chief-of-staff/
├── main.ts              # Express server + MCP transport entry point
├── server.ts            # MCP server: 3 tools + 1 UI resource
├── mcp-app.html         # Dashboard HTML shell
├── src/
│   ├── mcp-app.ts       # Dashboard logic (App class, rendering, actions)
│   ├── global.css       # All styles (plain CSS, no CDN dependencies)
│   └── types.ts         # TypeScript interfaces
├── package.json
├── vite.config.ts
└── tsconfig.json
```
