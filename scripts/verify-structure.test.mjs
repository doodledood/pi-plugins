import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { embedConventions, findHardcodedSlackIds, isPersonOnlySkill, isRuntimeStateName, validateEmbeddedConventions, validateLocalSettings } from "./verify-structure-helpers.mjs";

const rootBundleSource = "git:github.com/doodledood/pi-plugins@main";
const portablePackage = "git:github.com/doodledood/manifest-dev@main";
const localExtension = "/ABSOLUTE/PATH/TO/pi-plugins/packages/extensions/advisor-consult";
const localTheme = "/ABSOLUTE/PATH/TO/pi-plugins/packages/themes/deep-focus-pi";

function validate(localPackages) {
  return validateLocalSettings({
    installedPackages: [portablePackage, rootBundleSource],
    localPackages,
    expectedExtensions: ["advisor-consult"],
    expectedThemes: ["deep-focus-pi"],
  });
}

test("local settings preserve portable helpers and replace the root bundle with local resources", () => {
  assert.deepEqual(validate([portablePackage, localExtension, localTheme]), []);
});

test("local settings report a missing portable helper", () => {
  assert.deepEqual(validate([localExtension, localTheme]), [
    `setup/settings.local.example.json: missing portable package ${portablePackage}`,
  ]);
});

test("local settings reject retaining the upstream root bundle", () => {
  assert.deepEqual(validate([portablePackage, rootBundleSource, localExtension, localTheme]), [
    "setup/settings.local.example.json: local profile must replace the upstream pi-plugins bundle",
  ]);
});

test("local settings report missing local extension and theme packages", () => {
  assert.deepEqual(validate([portablePackage]), [
    "setup/settings.local.example.json: missing local extension advisor-consult",
    "setup/settings.local.example.json: missing local theme deep-focus-pi",
  ]);
});

const conventionsText = "# Coding Conventions\n\n## Solution design\n\n- Close the class.\n";
const embedded = "## Coding Conventions\n\n### Solution design\n\n- Close the class.\n";

test("embedded conventions section matching the source passes, before another section or at EOF", () => {
  assert.deepEqual(validateEmbeddedConventions({ agentsText: `# Repo\n\n${embedded}\n## Later\n\nx\n`, conventionsText }), []);
  assert.deepEqual(validateEmbeddedConventions({ agentsText: `# Repo\n\n${embedded}`, conventionsText }), []);
});

test("embedded conventions section that drifted from the source fails", () => {
  const drifted = embedded.replace("Close the class.", "Patch the instance.");
  assert.equal(validateEmbeddedConventions({ agentsText: drifted, conventionsText }).length, 1);
});

test("missing embedded conventions section fails", () => {
  assert.equal(validateEmbeddedConventions({ agentsText: "# Repo\n", conventionsText }).length, 1);
});

test("a drifted section's error names the command that regenerates it", () => {
  const [error] = validateEmbeddedConventions({ agentsText: `# Repo\n\n## Coding Conventions\n\nstale\n`, conventionsText });
  assert.match(error, /node scripts\/embed-conventions\.mjs/);
});

test("embedding rewrites only the section, at the end of the file", () => {
  const stale = "# Repo\n\nIntro.\n\n## Coding Conventions\n\n### Old\n\n- Patch the instance.\n";
  assert.equal(embedConventions({ agentsText: stale, conventionsText }), `# Repo\n\nIntro.\n\n${embedded}`);
});

test("embedding rewrites only the section, before a later section", () => {
  const stale = "# Repo\n\n## Coding Conventions\n\n### Old\n\n- Patch the instance.\n\n## Later\n\nx\n";
  assert.equal(embedConventions({ agentsText: stale, conventionsText }), `# Repo\n\n${embedded}\n## Later\n\nx\n`);
});

test("embedded output passes the check, and embedding it again changes nothing", () => {
  for (const stale of ["# Repo\n\n## Coding Conventions\n\nstale\n", "# Repo\n\n## Coding Conventions\n\nstale\n## Later\n\nx\n"]) {
    const once = embedConventions({ agentsText: stale, conventionsText });
    assert.deepEqual(validateEmbeddedConventions({ agentsText: once, conventionsText }), []);
    assert.equal(embedConventions({ agentsText: once, conventionsText }), once);
  }
});

test("embedding into a file with no conventions section throws instead of appending", () => {
  assert.throws(() => embedConventions({ agentsText: "# Repo\n", conventionsText }), /missing '## Coding Conventions' section/);
});

test("runtime state is caught by its name, not by a document that mentions it", () => {
  for (const name of ["sessions", "mcp-oauth", "mcp-cache", "mcp-npx-cache", "pi-debug.log", "pi-crash-2026.log"]) assert.equal(isRuntimeStateName(name), true, name);
  for (const name of ["20261101-derive-the-orchestrator-role-from-started-sessions.md", "sessions.md", "my-sessions"]) assert.equal(isRuntimeStateName(name), false, name);
});

