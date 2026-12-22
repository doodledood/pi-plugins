import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join as joinPath } from "node:path";
import test from "node:test";
import { findPrivateContent, licenseHolders, parsePrivateTerms, redact, scanRepository } from "./private-content.mjs";

// The planted strings are joined here so that this file passes the scan it tests.
const join = (...parts) => parts.join("");

test("each kind of personal content is reported on its own line", () => {
  const planted = [
    [join("Merge it yourself (my", " rule, 2026-10-30)."), /one person's own/],
    [join("Session: /Users", "/grace.hopper/logs/run.md"), /real home folder/],
    [join("Session: /home", "/grace/logs/run.md"), /real home folder/],
    [join("Worktrees live in ~", "/code/.worktrees."), /checkout folder/],
    [join("Read ~/.agents/REPOS", ".md for the merge tier."), /merge rights/],
    [join('channel_id: "C0', 'B7XQ2MN9"'), /real Slack ID/],
    ["Ada's portable setup.", /names the owner/],
    ["Contact: adalovelace on GitHub.", /names the owner/],
  ];
  for (const [text, message] of planted) {
    const found = findPrivateContent(`A general rule.\n${text}\n`, { holders: ["Ada", "Lovelace", "AdaLovelace"] });
    assert.equal(found.length, 1, text);
    assert.equal(found[0].line, 2, text);
    assert.match(found[0].message, message, text);
  }
});

test("general text that comes close is left alone", () => {
  const text = [
    "Follow the rule below; rules I set win over it.",
    "sessionFile: /Users/x/.pi/agent/sessions/a.jsonl",
    'home = "/home/me"',
    "/Users/Shared holds files for every user. Use a placeholder such as /Users/example.",
    "Open ~/codebase or ~/code-samples.",
    "Read ~/.agents/PERSONAL.md when present.",
    "Two repos: api and web, behind one adapter.",
    'channel: "C0FAKE0001", user: "U0123456789", constant: C0NFIG_VALUE',
  ].join("\n");
  assert.deepEqual(findPrivateContent(text, { holders: ["Ada"], privateTerms: ["acme"] }), []);
});

test("a private term is caught inside a longer word, in any case, without being printed", () => {
  const [found, ...rest] = findPrivateContent("fine\nimport { AcmeClient } from './client';\n", { privateTerms: ["acme"] });
  assert.equal(rest.length, 0);
  assert.equal(found.line, 2);
  assert.doesNotMatch(found.message, /acme/i);
});

test("the private list is one term per line, and absent or blank means no terms", () => {
  assert.deepEqual(parsePrivateTerms("Acme\n\n  internal-tool \nacme\n"), ["acme", "internal-tool"]);
  assert.deepEqual(parsePrivateTerms(undefined), []);
  assert.deepEqual(parsePrivateTerms(" \n"), []);
});

test("the names a license holds are read from its copyright line", () => {
  assert.deepEqual(licenseHolders("MIT License\n\nCopyright (c) 2026 Ada Lovelace\n\nPermission is hereby granted"), ["Ada", "Lovelace", "AdaLovelace"]);
  assert.deepEqual(licenseHolders("Copyright (c) 2024-2026 Ada Lovelace"), ["Ada", "Lovelace", "AdaLovelace"]);
  assert.deepEqual(licenseHolders("No holder here"), []);
});

test("a private term is blanked out of a message in any case, whole even when another is part of it", () => {
  assert.equal(redact("docs/AcmeCorp-notes.md: see acme (c++)", ["acme", "acmecorp", "c++"]), "docs/[private]-notes.md: see [private] ([private])");
  assert.equal(redact("docs/a.md", []), "docs/a.md");
});

/** What the scan reports for a new repository holding `files` ({ path: content }) and `links` ({ path: target }). */
function scan(t, files, { links = {}, ...options } = {}) {
  const root = mkdtempSync(joinPath(tmpdir(), "private-content-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync("git", ["init", "-q", root]);
  const place = (path, write) => {
    mkdirSync(dirname(joinPath(root, path)), { recursive: true });
    write(joinPath(root, path));
  };
  for (const [path, content] of Object.entries({ LICENSE: "Copyright (c) 2026 Ada Lovelace\n", ...files })) place(path, (at) => writeFileSync(at, content));
  for (const [path, target] of Object.entries(links)) place(path, (at) => symlinkSync(target, at));
  return scanRepository(root, { privateTerms: ["acme"], ...options });
}

test("a clean repository passes, and only LICENSE may name its holder", (t) => {
  assert.deepEqual(scan(t, { "README.md": "General.\n", "logo.png": Buffer.from([0x89, 0, 1]) }, { links: { "CLAUDE.md": "README.md" } }), []);
  assert.deepEqual(scan(t, { "docs/LICENSE": "Copyright (c) 2026 Ada Lovelace\n" }), ["docs/LICENSE:1: names the owner; only LICENSE does that"]);
});

test("a private term is found in contents, file names, link names and link targets", (t) => {
  const found = scan(t, { "a.md": "one\nAcme\n", "docs/acme.md": "", "acme.png": "" }, { links: { "acme-link": "a.md", "link": "../acme/a.md" } });
  assert.deepEqual(found.map((line) => line.split(" holds a term")[0]).sort(), ["a.md:2:", "acme-link: the file name", "acme.png: the file name", "docs/acme.md: the file name", "link: the link target"]);
});

test("a text file the scan cannot read fails instead of passing", (t) => {
  assert.match(scan(t, { "a.md": Buffer.from("Acme", "utf16le") }).join("\n"), /^a\.md: holds a NUL byte/);
});

test("an ignored file is not scanned, and an empty list fails only where it is required", (t) => {
  assert.deepEqual(scan(t, { ".gitignore": "local.md\n", "local.md": "Acme\n" }), []);
  assert.deepEqual(scan(t, {}, { privateTerms: [] }), []);
  assert.match(scan(t, {}, { privateTerms: [], required: true }).join("\n"), /^PRIVATE_TERMS: empty where it is required/);
});
