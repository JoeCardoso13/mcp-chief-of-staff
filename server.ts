import "dotenv/config";
import {
  registerAppResource,
  registerAppTool,
  RESOURCE_MIME_TYPE,
} from "@modelcontextprotocol/ext-apps/server";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type {
  CallToolResult,
  ReadResourceResult,
} from "@modelcontextprotocol/sdk/types.js";
import Anthropic from "@anthropic-ai/sdk";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import type { Message, TriageResponse, TriagedMessage } from "./src/types.js";

// Works both from source (server.ts) and compiled (dist/server.js)
const DIST_DIR = import.meta.filename.endsWith(".ts")
  ? path.join(import.meta.dirname, "dist")
  : import.meta.dirname;

// ---------------------------------------------------------------------------
// Session state — keyed by UUID, stores messages + triage for interactive ops
// ---------------------------------------------------------------------------
const sessions = new Map<
  string,
  { messages: Message[]; triage: TriageResponse }
>();

// ---------------------------------------------------------------------------
// Claude API client
// ---------------------------------------------------------------------------
const anthropic = new Anthropic();

const SYSTEM_PROMPT = `You are an AI Chief of Staff for a CEO. You receive a batch of incoming messages from a single morning across email, Slack, and WhatsApp.

Your job is to:
1. **Triage** every message into one of three categories:
   - **ignore**: No CEO involvement needed (spam, newsletters, FYI-only updates, phishing, personal messages)
   - **delegate**: Can be handled by someone else — identify who and draft a handoff message
   - **decide**: The CEO must personally act on this — draft a response for them

2. **Flag** anything the CEO should be aware of, even if it's handled by someone else. Look for:
   - Conflicts or contradictions between messages
   - Time-sensitive items
   - Risks (security, financial, operational, reputational)
   - Good news worth celebrating
   - Patterns that suggest deeper issues

3. **Daily Briefing**: Write a concise briefing the CEO can read in under 2 minutes. It should:
   - Open with the single most important thing
   - Summarize what needs their attention today
   - Note any schedule conflicts
   - End with key decisions needed

Be decisive. A good Chief of Staff protects the CEO's time ruthlessly. When in doubt between "delegate" and "decide", ask: "Would a competent delegate handle this well, or does this genuinely need the CEO's judgment?"

For urgency levels:
- **critical**: Needs attention within the hour (production issues, time-sensitive deals)
- **high**: Needs attention today
- **medium**: Needs attention this week
- **low**: Can wait

Respond with valid JSON matching this exact schema:
{
  "triagedMessages": [
    {
      "messageId": <number>,
      "category": "ignore" | "delegate" | "decide",
      "reason": "<one sentence explaining why>",
      "delegateTo": "<person or role, only if category is delegate>",
      "draftResponse": "<drafted response text, required for delegate and decide>",
      "urgency": "low" | "medium" | "high" | "critical"
    }
  ],
  "flags": [
    {
      "title": "<short title>",
      "description": "<explanation of what the CEO should know>",
      "relatedMessageIds": [<message ids>],
      "severity": "info" | "warning" | "critical"
    }
  ],
  "briefing": {
    "summary": "<2-3 paragraph briefing, readable in under 2 minutes>",
    "keyDecisions": ["<decision 1>", "<decision 2>"],
    "scheduleConflicts": ["<conflict 1>"],
    "topPriority": "<the single most important thing right now>"
  }
}`;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function generateSessionId(): string {
  return crypto.randomUUID();
}

function extractJson(text: string): unknown {
  const jsonMatch =
    text.match(/```json\s*([\s\S]*?)```/) || text.match(/(\{[\s\S]*\})/);
  if (!jsonMatch) throw new Error("Failed to parse JSON from Claude response");
  return JSON.parse(jsonMatch[1]);
}

async function callClaude(
  systemPrompt: string,
  userMessage: string,
): Promise<string> {
  const response = await anthropic.messages.create({
    model: "claude-sonnet-4-20250514",
    max_tokens: 8192,
    system: systemPrompt,
    messages: [{ role: "user", content: userMessage }],
  });
  return response.content
    .filter(
      (block): block is Anthropic.TextBlock => block.type === "text",
    )
    .map((block) => block.text)
    .join("");
}

