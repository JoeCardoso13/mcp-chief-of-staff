import {
  App,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
  type McpUiHostContext,
} from "@modelcontextprotocol/ext-apps";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
// @ts-ignore — CSS import handled by Vite
import "./global.css";

import type {
  Message,
  TriageResponse,
  TriagedMessage,
  TriageCategory,
  Flag,
} from "./types.js";

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------
let sessionId = "";
let messages: Message[] = [];
let triage: TriageResponse | null = null;
let activeTab: "briefing" | "triage" | "flags" = "briefing";
let filter: "all" | TriageCategory = "all";
const expandedIds = new Set<number>();
const loadingIds = new Set<number>();

// Reclassify/refine inline form state
let reclassifyingId: number | null = null;
let refiningId: number | null = null;

// ---------------------------------------------------------------------------
// App lifecycle
// ---------------------------------------------------------------------------
const appRoot = document.getElementById("app")!;

const app = new App({ name: "CEO Chief of Staff", version: "1.0.0" });

app.onteardown = async () => {
  return {};
};

app.ontoolinput = (_params) => {
  // Could show streaming input preview in future
};

app.ontoolresult = (result: CallToolResult) => {
  const data = result.structuredContent as Record<string, unknown> | null;
  if (!data) return;

  // Initial triage result — has full triage payload
  if (data.sessionId && data.triage) {
    sessionId = data.sessionId as string;
    messages = data.messages as Message[];
    triage = data.triage as TriageResponse;
    activeTab = "briefing";
    render();
    return;
  }

  // Reclassify / refine result — has a single updated TriagedMessage
  if (data.messageId != null && data.category && triage) {
    const updated = data as unknown as TriagedMessage;
    const idx = triage.triagedMessages.findIndex(
      (m) => m.messageId === updated.messageId,
    );
    if (idx >= 0) {
      triage.triagedMessages[idx] = updated;
    }
    loadingIds.delete(updated.messageId);
    render();
  }
};

app.onerror = console.error;

app.onhostcontextchanged = (ctx: McpUiHostContext) => {
  if (ctx.theme) applyDocumentTheme(ctx.theme);
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  if (ctx.styles?.css?.fonts) applyHostFonts(ctx.styles.css.fonts);
  if (ctx.safeAreaInsets) {
    appRoot.style.paddingTop = `${ctx.safeAreaInsets.top}px`;
    appRoot.style.paddingRight = `${ctx.safeAreaInsets.right}px`;
    appRoot.style.paddingBottom = `${ctx.safeAreaInsets.bottom}px`;
    appRoot.style.paddingLeft = `${ctx.safeAreaInsets.left}px`;
  }
};

