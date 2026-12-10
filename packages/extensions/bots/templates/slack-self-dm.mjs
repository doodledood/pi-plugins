// Fast zero-token self-DM ("Hey Bot") chat & takeover trigger for Pi bots.
// Polls only the owner's private self-DM (~25s, fleet-leased across all open bots):
//   - Plain messages stay untouched personal notes ($0).
//   - "hey[,] bot ..." / "hey <bot> ..." chats directly in a thread (prefix-free follow-ups).
//   - "hey[,] bot handle <slack-link>" grants a scoped 24h allow rule + watch on the target bot.
//   - "stop" (in a takeover thread) or "hey bot stop [link|all]" deterministically revokes & mutes.

import { statSync } from "node:fs";
import { join } from "node:path";

const fresh = (rel) => {
  const u = new URL(rel, import.meta.url);
  const bust = new URL(import.meta.url).searchParams.get("t") || String(statSync(u).mtimeMs);
  return import(`${u.href}?t=${bust}`);
};
const {
  acquirePollLease,
  buildSlackPermalink,
  compareSlackTs,
  deliverToBot,
  extractSlackLinkTarget,
  fetchSlackContext,
  isBotAuthoredText,
  listFleetBots,
  loadSlackConfig,
  parseChannelMessages,
  parseThreadMessages,
  readJsonSafe,
  releasePollLease,
  resolveBotsRoot,
  runPiFlashJson,
  sendSelfDmMessage,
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

export const isBotAuthoredMessage = isBotAuthoredText;
export const parseSelfDmChannelMessages = parseChannelMessages;
export const matchWakePhrase = parseOwnerWakePhrase;

export async function routeWithFlash(promptText, bots, config, signal) {
  const defaultBotId = config.defaultBotId || "chief-of-staff";
  const validBotIds = new Set(bots.map((b) => b.id));
  if (!config.triage?.enabled || bots.length <= 1 || !promptText) {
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
      maxTimeoutMs: 25_000,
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

export function formatSelfDmPrompt({ channelId, threadTs, messageTs, body, rawText, isFollowUp, threadContext, ownerName = "the owner", workspaceUrl = "" }) {
  const permalink = buildSlackPermalink(workspaceUrl, channelId, messageTs, threadTs);
  return [
    `### Slack Self-DM from ${ownerName} (${isFollowUp ? "thread follow-up" : "new 'hey bot' chat"})`,
    `Channel: ${channelId} | Thread TS: ${threadTs}${permalink ? ` | Link: ${permalink}` : ""}`,
    `Policy: This message is from **${ownerName}** in their private self-DM. Reply directly back in this Slack thread using \`slack_send_message(channel_id="${channelId}", thread_ts="${threadTs}", message="🤖 ...")\` (channel affinity — concise for mobile). Still pause and ask in that thread before destructive/irreversible actions or messaging other people.`,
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
  await sendSelfDmMessage(mcp, channelId, ack, msgTs, { bot: botId, botsRoot });
}

export async function run(ctx) {
  const botsRoot = resolveBotsRoot(ctx);
  const stateDir = join(botsRoot, "_shared", "state");
  const statePath = join(stateDir, "slack-self-dm-state.json");
  const lockPath = join(stateDir, "slack-self-dm.lock");
  const config = loadSlackConfig(botsRoot);
  const nowMs = typeof ctx.now === "function" ? ctx.now() : Date.now();
  const isManual = Boolean(ctx.force || ctx.manual);

  if (!acquirePollLease(lockPath, ctx.bot.id, nowMs, 60_000)) return;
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

    const rawChannel = await ctx.mcp.call("slack_read_channel", { channel_id: channelId, limit: 12, response_format: "detailed" }, "slack");
    const rootMsgs = parseChannelMessages(rawChannel).sort((a, b) => compareSlackTs(a.ts, b.ts));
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
    const userThreadTtlMs = (config.selfDmThreadMaxAgeHours || 24) * 3600 * 1000;
    const botPostTtlMs = (config.selfDmBotPostMaxAgeHours || 4) * 3600 * 1000;
    const maxActiveThreads = Math.max(1, Number(config.selfDmMaxActiveThreads || 10));

    // 1. New top-level self-DM messages
    for (const msg of rootMsgs) {
      if ((state.lastRootTs && compareSlackTs(msg.ts, state.lastRootTs) <= 0) || msg.senderId !== ownerId) continue;

      if (isBotAuthoredText(msg.text)) {
        if (!state.activeThreads[msg.ts]) {
          const taggedId = msg.text.match(/^\s*(?::robot_face:|🤖)\s*\[([a-z0-9_-]+)\]/i)?.[1]?.toLowerCase();
          const ownerBotId = taggedId && bots.some((b) => b.id === taggedId) ? taggedId : config.defaultBotId || "chief-of-staff";
          let linkedTarget = null;
          if (/autonomous Q&A|took over|handed off/i.test(msg.text)) {
            const lt = extractSlackLinkTarget(msg.text);
            if (lt) linkedTarget = { ...(await resolveLinkScope(lt, ctx.mcp)), link: lt.link };
          }
          state.activeThreads[msg.ts] = {
            kind: "bot_post",
            botId: ownerBotId,
            lastTs: msg.ts,
            replyCount: 0,
            threadLatest: "",
            ...(linkedTarget ? { linkedTarget } : {}),
            createdAtMs: nowMs,
            updatedAtMs: nowMs,
            expiresAtMs: nowMs + botPostTtlMs,
          };
        }
        continue;
      }

      const wake = parseOwnerWakePhrase(msg.text, bots);
      if (!wake) continue;
      const cmd = classifyOwnerCommand(wake.body, { inSelfDm: true, selfDmChannelId: channelId });

      if (cmd.kind === "stop") {
        await handleSelfDmStop({ cmd, botsRoot, channelId, msgTs: msg.ts, mcp: ctx.mcp, nowMs, botId: config.defaultBotId || ctx.bot?.id || "chief-of-staff" });
        deliveries.push({ threadTs: msg.ts, mode: "deterministic_stop" });
        continue;
      }

      const targetBotId = wake.explicitBotId || (await routeWithFlash(wake.body || msg.text, bots, config, ctx.signal)).targetBotId;

      if (cmd.kind === "takeover" && cmd.linkTarget) {
        const scope = await resolveLinkScope(cmd.linkTarget, ctx.mcp);
        const activation = activateTakeover({ botsRoot, targetBotId, channelId: scope.channelId, threadTs: scope.threadTs, link: cmd.linkTarget.link, note: cmd.instructions, nowMs });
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
        const { text: contextText } = await fetchSlackContext(ctx.mcp, scope.channelId, scope.threadTs, 10);
        const prompt = buildTakeoverPrompt({ ownerName, selfDmChannelId: channelId, channelLabel: "self-DM", channelId: scope.channelId, threadTs: scope.threadTs, link: cmd.linkTarget.link, activation, instructions: cmd.instructions, contextText });
        const d = deliverToBot({ targetBotId, runningBotId: ctx.bot.id, bots, emit: (m) => ctx.emit(m), sendToBot: ctx.sendToBot, message: prompt, priority: "now", nowMs, fromName: "slack-self-dm" });
        await sendSelfDmMessage(ctx.mcp, channelId, `🤖 Handed off to *${targetBotId}* — autonomous Q&A active for 24h on ${cmd.linkTarget.link}. Reply \`stop\` here anytime to cut it off immediately.`, msg.ts, { bot: targetBotId, botsRoot });
        deliveries.push({ threadTs: msg.ts, takeover: activation.ruleId, ...d });
        continue;
      }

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
      const prompt = formatSelfDmPrompt({ channelId, threadTs: msg.ts, messageTs: msg.ts, body: wake.body, rawText: msg.text, isFollowUp: false, threadContext: "", ownerName, workspaceUrl });
      deliveries.push({ threadTs: msg.ts, ...deliverToBot({ targetBotId, runningBotId: ctx.bot.id, bots, emit: (m) => ctx.emit(m), sendToBot: ctx.sendToBot, message: prompt, priority: "now", nowMs, fromName: "slack-self-dm" }) });
    }

    if (newestRootTs && (!state.lastRootTs || compareSlackTs(newestRootTs, state.lastRootTs) > 0)) state.lastRootTs = newestRootTs;

    // 2. Prefix-free follow-ups inside active threads (only hits Slack when reply count changes)
    const rootByTs = new Map(rootMsgs.map((m) => [m.ts, m]));
    for (const [threadTs, info] of Object.entries(state.activeThreads)) {
      const expiresAtMs = Number(info.expiresAtMs || Number(info.updatedAtMs || 0) + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs));
      if (nowMs >= expiresAtMs) { delete state.activeThreads[threadTs]; continue; }

      const root = rootByTs.get(threadTs);
      if (root && root.threadReplyCount === Number(info.replyCount || 0) && (root.threadLatest || "") === (info.threadLatest || "")) continue;
      if (!root && nowMs - Number(info.lastScrolledPollMs || 0) < 180_000) continue;
      if (!root) info.lastScrolledPollMs = nowMs;

      try {
        const rawThread = await ctx.mcp.call("slack_read_thread", { channel_id: channelId, message_ts: threadTs, limit: 20, response_format: "detailed" }, "slack");
        const tMsgs = parseThreadMessages(rawThread);
        if (root) { info.replyCount = root.threadReplyCount; info.threadLatest = root.threadLatest || ""; }

        const newOwnerReplies = [];
        let newestTs = info.lastTs || threadTs;
        for (const r of tMsgs.filter((m) => !m.isParent)) {
          if (compareSlackTs(r.ts, newestTs) > 0) newestTs = r.ts;
          if (compareSlackTs(r.ts, info.lastTs || threadTs) <= 0 || r.senderId !== ownerId || isBotAuthoredText(r.text)) continue;
          newOwnerReplies.push(r);
        }
        info.lastTs = newestTs;
        if (newOwnerReplies.length === 0) continue;

        info.updatedAtMs = nowMs;
        info.expiresAtMs = nowMs + (info.kind === "bot_post" ? botPostTtlMs : userThreadTtlMs);
        const combinedBody = newOwnerReplies.map((r) => r.text).join("\n\n");
        const latestReply = newOwnerReplies.at(-1);
        const maybeWake = parseOwnerWakePhrase(latestReply.text, bots);

        if (info.linkedTarget && (isPlainStopMessage(latestReply.text) || (maybeWake && classifyOwnerCommand(maybeWake.body, { inSelfDm: true }).kind === "stop"))) {
          const res = stopTakeover({ botsRoot, channelId: info.linkedTarget.channelId, threadTs: info.linkedTarget.threadTs, mute: true, nowMs });
          delete info.linkedTarget;
          await sendSelfDmMessage(ctx.mcp, channelId, `🤖 Stopped — revoked ${res.removedRules.length} rule(s), removed ${res.removedWatches.length} watch(es), and muted that thread.`, threadTs, { bot: info.botId || ctx.bot?.id, botsRoot });
          deliveries.push({ threadTs, mode: "deterministic_thread_stop" });
          continue;
        }

        if (maybeWake?.explicitBotId) info.botId = maybeWake.explicitBotId;
        const threadContext = tMsgs.slice(-8).map((m) => `${m.senderName} (${m.time}): ${m.text}`).join("\n\n");
        const prompt = formatSelfDmPrompt({
          channelId,
          threadTs,
          messageTs: latestReply.ts,
          body: maybeWake?.explicitBotId ? maybeWake.body || combinedBody : combinedBody,
          rawText: combinedBody,
          isFollowUp: true,
          threadContext,
          ownerName,
          workspaceUrl,
        });
        deliveries.push({ threadTs, followUp: true, ...deliverToBot({ targetBotId: info.botId, runningBotId: ctx.bot.id, bots, emit: (m) => ctx.emit(m), sendToBot: ctx.sendToBot, message: prompt, priority: "now", nowMs, fromName: "slack-self-dm" }) });
      } catch {}
    }

    state.activeThreads = Object.fromEntries(
      Object.entries(state.activeThreads)
        .sort((a, b) => Number(b[1].updatedAtMs || 0) - Number(a[1].updatedAtMs || 0))
        .slice(0, maxActiveThreads),
    );
    state.lastPollAtMs = nowMs;
    state.lastPollByBot = ctx.bot.id;
    writeJsonAtomic(statePath, state);
    await ctx.saveState({ lastPollAt: new Date(nowMs).toISOString(), lastPollByBot: ctx.bot.id, activeThreadCount: Object.keys(state.activeThreads).length, deliveries });
  } finally {
    releasePollLease(lockPath);
  }
}
