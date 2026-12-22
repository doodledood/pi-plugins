// Keeps credentials and private content out of commit messages, which are as public as the files and
// far harder to take back. Holds docs/adr/20261222-rewrite-public-history-once-to-remove-private-details.md.
//
//   node scripts/commit-messages.mjs FILE       check one message; .githooks/commit-msg runs this
//   node scripts/commit-messages.mjs --new      check the commits origin/main does not have yet
//   node scripts/commit-messages.mjs --history [REVISION...]
//                                               check the commits `git log` lists for these (default HEAD)
//   node scripts/commit-messages.mjs --enable   switch the hook on for this clone; `npm install` runs this
//
// A merged message can only be corrected by rewriting public history, so the structure check reads
// --new and never fails on an old one. No output repeats what was found, because CI logs and agent
// transcripts are read by others too.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isMain } from "./is-main.mjs";
import { findPrivateContent, parsePrivateTerms } from "./private-content.mjs";

const SHAPES = [
  ["a Google API key", /(?<![\w-])AIza[\w-]{35}(?![\w-])/],
  ["an OpenAI or Anthropic key", /(?<![\w-])sk-[\w-]*?(?=\w*\d)\w{16,}/],
  ["a GitHub token", /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/],
  ["an AWS access key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/],
  ["a Slack token", /(?<![\w-])(?:xox[abeoprs]|xapp)-[\w-]{10,}/],
  ["a Telegram bot token", /(?<!\d)\d{8,10}:AA[\w-]{32,}/],
  ["a signed web token", /(?<![\w-])eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]+/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY/],
];

/** Words that mark a variable as a credential: API_KEY and apiKey do, KEYBOARD_LAYOUT does not. */
const CREDENTIAL_WORDS = new Set(["apikey", "auth", "cookie", "credential", "credentials", "jwt", "key", "keys", "pass", "passphrase", "passwd", "password", "pat", "secret", "secrets", "token", "tokens", "webhook"]);

/** What must not appear in a message because the variable `name` holds `value`; undefined when nothing is secret. */
function secretOf(name, value) {
  const password = /:\/\/[^\s/@:]*:([^\s/@]+)@/.exec(value)?.[1]; // a login inside an address
  if (password) return password.length >= 8 ? password : value;
  const words = name.split(/[^A-Za-z0-9]+|(?<=[a-z0-9])(?=[A-Z])/).map((word) => word.toLowerCase());
  if (!words.some((word) => CREDENTIAL_WORDS.has(word))) return undefined;
  if (/^https?:\/\//.test(value) && !words.includes("webhook")) return undefined;
  if (value.startsWith("~/") || (value.startsWith("/") && existsSync(value))) return undefined; // where a credential is, not what it is
  // A short plain word or number, such as a mode or a limit, turns up in ordinary text.
  return value.length >= 20 || (value.length >= 8 && /\d/.test(value) && /[A-Za-z]/.test(value)) ? value : undefined;
}

/** Each credential in `text`, as { line, message }: a known shape, or what a variable in `env` holds. */
export function findCredentials(text, env = {}) {
  const shapes = text.split("\n").flatMap((content, index) => SHAPES
    .filter(([, pattern]) => pattern.test(content))
    .map(([what]) => ({ line: index + 1, message: `looks like ${what}` })));
  const held = Object.entries(env).flatMap(([name, raw]) => {
    const secret = secretOf(name, (raw ?? "").trim());
    const at = secret ? text.indexOf(secret) : -1;
    return at < 0 ? [] : [{ line: text.slice(0, at).split("\n").length, message: `holds the value of $${name}` }];
  });
  return [...shapes, ...held];
}

/**
 * The part of a message file that Git keeps. `git commit --verbose` puts the diff below a scissors line
 * and a second comment line; a scissors line on its own is part of the message.
 */
export function keptMessage(text) {
  return text.split(/^(\S+) -{24} >8 -{24}\n\1 /m)[0];
}

/** What `git` prints. An error carries Git's own words only, because its output may hold a credential. */
function git(cwd, ...args) {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`git ${args[0]} failed: ${String(error.stderr ?? "").trim() || error.code || `exit ${error.status}`}`);
  }
}

/** The same, trimmed, or undefined when Git fails, as it does for a setting or a branch that is not there. */
function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args).trim();
  } catch {
    return undefined;
  }
}