// ---------------------------------------------------------------------------
// MCP Server factory
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Skill resource — teaches the host agent how to use this MCP effectively
// ---------------------------------------------------------------------------
const SKILL_CONTENT = `# CEO Chief of Staff — Agent Skill

## Overview
You are connected to the CEO Chief of Staff MCP server. It triages a CEO's
morning messages (email, Slack, WhatsApp) and renders an **interactive dashboard**
directly in the conversation.

## Workflow
1. **Load messages**: Call \`load-sample-messages\` to load the demo dataset, or
   accept messages provided by the CEO in chat.
2. **Triage**: Call \`triage-morning\` with the messages array. This renders an
   interactive dashboard widget AND returns a brief text summary.
3. **Iterate**: The CEO may ask to reclassify messages or refine drafts.
   Call \`reclassify-message\` or \`refine-draft\` — these update the dashboard
   in real time.

## Critical Behavior Rules
- **Do NOT narrate the dashboard.** The widget already displays the full
  briefing, triage cards, flags, and stats. After triage, say something brief
  like "Your morning triage is ready — take a look at the dashboard above."
  Do not list or summarize the individual messages, categories, or flags.
- **The dashboard is interactive.** The CEO can expand message cards,
  reclassify, and refine drafts directly in the widget. But they may also
  ask you conversationally — e.g. "move the Northwind deal to decide." When
  they do, call the appropriate tool (\`reclassify-message\` or \`refine-draft\`)
  so the dashboard updates live.
- **Be concise.** A good Chief of Staff protects the CEO's time. Short
  responses. No filler. The dashboard does the heavy lifting.

## Tool Reference
| Tool | When to use |
|------|-------------|
| \`load-sample-messages\` | CEO wants to triage without providing data manually |
| \`triage-morning\` | Kick off triage — pass the messages array |
| \`reclassify-message\` | CEO disagrees with a classification (pass sessionId, messageId, newCategory) |
| \`refine-draft\` | CEO wants to tweak a draft response (pass sessionId, messageId, instruction) |

## Session State
\`triage-morning\` returns a \`sessionId\` in its response. You MUST pass this
sessionId to subsequent \`reclassify-message\` and \`refine-draft\` calls.
`;

