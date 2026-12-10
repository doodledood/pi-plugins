// Shared zero-token-gated weekly memory prune script for Pi bots.
// Checks <bot.dir>/MEMORY.md and <bot.dir>/memory/**/*.md (plus _shared/MEMORY.md and
// _shared/memory/**/*.md on the configured coordinator bot, defaulting to "chief-of-staff").
// Stays completely silent at zero LLM tokens if memory is empty or unchanged since the last prune.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

function readIfExists(p) {
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf8");
}

function resolveCoordinatorBotId(sharedDir) {
  const cfgPath = join(sharedDir, "slack-inbox.config.json");
  if (!existsSync(cfgPath)) return "chief-of-staff";
  try {
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8"));
    const id = typeof parsed?.defaultBotId === "string" ? parsed.defaultBotId.trim() : "";
    return id || "chief-of-staff";
  } catch {
    return "chief-of-staff";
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
  const coordinatorId = resolveCoordinatorBotId(sharedDir);
  const files = [{ label: `${bot.id}/MEMORY.md`, path: join(bot.dir, "MEMORY.md") }];
  collectMarkdownTree(join(bot.dir, "memory"), `${bot.id}/memory`, files);

  const ownsShared = bot.id === coordinatorId;
  if (ownsShared) {
    files.push({ label: "_shared/MEMORY.md", path: join(sharedDir, "MEMORY.md") });
    collectMarkdownTree(join(sharedDir, "memory"), "_shared/memory", files);
  }
  return { files, ownsShared, sharedDir };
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

export async function run(ctx) {
  const botsRoot = typeof ctx.botsRoot === "string" && ctx.botsRoot.trim() ? ctx.botsRoot : dirname(ctx.bot.dir);
  const { files, ownsShared, sharedDir } = collectMemoryFiles(ctx.bot, botsRoot);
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

  if (nonEmptyCount === 0) return;

  const digest = hash.digest("hex");
  if (ctx.state?.lastDigest === digest && overBudget.length === 0) return;

  await ctx.saveState({
    lastDigest: digest,
    lastPromptedAt: new Date().toISOString(),
  });

  const targetPaths = ownsShared
    ? `\`${ctx.bot.dir}/MEMORY.md\`, \`${ctx.bot.dir}/memory/**/*.md\`, \`${join(sharedDir, "MEMORY.md")}\`, and \`${join(sharedDir, "memory")}/**/*.md\``
    : `\`${ctx.bot.dir}/MEMORY.md\` and \`${ctx.bot.dir}/memory/**/*.md\``;

  ctx.emit(
    `Weekly memory maintenance (${totalLines} lines, ${totalBytes} B across ${nonEmptyCount} file(s)):\n${summary.join("\n")}\n\nDelegate this prune to its own dedicated **local** \`bot_session\` worker (cwd: \`${ctx.bot.dir}\`; never a remote session) so your main thread stays clean:\n- Scope the worker strictly to ${targetPaths}.\n- Remove resolved or superseded items, reconcile contradictions, keep hot \`MEMORY.md\` under **4 KB and ~40–60 lines** (spilling PR/release ledgers and deep detail into \`memory/<topic>.md\` with one-line pointers), and fix broken pointers — making no edits if already clean.\n- Once the worker finishes, stop it and note in one short line what changed (or that nothing needed pruning).`,
  );
}
