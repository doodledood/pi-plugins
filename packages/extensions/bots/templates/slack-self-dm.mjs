// Fast zero-token self-DM ("Hey Bot") CEO console & takeover trigger for Pi bots.
// Polls only the owner's private self-DM (~20s, fleet-leased across all open bots):
//   - Plain top-level messages stay untouched personal scratchpad notes ($0; default selfDmTopLevelReplyMaxAgeHours=0).
//   - "hey[,] bot ..." / "hey <bot> ..." chats directly in a thread (prefix-free follow-ups).
//   - Standalone "I'm back" / "status" / "mode ..." commands route cleanly to Chief of Staff.
//   - Open decisions from _shared/state/decisions.json are permanently pinned (never expire or evict).
//   - Replies inside 🤖 [<specialist>] or pinned decision threads route straight to that specialist
//     (queueing cleanly in its durable inbox even if offline; only falling back to defaultBotId if deleted).
//   - Bounded paginated catch-up (oldest + cursor) on both roots & thread replies; cursors advance ONLY after delivery.

import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, statSync } from "node:fs";
import { join } from "node:path";

const fresh = (rel) => {
  const u = new URL(rel, import.meta.url);
  const bust = new URL(import.meta.url).searchParams.get("t") || String(statSync(u).mtimeMs);
  return import(`${u.href}?t=${bust}`);
};
const {
  acquirePollLease,
  appendJsonlRolling,
  buildSlackPermalink,
  compareSlackTs,
  computeTickDeadlineMs,
  deliverToBot,
  extractSlackLinkTarget,
  extractSlackPaginationCursor,
  fetchSlackContext,
  isBotAuthoredText,
  listFleetBots,
  loadSlackConfig,
  parseChannelMessages,
  parseThreadMessages,
  readJsonSafe,
  releasePollLease,
  resolveBotsRoot,
  resolveModeTimeZone,
  runPiFlashJson,
  sendSelfDmMessage,
  slackTsToMs,
  writeJsonAtomic,
} = await fresh("./slack-core.mjs");
const {
  activateTakeover,
  buildTakeoverPrompt,
  classifyOwnerCommand,
  isPlainStopMessage,
  listActiveTakeovers,
  parseOwnerWakePhrase,
  resolveLinkScope,
  stopTakeover,
} = await fresh("./slack-takeover.mjs");
const {
  formatFleetModeStatus,
  parseModeCommand,
  prependFleetModeBanner,
  readFleetMode,
  resolveFleetMode,
  writeFleetMode,
} = await fresh("./fleet-mode.mjs");

let cachedDecisionsKey = "";
let cachedDecisionsMod = null;
async function loadDecisionsSafe() {
  const u = new URL("./decisions.mjs", import.meta.url);
  let key = "";
  try {
    const st = statSync(u);
    key = `${st.mtimeMs}:${st.size}`;
  } catch {
    cachedDecisionsKey = "";
    cachedDecisionsMod = null;
    return null;
  }
  if (cachedDecisionsKey === key && cachedDecisionsMod) return cachedDecisionsMod;
  try {
    const mod = await import(`${u.href}?t=${encodeURIComponent(key)}`);
    cachedDecisionsKey = key;
    cachedDecisionsMod = mod;
    return mod;
  } catch {
    return cachedDecisionsMod;
  }
}

const MAX_MAIN_SESSION_SCAN_BYTES = 1024 * 1024;
const MAX_SIDECAR_SESSION_SCAN_BYTES = 256 * 1024;
const MAX_SIDECAR_FILES_PER_BOT = 5;
const TOP_LEVEL_BURST_CONTINUATION_MS = 2 * 60 * 1000;
const MAX_CHANNEL_PAGES = 10;
const CHANNEL_PAGE_LIMIT = 50;
const MAX_THREAD_PAGES = 10;
const THREAD_PAGE_LIMIT = 100;

export const isBotAuthoredMessage = isBotAuthoredText;
export const parseSelfDmChannelMessages = parseChannelMessages;
export const matchWakePhrase = parseOwnerWakePhrase;

export function isoToSlackTs(iso) {
  if (!iso || typeof iso !== "string") return "";
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const sec = Math.floor(ms / 1000);
  const micros = Math.floor((ms % 1000) * 1000);
  return `${sec}.${String(micros).padStart(6, "0")}`;
}

export function computePinnedColdSeedTs({ threadTs = "", messages = [], surfacedAt = "" } = {}) {
  let latestBotTs = "";
  for (const m of messages) {
    if (!m?.ts || !isBotAuthoredText(m.text)) continue;
    if (!latestBotTs || compareSlackTs(m.ts, latestBotTs) > 0) latestBotTs = m.ts;
  }
  if (latestBotTs) {
    return threadTs && compareSlackTs(threadTs, latestBotTs) > 0 ? threadTs : latestBotTs;
  }
  const surfacedTs = isoToSlackTs(surfacedAt);
  if (surfacedTs) {
    return threadTs && compareSlackTs(threadTs, surfacedTs) > 0 ? threadTs : surfacedTs;
  }
  return threadTs || "";
}