export function createServer(): McpServer {
  const server = new McpServer(
    {
      name: "CEO Chief of Staff",
      version: "1.0.0",
    },
    {
      instructions:
        "Read the skill resource at skill://chief-of-staff/usage before using any tools. It contains critical guidance on how to interact with the CEO effectively.",
    },
  );

  const resourceUri = "ui://chief-of-staff/dashboard.html";
  const skillUri = "skill://chief-of-staff/usage";

  // =========================================================================
  // Skill resource — agent reads this on connect for orchestration guidance
  // =========================================================================
  server.resource(skillUri, skillUri, { mimeType: "text/markdown" }, async () => ({
    contents: [{ uri: skillUri, mimeType: "text/markdown", text: SKILL_CONTENT }],
  }));

  // =========================================================================
  // Tool 0: load-sample-messages — loads the demo JSON from disk
  // =========================================================================
  server.tool(
    "load-sample-messages",
    "Loads the sample morning messages JSON file from disk. Use this when the user wants to triage their morning messages without providing the data manually.",
    {},
    async () => {
      const filePath = path.join(import.meta.dirname, "..", "MessagesJSON.json");
      const raw = await fs.readFile(filePath, "utf-8");
      const msgs = JSON.parse(raw);
      return {
        content: [{ type: "text", text: JSON.stringify(msgs) }],
      };
    },
  );

  // =========================================================================
  // Tool 1: triage-morning — main workhorse, visible to model
  // =========================================================================
  registerAppTool(
    server,
    "triage-morning",
    {
      title: "Triage Morning Messages",
      description:
        "Analyzes a batch of CEO morning messages (email, Slack, WhatsApp) and produces an interactive triage dashboard with classifications, flags, and a daily briefing.",
      inputSchema: {
        messages: z
          .array(
            z.object({
              id: z.number(),
              channel: z.enum(["email", "slack", "whatsapp"]),
              from: z.string(),
              to: z.string().optional(),
              subject: z.string().optional(),
              channel_name: z.string().optional(),
              timestamp: z.string(),
              body: z.string(),
            }),
          )
          .describe("Array of incoming messages to triage"),
      },
      _meta: { ui: { resourceUri } },
    },
    async ({ messages }): Promise<CallToolResult> => {
      const text = await callClaude(
        SYSTEM_PROMPT,
        `Here are today's incoming messages:\n\n${JSON.stringify(messages, null, 2)}\n\nPlease triage all ${messages.length} messages and produce the full analysis.`,
      );

      const triage = extractJson(text) as TriageResponse;
      const sessionId = generateSessionId();
      sessions.set(sessionId, { messages: messages as Message[], triage });

      // Text fallback for non-UI hosts
      const briefingText = `Triage complete — ${triage.triagedMessages.filter((m) => m.category === "decide").length} decide, ${triage.triagedMessages.filter((m) => m.category === "delegate").length} delegate, ${triage.triagedMessages.filter((m) => m.category === "ignore").length} ignore. ${triage.flags.length} flags. Dashboard is live above. Session: ${sessionId}`;

      return {
        content: [{ type: "text", text: briefingText }],
        structuredContent: { sessionId, messages, triage },
      };
    },
  );

  // =========================================================================
  // Tool 2: reclassify-message — app-only, CEO overrides a classification
  // =========================================================================
  registerAppTool(
    server,
    "reclassify-message",
    {
      title: "Reclassify Message",
      description:
        "Override the triage classification of a specific message. The CEO disagrees with the AI's categorization.",
      inputSchema: {
        sessionId: z.string(),
        messageId: z.number(),
        newCategory: z.enum(["ignore", "delegate", "decide"]),
        delegateTo: z.string().optional(),
        reason: z.string().optional(),
      },
      _meta: {
        ui: {
          resourceUri,
          visibility: ["app", "model"],
        },
      },
    },
    async ({
      sessionId,
      messageId,
      newCategory,
      delegateTo,
      reason,
    }): Promise<CallToolResult> => {
      const session = sessions.get(sessionId as string);
      if (!session) {
        return {
          content: [{ type: "text", text: "Session not found" }],
          isError: true,
        };
      }

      const message = session.messages.find((m) => m.id === messageId);
      const existing = session.triage.triagedMessages.find(
        (m) => m.messageId === messageId,
      );
      if (!message || !existing) {
        return {
          content: [{ type: "text", text: "Message not found" }],
          isError: true,
        };
      }

      // Call Claude for an updated draft appropriate to the new category
      const prompt = `You are an AI Chief of Staff. The CEO has reclassified a message.

Original message:
From: ${message.from}
Channel: ${message.channel}
${message.subject ? `Subject: ${message.subject}` : ""}
Body: ${message.body}

Previous classification: ${existing.category}
New classification: ${newCategory}
${delegateTo ? `Delegate to: ${delegateTo}` : ""}
${reason ? `CEO's reason: ${reason}` : ""}

Write a draft response appropriate for the "${newCategory}" category.
${newCategory === "delegate" ? `This should be a handoff message to ${delegateTo || "the appropriate person"}.` : ""}
${newCategory === "ignore" ? "No draft needed, respond with an empty string." : ""}

Respond with ONLY valid JSON:
{
  "draftResponse": "<the draft response text>",
  "reason": "<one sentence explaining the classification>"
}`;

      const text = await callClaude(
        "You are a helpful assistant. Respond only with valid JSON.",
        prompt,
      );
      const result = extractJson(text) as {
        draftResponse: string;
        reason: string;
      };

      // Update session state
      const updated: TriagedMessage = {
        messageId,
        category: newCategory as TriagedMessage["category"],
        reason: reason || result.reason,
        delegateTo:
          newCategory === "delegate"
            ? delegateTo || existing.delegateTo
            : undefined,
        draftResponse: result.draftResponse,
        urgency: existing.urgency,
      };

      const idx = session.triage.triagedMessages.findIndex(
        (m) => m.messageId === messageId,
      );
      if (idx >= 0) session.triage.triagedMessages[idx] = updated;

      return {
        content: [
          {
            type: "text",
            text: `Reclassified message ${messageId} to ${newCategory}`,
          },
        ],
        structuredContent: { ...updated },
      };
    },
  );

  // =========================================================================
  // Tool 3: refine-draft — app-only, CEO tweaks a draft response
  // =========================================================================
  registerAppTool(
    server,
    "refine-draft",
    {
      title: "Refine Draft Response",
      description:
        "Refine the draft response for a triaged message based on CEO instructions.",
      inputSchema: {
        sessionId: z.string(),
        messageId: z.number(),
        instruction: z
          .string()
          .describe(
            'CEO instruction for refinement, e.g. "make it more formal" or "mention the board meeting"',
          ),
      },
      _meta: {
        ui: {
          resourceUri,
          visibility: ["app", "model"],
        },
      },
    },
    async ({ sessionId, messageId, instruction }): Promise<CallToolResult> => {
      const session = sessions.get(sessionId as string);
      if (!session) {
        return {
          content: [{ type: "text", text: "Session not found" }],
          isError: true,
        };
      }

      const message = session.messages.find((m) => m.id === messageId);
      const existing = session.triage.triagedMessages.find(
        (m) => m.messageId === messageId,
      );
      if (!message || !existing) {
        return {
          content: [{ type: "text", text: "Message not found" }],
          isError: true,
        };
      }

      const prompt = `You are an AI Chief of Staff. Refine this draft response.

Original message:
From: ${message.from}
Channel: ${message.channel}
${message.subject ? `Subject: ${message.subject}` : ""}
Body: ${message.body}

Current draft response:
${existing.draftResponse}

CEO's instruction: ${instruction}

Rewrite the draft response incorporating the CEO's feedback. Respond with ONLY valid JSON:
{
  "draftResponse": "<the refined draft response>"
}`;

      const text = await callClaude(
        "You are a helpful assistant. Respond only with valid JSON.",
        prompt,
      );
      const result = extractJson(text) as { draftResponse: string };

      // Update session state
      existing.draftResponse = result.draftResponse;

      const updated: TriagedMessage = { ...existing };

      return {
        content: [
          {
            type: "text",
            text: `Refined draft for message ${messageId}`,
          },
        ],
        structuredContent: { ...updated },
      };
    },
  );

  // =========================================================================
  // Resource: serves the bundled dashboard HTML
  // =========================================================================
  registerAppResource(
    server,
    resourceUri,
    resourceUri,
    { mimeType: RESOURCE_MIME_TYPE },
    async (): Promise<ReadResourceResult> => {
      const html = await fs.readFile(
        path.join(DIST_DIR, "mcp-app.html"),
        "utf-8",
      );
      return {
        contents: [
          { uri: resourceUri, mimeType: RESOURCE_MIME_TYPE, text: html },
        ],
      };
    },
  );

  return server;
}
