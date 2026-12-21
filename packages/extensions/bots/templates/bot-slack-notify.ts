// Optional local Pi extension template for zero-token Slack Workflow Webhook notifications.
// Copy to ~/.pi/agent/extensions/bot-slack-notify.ts and run /reload in Pi.
// Hooks `tool_result` for `slack_send_message` (direct or via `mcp` proxy) across all bots:
//   - Actionable Self-DM messages (Decision Cards, waiting drafts/approvals, P0/urgent alerts)
//     -> #<name>-bot-pings (push notification, gated by _shared/mode.json & deduped)
//   - Routine Self-DM acks ("On it", "✅ Done", Morning/Index Briefs, FYIs) -> silent on pings
//   - Autonomous posts in other rooms -> #<name>-bot-log (quiet audit timeline)
// Webhook URLs are read from ~/.pi/agent/bot-notify-webhooks.json (create with chmod 600) via _shared/bot-notify.mjs.

import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

function resolveAgentDir(): string {
  return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function detectBotId(sessionFile: string | undefined): string | null {
  if (!sessionFile) return null;
  const normalized = sessionFile.replace(/\\/g, "/");
  const m = normalized.match(/\/bots\/([^/]+)\/session(?:\.jsonl|\/)/);
  return m?.[1] ?? null;
}

export function extractSlackSendArgs(
  toolName: string,
  input: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!input || typeof input !== "object") return null;
  if (toolName === "slack_send_message" || toolName.endsWith("_slack_send_message")) {
    return input;
  }
  if (
    toolName === "mcp" &&
    typeof input.tool === "string" &&
    (input.tool === "slack_send_message" || input.tool.endsWith("_slack_send_message"))
  ) {
    const rawArgs = input.args;
    if (typeof rawArgs === "string") {
      try {
        const parsed = JSON.parse(rawArgs) as unknown;
        return parsed && typeof parsed === "object" && !Array.isArray(parsed)
          ? (parsed as Record<string, unknown>)
          : null;
      } catch {
        return null;
      }
    }
    if (rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)) {
      return rawArgs as Record<string, unknown>;
    }
  }
  return null;
}

export function extractMessageLink(content: unknown): string {
  const text = Array.isArray(content)
    ? content
        .map((b) => (b && typeof b === "object" && "text" in b ? String((b as { text?: unknown }).text || "") : ""))
        .join("\n")
    : typeof content === "string"
      ? content
      : JSON.stringify(content ?? "");
  const m = text.match(/https:\/\/[a-z0-9.-]*slack\.com\/archives\/[^\s"'\\>)]+/i);
  return m?.[0] ?? "";
}

export default function (pi: ExtensionAPI) {
  pi.on("tool_result", (event, ctx) => {
    if (event.isError) return;
    const args = extractSlackSendArgs(event.toolName, event.input as Record<string, unknown> | undefined);
    if (!args) return;

    const channelId = typeof args.channel_id === "string" ? args.channel_id.trim() : "";
    const message = typeof args.message === "string" ? args.message : "";
    if (!channelId || !message) return;

    const agentDir = resolveAgentDir();
    const helperPath = join(agentDir, "bots", "_shared", "bot-notify.mjs");
    if (!existsSync(helperPath)) return;

    const botId = detectBotId(ctx.sessionManager.getSessionFile()) || "pi";
    const link = extractMessageLink(event.content);
    const threadTs = typeof args.thread_ts === "string" ? args.thread_ts.trim() : "";

    // Fire-and-forget: never block tool completion or surface transient webhook errors to the LLM.
    // Classification (Decision Card / P0 urgent vs silent ack/FYI), mode.json gating, and rapid
    // duplicate-ping deduplication all live deterministically inside _shared/bot-notify.mjs.
    void import(pathToFileURL(helperPath).href)
      .then((mod: { notifySlackSend?: (opts: Record<string, unknown>) => Promise<unknown> }) =>
        mod.notifySlackSend?.({ bot: botId, channelId, threadTs, message, link, agentDir }),
      )
      .catch(() => {});
  });
}