export function parseStandaloneOwnerCommand(rawText) {
  const original = String(rawText || "").trim();
  if (!original || isBotAuthoredText(original)) return null;
  const stripped = original.replace(/^(?:<@[A-Z0-9]+(?:\|[^>]+)?>\s*)+/i, "").trim();
  if (!stripped || stripped.length > 140) return null;

  if (/^status[?!.]*$/i.test(stripped)) {
    return { kind: "status", body: stripped };
  }
  const mBack = /^(?:i(?:'|’)?m|i\s+am)\s+back(?:(?:\s*[!.,;:—–\-]\s*|\s+)([\s\S]*))?$/i.exec(stripped);
  if (mBack) {
    return { kind: "im_back", body: stripped, note: (mBack[1] || "").trim() };
  }
  return null;
}

export async function fetchChannelRootsPaginated(
  mcp,
  channelId,
  { oldest = "", limit = CHANNEL_PAGE_LIMIT, maxPages = MAX_CHANNEL_PAGES } = {},
) {
  const byTs = new Map();
  let cursor = "";
  const seenCursors = new Set();

  for (let page = 0; page < maxPages; page++) {
    const args = {
      channel_id: channelId,
      limit,
      response_format: "detailed",
      ...(oldest ? { oldest } : {}),
      ...(cursor ? { cursor } : {}),
    };
    const raw = await mcp.call("slack_read_channel", args, "slack");
    const msgs = parseChannelMessages(raw);
    let oldestInPage = "";
    for (const m of msgs) {
      if (!byTs.has(m.ts)) byTs.set(m.ts, m);
      if (!oldestInPage || compareSlackTs(m.ts, oldestInPage) < 0) oldestInPage = m.ts;
    }

    const nextCursor = extractSlackPaginationCursor(raw);
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    // Stop early if Slack/mock already reached messages at or before `oldest`.
    if (oldest && oldestInPage && compareSlackTs(oldestInPage, oldest) <= 0) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return [...byTs.values()].sort((a, b) => compareSlackTs(a.ts, b.ts));
}

export async function fetchThreadMessagesPaginated(
  mcp,
  channelId,
  threadTs,
  { limit = THREAD_PAGE_LIMIT, maxPages = MAX_THREAD_PAGES } = {},
) {
  let parent = null;
  const repliesByTs = new Map();
  let cursor = "";
  const seenCursors = new Set();

  for (let page = 0; page < maxPages; page++) {
    const args = {
      channel_id: channelId,
      message_ts: threadTs,
      limit,
      response_format: "detailed",
      ...(cursor ? { cursor } : {}),
    };
    const raw = await mcp.call("slack_read_thread", args, "slack");
    const msgs = parseThreadMessages(raw);
    for (const m of msgs) {
      if (m.isParent) {
        if (!parent) parent = m;
      } else if (!repliesByTs.has(m.ts)) {
        repliesByTs.set(m.ts, m);
      }
    }

    const nextCursor = extractSlackPaginationCursor(raw);
    if (!nextCursor || seenCursors.has(nextCursor)) break;
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  const replies = [...repliesByTs.values()].sort((a, b) => compareSlackTs(a.ts, b.ts));
  return parent ? [parent, ...replies] : replies;
}

function readBoundedTail(filePath, fileSize, maxBytes) {
  if (fileSize <= maxBytes) return readFileSync(filePath, "utf8");
  const startOffset = fileSize - maxBytes;
  const buf = Buffer.allocUnsafe(maxBytes);
  const fd = openSync(filePath, "r");
  let totalRead = 0;
  try {
    while (totalRead < maxBytes) {
      const n = readSync(fd, buf, totalRead, maxBytes - totalRead, startOffset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
  } finally {
    closeSync(fd);
  }
  const raw = buf.subarray(0, totalRead).toString("utf8");
  const firstNewline = raw.indexOf("\n");
  return firstNewline >= 0 ? raw.slice(firstNewline + 1) : "";
}

function collectBotSessionFilesForAttribution(botDir) {
  const files = [];
  const tryRegular = (p) => {
    if (!existsSync(p)) return null;
    try {
      const st = lstatSync(p);
      return !st.isSymbolicLink() && st.isFile() ? { path: p, stat: st } : null;
    } catch {
      return null;
    }
  };
  const main = tryRegular(join(botDir, "session.jsonl"));
  if (main) files.push({ ...main, maxBytes: MAX_MAIN_SESSION_SCAN_BYTES });

  const sidecars = [];
  for (const dir of [join(botDir, "session"), join(botDir, "session", "workers")]) {
    if (!existsSync(dir)) continue;
    let dirSt;
    try {
      dirSt = lstatSync(dir);
    } catch {
      continue;
    }
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) continue;
    let entries = [];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!name.endsWith(".jsonl")) continue;
      const hit = tryRegular(join(dir, name));
      if (hit) sidecars.push({ ...hit, maxBytes: MAX_SIDECAR_SESSION_SCAN_BYTES });
    }
  }
  sidecars.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
  files.push(...sidecars.slice(0, MAX_SIDECAR_FILES_PER_BOT));
  return files;
}

function isSlackSendToolResult(msg) {
  if (!msg || msg.role !== "toolResult" || msg.isError) return false;
  const names = [msg.toolName, msg.details?.tool, msg.details?.canonicalTool].filter(
    (v) => typeof v === "string" && v.length > 0,
  );
  return names.some((n) => n === "slack_send_message" || n.endsWith("_slack_send_message"));
}

function extractToolResultTexts(msg) {
  const texts = [];
  const pushContent = (content) => {
    if (typeof content === "string") {
      if (content) texts.push(content);
      return;
    }
    if (Array.isArray(content)) {
      for (const block of content) {
        if (block && typeof block === "object" && typeof block.text === "string" && block.text) {
          texts.push(block.text);
        }
      }
    }
  };
  pushContent(msg?.content);
  pushContent(msg?.details?.mcpResult?.content);
  return texts;
}

function toolResultMatchesSentMessage(msg, { channelId = "", messageTs = "" } = {}) {
  if (!messageTs || !isSlackSendToolResult(msg)) return false;
  const wantChannel = String(channelId || "").trim().toUpperCase();
  for (const raw of extractToolResultTexts(msg)) {
    for (const m of raw.matchAll(/https?:\/\/[a-z0-9.-]*slack\.com\/archives\/([A-Z0-9]+)\/p(\d{10})(\d{6})(?!\d)/gi)) {
      const linkChannel = m[1].toUpperCase();
      const linkTs = `${m[2]}.${m[3]}`;
      if (linkTs === messageTs && (!wantChannel || linkChannel === wantChannel)) return true;
    }
    const trimmed = raw.trim();
    if (trimmed.startsWith("{")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          const ctxObj = parsed.message_context && typeof parsed.message_context === "object" ? parsed.message_context : null;
          const gotTs = String(ctxObj?.message_ts || parsed.message_ts || parsed.ts || "").trim();
          const gotChannel = String(ctxObj?.channel_id || parsed.channel_id || parsed.channel || "").trim().toUpperCase();
          if (gotTs === messageTs && (!wantChannel || !gotChannel || gotChannel === wantChannel)) return true;
        }
      } catch {}
    }
  }
  return false;
}

export function findBotWhoSentSlackMessage(botsRoot, bots, { channelId = "", messageTs = "" } = {}) {
  if (!botsRoot || !messageTs || !Array.isArray(bots) || bots.length === 0) return null;
  const permalinkToken = `p${String(messageTs).replace(".", "")}`;
  for (const bot of bots) {
    if (!bot?.id) continue;
    const botDir = bot.dir || join(botsRoot, bot.id);
    for (const file of collectBotSessionFilesForAttribution(botDir)) {
      let tail = "";
      try {
        tail = readBoundedTail(file.path, file.stat.size, file.maxBytes);
      } catch {
        continue;
      }
      if (!tail || (!tail.includes(messageTs) && !tail.includes(permalinkToken))) continue;
      for (const line of tail.split("\n")) {
        if (!line || (!line.includes(messageTs) && !line.includes(permalinkToken))) continue;
        try {
          const entry = JSON.parse(line);
          if (entry?.type === "message" && toolResultMatchesSentMessage(entry.message, { channelId, messageTs })) {
            return bot.id;
          }
        } catch {}
      }
    }
  }
  return null;
}

export function resolveBotPostOwner({
  text = "",
  channelId = "",
  messageTs = "",
  botsRoot = "",
  bots = [],
  defaultBotId = "chief-of-staff",
} = {}) {
  const validIds = new Set((bots || []).map((b) => b.id));
  const firstLine = String(text || "")
    .split(/\r?\n/)
    .find((line) => line.trim().length > 0) || "";
  const taggedId = firstLine.match(/^[ \t]*(?::robot_face:|🤖)[ \t]*[*_~]*\[([a-z0-9_-]+)\]/i)?.[1]?.toLowerCase();
  if (taggedId && validIds.has(taggedId)) {
    return { botId: taggedId, attributed: true, source: "tag" };
  }
  const sessionBotId = findBotWhoSentSlackMessage(botsRoot, bots, { channelId, messageTs });
  if (sessionBotId && validIds.has(sessionBotId)) {
    return { botId: sessionBotId, attributed: true, source: "session" };
  }
  return { botId: defaultBotId || "chief-of-staff", attributed: false, source: "default" };
}

function findTopLevelReplyTarget(rootMsgs, idx, { ownerId, bots, activeThreads, topLevelReplyTtlMs, burstContinuationMs }) {
  if (topLevelReplyTtlMs <= 0 || idx <= 0) return null;
  const msg = rootMsgs[idx];
  const msgTsMs = slackTsToMs(msg.ts);
  const prev = rootMsgs[idx - 1];
  if (!prev || prev.senderId !== ownerId) return null;

  if (isBotAuthoredText(prev.text)) {
    if (Number(prev.threadReplyCount || 0) > 0) return null;
    const prevInfo = activeThreads[prev.ts];
    if (prevInfo?.topLevelAnswered || prevInfo?.ownerReplied) return null;
    const prevTsMs = slackTsToMs(prev.ts);
    const gapMs = prevTsMs > 0 && msgTsMs >= prevTsMs ? msgTsMs - prevTsMs : Number.POSITIVE_INFINITY;
    if (gapMs > topLevelReplyTtlMs) return null;
    return { kind: "bot_post", botPost: prev, botPostInfo: prevInfo || null };
  }

  let curIdx = idx;
  for (let steps = 0; steps < 5 && curIdx > 0; steps++) {
    const candidate = rootMsgs[curIdx - 1];
    if (!candidate || candidate.senderId !== ownerId || isBotAuthoredText(candidate.text)) break;
    const curMs = slackTsToMs(rootMsgs[curIdx].ts);
    const candMs = slackTsToMs(candidate.ts);
    if (!(candMs > 0 && curMs >= candMs && curMs - candMs <= burstContinuationMs)) break;

    const candInfo = activeThreads[candidate.ts];
    if (candInfo?.fromBotPostTs) {
      if (candInfo.ownerReplied || msgTsMs - candMs > burstContinuationMs) return null;
      return { kind: "burst_continuation", anchorMsg: candidate, anchorInfo: candInfo };
    }
    if (parseOwnerWakePhrase(candidate.text, bots)) break;
    curIdx--;
  }
  return null;
}

export async function routeWithFlash(promptText, bots, config, signal, deps = {}) {
  const defaultBotId = config.defaultBotId || "chief-of-staff";
  const validBotIds = new Set(bots.map((b) => b.id));
  const totalBudgetMs = deps.totalBudgetMs ?? 35_000;
  if (!config.triage?.enabled || bots.length <= 1 || !promptText || totalBudgetMs < 5_000) {
    return { targetBotId: defaultBotId, usedFlash: false };
  }

  const rosterLines = bots.map((b) => {
    const hint = config.routingHints?.[b.id] ? ` | Hint: ${config.routingHints[b.id]}` : "";
    return `- ${b.id} (${b.name}): ${b.role}${hint}`;
  });
  try {
    const { text } = await runPiFlashJson({
      sysPrompt: `Route the owner's self-DM request to the single best bot ID from the roster. Default to "${defaultBotId}" for general/ambiguous/test pings or cross-domain asks. Reply ONLY with JSON: {"targetBot":"<botId>","reason":"<short>"}`,
      userPrompt: `Bots:\n${rosterLines.join("\n")}\n\nRequest:\n${promptText.slice(0, 1200)}`,
      config,
      signal,
      maxTimeoutMs: 35_000,
      totalBudgetMs,
      perAttemptMaxMs: deps.perAttemptMaxMs ?? 18_000,
      ...(typeof deps.invoke === "function" ? { invoke: deps.invoke } : {}),
      ...(typeof deps.wallNow === "function" ? { now: deps.wallNow } : {}),
    });
    const m = text.trim().replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").match(/\{[\s\S]*\}/);
    if (m) {
      const parsed = JSON.parse(m[0]);
      if (parsed?.targetBot && validBotIds.has(parsed.targetBot)) {
        return { targetBotId: parsed.targetBot, reason: parsed.reason || "", usedFlash: true };
      }
    }
  } catch {}
  return { targetBotId: defaultBotId, usedFlash: false };
}

export function formatSelfDmPrompt({
  channelId,
  threadTs,
  messageTs,
  body,
  rawText,
  isFollowUp = false,
  isTopLevelReply = false,
  commandKind = "",
  decisionId = "",
  threadContext = "",
  ownerName = "the owner",
  workspaceUrl = "",
}) {
  const permalink = buildSlackPermalink(workspaceUrl, channelId, messageTs, threadTs);
  const modeLabel =
    commandKind === "im_back"
      ? "owner 'I'm back' re-entry command"
      : commandKind === "status"
        ? "owner 'status' command"
        : isFollowUp
          ? "thread follow-up"
          : isTopLevelReply
            ? "top-level reply to recent bot post"
            : "new 'hey bot' chat";

  let extraPolicy = "";
  if (commandKind === "im_back") {
    extraPolicy =
      " Re-entry protocol: ensure away mode is normal, fan out one silent live-verification request to active domain bots (update `_shared/state/decisions.json`, no text walls), then post ONE ranked top-5 Index Brief linking to each decision's own thread (deferring weekly housekeeping until live priorities settle).";
  } else if (commandKind === "status") {
    extraPolicy =
      " Status protocol: run `node ~/.pi/agent/bots/_shared/decisions.mjs list` and reply concisely in this thread with ONLY open decisions (top 5 + `+ N more queued` + thread links).";
  } else if (decisionId) {
    extraPolicy = ` Decision context: this thread is pinned to open decision \`${decisionId}\`. Reply with a crisp 1-line \`🤖 On it — ...\` ack when acting, then one \`🤖 ✅ Done: ...\` closing line and close the decision via \`_shared/decisions.mjs close --id ${decisionId}\` once resolved.`;
  } else if (isTopLevelReply) {
    extraPolicy =
      " Note: Sent at top level right after your unanswered post below (no explicit 'hey bot') — if it looks like an unrelated personal scratchpad note or bookmark rather than a reply to your post, stay silent (do not reply in Slack).";
  }

  return [
    `### Slack Self-DM from ${ownerName} (${modeLabel})`,
    `Channel: ${channelId} | Thread TS: ${threadTs}${permalink ? ` | Link: ${permalink}` : ""}${decisionId ? ` | Decision: ${decisionId}` : ""}`,
    `Policy: This message is from **${ownerName}** in their private self-DM. Reply directly back in this Slack thread using \`slack_send_message(channel_id="${channelId}", thread_ts="${threadTs}", message="🤖 ...")\` (channel affinity — concise for mobile). If ${ownerName} explicitly directs you to answer/reply to an internal message, send the factual reply directly with \`🤖\` and report the link back here; still pause and ask before destructive/irreversible actions or external/commitment/delicate sends.${extraPolicy}`,
    "",
    `**${ownerName} wrote:**`,
    body || rawText,
    ...(threadContext ? ["", "**Recent thread context:**", threadContext.slice(0, 3000)] : []),
  ].join("\n");
}

async function handleSelfDmStop({ cmd, botsRoot, channelId, msgTs, mcp, nowMs, botId = "chief-of-staff" }) {
  let ack;
  if (cmd.stopAll) {
    const res = stopTakeover({ botsRoot, stopAll: true, mute: false, nowMs });
    ack = res.removedRules.length || res.removedWatches.length
      ? `🤖 Stopped all active autonomous watches (removed ${res.removedRules.length} rule(s) and ${res.removedWatches.length} watch(es)).`
      : "🤖 No active autonomous watches to stop.";
  } else if (cmd.linkTarget) {
    const scope = await resolveLinkScope(cmd.linkTarget, mcp);
    const res = stopTakeover({ botsRoot, channelId: scope.channelId, threadTs: scope.threadTs, mute: true, nowMs });
    ack = `🤖 Stopped — revoked ${res.removedRules.length} rule(s), removed ${res.removedWatches.length} watch(es), and muted ${cmd.linkTarget.link}.`;
  } else {
    const active = listActiveTakeovers(botsRoot, nowMs);
    if (active.length === 0) ack = "🤖 No active autonomous watches to stop.";
    else if (active.length === 1) {
      const one = active[0];
      stopTakeover({ botsRoot, channelId: one.channelId, threadTs: one.threadTs, mute: true, nowMs });
      ack = `🤖 Stopped *${one.botId}* on \`${one.channelId}${one.threadTs ? `/${one.threadTs}` : ""}\` — rule revoked, watch removed, and muted.`;
    } else {
      const list = active.map((a) => `• *${a.botId}* on \`${a.channelId}${a.threadTs ? `/${a.threadTs}` : ""}\` (expires ${a.expiresAt})`).join("\n");
      ack = `🤖 Multiple active autonomous watches — pass a link or say \`hey bot stop all\`:\n${list}`;
    }
  }
  await sendSelfDmMessage(mcp, channelId, ack, msgTs, { bot: botId, botsRoot, nowMs });
}

async function applySelfDmModeCommand({ modeCmd, currentMode, botsRoot, channelId, threadTs, mcp, nowMs, modeTimeZone, botId }) {
  if (modeCmd.action === "status") {
    const ack = formatFleetModeStatus(currentMode, modeTimeZone);
    await sendSelfDmMessage(mcp, channelId, ack, threadTs, { bot: botId, botsRoot, nowMs });
    return { mode: currentMode, kind: "deterministic_mode_status" };
  }
  const spec =
    modeCmd.mergeCurrent && !currentMode.isNormal
      ? {
          mode: "custom",
          notify: currentMode.notify,
          outbound: currentMode.outbound,
          execution: currentMode.execution,
          ...(currentMode.until ? { until: currentMode.until } : {}),
          ...(currentMode.note ? { note: currentMode.note } : {}),
          ...(currentMode.dailySpendCapUsd != null ? { dailySpendCapUsd: currentMode.dailySpendCapUsd } : {}),
          ...(currentMode.bots && Object.keys(currentMode.bots).length > 0 ? { bots: currentMode.bots } : {}),
          ...modeCmd.spec,
        }
      : modeCmd.spec;
  const nextMode = writeFleetMode(botsRoot, spec, nowMs);
  const ack = formatFleetModeStatus(nextMode, modeTimeZone, { updated: true });
  await sendSelfDmMessage(mcp, channelId, ack, threadTs, { bot: botId, botsRoot, nowMs });
  return { mode: nextMode, kind: "deterministic_mode_set" };
}

export async function run(ctx, deps = {}) {
  const botsRoot = resolveBotsRoot(ctx);
  const stateDir = join(botsRoot, "_shared", "state");
  const statePath = join(stateDir, "slack-self-dm-state.json");
  const lockPath = join(stateDir, "slack-self-dm.lock");
  const config = loadSlackConfig(botsRoot);
  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const wallNow = typeof deps.wallNow === "function" ? deps.wallNow : Date.now;
  const tickDeadlineMs = computeTickDeadlineMs(ctx, deps, 60_000);
  const isManual = Boolean(ctx.force || ctx.manual);

  if (!acquirePollLease(lockPath, ctx.bot.id, nowMs, 90_000)) return;
  try {
    const state = {
      initialized: false,
      lastPollAtMs: 0,
      lastPollByBot: "",
      lastRootTs: "",
      activeThreads: {},
      ...readJsonSafe(statePath, {}),
    };
    if (state.initialized && !isManual && nowMs - Number(state.lastPollAtMs || 0) < (config.selfDmMinPollIntervalMs ?? 18_000)) return;

    const { selfDmChannelId: channelId, ownerUserId: ownerId, ownerName, workspaceUrl } = config;
    if (!channelId || !ownerId) {
      throw new Error(
        `Missing selfDmChannelId or ownerUserId in ${join(botsRoot, "_shared", "slack-inbox.config.json")}. Set both to enable self-DM chat.`,
      );
    }

    const rootMsgs = state.initialized
      ? await fetchChannelRootsPaginated(ctx.mcp, channelId, { oldest: state.lastRootTs })
      : await fetchChannelRootsPaginated(ctx.mcp, channelId, { limit: 20, maxPages: 1 });
    const newestRootTs = rootMsgs.at(-1)?.ts || "";

    if (!state.initialized) {
      state.initialized = true;
      state.lastPollAtMs = nowMs;
      state.lastPollByBot = ctx.bot.id;
      state.lastRootTs = newestRootTs || `${Math.floor(nowMs / 1000)}.000000`;
      writeJsonAtomic(statePath, state);
      await ctx.saveState({ initialized: true, lastPollAt: new Date(nowMs).toISOString(), lastPollByBot: ctx.bot.id });
      return;
    }

    const bots = listFleetBots(ctx, botsRoot);
    const deliveries = [];
    const errors = [];
    const defaultBotId = config.defaultBotId || "chief-of-staff";
    let fleetMode = readFleetMode(botsRoot, nowMs);
    const modeTimeZone = resolveModeTimeZone(config);
    const userThreadTtlMs = (config.selfDmThreadMaxAgeHours || 24) * 3600 * 1000;
    const botPostTtlMs = (config.selfDmBotPostMaxAgeHours || 4) * 3600 * 1000;
    const rawTopLevelHours = config.selfDmTopLevelReplyMaxAgeHours;
    const topLevelReplyHours =
      rawTopLevelHours === undefined || rawTopLevelHours === null ? 0 : Math.max(0, Number(rawTopLevelHours) || 0);
    const topLevelReplyTtlMs = topLevelReplyHours * 3600 * 1000;
    const maxActiveThreads = Math.max(1, Number(config.selfDmMaxActiveThreads || 10));
    const rootByTs = new Map(rootMsgs.map((m) => [m.ts, m]));

    // Merge permanently pinned open decisions from _shared/state/decisions.json
    const decMod = await loadDecisionsSafe();
    const pinnedList = decMod?.getOpenPinnedThreads ? decMod.getOpenPinnedThreads(botsRoot) : [];
    const pinnedByTs = new Map(pinnedList.map((p) => [p.threadTs, p]));
    for (const p of pinnedList) {
      const existing = state.activeThreads[p.threadTs];
      if (existing) {
        existing.pinned = true;
        existing.decisionId = p.decisionId;
        existing.botId = p.ownerBot;
        existing.attributed = true;
      } else {
        state.activeThreads[p.threadTs] = {
          kind: "decision",
          botId: p.ownerBot,
          attributed: true,
          pinned: true,
          decisionId: p.decisionId,
          lastTs: "",
          replyCount: 0,
          threadLatest: "",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          expiresAtMs: Number.MAX_SAFE_INTEGER,
        };
      }
    }
    // A closed decision's thread stays open for follow-ups, counted from the close: its earlier expiry
    // was never extended while pinned, so reusing it would drop the thread at once.
    for (const [ts, info] of Object.entries(state.activeThreads)) {
      if (info.pinned && !pinnedByTs.has(ts)) {
        info.pinned = false;
        info.updatedAtMs = nowMs;
        info.expiresAtMs = nowMs + userThreadTtlMs;
      }
    }

    const deliverSelfDm = (targetBotId, message) =>
      deliverToBot({
        targetBotId,
        runningBotId: ctx.bot.id,
        bots,
        emit: (m) => ctx.emit(m),
        sendToBot: ctx.sendToBot,
        message,
        priority: "now",
        nowMs,
        fromName: "slack-self-dm",
        queueIfOffline: true,
        fallbackBotId: defaultBotId,
      });

    const advanceRootCursor = (ts) => {
      if (ts && (!state.lastRootTs || compareSlackTs(ts, state.lastRootTs) > 0)) {
        state.lastRootTs = ts;
      }
    };

    const collectBurst = (startIdx) => {
      const burstMsgs = [rootMsgs[startIdx]];
      let endIdx = startIdx;
      while (endIdx + 1 < rootMsgs.length) {
        const next = rootMsgs[endIdx + 1];
        if (next.senderId !== ownerId || isBotAuthoredText(next.text) || parseOwnerWakePhrase(next.text, bots) || parseStandaloneOwnerCommand(next.text)) break;
        const prevMs = slackTsToMs(burstMsgs.at(-1).ts);
        const nextMs = slackTsToMs(next.ts);
        if (!(prevMs > 0 && nextMs >= prevMs && nextMs - prevMs <= TOP_LEVEL_BURST_CONTINUATION_MS)) break;
        burstMsgs.push(next);
        endIdx++;
      }
      return { burstMsgs, endIdx, combinedText: burstMsgs.map((m) => m.text).join("\n\n"), latestMsg: burstMsgs.at(-1) };
    };

    // 1. New top-level self-DM messages (deliver-before-advance cursor!)
    let rootFailure = null;
    for (let i = 0; i < rootMsgs.length; i++) {
      const msg = rootMsgs[i];
      if (state.lastRootTs && compareSlackTs(msg.ts, state.lastRootTs) <= 0) continue;
      if (msg.senderId !== ownerId) {
        advanceRootCursor(msg.ts);
        continue;
      }

      try {
        if (isBotAuthoredText(msg.text)) {
          if (!state.activeThreads[msg.ts]) {
            const resolved = resolveBotPostOwner({ text: msg.text, channelId, messageTs: msg.ts, botsRoot, bots, defaultBotId });
            let linkedTarget = null;
            if (/autonomous Q&A|took over|handed off/i.test(msg.text)) {
              const lt = extractSlackLinkTarget(msg.text);
              if (lt) linkedTarget = { ...(await resolveLinkScope(lt, ctx.mcp)), link: lt.link };
            }
            state.activeThreads[msg.ts] = {
              kind: "bot_post",
              botId: resolved.botId,
              attributed: resolved.attributed,
              lastTs: msg.ts,
              replyCount: 0,
              threadLatest: "",
              ...(linkedTarget ? { linkedTarget } : {}),
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
              expiresAtMs: nowMs + botPostTtlMs,
            };
          }
          advanceRootCursor(msg.ts);
          continue;
        }

        const wake = parseOwnerWakePhrase(msg.text, bots);
        if (!wake) {
          // Standalone deterministic mode command (e.g. "mode focus 2h", "mode normal")
          const strippedRoot = String(msg.text || "").replace(/^(?:<@[A-Z0-9]+(?:\|[^>]+)?>\s*)+/i, "").trim();
          const standaloneModeCmd = parseModeCommand(strippedRoot, nowMs, modeTimeZone);
          if (standaloneModeCmd) {
            const res = await applySelfDmModeCommand({
              modeCmd: standaloneModeCmd,
              currentMode: fleetMode,
              botsRoot,
              channelId,
              threadTs: msg.ts,
              mcp: ctx.mcp,
              nowMs,
              modeTimeZone,
              botId: defaultBotId,
            });
            fleetMode = res.mode;
            deliveries.push({ threadTs: msg.ts, mode: res.kind, fleetMode: fleetMode.mode });
            advanceRootCursor(msg.ts);
            continue;
          }

          // Standalone CEO console commands: "I'm back" / "status" -> always route to defaultBotId (chief-of-staff)
          const standaloneCmd = parseStandaloneOwnerCommand(msg.text);
          if (standaloneCmd) {
            if (standaloneCmd.kind === "im_back" && (!fleetMode.isNormal || fleetMode.expired)) {
              fleetMode = writeFleetMode(botsRoot, { mode: "normal" }, nowMs);
            }
            const prompt = prependFleetModeBanner(
              formatSelfDmPrompt({
                channelId,
                threadTs: msg.ts,
                messageTs: msg.ts,
                body: standaloneCmd.body,
                rawText: msg.text,
                commandKind: standaloneCmd.kind,
                ownerName,
                workspaceUrl,
              }),
              resolveFleetMode(fleetMode, nowMs, defaultBotId),
              modeTimeZone,
            );
            const d = deliverSelfDm(defaultBotId, prompt);
            state.activeThreads[msg.ts] = {
              kind: "user_wake",
              botId: defaultBotId,
              lastTs: msg.ts,
              replyCount: msg.threadReplyCount || 0,
              threadLatest: msg.threadLatest || "",
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
              expiresAtMs: nowMs + userThreadTtlMs,
            };
            deliveries.push({ threadTs: msg.ts, command: standaloneCmd.kind, ...d });
            advanceRootCursor(msg.ts);
            continue;
          }

          const replyTarget = findTopLevelReplyTarget(rootMsgs, i, {
            ownerId,
            bots,
            activeThreads: state.activeThreads,
            topLevelReplyTtlMs,
            burstContinuationMs: TOP_LEVEL_BURST_CONTINUATION_MS,
          });
          if (!replyTarget) {
            advanceRootCursor(msg.ts);
            continue;
          }

          if (replyTarget.kind === "bot_post") {
            const { botPost, botPostInfo } = replyTarget;
            let targetBotId = botPostInfo?.botId || defaultBotId;
            if (!botPostInfo || !botPostInfo.attributed) {
              const resolved = resolveBotPostOwner({ text: botPost.text, channelId, messageTs: botPost.ts, botsRoot, bots, defaultBotId });
              if (resolved.attributed || !botPostInfo) {
                targetBotId = resolved.botId;
                if (botPostInfo) {
                  botPostInfo.botId = resolved.botId;
                  botPostInfo.attributed = resolved.attributed;
                }
              }
            }

            let linkedTarget = botPostInfo?.linkedTarget || null;
            if (!linkedTarget && !botPostInfo && /autonomous Q&A|took over|handed off/i.test(botPost.text)) {
              const lt = extractSlackLinkTarget(botPost.text);
              if (lt) linkedTarget = { ...(await resolveLinkScope(lt, ctx.mcp)), link: lt.link };
            }
            if (linkedTarget && isPlainStopMessage(msg.text)) {
              const res = stopTakeover({ botsRoot, channelId: linkedTarget.channelId, threadTs: linkedTarget.threadTs, mute: true, nowMs });
              if (botPostInfo) {
                delete botPostInfo.linkedTarget;
                botPostInfo.topLevelAnswered = true;
                botPostInfo.updatedAtMs = nowMs;
              }
              await sendSelfDmMessage(ctx.mcp, channelId, `🤖 Stopped — revoked ${res.removedRules.length} rule(s), removed ${res.removedWatches.length} watch(es), and muted that thread.`, msg.ts, { bot: targetBotId || ctx.bot?.id, botsRoot, nowMs });
              deliveries.push({ threadTs: msg.ts, botPostTs: botPost.ts, mode: "deterministic_top_level_stop" });
              advanceRootCursor(msg.ts);
              continue;
            }

            const { endIdx, combinedText, latestMsg: anchorMsg } = collectBurst(i);
            const threadContext = `${botPost.senderName} (${botPost.time}): ${botPost.text}`;
            const prompt = prependFleetModeBanner(
              formatSelfDmPrompt({
                channelId,
                threadTs: anchorMsg.ts,
                messageTs: anchorMsg.ts,
                body: combinedText,
                rawText: combinedText,
                isFollowUp: false,
                isTopLevelReply: true,
                threadContext,
                ownerName,
                workspaceUrl,
              }),
              resolveFleetMode(fleetMode, nowMs, targetBotId),
              modeTimeZone,
            );
            const d = deliverSelfDm(targetBotId, prompt);
            i = endIdx;
            if (botPostInfo) {
              botPostInfo.topLevelAnswered = true;
              botPostInfo.updatedAtMs = nowMs;
            }
            state.activeThreads[anchorMsg.ts] = {
              kind: "user_wake",
              botId: targetBotId,
              fromBotPostTs: botPost.ts,
              lastTs: anchorMsg.ts,
              replyCount: anchorMsg.threadReplyCount || 0,
              threadLatest: anchorMsg.threadLatest || "",
              createdAtMs: nowMs,
              updatedAtMs: nowMs,
              expiresAtMs: nowMs + userThreadTtlMs,
            };
            deliveries.push({ threadTs: anchorMsg.ts, topLevelReplyTo: botPost.ts, ...d });
            advanceRootCursor(anchorMsg.ts);
            continue;
          }

          // Cross-poll rapid mobile continuation (<= 2m) following a top-level reply
          const { anchorMsg, anchorInfo } = replyTarget;
          const { endIdx, combinedText, latestMsg } = collectBurst(i);
          const origBotPost = rootByTs.get(anchorInfo.fromBotPostTs);
          const contextParts = [
            ...(origBotPost ? [`${origBotPost.senderName} (${origBotPost.time}): ${origBotPost.text}`] : []),
            `${anchorMsg.senderName} (${anchorMsg.time}): ${anchorMsg.text}`,
          ];
          const prompt = prependFleetModeBanner(
            formatSelfDmPrompt({
              channelId,
              threadTs: anchorMsg.ts,
              messageTs: latestMsg.ts,
              body: combinedText,
              rawText: combinedText,
              isFollowUp: true,
              threadContext: contextParts.join("\n\n"),
              ownerName,
              workspaceUrl,
            }),
            resolveFleetMode(fleetMode, nowMs, anchorInfo.botId),
            modeTimeZone,
          );
          const d = deliverSelfDm(anchorInfo.botId, prompt);
          i = endIdx;
          anchorInfo.updatedAtMs = nowMs;
          anchorInfo.expiresAtMs = nowMs + userThreadTtlMs;
          deliveries.push({ threadTs: anchorMsg.ts, followUp: true, topLevelContinuation: true, ...d });
          advanceRootCursor(latestMsg.ts);
          continue;
        }

        const modeCmd = !wake.explicitBotId ? parseModeCommand(wake.body, nowMs, modeTimeZone) : null;
        if (modeCmd) {
          const res = await applySelfDmModeCommand({
            modeCmd,
            currentMode: fleetMode,
            botsRoot,
            channelId,
            threadTs: msg.ts,
            mcp: ctx.mcp,
            nowMs,
            modeTimeZone,
            botId: defaultBotId,
          });
          fleetMode = res.mode;
          deliveries.push({ threadTs: msg.ts, mode: res.kind, fleetMode: fleetMode.mode });
          advanceRootCursor(msg.ts);
          continue;
        }

        // Handle "hey bot I'm back" / "hey bot status" explicitly too
        const wakeStandalone = !wake.explicitBotId ? parseStandaloneOwnerCommand(wake.body) : null;
        if (wakeStandalone) {
          if (wakeStandalone.kind === "im_back" && (!fleetMode.isNormal || fleetMode.expired)) {
            fleetMode = writeFleetMode(botsRoot, { mode: "normal" }, nowMs);
          }
          const prompt = prependFleetModeBanner(
            formatSelfDmPrompt({
              channelId,
              threadTs: msg.ts,
              messageTs: msg.ts,
              body: wake.body,
              rawText: msg.text,
              commandKind: wakeStandalone.kind,
              ownerName,
              workspaceUrl,
            }),
            resolveFleetMode(fleetMode, nowMs, defaultBotId),
            modeTimeZone,
          );
          const d = deliverSelfDm(defaultBotId, prompt);
          state.activeThreads[msg.ts] = {
            kind: "user_wake",
            botId: defaultBotId,
            lastTs: msg.ts,
            replyCount: msg.threadReplyCount || 0,
            threadLatest: msg.threadLatest || "",
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
            expiresAtMs: nowMs + userThreadTtlMs,
          };
          deliveries.push({ threadTs: msg.ts, command: wakeStandalone.kind, ...d });
          advanceRootCursor(msg.ts);
          continue;
        }

        const cmd = classifyOwnerCommand(wake.body, { inSelfDm: true, selfDmChannelId: channelId });

        if (cmd.kind === "stop") {
          await handleSelfDmStop({ cmd, botsRoot, channelId, msgTs: msg.ts, mcp: ctx.mcp, nowMs, botId: config.defaultBotId || ctx.bot?.id || "chief-of-staff" });
          deliveries.push({ threadTs: msg.ts, mode: "deterministic_stop" });
          advanceRootCursor(msg.ts);
          continue;
        }

        const routeBudgetMs = Math.max(0, Math.min(35_000, tickDeadlineMs - wallNow()));
        const targetBotId =
          wake.explicitBotId ||
          (await routeWithFlash(wake.body || msg.text, bots, config, ctx.signal, { ...deps, totalBudgetMs: routeBudgetMs })).targetBotId;

        if (cmd.kind === "takeover" && cmd.linkTarget) {
          const scope = await resolveLinkScope(cmd.linkTarget, ctx.mcp);
          const activation = activateTakeover({ botsRoot, targetBotId, channelId: scope.channelId, threadTs: scope.threadTs, link: cmd.linkTarget.link, note: cmd.instructions, nowMs });
          const { text: contextText } = await fetchSlackContext(ctx.mcp, scope.channelId, scope.threadTs, 10);
          const prompt = prependFleetModeBanner(
            buildTakeoverPrompt({ ownerName, selfDmChannelId: channelId, channelLabel: "self-DM", channelId: scope.channelId, threadTs: scope.threadTs, link: cmd.linkTarget.link, activation, instructions: cmd.instructions, contextText }),
            resolveFleetMode(fleetMode, nowMs, targetBotId),
            modeTimeZone,
          );
          const d = deliverSelfDm(targetBotId, prompt);
          state.activeThreads[msg.ts] = {
            kind: "user_wake",
            botId: targetBotId,
            lastTs: msg.ts,
            replyCount: msg.threadReplyCount || 0,
            threadLatest: msg.threadLatest || "",
            linkedTarget: { ...scope, link: cmd.linkTarget.link },
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
            expiresAtMs: nowMs + userThreadTtlMs,
          };
          await sendSelfDmMessage(ctx.mcp, channelId, `🤖 Handed off to *${targetBotId}* — autonomous Q&A active for 24h on ${cmd.linkTarget.link}. Reply \`stop\` here anytime to cut it off immediately.`, msg.ts, { bot: targetBotId, botsRoot, nowMs });
          deliveries.push({ threadTs: msg.ts, takeover: activation.ruleId, ...d });
          advanceRootCursor(msg.ts);
          continue;
        }

        const prompt = prependFleetModeBanner(
          formatSelfDmPrompt({ channelId, threadTs: msg.ts, messageTs: msg.ts, body: wake.body, rawText: msg.text, isFollowUp: false, threadContext: "", ownerName, workspaceUrl }),
          resolveFleetMode(fleetMode, nowMs, targetBotId),
          modeTimeZone,
        );
        const d = deliverSelfDm(targetBotId, prompt);
        state.activeThreads[msg.ts] = {
          kind: "user_wake",
          botId: targetBotId,
          lastTs: msg.ts,
          replyCount: msg.threadReplyCount || 0,
          threadLatest: msg.threadLatest || "",
          createdAtMs: nowMs,
          updatedAtMs: nowMs,
          expiresAtMs: nowMs + userThreadTtlMs,
        };
        deliveries.push({ threadTs: msg.ts, ...d });
        advanceRootCursor(msg.ts);
      } catch (err) {
        rootFailure = err instanceof Error ? err : new Error(String(err));
        errors.push({ scope: "root", ts: msg.ts, error: rootFailure.message });
        break;
      }
    }

    // 2. Prefix-free follow-ups inside active & pinned decision threads (paginated, deliver-before-advance)
    for (const [threadTs, info] of Object.entries(state.activeThreads)) {
      const pinnedInfo = pinnedByTs.get(threadTs) || null;
      const isPinned = Boolean(pinnedInfo);
      const expiresAtMs = Number(info.expiresAtMs || Number(info.updatedAtMs || 0) + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs));
      if (!isPinned && nowMs >= expiresAtMs) {
        delete state.activeThreads[threadTs];
        continue;
      }

      const root = rootByTs.get(threadTs);
      if (root && root.threadReplyCount === Number(info.replyCount || 0) && (root.threadLatest || "") === (info.threadLatest || "")) {
        if (!info.lastTs && root.threadReplyCount === 0) info.lastTs = threadTs;
        continue;
      }
      if (!root && !isPinned && nowMs - Number(info.lastScrolledPollMs || 0) < 180_000) continue;

      try {
        const tMsgs = await fetchThreadMessagesPaginated(ctx.mcp, channelId, threadTs);
        const effectiveLastTs = info.lastTs
          ? info.lastTs
          : computePinnedColdSeedTs({
              threadTs,
              messages: tMsgs,
              surfacedAt: pinnedInfo?.surfacedAt || "",
            });
        const newOwnerReplies = [];
        let newestTs = effectiveLastTs || threadTs;
        for (const r of tMsgs.filter((m) => !m.isParent)) {
          if (compareSlackTs(r.ts, newestTs) > 0) newestTs = r.ts;
          if (compareSlackTs(r.ts, effectiveLastTs || threadTs) <= 0 || r.senderId !== ownerId || isBotAuthoredText(r.text)) continue;
          newOwnerReplies.push(r);
        }

        if (newOwnerReplies.length === 0) {
          info.lastTs = newestTs;
          if (root) {
            info.replyCount = root.threadReplyCount;
            info.threadLatest = root.threadLatest || "";
          } else {
            info.lastScrolledPollMs = nowMs;
          }
          continue;
        }

        const combinedBody = newOwnerReplies.map((r) => r.text).join("\n\n");
        const latestReply = newOwnerReplies.at(-1);
        const maybeWake = parseOwnerWakePhrase(latestReply.text, bots);

        const maybeModeCmd = maybeWake && !maybeWake.explicitBotId ? parseModeCommand(maybeWake.body, nowMs, modeTimeZone) : null;
        if (maybeModeCmd) {
          const res = await applySelfDmModeCommand({
            modeCmd: maybeModeCmd,
            currentMode: fleetMode,
            botsRoot,
            channelId,
            threadTs,
            mcp: ctx.mcp,
            nowMs,
            modeTimeZone,
            botId: info.botId || defaultBotId,
          });
          fleetMode = res.mode;
          info.lastTs = newestTs;
          info.ownerReplied = true;
          info.updatedAtMs = nowMs;
          if (!isPinned) info.expiresAtMs = nowMs + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs);
          if (root) { info.replyCount = root.threadReplyCount; info.threadLatest = root.threadLatest || ""; }
          else info.lastScrolledPollMs = nowMs;
          deliveries.push({ threadTs, mode: res.kind, fleetMode: fleetMode.mode });
          continue;
        }

        if (info.linkedTarget && (isPlainStopMessage(latestReply.text) || (maybeWake && classifyOwnerCommand(maybeWake.body, { inSelfDm: true }).kind === "stop"))) {
          const res = stopTakeover({ botsRoot, channelId: info.linkedTarget.channelId, threadTs: info.linkedTarget.threadTs, mute: true, nowMs });
          delete info.linkedTarget;
          await sendSelfDmMessage(ctx.mcp, channelId, `🤖 Stopped — revoked ${res.removedRules.length} rule(s), removed ${res.removedWatches.length} watch(es), and muted that thread.`, threadTs, { bot: info.botId || ctx.bot?.id, botsRoot, nowMs });
          info.lastTs = newestTs;
          info.ownerReplied = true;
          info.updatedAtMs = nowMs;
          if (!isPinned) info.expiresAtMs = nowMs + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs);
          if (root) { info.replyCount = root.threadReplyCount; info.threadLatest = root.threadLatest || ""; }
          else info.lastScrolledPollMs = nowMs;
          deliveries.push({ threadTs, mode: "deterministic_thread_stop" });
          continue;
        }

        let targetBotId = info.botId || defaultBotId;
        if (maybeWake?.explicitBotId) {
          targetBotId = maybeWake.explicitBotId;
        } else if (isPinned) {
          targetBotId = pinnedByTs.get(threadTs).ownerBot;
        } else if (info.kind === "bot_post" && !info.attributed) {
          const parentText = root?.text || tMsgs.find((m) => m.isParent)?.text || "";
          const resolved = resolveBotPostOwner({ text: parentText, channelId, messageTs: threadTs, botsRoot, bots, defaultBotId });
          if (resolved.attributed) {
            targetBotId = resolved.botId;
            info.attributed = true;
          }
        }

        const threadContext = tMsgs.slice(-8).map((m) => `${m.senderName} (${m.time}): ${m.text}`).join("\n\n");
        const prompt = prependFleetModeBanner(
          formatSelfDmPrompt({
            channelId,
            threadTs,
            messageTs: latestReply.ts,
            body: maybeWake?.explicitBotId ? maybeWake.body || combinedBody : combinedBody,
            rawText: combinedBody,
            isFollowUp: true,
            decisionId: isPinned ? pinnedByTs.get(threadTs).decisionId : "",
            threadContext,
            ownerName,
            workspaceUrl,
          }),
          resolveFleetMode(fleetMode, nowMs, targetBotId),
          modeTimeZone,
        );

        // Deliver FIRST; advance cursors ONLY after delivery succeeds!
        const d = deliverSelfDm(targetBotId, prompt);
        info.botId = targetBotId;
        info.lastTs = newestTs;
        info.ownerReplied = true;
        info.updatedAtMs = nowMs;
        if (!isPinned) {
          info.expiresAtMs = nowMs + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs);
        }
        if (root) {
          info.replyCount = root.threadReplyCount;
          info.threadLatest = root.threadLatest || "";
        } else {
          info.lastScrolledPollMs = nowMs;
        }
        deliveries.push({ threadTs, followUp: true, ...(isPinned ? { pinnedDecisionId: pinnedByTs.get(threadTs).decisionId } : {}), ...d });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        errors.push({ scope: "thread", threadTs, botId: info.botId, error: msg });
      }
    }

    // Never evict pinned open decision threads; cap ONLY unpinned threads by maxActiveThreads.
    const pinnedEntries = [];
    const unpinnedEntries = [];
    for (const entry of Object.entries(state.activeThreads)) {
      if (pinnedByTs.has(entry[0])) pinnedEntries.push(entry);
      else unpinnedEntries.push(entry);
    }
    unpinnedEntries.sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0));
    state.activeThreads = Object.fromEntries([...pinnedEntries, ...unpinnedEntries.slice(0, maxActiveThreads)]);

    state.lastPollAtMs = nowMs;
    state.lastPollByBot = ctx.bot.id;
    writeJsonAtomic(statePath, state);

    if (errors.length > 0) {
      appendJsonlRolling(
        join(stateDir, "slack-inbox.jsonl"),
        errors.map((e) => ({ kind: "self_dm_error", loggedAt: new Date(nowMs).toISOString(), bot: ctx.bot.id, ...e })),
        config.maxLogLines,
      );
    }

    await ctx.saveState({
      lastPollAt: new Date(nowMs).toISOString(),
      lastPollByBot: ctx.bot.id,
      activeThreadCount: Object.keys(state.activeThreads).length,
      pinnedDecisionCount: pinnedEntries.length,
      deliveries,
      ...(errors.length > 0 ? { errors } : {}),
    });

    if (rootFailure) throw rootFailure;
  } finally {
    releasePollLease(lockPath);
  }
}
