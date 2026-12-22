import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { enableHook, findCredentials, keptMessage, scanHistory } from "./commit-messages.mjs";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");
/** Joins a made-up credential at run time, so that no scanner reads one in this file. */
const made = (...parts) => parts.join("");
const googleKey = made("AI", "za", "Sy0aB1cD2eF3gH4iJ5kL6mN7oP8qR9sT0uV");
const says = (text, env) => findCredentials(text, env).map((hit) => `${hit.line}: ${hit.message}`);

test("each kind of credential is reported on its line, without its value", () => {
  const cases = [
    [googleKey, /Google API key/],
    [made("sk", "-ant-api03-", "a1b2c3d4e5f6g7h8i9j0"), /OpenAI or Anthropic key/],
    [made("gh", "p_", "a1b2c3d4e5f6g7h8i9j0a1b2c3d4e5f6g7h8"), /GitHub token/],
    [made("AK", "IA", "ABCDEFGH12345678"), /AWS access key/],
    [made("xo", "xb-", "123456789012-abcdef"), /Slack token/],
    [made("1234567890", ":AA", "a1b2c3d4e5f6g7h8i9j0a1b2c3d4e5f6"), /Telegram bot token/],
    [made("ey", "JhbGciOiJIUzI1NiJ9.", "ey", "JzdWIiOiIxMjM0NTY3ODkwIn0.", "c2lnbmF0dXJl"), /signed web token/],
    [made("-----BEGIN ", "RSA PRIVATE KEY-----"), /private key/],
  ];
  for (const [value, expected] of cases) {
    const found = findCredentials(`feat: add it\n\nAlias (300K, ${value}) added.`);
    assert.equal(found.length, 1, String(expected));
    assert.equal(found[0].line, 3);
    assert.match(found[0].message, expected);
    assert.ok(!found[0].message.includes(value), "the value is never repeated");
  }
});

test("ordinary messages pass", () => {
  assert.deepEqual(says([
    "fix(setup): read $GEMINI_API_KEY from the environment",
    "The fallback key is \"$GEMINI_API_KEY\"; see task-format-invalid-checker-verdicts-once.",
    "Reverts 8f14e45fceea167a5a36dedd4bea2543a1b2c3d4 and sk-for-rejected-alternatives.",
    "Merge pull request #12 from someone/fix/tokens",
  ].join("\n")), []);
});

test("the value of a credential variable is caught whatever its shape", () => {
  const env = {
    INTERNAL_API_KEY: "plain words 4711",
    DB_PASSWORD: "correct-horse-battery",
    GOOGLE_APPLICATION_CREDENTIALS: "/etc/gcp/account.json",
    TOKEN_LIMIT: "300000",
    EDITOR_NAME: "a long editor name",
  };
  assert.deepEqual(says("uses plain words 4711\nand correct-horse-battery", env), ["1: holds the value of $INTERNAL_API_KEY", "2: holds the value of $DB_PASSWORD"]);
  assert.deepEqual(says("/etc/gcp/account.json, 300000, a long editor name", env), []);
});

test("the diff that `git commit --verbose` shows below the message is not read", () => {
  assert.equal(keptMessage("fix: x\n# ------------------------ >8 ------------------------\n+ fixture"), "fix: x\n");
});

/** A new repository holding the hook and the scripts it runs, in a folder that is gone when the test ends. */
function repository(t) {
  const dir = mkdtempSync(join(tmpdir(), "commit-messages-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(join(root, ".githooks"), join(dir, ".githooks"), { recursive: true });
  mkdirSync(join(dir, "scripts"));
  for (const file of ["commit-messages.mjs", "is-main.mjs", "private-content.mjs", "verify-structure-helpers.mjs"]) {
    cpSync(join(root, "scripts", file), join(dir, "scripts", file));
  }
  const env = {
    PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(dir, "none"),
    GIT_AUTHOR_NAME: "Ada", GIT_AUTHOR_EMAIL: "ada@example.com", GIT_COMMITTER_NAME: "Ada", GIT_COMMITTER_EMAIL: "ada@example.com",
    DEMO_API_KEY: googleKey,
  };
  const shell = (script) => spawnSync("sh", ["-c", script], { cwd: dir, env, encoding: "utf8" });
  shell("git init -q");
  return { dir, shell };
}

test("a key the shell writes into a double-quoted message never becomes a commit", (t) => {
  const { dir, shell } = repository(t);
  assert.match(enableHook(dir), /now checked/);
  const refused = shell('git commit -q --allow-empty -m "feat: add the alias (300K, $DEMO_API_KEY)"');
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /line 1: looks like a Google API key/);
  assert.match(refused.stderr, /holds the value of \$DEMO_API_KEY/);
  assert.ok(!refused.stderr.includes(googleKey), "the refusal does not repeat the key");
  assert.notEqual(shell("git rev-parse --verify -q HEAD").status, 0, "nothing was committed");

  const kept = shell("git commit -q --allow-empty -F - <<'EOF'\nfeat: add the alias (300K, $DEMO_API_KEY)\nEOF");
  assert.equal(kept.status, 0, kept.stderr);
  assert.equal(shell("git log -1 --format=%s").stdout.trim(), "feat: add the alias (300K, $DEMO_API_KEY)");
});

test("the history check finds a key and a private name that a clone without the hook let through", (t) => {
  const { dir, shell } = repository(t);
  assert.equal(shell('git commit -q --allow-empty -m "feat: fine" && git commit -q --allow-empty -m "feat: key $DEMO_API_KEY"').status, 0);
  assert.equal(shell('git -c user.name=x commit -q --allow-empty --author "Acme Bot <bot@acme.example>" -m "fix: more"').status, 0);
  const { problems, read } = scanHistory(dir, { privateTerms: ["acme"] });
  assert.equal(read, 3);
  assert.equal(problems.length, 2);
  assert.match(problems[0], /^commit [0-9a-f]+: the author holds a term from the private list/);
  assert.match(problems[1], /^commit [0-9a-f]+, message line 1: looks like a Google API key$/);

  const run = shell("node scripts/commit-messages.mjs --history");
  assert.equal(run.status, 1);
  assert.match(run.stderr, /revoke it first/);
  assert.ok(!(run.stdout + run.stderr).includes(googleKey), "the log does not repeat the key");

  shell("git branch elsewhere && git reset -q --hard HEAD~2");
  assert.match(shell("node scripts/commit-messages.mjs --history").stdout, /ok: 1 checked/);
  assert.equal(shell("node scripts/commit-messages.mjs --history --branches").status, 1, "a branch other than the current one");
});

test("switching the hook on leaves other hooks and other repositories alone", (t) => {
  const { dir, shell } = repository(t);
  assert.equal(enableHook(join(dir, "scripts")), "", "a copy inside another repository");
  assert.equal(shell("git config --get core.hooksPath").status, 1);
  shell("git config --local core.hooksPath .husky");
  assert.match(enableHook(dir), /not checked.*\.husky/);
  assert.equal(shell("git config --get core.hooksPath").stdout.trim(), ".husky");
  shell("git config --local core.hooksPath .githooks");
  assert.equal(enableHook(dir), "", "already on");
});

test("an install switches the hook on, and Git can run it", () => {
  const { scripts } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.equal(scripts.prepare, "node scripts/commit-messages.mjs --enable");
  assert.match(execFileSync("git", ["ls-files", "--stage", ".githooks/commit-msg"], { cwd: root, encoding: "utf8" }), /^100755 /);
});
