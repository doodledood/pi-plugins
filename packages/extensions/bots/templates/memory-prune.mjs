// Shared zero-token-gated weekly memory prune script for Pi bots.
// Checks <bot.dir>/MEMORY.md and <bot.dir>/memory/**/*.md (plus _shared/MEMORY.md and
// _shared/memory/**/*.md on the configured coordinator bot, defaulting to "chief-of-staff"),
// and runs a coordinator-only report-only instruction size tripwire (_shared/INSTRUCTIONS.md > 9 KB,
// <bot>/INSTRUCTIONS.md > 2 KB, alerting once per change without editing INSTRUCTIONS.md).
// Stays completely silent at zero LLM tokens when memory and instruction alerts are clean/unchanged.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

function readIfExists(p) {
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf8");
}

const PLACEHOLDER_OWNER_NAMES = new Set(["", "your name"]);

function sanitizeOwnerName(raw) {
  if (typeof raw !== "string") return "the owner";
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f`<>]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
  return PLACEHOLDER_OWNER_NAMES.has(cleaned.toLowerCase()) ? "the owner" : cleaned;
}

function readSharedConfig(sharedDir) {
  const cfgPath = join(sharedDir, "slack-inbox.config.json");
  if (!existsSync(cfgPath)) return { coordinatorId: "chief-of-staff", ownerName: "the owner" };
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
    const id = typeof parsed?.defaultBotId === "string" ? parsed.defaultBotId.trim() : "";
    return { coordinatorId: id || "chief-of-staff", ownerName: sanitizeOwnerName(parsed?.ownerName) };
  } catch {
    return { coordinatorId: "chief-of-staff", ownerName: "the owner" };
  }
}

function collectMarkdownTree(dir, labelPrefix, out) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir).sort()) {
    if (entry.startsWith(".")) continue;
    const full = join(dir, entry);
    let st;
    try {
      st = lstatSync(full);
    } catch {
      continue;
    }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectMarkdownTree(full, `${labelPrefix}/${entry}`, out);
    } else if (entry.endsWith(".md")) {
      out.push({ label: `${labelPrefix}/${entry}`, path: full });
    }
  }
}

export function collectMemoryFiles(bot, botsRoot) {
  const root = botsRoot || dirname(bot.dir);
  const sharedDir = join(root, "_shared");
  const { coordinatorId, ownerName } = readSharedConfig(sharedDir);
  const files = [{ label: `${bot.id}/MEMORY.md`, path: join(bot.dir, "MEMORY.md") }];
  collectMarkdownTree(join(bot.dir, "memory"), `${bot.id}/memory`, files);

  const ownsShared = bot.id === coordinatorId;
  if (ownsShared) {
    files.push({ label: "_shared/MEMORY.md", path: join(sharedDir, "MEMORY.md") });
    collectMarkdownTree(join(sharedDir, "memory"), "_shared/memory", files);
  }
  return { files, ownsShared, sharedDir, ownerName };
}

function hasRealContent(text) {
  return text
    .split("\n")
    .some((line) => {
      const t = line.trim();
      return t.length > 0 && !t.startsWith("#") && !/^<!--.*-->$/.test(t);
    });
}

const HOT_MAX_BYTES = 4096;
const HOT_MAX_LINES = 60;
const SHARED_INSTR_MAX_BYTES = 9216; // 9 KB report-only tripwire
const BOT_INSTR_MAX_BYTES = 2048; // 2 KB report-only tripwire

export function collectInstructionSizeAlerts(botsRoot) {
  const alerts = [];
  const instrHash = createHash("sha256");
  const check = (label, fullPath, maxBytes) => {
    if (!existsSync(fullPath)) return;
    let st;
    try {
      st = lstatSync(fullPath);
    } catch {
      return;
    }
    if (st.isSymbolicLink() || !st.isFile()) return;
    const text = readIfExists(fullPath);
    const bytes = Buffer.byteLength(text, "utf8");
    if (bytes > maxBytes) {
      alerts.push(`${label} (${bytes} B > ${maxBytes} B)`);
      instrHash.update(label).update("\0").update(text).update("\0");
    }
  };
  check("_shared/INSTRUCTIONS.md", join(botsRoot, "_shared", "INSTRUCTIONS.md"), SHARED_INSTR_MAX_BYTES);
  if (existsSync(botsRoot)) {
    for (const entry of readdirSync(botsRoot).sort()) {
      if (entry.startsWith("_") || entry.startsWith(".")) continue;
      const full = join(botsRoot, entry);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) continue;
      check(`${entry}/INSTRUCTIONS.md`, join(full, "INSTRUCTIONS.md"), BOT_INSTR_MAX_BYTES);
    }
  }
  return { alerts, digest: alerts.length > 0 ? instrHash.digest("hex") : "" };
}

export async function run(ctx) {
  const botsRoot = typeof ctx.botsRoot === "string" && ctx.botsRoot.trim() ? ctx.botsRoot : dirname(ctx.bot.dir);
  const { files, ownsShared, sharedDir, ownerName } = collectMemoryFiles(ctx.bot, botsRoot);
  const hash = createHash("sha256");
  let nonEmptyCount = 0;
  let totalLines = 0;
  let totalBytes = 0;
  const overBudget = [];
  const summary = [];

  for (const f of files) {
    const text = readIfExists(f.path).trim();
    if (!hasRealContent(text)) continue;
    nonEmptyCount++;
    const lines = text.split("\n").length;
    const bytes = Buffer.byteLength(text, "utf8");
    totalLines += lines;
    totalBytes += bytes;
    const isHot = f.label.endsWith("/MEMORY.md");
    const hotFlag = isHot && (bytes > HOT_MAX_BYTES || lines > HOT_MAX_LINES);
    if (hotFlag) overBudget.push(`${f.label} (${bytes} B, ${lines} lines)`);
    summary.push(`- ${f.label} (${lines} lines, ${bytes} B${hotFlag ? " — OVER 4 KB / 60-line hot budget" : ""})`);
    hash.update(f.label).update("\0").update(text).update("\0");
  }

  const instr = ownsShared ? collectInstructionSizeAlerts(botsRoot) : { alerts: [], digest: "" };
  const instrChanged = instr.alerts.length > 0 && ctx.state?.lastInstrAlertDigest !== instr.digest;
  const digest = hash.digest("hex");
  const memoryNeedsPrune = nonEmptyCount > 0 && (ctx.state?.lastDigest !== digest || overBudget.length > 0);

  if (!memoryNeedsPrune && !instrChanged) {
    // Clear stale alert digest silently when all instruction files return within budget, so growing back over limit later re-alerts.
    if (ownsShared && instr.alerts.length === 0 && ctx.state?.lastInstrAlertDigest) {
      await ctx.saveState({
        ...(ctx.state || {}),
        lastInstrAlertDigest: "",
      });
    }
    return;
  }

  const instrNotice = instrChanged
    ? `\n\n⚠️ Instruction size tripwire (REPORT ONLY — do NOT edit any \`INSTRUCTIONS.md\`; mention this to ${ownerName} so they can decide whether to trim or run \`/review-prompt\`):\n${instr.alerts.map((a) => `- ${a}`).join("\n")}`
    : "";

  const nowIso = new Date(ctx.now ? Number(ctx.now()) : Date.now()).toISOString();
  const nextState = {
    lastDigest: nonEmptyCount > 0 ? digest : (ctx.state?.lastDigest ?? ""),
    lastInstrAlertDigest: ownsShared ? instr.digest : (ctx.state?.lastInstrAlertDigest ?? ""),
    lastPromptedAt: nowIso,
  };

  if (!memoryNeedsPrune) {
    ctx.emit(`Weekly instruction hygiene tripwire (memory unchanged — no memory worker needed):${instrNotice}`);
    await ctx.saveState(nextState);
    return;
  }

  const targetPaths = ownsShared
    ? `\`${ctx.bot.dir}/MEMORY.md\`, \`${ctx.bot.dir}/memory/**/*.md\`, \`${join(sharedDir, "MEMORY.md")}\`, and \`${join(sharedDir, "memory")}/**/*.md\``
    : `\`${ctx.bot.dir}/MEMORY.md\` and \`${ctx.bot.dir}/memory/**/*.md\``;

  ctx.emit(
    `Weekly memory maintenance (${totalLines} lines, ${totalBytes} B across ${nonEmptyCount} file(s)):\n${summary.join("\n")}\n\nDelegate this prune to its own dedicated **local** \`bot_session\` worker (cwd: \`${ctx.bot.dir}\`; never a remote session) so your main thread stays clean:\n- Scope the worker strictly to ${targetPaths}.\n- Remove resolved or superseded items, reconcile contradictions, keep hot \`MEMORY.md\` under **4 KB and ~40–60 lines** (spilling PR/release ledgers and deep detail into \`memory/<topic>.md\` with one-line pointers), and fix broken pointers — making no edits if already clean.\n- Once the worker finishes, stop it silently if nothing needed pruning (do NOT message ${ownerName} with "nothing needed pruning"); only note a 1-line summary if files actually changed or an instruction tripwire fired.${instrNotice}`,
  );
  await ctx.saveState(nextState);
}
