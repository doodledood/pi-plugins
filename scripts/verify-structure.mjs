import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { parsePrivateTerms, redact, scanRepository } from "./private-content.mjs";
import { findHardcodedSlackIds, isPersonOnlySkill, isRuntimeStateName, validateEmbeddedConventions, validateLocalSettings } from "./verify-structure-helpers.mjs";

const root = process.cwd();
const errors = [];
const expectedExtensions = ["advisor-consult", "bots", "btw", "cache-optimization", "goal-controller", "mcp-tool-loadout", "context-breakdown", "gpt-fast-toggle", "herdr-bridge", "model-aliases", "message-stash", "openai-max-output-floor", "openai-tts", "panel", "simple-statusline", "skill-argument-hints", "slack-companion", "tool-activity-renderer", "widget-dock"];
const directoryEntryExtensions = new Set(["advisor-consult", "bots", "btw", "goal-controller", "herdr-bridge", "mcp-tool-loadout", "model-aliases", "openai-tts", "panel", "slack-companion"]);
const packageRootEntryExtensions = new Set(["btw"]);
const expectedSkills = [
  "agent-principles",
  "architecture-principles",
  "code-principles",
  "design-principles",
  "product-principles",
  "security-principles",
  "sync-bots-setup",
  "sync-pi-setup",
  "working-practice-principles",
  "writing-principles",
];
const expectedThemes = ["deep-focus-pi", "graphite"];
const expectedSetupAgents = ["Explore"];
const expectedSetupSkills = ["attack-assumptions", "deletion-pass", "telegram"];
const expectedEnabledModels = [
  "anthropic/claude-opus-5-6-300k:high",
  "anthropic/claude-opus-5-6:xhigh",
  "anthropic/claude-sonnet-5-6-300k:xhigh",
  "openai/gpt-6.3-astra-300k:max",
  "openai/gpt-6.3-astra:max",
  "anthropic/claude-fable-5-2:max",
  "google/gemini-4-neon-300k:high",
  "google/gemini-4-neon:high",
  "google/gemini-helium-300k:xhigh",
  "google/gemini-helium:xhigh",
];