test("a deeper 'Coding Conventions' heading above the section is left alone", () => {
  const agentsText = "# Repo\n\n### Coding Conventions\n\nA hand-written note.\n\n## Coding Conventions\n\nstale\n";
  assert.equal(
    embedConventions({ agentsText, conventionsText }),
    `# Repo\n\n### Coding Conventions\n\nA hand-written note.\n\n${embedded}`,
  );
});

test("a '# ' line inside a fenced block is neither demoted nor read as the section's end", () => {
  const fencedConventions = "# Coding Conventions\n\n## Shell\n\n```sh\n# a comment\nls\n```\n";
  const fencedEmbedded = "## Coding Conventions\n\n### Shell\n\n```sh\n# a comment\nls\n```\n";
  const once = embedConventions({ agentsText: "# Repo\n\n## Coding Conventions\n\nstale\n\n## Later\n\nx\n", conventionsText: fencedConventions });
  assert.equal(once, `# Repo\n\n${fencedEmbedded}\n## Later\n\nx\n`);
  assert.deepEqual(validateEmbeddedConventions({ agentsText: once, conventionsText: fencedConventions }), []);
  assert.equal(embedConventions({ agentsText: once, conventionsText: fencedConventions }), once);
});

test("an unclosed code fence fails loudly instead of swallowing later sections", () => {
  const agentsText = "# Repo\n\n## Coding Conventions\n\nstale\n\n## Later\n\nx\n";
  assert.throws(() => embedConventions({ agentsText, conventionsText: "# Coding Conventions\n\n```sh\n# c\n" }), /setup\/CODING_CONVENTIONS\.md: a code fence opened with ``` never closes/);
  assert.throws(() => embedConventions({ agentsText: "# Repo\n\n~~~\n## Coding Conventions\n", conventionsText }), /AGENTS\.md: a code fence opened with ~~~ never closes/);
  assert.equal(validateEmbeddedConventions({ agentsText, conventionsText: "# Coding Conventions\n\n```\n" }).length, 1);
});

test("findHardcodedSlackIds catches real-looking Slack IDs while allowing explicit placeholders and timestamps", () => {
  const clean = [
    '"ownerUserId": "U_YOUR_SLACK_USER_ID"',
    '"selfDmChannelId": "D_YOUR_SELF_DM_CHANNEL_ID"',
    '"expiresAt": "2026-12-08T20:00:00Z"',
    'const TIMEOUT_MS = 35000;',
  ].join("\n");
  assert.deepEqual(findHardcodedSlackIds(clean), []);

  const leaked = [
    '"ownerUserId": "U09TESTUSER1"',
    '"selfDmChannelId": "D01TESTDM999"',
    'channel: C08CHAN12345',
  ].join("\n");
  assert.deepEqual(findHardcodedSlackIds(leaked), [
    { line: 1, id: "U09TESTUSER1" },
    { line: 2, id: "D01TESTDM999" },
    { line: 3, id: "C08CHAN12345" },
  ]);
});

test("a skill is person-only when its front matter and its Codex policy both say so", () => {
  const skillText = "---\nname: sync\ndisable-model-invocation: true\n---\n\n# Sync\n";
  const codexText = "interface:\n  display_name: Sync\npolicy:\n  allow_implicit_invocation: false\n";
  assert.equal(isPersonOnlySkill({ skillText, codexText }), true);
  assert.equal(isPersonOnlySkill({ skillText, codexText: "" }), false);
  assert.equal(isPersonOnlySkill({ skillText: "", codexText }), false);
  const markInBody = "---\nname: sync\n---\n\ndisable-model-invocation: true\n---\n";
  assert.equal(isPersonOnlySkill({ skillText: markInBody, codexText }), false);
});

test("the structure check fails on a private term and never prints it", () => {
  // "widget-dock" is in many file names and lines here, so it stands in for a private name.
  const run = spawnSync(process.execPath, ["scripts/verify-structure.mjs"], { encoding: "utf8", env: { ...process.env, PRIVATE_TERMS: "Widget-Dock", PRIVATE_TERMS_REQUIRED: "true" } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /packages\/extensions\/\[private\]\/package\.json:\d+: holds a term from the private list/);
  assert.doesNotMatch(run.stdout + run.stderr, /widget-dock/i);
});

test("the structure check fails when the private list is required and empty", () => {
  const run = spawnSync(process.execPath, ["scripts/verify-structure.mjs"], { encoding: "utf8", env: { ...process.env, PRIVATE_TERMS: "", PRIVATE_TERMS_REQUIRED: "true" } });
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^PRIVATE_TERMS: empty where it is required/m);
});