/** Every problem in the messages and identities of the commits `git log` lists for `revisions`, and how many it read. */
export function scanHistory(cwd, { privateTerms = [], revisions = ["HEAD"] } = {}) {
  if (!revisions.some((revision) => revision.includes("..")) && tryGit(cwd, "rev-parse", "--is-shallow-repository") === "true") {
    throw new Error("this clone holds only recent commits, so the rest cannot be checked; run `git fetch --unshallow`");
  }
  const records = git(cwd, "log", "-z", "--format=%h%n%an <%ae>%n%cn <%ce>%n%B", ...revisions, "--").split("\0").filter(Boolean);
  const problems = records.flatMap((record) => {
    const [id, author, committer, ...lines] = record.split("\n");
    const message = lines.join("\n");
    return [
      ...findPrivateContent(author, { privateTerms }).map((hit) => `commit ${id}: the author ${hit.message}`),
      ...findPrivateContent(committer, { privateTerms }).map((hit) => `commit ${id}: the committer ${hit.message}`),
      ...[...findCredentials(message), ...findPrivateContent(message, { privateTerms })].map((hit) => `commit ${id}, message line ${hit.line}: ${hit.message}`),
    ];
  });
  return { problems, read: records.length };
}

const HOOKS = ".githooks";

/**
 * Point this clone at .githooks and say what happened; nothing to say when it already was. A folder
 * inside another repository, and a clone or machine with hooks of its own, are left alone: Git runs
 * hooks from one folder only, so switching these on would switch those off.
 */
export function enableHook(cwd) {
  if (tryGit(cwd, "rev-parse", "--show-prefix") !== "") return "";
  const unchecked = "commit messages here are not checked before a commit";
  const configured = tryGit(cwd, "config", "--get", "core.hooksPath");
  if (configured === HOOKS) return "";
  if (configured !== undefined) return `${unchecked}: Git already takes its hooks from ${configured}`;
  const folder = resolve(cwd, tryGit(cwd, "rev-parse", "--git-path", "hooks") ?? ".git/hooks");
  if (existsSync(folder) && readdirSync(folder).some((file) => !file.endsWith(".sample"))) {
    return `${unchecked}: this clone has hooks of its own in ${folder}`;
  }
  try {
    git(cwd, "config", "--local", "core.hooksPath", HOOKS);
  } catch (error) {
    return `${unchecked}: ${error.message}`;
  }
  return `commit messages in this clone are now checked for credentials (${HOOKS}/commit-msg)`;
}

const NOT_MADE = `The commit was not made. If the shell put this here: in double quotes or an unquoted heredoc it replaces $NAME
with the variable's value. Write the message with your file tool, or in a heredoc whose marker is quoted (<<'EOF'),
and run \`git commit -F FILE\`. If it is nothing secret or private, reword that line.`;

function checkHistory(revisions) {
  const { problems, read } = scanHistory(process.cwd(), { privateTerms: parsePrivateTerms(process.env.PRIVATE_TERMS), revisions });
  if (problems.length === 0) {
    console.log(`commit messages ok: ${read} checked`);
    return;
  }
  console.error(problems.join("\n"));
  console.error("A pushed credential is public from that moment: revoke it first, then fix the commit.");
  process.exitCode = 1; // process.exit would cut a long list short on a pipe
}

function main([argument, ...revisions]) {
  if (argument === "--enable") {
    const said = enableHook(process.cwd());
    if (said) console.log(said);
  } else if (argument === "--history") {
    checkHistory(revisions.length > 0 ? revisions : undefined);
  } else if (argument === "--new") {
    if (tryGit(process.cwd(), "rev-parse", "--verify", "--quiet", "origin/main") === undefined) {
      if (process.env.CI) throw new Error("there is no origin/main to compare with, so the new commit messages are not checked");
      console.log("commit messages: not checked (there is no origin/main to compare with)");
    } else {
      checkHistory(["origin/main..HEAD"]);
    }
  } else if (argument) {
    const message = keptMessage(readFileSync(argument, "utf8"));
    const found = [...findCredentials(message, process.env), ...findPrivateContent(message)];
    if (found.length > 0) {
      console.error(found.map((hit) => `commit message line ${hit.line}: ${hit.message}`).join("\n"));
      console.error(NOT_MADE);
      process.exitCode = 1;
    }
  } else {
    console.error("usage: node scripts/commit-messages.mjs FILE | --new | --history [REVISION...] | --enable");
    process.exitCode = 2;
  }
}

if (isMain(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