function readJson(path) {
  try { return JSON.parse(readFileSync(path, "utf8")); }
  catch (error) { errors.push(`${path}: invalid JSON (${error.message})`); return undefined; }
}
function mustExist(path) { if (!existsSync(path)) errors.push(`${path}: missing`); }
function walkFiles(dir, predicate, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (["node_modules", ".git"].includes(entry)) continue;
    const st = lstatSync(path);
    // Skip symlinks: `.claude/skills/*` point back into `.agents/skills/*`, so following
    // them would walk the same real files twice.
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walkFiles(path, predicate, out);
    else if (predicate(path)) out.push(path);
  }
  return out;
}
function ensureNoForbiddenNames(dir = root) {
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    const rel = path.slice(root.length + 1);
    if (["node_modules", ".git"].includes(entry)) continue;
    if (["auth.json", "trust.json"].includes(entry)) errors.push(`${rel}: forbidden live Pi state file`);
    if (isRuntimeStateName(entry)) errors.push(`${rel}: forbidden runtime state`);
    const st = statSync(path);
    if (st.isDirectory()) ensureNoForbiddenNames(path);
  }
}
function expectedExtensionPath(name) {
  if (packageRootEntryExtensions.has(name)) return "./index.ts";
  if (directoryEntryExtensions.has(name)) return `./extensions/${name}/index.ts`;
  return `./extensions/${name}.ts`;
}
// Holds docs/adr/20260623-ship-each-resource-as-its-own-package.md: every resource is its own installable package.
function verifyPackage(pkgDir, resourceType, expectedPath) {
  mustExist(join(pkgDir, "package.json"));
  mustExist(join(pkgDir, "README.md"));
  const pkg = readJson(join(pkgDir, "package.json"));
  if (!pkg) return;
  const relativePkgDir = pkgDir.slice(root.length + 1);
  if (!pkg.name || !pkg.version || pkg.type !== "module" || !pkg.description) errors.push(`${pkgDir}: package metadata incomplete`);
  if (!pkg.keywords?.includes("pi-package")) errors.push(`${pkgDir}: missing pi-package keyword`);
  if (!Array.isArray(pkg.files) || pkg.files.length === 0) errors.push(`${pkgDir}: missing publish files`);
  if (pkg.repository?.directory !== relativePkgDir) errors.push(`${pkgDir}: repository.directory must be ${relativePkgDir}`);
  if (!pkg.homepage || !pkg.bugs?.url || pkg.publishConfig?.access !== "public") errors.push(`${pkgDir}: publish metadata incomplete`);
  if (Array.isArray(pkg.pi?.skills) && pkg.pi.skills.length > 0) errors.push(`${pkgDir}: package must not declare pi.skills`);
  const piPaths = pkg.pi?.[resourceType];
  if (!Array.isArray(piPaths) || !piPaths.includes(expectedPath)) errors.push(`${pkgDir}: missing pi.${resourceType} ${expectedPath}`);
  const publishRoot = expectedPath.replace(/^\.\//, "").split("/")[0];
  if (!pkg.files?.includes(publishRoot)) errors.push(`${pkgDir}: files must publish ${publishRoot}`);
  mustExist(join(pkgDir, expectedPath));
}

const extensionsDir = join(root, "packages", "extensions");
const actualExtensions = readdirSync(extensionsDir)
  .filter((entry) => statSync(join(extensionsDir, entry)).isDirectory())
  .sort();
if (JSON.stringify(actualExtensions) !== JSON.stringify([...expectedExtensions].sort())) {
  errors.push(`extension inventory mismatch: expected ${expectedExtensions.join(", ")}; found ${actualExtensions.join(", ")}`);
}

const rootPkg = readJson(join(root, "package.json"));
if (rootPkg) {
  for (const name of expectedExtensions) {
    const rootPath = `./packages/extensions/${name}/${expectedExtensionPath(name).slice(2)}`;
    if (!rootPkg.pi?.extensions?.includes(rootPath)) errors.push(`root package.json: missing pi.extensions ${rootPath}`);
  }
  for (const p of rootPkg.pi?.extensions ?? []) mustExist(join(root, p));
  for (const p of rootPkg.pi?.skills ?? []) mustExist(join(root, p));
  for (const p of rootPkg.pi?.themes ?? []) mustExist(join(root, p));
}

const installedSettings = readJson(join(root, "setup", "settings.example.json"));
const localSettings = readJson(join(root, "setup", "settings.local.example.json"));
if (installedSettings && localSettings) {
  errors.push(
    ...validateLocalSettings({
      installedPackages: installedSettings.packages ?? [],
      localPackages: localSettings.packages ?? [],
      expectedExtensions,
      expectedThemes,
    }),
  );
  for (const [label, settings] of [["installed", installedSettings], ["local", localSettings]]) {
    if (settings.defaultProvider !== "anthropic") errors.push(`setup ${label} settings: defaultProvider must be anthropic`);
    if (settings.defaultModel !== "claude-opus-5-6") errors.push(`setup ${label} settings: defaultModel must be claude-opus-5-6`);
    if (settings.defaultThinkingLevel !== "xhigh") errors.push(`setup ${label} settings: defaultThinkingLevel must be xhigh`);
    if (settings["pi-image-gen"]?.defaultModel !== "gpt-image-2.5-sunburst") {
      errors.push(`setup ${label} settings: pi-image-gen.defaultModel must be gpt-image-2.5-sunburst`);
    }
    if (JSON.stringify(settings.enabledModels) !== JSON.stringify(expectedEnabledModels)) {
      errors.push(`setup ${label} settings: enabledModels must match the full profile`);
    }
  }
}
// Holds docs/adr/20261109-add-catalog-lagging-models-through-models-json.md: models.example.json only
// adds whole models Pi's catalog does not ship yet, each one used by the profile: an alias target or a
// model the cycle enables directly. Provider overrides and window changes stay out; operating windows
// live in model-aliases.json alone. Pi's catalog carries promptCache lifetimes only on Anthropic
// records (Gemini caches implicitly), so only those entries must define one.
const setupModels = readJson(join(root, "setup", "models.example.json"));
const setupAliasesForModels = readJson(join(root, "setup", "configs", "model-aliases.json"));
if (setupModels) {
  const aliasTargets = new Set((setupAliasesForModels?.aliases ?? []).map((alias) => `${alias.targetProvider ?? alias.provider}/${alias.targetModel ?? alias.id}`));
  const enabledModelIds = new Set(expectedEnabledModels.map((entry) => entry.replace(/:[^/]*$/, "")));
  const providersWithCacheLifetimes = new Set(["anthropic"]);
  for (const [provider, config] of Object.entries(setupModels.providers ?? {})) {
    const extraKeys = Object.keys(config).filter((key) => key !== "models");
    if (extraKeys.length > 0) {
      errors.push(`setup/models.example.json: ${provider} may only add models, found provider overrides [${extraKeys.join(", ")}]`);
    }
    for (const model of config.models ?? []) {
      if (!aliasTargets.has(`${provider}/${model.id}`) && !enabledModelIds.has(`${provider}/${model.id}`)) {
        errors.push(`setup/models.example.json: ${provider}/${model.id} is neither the target of an alias in setup/configs/model-aliases.json nor an enabled model`);
      }
      const requiredFields = ["api", "cost", "contextWindow", "maxTokens", ...(providersWithCacheLifetimes.has(provider) ? ["promptCache"] : [])];
      for (const field of requiredFields) {
        if (model[field] === undefined) errors.push(`setup/models.example.json: ${provider}/${model.id} must define ${field}, as Pi's own catalog record would`);
      }
      if (model.baseUrl !== undefined) {
        errors.push(`setup/models.example.json: ${provider}/${model.id} must not pin baseUrl, so it follows the provider's route`);
      }
    }
  }
}
const setupGoalController = readJson(join(root, "setup", "configs", "goal-controller.config.json"));
if (setupGoalController) {
  const checker = setupGoalController.checker;
  if (checker?.model !== "openai/gpt-6-luna") {
    errors.push("setup/configs/goal-controller.config.json: checker model must be openai/gpt-6-luna");
  }
  if (checker?.thinking !== "medium") {
    errors.push("setup/configs/goal-controller.config.json: checker thinking must be medium");
  }
  if (JSON.stringify(Object.keys(setupGoalController).sort()) !== JSON.stringify(["checker"])) {
    errors.push("setup/configs/goal-controller.config.json: setup override must contain only checker settings");
  }
  if (checker && JSON.stringify(Object.keys(checker).sort()) !== JSON.stringify(["model", "thinking"])) {
    errors.push("setup/configs/goal-controller.config.json: checker override must contain only model and thinking");
  }
}
const setupAdvisor = readJson(join(root, "setup", "configs", "advisor-consult.json"));
if (setupAdvisor) {
  if (setupAdvisor.defaultModel !== "openai/gpt-6.3-astra") {
    errors.push("setup/configs/advisor-consult.json: defaultModel must be openai/gpt-6.3-astra");
  }
  if (setupAdvisor.defaultThinking !== "max") {
    errors.push("setup/configs/advisor-consult.json: defaultThinking must be max");
  }
  if (JSON.stringify(Object.keys(setupAdvisor).sort()) !== JSON.stringify(["defaultModel", "defaultThinking"])) {
    errors.push("setup/configs/advisor-consult.json: setup override must contain only defaultModel and defaultThinking");
  }
} else {
  errors.push("setup/configs/advisor-consult.json: missing");
}
// The full profile's operating boundaries live here rather than in models.json, so this is
// the one place they are stated: an exact id set (no stale aliases) with each window pair.
// Opus 5.6 is a plan/execute pair: claude-opus-5-6-300k is the 300K execution window and
// claude-opus-5-6 the unrestricted 1M planning window. Sonnet 5.6 uses claude-sonnet-5-6-300k
// for a 300K execution window while keeping the bare catalog id unrestricted. GPT-6.3 Astra pairs
// gpt-6.3-astra-300k (300K execution window) with gpt-6.3-astra (unrestricted 1.05M planning
// window, overriding the catalog's 272K default). Gemini 4 Neon and Gemini Helium each pair the
// direct 1,048,576-token model with a -300k alias for a 300K execution window. Fable 5.2 is
// unrestricted. claude-fable-5-1-full is the retired Fable 5.1 slot, kept only because Pi
// continues a session whose model id has vanished on the default model.
const expectedSetupAliases = new Map([
  ["gpt-6.3-astra-300k", { contextWindow: 300000, targetContextWindow: 1050000 }],
  ["gpt-6.3-astra", { contextWindow: 1050000, targetContextWindow: 1050000 }],
  ["gpt-5.6-luna", { contextWindow: 270000, targetContextWindow: 1050000 }],
  ["gpt-6-luna", { contextWindow: 270000, targetContextWindow: 1050000 }],
  ["claude-opus-5-6-300k", { contextWindow: 300000, targetContextWindow: 1000000 }],
  ["claude-opus-5-6", { contextWindow: 1000000, targetContextWindow: 1000000 }],
  ["claude-sonnet-5-6-300k", { contextWindow: 300000, targetContextWindow: 1000000 }],
  ["claude-fable-5-2", { contextWindow: 1000000, targetContextWindow: 1000000 }],
  ["claude-fable-5-1-full", { contextWindow: 1000000, targetContextWindow: 1000000 }],
  ["gemini-4-neon-300k", { contextWindow: 300000, targetContextWindow: 1048576 }],
  ["gemini-helium-300k", { contextWindow: 300000, targetContextWindow: 1048576 }],
]);
const setupModelAliases = readJson(join(root, "setup", "configs", "model-aliases.json"));
if (setupModelAliases) {
  const aliases = new Map((setupModelAliases.aliases ?? []).map((alias) => [alias.id, alias]));
  const actualIds = [...aliases.keys()].sort().join(", ");
  const expectedIds = [...expectedSetupAliases.keys()].sort().join(", ");
  if (actualIds !== expectedIds) {
    errors.push(`setup/configs/model-aliases.json: full profile must define exactly [${expectedIds}], found [${actualIds}]`);
  }
  for (const [id, expected] of expectedSetupAliases) {
    const alias = aliases.get(id);
    if (!alias) continue;
    if (alias.contextWindow !== expected.contextWindow || alias.targetContextWindow !== expected.targetContextWindow) {
      errors.push(`setup/configs/model-aliases.json: ${id} must expose ${expected.contextWindow} and target ${expected.targetContextWindow}`);
    }
  }
}
for (const name of expectedExtensions) {
  verifyPackage(join(root, "packages", "extensions", name), "extensions", expectedExtensionPath(name));
}
if (existsSync(join(root, "packages", "skills"))) errors.push("packages/skills: global skills are intentionally excluded");
if (rootPkg?.pi?.skills && rootPkg.pi.skills.length > 0) errors.push("root package.json must not declare pi.skills");
for (const name of expectedThemes) verifyPackage(join(root, "packages", "themes", name), "themes", `./themes/${name}.json`);
const setupAgentsDir = join(root, "setup", "agents");
const actualSetupAgents = existsSync(setupAgentsDir)
  ? readdirSync(setupAgentsDir).filter((entry) => entry.endsWith(".md")).map((entry) => entry.slice(0, -3)).sort()
  : [];
if (JSON.stringify(actualSetupAgents) !== JSON.stringify([...expectedSetupAgents].sort())) {
  errors.push(`setup/agents inventory mismatch: expected ${expectedSetupAgents.join(", ")}; found ${actualSetupAgents.join(", ")}`);
}
for (const name of expectedSetupSkills) {
  mustExist(join(root, "setup", "skills", name, "SKILL.md"));
}
mustExist(join(root, "setup", "skills", "telegram", "scripts", "telegram.py"));

// A missing companion leaves a dangling reference even when every copy succeeds.
const agentCompanions = ["CODING_CONVENTIONS.md", "CLOUD_PLATFORM.md"];
const setupAgentsFile = join(root, "setup", "AGENTS.md");
// Holds docs/adr/20260820-split-coding-conventions-from-setup-agents.md.
const setupConventions = join(root, "setup", "CODING_CONVENTIONS.md");
mustExist(setupAgentsFile);
const setupAgents = existsSync(setupAgentsFile) ? readFileSync(setupAgentsFile, "utf8") : "";
const setupGuide = readFileSync(join(root, "setup", "README.md"), "utf8");
const syncSkill = readFileSync(join(root, ".agents", "skills", "sync-pi-setup", "SKILL.md"), "utf8");
for (const file of agentCompanions) {
  mustExist(join(root, "setup", file));
  if (!setupAgents.includes(`~/.agents/${file}`)) errors.push(`setup/AGENTS.md: missing reference to ~/.agents/${file}`);
  if (!setupGuide.includes(file)) errors.push(`setup/README.md: missing companion ${file}`);
  if (!syncSkill.includes(file)) errors.push(`sync-pi-setup: missing companion ${file}`);
}
if (existsSync(setupConventions) && !readFileSync(setupConventions, "utf8").startsWith("# Coding Conventions\n")) {
  errors.push("setup/CODING_CONVENTIONS.md: must open with '# Coding Conventions' — repositories that adopt this file merge it in under that title");
}
// This repo's own AGENTS.md embeds the conventions as a section; a hand-kept copy drifts.
// Holds docs/adr/20261108-embed-the-coding-conventions-in-the-root-agents-md.md.
if (existsSync(setupConventions)) {
  errors.push(...validateEmbeddedConventions({
    agentsText: readFileSync(join(root, "AGENTS.md"), "utf8"),
    conventionsText: readFileSync(setupConventions, "utf8"),
  }));
}
const readme = readFileSync(join(root, "README.md"), "utf8");
const replicationSources = [
  "setup/README.md",
  "setup/settings.example.json",
  "setup/settings.local.example.json",
  "setup/configs/*.json",
  "setup/agents/*.md",
  "setup/skills/*",
  "packages/extensions/bots/templates/*",
  "setup/AGENTS.md",
  "setup/auth.example.json",
  "setup/mcp-adapter.example.json",
  "setup/web-search.example.json",
  "setup/models.example.json",
];
const replicationSection = readme.match(/## Replicate this setup with an agent\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
if (!replicationSection) errors.push("README.md: missing agent replication runbook");
if (!replicationSection.includes("Guide the user through full vs. partial sync")) errors.push("README.md: replication runbook must guide full vs. partial customization");
if (!replicationSection.includes("full portable sync (default)")) errors.push("README.md: replication runbook must default to full portable sync");
if (!replicationSection.includes("individual items in that category")) errors.push("README.md: partial sync must support individual resource selection");
for (const source of replicationSources) {
  if (!replicationSection.includes(source)) errors.push(`README.md: replication runbook missing ${source}`);
}
const freshProfile = readme.match(/## Reference recipe: fresh full profile\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
const freshCommands = freshProfile.match(/```bash\n([\s\S]*?)\n```/)?.[1].split("\n") ?? [];
const mergeProfile = readme.match(/## Reference recipe: merge into an existing setup\n([\s\S]*?)(?=\n## |$)/)?.[1] ?? "";
const mergeInstructions = mergeProfile.split(/\n\d+\. /).find((step) => step.includes("~/.agents/AGENTS.md")) ?? "";
for (const file of agentCompanions) {
  const source = `setup/${file}`;
  const target = `~/.agents/${file}`;
  if (!replicationSection.includes(`| \`${source}\` | \`${target}\` |`)) errors.push(`README.md: missing mapping from ${source} to ${target}`);
  if (!freshCommands.includes(`cp ${source} ${target}`)) errors.push(`README.md: fresh profile must copy ${source} to ${target}`);
  if (!mergeInstructions.includes(file)) errors.push(`README.md: merge instructions missing ${file}`);
}
const agentsSection = readme.match(/### Agents\n\n([\s\S]*?)(?=\n### |\n## |$)/)?.[1] ?? "";
for (const name of expectedSetupAgents) {
  const path = join(setupAgentsDir, `${name}.md`);
  mustExist(path);
  if (!agentsSection.includes(`- \`${name}\``)) errors.push(`README.md: Agents section missing ${name}`);
  if (existsSync(path)) {
    const content = readFileSync(path, "utf8");
    if (!content.includes("tools: read, bash, grep, find, ls")) errors.push(`${path}: setup agent must stay read-only`);
    if (!content.includes("model: openai/gpt-5.6-luna")) errors.push(`${path}: unexpected model override`);
    if (!content.includes("thinking: medium")) errors.push(`${path}: expected medium thinking level`);
    if (!content.includes("prompt_mode: replace")) errors.push(`${path}: expected replace prompt mode`);
  }
}

for (const path of walkFiles(join(root, "packages"), (p) => p.endsWith(".json"))) readJson(path);
for (const path of walkFiles(join(root, "setup"), (p) => p.endsWith(".json"))) readJson(path);

if (existsSync(join(root, "setup", "bots"))) {
  errors.push("setup/bots: bot templates moved into packages/extensions/bots/templates/ (single source of truth; remove duplicate setup/bots/)");
}
const botsPkgForTemplates = readJson(join(root, "packages", "extensions", "bots", "package.json"));
if (botsPkgForTemplates && !botsPkgForTemplates.files?.includes("templates")) {
  errors.push("packages/extensions/bots/package.json: files must publish templates");
}
const botTemplatesDir = join(root, "packages", "extensions", "bots", "templates");
mustExist(botTemplatesDir);
if (existsSync(botTemplatesDir)) {
  const botsReadmePath = join(botTemplatesDir, "README.md");
  mustExist(botsReadmePath);
  mustExist(join(botTemplatesDir, "triggers.example.json"));
  const botsReadme = existsSync(botsReadmePath) ? readFileSync(botsReadmePath, "utf8") : "";
  const actualBotTemplates = walkFiles(botTemplatesDir, (p) => p.endsWith(".example.json"))
    .map((p) => p.slice(botTemplatesDir.length + 1))
    .sort();
  const expectedBotTemplates = [
    "rules.example.json",
    "slack-inbox.config.example.json",
    "slack-muted.example.json",
    "triggers.example.json",
  ];
  if (JSON.stringify(actualBotTemplates) !== JSON.stringify(expectedBotTemplates)) {
    errors.push(
      `packages/extensions/bots/templates: template inventory mismatch — expected [${expectedBotTemplates.join(", ")}], found [${actualBotTemplates.join(", ")}]`,
    );
  }
  const triggersExample = readJson(join(botTemplatesDir, "triggers.example.json"));
  if (triggersExample !== undefined) {
    if (!Array.isArray(triggersExample) || triggersExample.length === 0) {
      errors.push("packages/extensions/bots/templates/triggers.example.json: must be a non-empty JSON array");
    } else {
      for (const entry of triggersExample) {
        if (entry?.kind === "script" && typeof entry.scriptPath === "string" && !entry.scriptPath.startsWith("/")) {
          mustExist(join(botTemplatesDir, entry.scriptPath));
        }
      }
    }
  }
  for (const full of walkFiles(botTemplatesDir, () => true).sort()) {
    const relFromBots = full.slice(botTemplatesDir.length + 1);
    if (relFromBots !== "README.md" && !botsReadme.includes(`\`${relFromBots}\``)) {
      errors.push(`packages/extensions/bots/templates/README.md: missing documentation entry for ${relFromBots}`);
    }
    if (relFromBots.endsWith(".mjs")) {
      try {
        execFileSync(process.execPath, ["--check", full], { stdio: "pipe" });
      } catch (error) {
        const stderr = String(error?.stderr ?? error?.message ?? "").trim();
        errors.push(`packages/extensions/bots/templates/${relFromBots}: syntax check failed (${stderr})`);
      }
    }
    const content = readFileSync(full, "utf8");
    for (const hit of findHardcodedSlackIds(content)) {
      errors.push(`packages/extensions/bots/templates/${relFromBots}:${hit.line}: looks like a real Slack ID "${hit.id}" — use an explicit placeholder such as U_YOUR_SLACK_USER_ID or D_YOUR_SELF_DM_CHANNEL_ID`);
    }
  }
}
// Holds docs/adr/20261222-keep-this-repository-a-general-seed-that-nothing-copies-into.md: a skill that
// copies between a machine and this repository starts only when a person names it. Claude Code and Pi
// read the first mark, Codex the second.
const manualSkills = ["sync-bots-setup", "sync-pi-setup"];
for (const name of manualSkills) {
  const read = (...parts) => {
    const path = join(root, ".agents", "skills", name, ...parts);
    return existsSync(path) ? readFileSync(path, "utf8") : "";
  };
  if (!isPersonOnlySkill({ skillText: read("SKILL.md"), codexText: read("agents", "openai.yaml") })) {
    errors.push(`.agents/skills/${name}: must be started by a person only: disable-model-invocation: true in SKILL.md's front matter, and allow_implicit_invocation: false in agents/openai.yaml for Codex`);
  }
}
for (const name of expectedSkills) {
  mustExist(join(root, ".agents", "skills", name, "SKILL.md"));
  const claudeSkillPath = join(root, ".claude", "skills", name);
  mustExist(claudeSkillPath);
  if (existsSync(claudeSkillPath)) {
    const st = lstatSync(claudeSkillPath);
    if (!st.isSymbolicLink()) errors.push(`${claudeSkillPath}: expected symlink to .agents/skills/${name}`);
    else if (readlinkSync(claudeSkillPath) !== `../../.agents/skills/${name}`) errors.push(`${claudeSkillPath}: symlink target must be ../../.agents/skills/${name}`);
  }
}
/**
 * Cross-package record-type contracts. Each extension declares these literals itself
 * rather than importing them, so every package stays individually installable — which
 * also means a rename on one side would silently stop cost accounting with every
 * package's own tests still green. This is the check that would catch it.
 *
 * A missing file is not an error: producers are optional by design, and the reader must
 * work with any subset of them installed. Only a present file that no longer declares
 * its side of the contract is a failure.
 */
const recordTypeContracts = [
  {
    literal: "pi-cost-record",
    // Optional producers: the reader must not require any of them to be installed.
    writers: [
      "packages/extensions/cache-optimization/extensions/cache-optimization.ts",
      "packages/extensions/openai-tts/extensions/openai-tts/index.ts",
    ],
    readers: ["packages/extensions/simple-statusline/extensions/simple-statusline/session-cost.ts"],
  },
];
for (const contract of recordTypeContracts) {
  for (const [role, paths] of [["writer", contract.writers], ["reader", contract.readers]]) {
    for (const relative of paths) {
      const path = join(root, relative);
      if (!existsSync(path)) continue;
      if (!readFileSync(path, "utf8").includes(`"${contract.literal}"`)) {
        errors.push(`${relative}: ${role} no longer declares record type "${contract.literal}" — cost accounting would silently stop`);
      }
    }
  }
}

// Holds docs/adr/20261222-keep-this-repository-a-general-seed-that-nothing-copies-into.md,
// docs/adr/20261222-rewrite-public-history-once-to-remove-private-details.md and what still stands of
// docs/adr/20260811-keep-workplace-material-out-by-a-structure-scan.md: a file here is published, and
// a private name cannot be unpublished once pushed.
const privateTerms = parsePrivateTerms(process.env.PRIVATE_TERMS);
errors.push(...scanRepository(root, { privateTerms, required: process.env.PRIVATE_TERMS_REQUIRED === "true" }));

ensureNoForbiddenNames();

if (errors.length) {
  console.error(redact(errors.join("\n"), privateTerms)); // CI logs are public
  process.exit(1);
}
console.log(`structure ok: ${expectedExtensions.length} extensions, ${expectedSkills.length} project skill, ${expectedThemes.length} theme, ${expectedSetupAgents.length} setup agent, ${expectedSetupSkills.length} setup skill`);
console.log(privateTerms.length > 0 ? `private terms: ${privateTerms.length} checked` : "private terms: not checked (PRIVATE_TERMS is not set)");