// Connect LAST
app.connect().then(() => {
  const ctx = app.getHostContext();
  if (ctx) app.onhostcontextchanged!(ctx);
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
function formatTime(ts: string): string {
  return new Date(ts).toLocaleTimeString("en-US", {
    hour: "numeric",
    minute: "2-digit",
  });
}

function channelLabel(ch: string): string {
  return ch === "email" ? "Email" : ch === "slack" ? "Slack" : "WhatsApp";
}

function escapeHtml(s: string): string {
  const div = document.createElement("div");
  div.textContent = s;
  return div.innerHTML;
}

function findMessage(id: number): Message | undefined {
  return messages.find((m) => m.id === id);
}

// ---------------------------------------------------------------------------
// Actions
// ---------------------------------------------------------------------------
async function handleReclassify(
  messageId: number,
  newCategory: TriageCategory,
  delegateTo?: string,
  reason?: string,
) {
  loadingIds.add(messageId);
  reclassifyingId = null;
  render();

  try {
    const result = await app.callServerTool({
      name: "reclassify-message",
      arguments: {
        sessionId,
        messageId,
        newCategory,
        ...(delegateTo ? { delegateTo } : {}),
        ...(reason ? { reason } : {}),
      },
    });

    if (!result.isError && triage) {
      const updated = result.structuredContent as unknown as TriagedMessage;
      const idx = triage.triagedMessages.findIndex(
        (m) => m.messageId === messageId,
      );
      if (idx >= 0) triage.triagedMessages[idx] = updated;
    }
  } catch (e) {
    console.error("Reclassify failed:", e);
  }

  loadingIds.delete(messageId);
  render();
}

async function handleRefineDraft(messageId: number, instruction: string) {
  loadingIds.add(messageId);
  refiningId = null;
  render();

  try {
    const result = await app.callServerTool({
      name: "refine-draft",
      arguments: { sessionId, messageId, instruction },
    });

    if (!result.isError && triage) {
      const updated = result.structuredContent as unknown as TriagedMessage;
      const idx = triage.triagedMessages.findIndex(
        (m) => m.messageId === messageId,
      );
      if (idx >= 0) triage.triagedMessages[idx] = updated;
    }
  } catch (e) {
    console.error("Refine failed:", e);
  }

  loadingIds.delete(messageId);
  render();
}

// ---------------------------------------------------------------------------
// Render
// ---------------------------------------------------------------------------
function render() {
  if (!triage) return;

  const t = triage;
  const decideCount = t.triagedMessages.filter(
    (m) => m.category === "decide",
  ).length;
  const delegateCount = t.triagedMessages.filter(
    (m) => m.category === "delegate",
  ).length;
  const ignoreCount = t.triagedMessages.filter(
    (m) => m.category === "ignore",
  ).length;
  const criticalCount = t.triagedMessages.filter(
    (m) => m.urgency === "critical",
  ).length;

  const filtered =
    filter === "all"
      ? t.triagedMessages
      : t.triagedMessages.filter((m) => m.category === filter);

  appRoot.innerHTML = `
    ${renderHeader()}
    ${renderStats(decideCount, delegateCount, ignoreCount, criticalCount)}
    ${renderTabs()}
    <div id="tab-content"></div>
  `;

  const tabContent = document.getElementById("tab-content")!;

  if (activeTab === "briefing") {
    tabContent.innerHTML = renderBriefing(t.briefing);
  } else if (activeTab === "triage") {
    tabContent.innerHTML = renderTriageTab(filtered, t.triagedMessages.length);
    attachTriageListeners(filtered);
  } else {
    tabContent.innerHTML = renderFlags(t.flags);
  }

  attachTabListeners();
  attachFilterListeners();
}

function renderHeader(): string {
  return `
    <div class="header">
      <div class="header-icon">
        <svg fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="M3.75 13.5l10.5-11.25L12 10.5h8.25L9.75 21.75 12 13.5H3.75z" />
        </svg>
      </div>
      <div>
        <div class="header-title">AI Chief of Staff</div>
        <div class="header-subtitle">${messages.length} messages triaged</div>
      </div>
    </div>
  `;
}

function renderStats(
  decide: number,
  delegate: number,
  ignore: number,
  critical: number,
): string {
  return `
    <div class="stats-bar">
      <div class="stat-card">
        <div class="stat-value decide">${decide}</div>
        <div class="stat-label">Needs Decision</div>
      </div>
      <div class="stat-card">
        <div class="stat-value delegate">${delegate}</div>
        <div class="stat-label">Delegated</div>
      </div>
      <div class="stat-card">
        <div class="stat-value ignore">${ignore}</div>
        <div class="stat-label">Filtered</div>
      </div>
      <div class="stat-card">
        <div class="stat-value critical">${critical}</div>
        <div class="stat-label">Critical</div>
      </div>
    </div>
  `;
}

function renderTabs(): string {
  const tabs = [
    { id: "briefing", label: "Daily Briefing" },
    { id: "triage", label: "Triage" },
    {
      id: "flags",
      label: `Flags (${triage?.flags.length ?? 0})`,
    },
  ];
  return `
    <div class="tab-bar">
      ${tabs
        .map(
          (tab) =>
            `<button class="tab-btn${activeTab === tab.id ? " active" : ""}" data-tab="${tab.id}">${tab.label}</button>`,
        )
        .join("")}
    </div>
  `;
}

function renderBriefing(
  b: TriageResponse["briefing"],
): string {
  return `
    <div class="briefing-priority">
      <div class="briefing-priority-label">Top Priority</div>
      <div class="briefing-priority-text">${escapeHtml(b.topPriority)}</div>
    </div>
    <div class="card" style="padding: 16px; margin-bottom: 12px;">
      <div class="briefing-section-title" style="margin-bottom: 8px;">Morning Briefing</div>
      <div class="briefing-summary">${escapeHtml(b.summary)}</div>
    </div>
    <div class="briefing-grid">
      <div class="card" style="padding: 12px;">
        <div class="briefing-section-title">Key Decisions</div>
        <ul class="briefing-list">
          ${b.keyDecisions.map((d) => `<li>${escapeHtml(d)}</li>`).join("")}
        </ul>
      </div>
      <div class="card" style="padding: 12px;">
        <div class="briefing-section-title">Schedule Conflicts</div>
        <ul class="briefing-list">
          ${
            b.scheduleConflicts.length > 0
              ? b.scheduleConflicts
                  .map((c) => `<li>${escapeHtml(c)}</li>`)
                  .join("")
              : "<li>No conflicts detected</li>"
          }
        </ul>
      </div>
    </div>
  `;
}

function renderTriageTab(
  filtered: TriagedMessage[],
  total: number,
): string {
  const pills = [
    { id: "all", label: `All (${total})` },
    {
      id: "decide",
      label: `Decide (${triage!.triagedMessages.filter((m) => m.category === "decide").length})`,
    },
    {
      id: "delegate",
      label: `Delegate (${triage!.triagedMessages.filter((m) => m.category === "delegate").length})`,
    },
    {
      id: "ignore",
      label: `Ignore (${triage!.triagedMessages.filter((m) => m.category === "ignore").length})`,
    },
  ];

  return `
    <div class="filter-bar">
      ${pills
        .map(
          (p) =>
            `<button class="filter-pill${filter === p.id ? " active" : ""}" data-filter="${p.id}">${p.label}</button>`,
        )
        .join("")}
    </div>
    <div id="message-list">
      ${filtered.map((tm) => renderMessageCard(tm)).join("")}
    </div>
  `;
}

function renderMessageCard(tm: TriagedMessage): string {
  const msg = findMessage(tm.messageId);
  if (!msg) return "";

  const isExpanded = expandedIds.has(tm.messageId);
  const isLoading = loadingIds.has(tm.messageId);
  const isReclassifying = reclassifyingId === tm.messageId;
  const isRefining = refiningId === tm.messageId;

  return `
    <div class="card${tm.category === "decide" ? " decide-ring" : ""}${isLoading ? " card-loading" : ""}" data-msg-id="${tm.messageId}">
      <div class="msg-header" data-toggle="${tm.messageId}">
        <div class="cat-indicator">
          <div class="cat-dot ${tm.category}"></div>
          <span class="cat-label ${tm.category}">${tm.category}</span>
        </div>
        <div class="msg-content">
          <div class="msg-sender-row">
            <span class="msg-sender">${escapeHtml(msg.from)}</span>
            <span class="msg-channel">${channelLabel(msg.channel)}${msg.channel_name ? ` ${escapeHtml(msg.channel_name)}` : ""}</span>
            <span class="msg-time">${formatTime(msg.timestamp)}</span>
          </div>
          ${msg.subject ? `<div class="msg-subject">${escapeHtml(msg.subject)}</div>` : ""}
          <div class="msg-reason">${escapeHtml(tm.reason)}</div>
        </div>
        <div class="msg-badges">
          <span class="badge ${tm.urgency}">${tm.urgency}</span>
          ${tm.delegateTo ? `<span class="badge delegate-to">&rarr; ${escapeHtml(tm.delegateTo)}</span>` : ""}
        </div>
        <svg class="chevron${isExpanded ? " open" : ""}" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
          <path stroke-linecap="round" stroke-linejoin="round" d="M19.5 8.25l-7.5 7.5-7.5-7.5" />
        </svg>
      </div>
      ${isExpanded ? renderExpandedDetails(msg, tm, isReclassifying, isRefining) : ""}
    </div>
  `;
}

function renderExpandedDetails(
  msg: Message,
  tm: TriagedMessage,
  isReclassifying: boolean,
  isRefining: boolean,
): string {
  return `
    <div class="msg-details">
      <div class="msg-original">
        <div class="detail-label">Original Message</div>
        <div class="detail-text">${escapeHtml(msg.body)}</div>
      </div>
      ${
        tm.draftResponse
          ? `
        <div class="msg-draft">
          <div class="detail-label brand">${tm.category === "delegate" ? `Draft Handoff to ${escapeHtml(tm.delegateTo || "delegate")}` : "Draft Response"}</div>
          <div class="draft-box">
            <div class="detail-text">${escapeHtml(tm.draftResponse)}</div>
          </div>
        </div>
      `
          : ""
      }
      <div class="actions-bar">
        <button class="action-btn" data-reclassify="${tm.messageId}">
          ${isReclassifying ? "Cancel" : "Reclassify"}
        </button>
        ${
          tm.draftResponse
            ? `<button class="action-btn" data-refine="${tm.messageId}">
            ${isRefining ? "Cancel" : "Refine Draft"}
          </button>`
            : ""
        }
      </div>
      ${isReclassifying ? renderReclassifyForm(tm) : ""}
      ${isRefining ? renderRefineForm(tm) : ""}
    </div>
  `;
}

function renderReclassifyForm(tm: TriagedMessage): string {
  const categories: TriageCategory[] = ["decide", "delegate", "ignore"];
  return `
    <div class="inline-form" data-reclassify-form="${tm.messageId}">
      <select class="inline-select" id="reclass-cat-${tm.messageId}">
        ${categories
          .filter((c) => c !== tm.category)
          .map((c) => `<option value="${c}">${c}</option>`)
          .join("")}
      </select>
      <input class="inline-input" id="reclass-delegate-${tm.messageId}" placeholder="Delegate to (if delegate)" style="max-width:160px;" />
      <input class="inline-input" id="reclass-reason-${tm.messageId}" placeholder="Reason (optional)" />
      <button class="action-btn primary" data-submit-reclassify="${tm.messageId}">Apply</button>
    </div>
  `;
}

function renderRefineForm(tm: TriagedMessage): string {
  return `
    <div class="inline-form" data-refine-form="${tm.messageId}">
      <input class="inline-input" id="refine-instruction-${tm.messageId}" placeholder="e.g. make it more formal, mention the board meeting..." />
      <button class="action-btn primary" data-submit-refine="${tm.messageId}">Refine</button>
    </div>
  `;
}

function renderFlags(flags: Flag[]): string {
  if (flags.length === 0) {
    return `<div class="empty-state"><h2>No Flags</h2><p>Nothing flagged for your attention.</p></div>`;
  }

  return flags
    .map((flag) => {
      const relatedMsgs = flag.relatedMessageIds
        .map((id) => findMessage(id))
        .filter(Boolean) as Message[];

      return `
      <div class="flag-card ${flag.severity}">
        <div class="flag-severity">${flag.severity}</div>
        <div class="flag-title">${escapeHtml(flag.title)}</div>
        <div class="flag-desc">${escapeHtml(flag.description)}</div>
        ${
          relatedMsgs.length > 0
            ? `<div class="flag-related">Related: ${relatedMsgs.map((m) => escapeHtml(m.from) + (m.subject ? ` — ${escapeHtml(m.subject)}` : "")).join("; ")}</div>`
            : ""
        }
      </div>
    `;
    })
    .join("");
}

// ---------------------------------------------------------------------------
// Event listeners
// ---------------------------------------------------------------------------
function attachTabListeners() {
  document.querySelectorAll<HTMLButtonElement>(".tab-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      activeTab = btn.dataset.tab as typeof activeTab;
      render();
    });
  });
}

