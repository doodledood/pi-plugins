// Shared zero-token-gated weekly memory prune script for Pi bots.
// Checks <bot.dir>/MEMORY.md and <bot.dir>/memory/*.md (plus _shared/MEMORY.md for chief-of-staff).
// Stays completely silent at zero LLM tokens if memory is empty or unchanged since the last prune.
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

function readIfExists(p) {
  if (!existsSync(p)) return "";
  return readFileSync(p, "utf8");
}

function collectMemoryFiles(bot) {
  const files = [{ label: `${bot.id}/MEMORY.md`, path: join(bot.dir, "MEMORY.md") }];
  const coldDir = join(bot.dir, "memory");
  if (existsSync(coldDir)) {
    for (const entry of readdirSync(coldDir).sort()) {
      if (!entry.endsWith(".md")) continue;
      files.push({ label: `${bot.id}/memory/${entry}`, path: join(coldDir, entry) });
    }
  }
  if (bot.id === "chief-of-staff") {
    const sharedDir = join(dirname(bot.dir), "_shared");
    files.push({ label: "_shared/MEMORY.md", path: join(sharedDir, "MEMORY.md") });
    const sharedCold = join(sharedDir, "memory");
    if (existsSync(sharedCold)) {
      for (const entry of readdirSync(sharedCold).sort()) {
        if (!entry.endsWith(".md")) continue;
        files.push({ label: `_shared/memory/${entry}`, path: join(sharedCold, entry) });
      }
    }
  }
  return files;
}

function hasRealContent(text) {
  return text
    .split("\n")
    .some((line) => {
      const t = line.trim();
      return t.length > 0 && !t.startsWith("#") && !/^<!--.*-->$/.test(t);
    });
}

export async function run(ctx) {
  const files = collectMemoryFiles(ctx.bot);
  const hash = createHash("sha256");
  let nonEmptyCount = 0;
  let totalLines = 0;
  const summary = [];

  for (const f of files) {
    const text = readIfExists(f.path).trim();
    if (!hasRealContent(text)) continue;
    nonEmptyCount++;
    const lines = text.split("\n").length;
    totalLines += lines;
    summary.push(`- ${f.label} (${lines} lines)`);
    hash.update(f.label).update("\0").update(text).update("\0");
  }

  if (nonEmptyCount === 0) return;

  const digest = hash.digest("hex");
  if (ctx.state?.lastDigest === digest) return;

  await ctx.saveState({
    lastDigest: digest,
    lastPromptedAt: new Date().toISOString(),
  });

  const targetPaths =
    ctx.bot.id === "chief-of-staff"
      ? `\`${ctx.bot.dir}/MEMORY.md\`, \`${ctx.bot.dir}/memory/*.md\`, \`${join(dirname(ctx.bot.dir), "_shared", "MEMORY.md")}\`, and \`${join(dirname(ctx.bot.dir), "_shared", "memory")}/*.md\``
      : `\`${ctx.bot.dir}/MEMORY.md\` and \`${ctx.bot.dir}/memory/*.md\``;

  ctx.emit(
    `Weekly memory maintenance (${totalLines} lines across ${nonEmptyCount} file(s)):\n${summary.join("\n")}\n\nDelegate this prune to its own dedicated **local** \`bot_session\` worker (cwd: \`${ctx.bot.dir}\`; never a remote session) so your main thread stays clean:\n- Scope the worker strictly to ${targetPaths}.\n- Have it remove resolved or superseded items, reconcile contradictions, keep \`MEMORY.md\` under ~100 lines by moving deep detail into \`memory/<topic>.md\` with one-line pointers, and fix broken pointers — making no edits if already clean.\n- Once the worker finishes, stop it and note in one short line what changed (or that nothing needed pruning).`,
  );
}
