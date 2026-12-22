// Finds content that belongs to one person, employer or machine rather than to this public,
// general-purpose repository. scripts/verify-structure.mjs runs it over every file.
// Holds docs/adr/20261222-keep-this-repository-a-general-seed-that-nothing-copies-into.md,
// docs/adr/20260811-keep-workplace-material-out-by-a-structure-scan.md and
// docs/adr/20261222-rewrite-public-history-once-to-remove-private-details.md.
//
// Rules a public file can state are patterns here. Names a public file must not state arrive in the
// PRIVATE_TERMS environment variable, one per line, and are never printed.

import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { REAL_LOOKING_SLACK_ID_RE } from "./verify-structure-helpers.mjs";

/** Home folder names that stand for "some user" in docs and fixtures. */
const PLACEHOLDER_HOMES = new Set(["Shared", "alice", "example", "me", "name", "owner", "runner", "someone", "tester", "user", "x", "you"]);

/** Marks a Slack ID in a fixture as made up. Real IDs are random letters and digits. */
const FAKE_SLACK_ID = /FAKE|TEST|OWNER|COLL|OTHR|FORGED|EVIL|CHAN|0123456789/;

const RULES = [
  {
    pattern: /\bmy\s+rule\b/gi,
    message: "marks a rule as one person's own; state the rule for any reader",
  },
  {
    pattern: /(?:\/Users\/|\/home\/|[A-Za-z]:\\Users\\)([A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9_-])?)/g,
    allows: (match) => PLACEHOLDER_HOMES.has(match[1]),
    message: "names a real home folder; use ~ or a placeholder such as /Users/example",
  },
  {
    pattern: /(?:~|\$HOME|\$\{HOME\})\/code(?![\w-])/g,
    message: "assumes one person's checkout folder; use a placeholder such as /path/to/repo",
  },
  {
    pattern: /\bREPOS\.md\b/g,
    message: "points at one person's merge rights; state the general rule instead",
  },
  {
    pattern: REAL_LOOKING_SLACK_ID_RE,
    allows: (match) => FAKE_SLACK_ID.test(match[0]),
    message: "looks like a real Slack ID; use a made-up one such as C0FAKE0001",
  },
];

/** The names a license's copyright line gives its holder: each word, and the words run together as a login would. */
export function licenseHolders(licenseText) {
  return [...licenseText.matchAll(/^Copyright (?:\(c\)|©)\s+[\d\s,–-]*(.+)$/gim)].flatMap((match) => {
    const words = match[1].trim().split(/\s+/).filter((word) => /^\p{L}{3,}$/u.test(word));
    return words.length > 1 ? [...words, words.join("")] : words;
  });
}

/** The names in PRIVATE_TERMS: one per line, blank lines ignored. */
export function parsePrivateTerms(raw) {
  return [...new Set((raw ?? "").split("\n").map((term) => term.trim().toLowerCase()).filter(Boolean))];
}

/**
 * Each kind of private content on each line of `text`, as { line, message }. `holders` are names that
 * only the license may hold, matched as whole words. `privateTerms` match anywhere, in any case, and
 * no message repeats one, because CI logs are public too.
 */
export function findPrivateContent(text, { holders = [], privateTerms = [] } = {}) {
  const holderName = holders.length > 0 ? new RegExp(`(?<!\\p{L})(?:${holders.join("|")})(?!\\p{L})`, "iu") : undefined;
  const found = [];
  text.split("\n").forEach((content, index) => {
    const line = index + 1;
    for (const { pattern, allows, message } of RULES) {
      if ([...content.matchAll(pattern)].some((match) => !allows?.(match))) found.push({ line, message });
    }
    const lower = content.toLowerCase();
    if (holderName?.test(content)) found.push({ line, message: "names the owner; only LICENSE does that" });
    if (privateTerms.some((term) => lower.includes(term))) {
      found.push({ line, message: "holds a term from the private list (not shown); keep that material in your local install" });
    }
  });
  return found;
}

/** `text` with every private term blanked out, in any case, longest first so that no part of one is left. */
export function redact(text, privateTerms) {
  if (privateTerms.length === 0) return text;
  const terms = [...privateTerms].sort((a, b) => b.length - a.length).map((term) => term.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"));
  return text.replace(new RegExp(terms.join("|"), "giu"), "[private]");
}

/** Types whose bytes are not text. The scan reads only their names, so a person looks at what they show. */
const BINARY_TYPES = /\.(?:gif|ico|jpe?g|mp3|mp4|pdf|png|wav|webp|woff2?)$/i;

/**
 * Every problem in the files Git would publish from `root`: tracked ones, and new ones not ignored.
 * Names and symlink targets are read as well as contents. LICENSE is exempt, since it must name its
 * holder. `required` fails an empty private list. Pass what you print through `redact`, because a
 * problem starts with the file's own name.
 */
export function scanRepository(root, { privateTerms = [], required = false } = {}) {
  const problems = [];
  const holders = existsSync(join(root, "LICENSE")) ? licenseHolders(readFileSync(join(root, "LICENSE"), "utf8")) : [];
  if (holders.length === 0) problems.push("LICENSE: no copyright holder found, so the scan cannot tell the owner's name");
  if (required && privateTerms.length === 0) {
    problems.push("PRIVATE_TERMS: empty where it is required; set the repository secret of that name, one term per line");
  }
  const names = { holders, privateTerms };
  const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  for (const file of new Set(listed.split("\0").filter(Boolean))) {
    const path = join(root, file);
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (file === "LICENSE" || !stat) continue; // a deleted file stays listed until the deletion is staged
    for (const hit of findPrivateContent(file, names)) problems.push(`${file}: the file name ${hit.message}`);
    if (stat.isSymbolicLink()) {
      for (const hit of findPrivateContent(readlinkSync(path), names)) problems.push(`${file}: the link target ${hit.message}`);
    } else if (stat.isFile() && !BINARY_TYPES.test(file)) {
      const content = readFileSync(path, "utf8");
      if (content.includes("\0")) problems.push(`${file}: holds a NUL byte, so the scan cannot read it; save it as UTF-8 text`);
      for (const hit of findPrivateContent(content, names)) problems.push(`${file}:${hit.line}: ${hit.message}`);
    }
  }
  return problems;
}
