import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL(".", import.meta.url)), "..");

test("every verification recipe parses and names only paths that exist", () => {
  const run = spawnSync(join(root, "scripts", "verify"), ["check"], { cwd: root, encoding: "utf8" });
  assert.equal(run.status, 0, `scripts/verify check failed:\n${run.stdout}${run.stderr}`);
});

test("wrapped multiline Proves text reaches written evidence whole", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-plugins-verify-"));
  try {
    mkdirSync(join(dir, "scripts"), { recursive: true });
    mkdirSync(join(dir, "verification", "recipes"), { recursive: true });
    copyFileSync(join(root, "scripts", "verify.mts"), join(dir, "scripts", "verify.mts"));
    writeFileSync(join(dir, "verification", "harness.md"), "ask-first: ask\n");
    writeFileSync(
      join(dir, "verification", "recipes", "sample.md"),
      [
        "---",
        "kind: walk",
        "covers: .",
        "---",
        "# Sample",
        "",
        "## Scenarios",
        "",
        "### multi",
        "Run: `echo ok`",
        "Proves: first line of claim",
        "  second line of claim",
        "  third line of claim.",
        "Check: exit",
        "",
      ].join("\n"),
    );
    const run = spawnSync("node", [join(dir, "scripts", "verify.mts"), "walk", "sample", "multi"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(run.status, 0, `verify walk failed:\n${run.stdout}${run.stderr}`);
    const match = /evidence in (\S+)/.exec(run.stdout);
    assert.ok(match, `expected evidence path in output:\n${run.stdout}`);
    const evidence = readFileSync(join(dir, match[1]), "utf8");
    assert.match(evidence, /first line of claim second line of claim third line of claim\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