function attachFilterListeners() {
  document.querySelectorAll<HTMLButtonElement>(".filter-pill").forEach((btn) => {
    btn.addEventListener("click", () => {
      filter = btn.dataset.filter as typeof filter;
      render();
    });
  });
}

function attachTriageListeners(filtered: TriagedMessage[]) {
  // Toggle expand
  document
    .querySelectorAll<HTMLElement>("[data-toggle]")
    .forEach((el) => {
      el.addEventListener("click", () => {
        const id = parseInt(el.dataset.toggle!);
        if (expandedIds.has(id)) {
          expandedIds.delete(id);
          reclassifyingId = null;
          refiningId = null;
        } else {
          expandedIds.add(id);
        }
        render();
      });
    });

  // Reclassify toggle
  document
    .querySelectorAll<HTMLButtonElement>("[data-reclassify]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = parseInt(btn.dataset.reclassify!);
        reclassifyingId = reclassifyingId === id ? null : id;
        refiningId = null;
        render();
      });
    });

  // Refine toggle
  document
    .querySelectorAll<HTMLButtonElement>("[data-refine]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = parseInt(btn.dataset.refine!);
        refiningId = refiningId === id ? null : id;
        reclassifyingId = null;
        render();
      });
    });

  // Submit reclassify
  document
    .querySelectorAll<HTMLButtonElement>("[data-submit-reclassify]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = parseInt(btn.dataset.submitReclassify!);
        const cat = (
          document.getElementById(`reclass-cat-${id}`) as HTMLSelectElement
        ).value as TriageCategory;
        const delegateTo = (
          document.getElementById(
            `reclass-delegate-${id}`,
          ) as HTMLInputElement
        ).value.trim();
        const reason = (
          document.getElementById(
            `reclass-reason-${id}`,
          ) as HTMLInputElement
        ).value.trim();

        handleReclassify(
          id,
          cat,
          delegateTo || undefined,
          reason || undefined,
        );
      });
    });

  // Submit refine
  document
    .querySelectorAll<HTMLButtonElement>("[data-submit-refine]")
    .forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const id = parseInt(btn.dataset.submitRefine!);
        const instruction = (
          document.getElementById(
            `refine-instruction-${id}`,
          ) as HTMLInputElement
        ).value.trim();
        if (instruction) {
          handleRefineDraft(id, instruction);
        }
      });
    });

  // Prevent clicks in forms from toggling expand
  document
    .querySelectorAll<HTMLElement>(".inline-form, .actions-bar")
    .forEach((el) => {
      el.addEventListener("click", (e) => e.stopPropagation());
    });

  // unused parameter workaround — filtered used for future enhancements
  void filtered;
}
