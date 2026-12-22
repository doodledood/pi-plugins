// Keeps credentials and private content out of commit messages, which are as public as the files and
// far harder to take back. Holds docs/adr/20261222-rewrite-public-history-once-to-remove-private-details.md.
//
//   node scripts/commit-messages.mjs FILE       check one message; .githooks/commit-msg runs this
//   node scripts/commit-messages.mjs --history [REVISION...]
//                                               check every commit reachable from HEAD, or from what
//                                               `git log` takes instead, such as --remotes=origin --tags
//   node scripts/commit-messages.mjs --enable   switch the hook on for this clone; `npm install` runs this
//
// No output repeats what was found, because CI logs and agent transcripts are read by others too.

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isMain } from "./is-main.mjs";
import { findPrivateContent, parsePrivateTerms } from "./private-content.mjs";

const SHAPES = [
  ["a Google API key", /(?<![\w-])AIza[\w-]{35}(?![\w-])/],
  ["an OpenAI or Anthropic key", /(?<![\w-])sk-(?=[\w-]*\d)[\w-]{20,}/],
  ["a GitHub token", /(?<![\w-])(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_\w{30,})/],
  ["an AWS access key", /(?<![A-Za-z0-9])(?:AKIA|ASIA)[A-Z0-9]{16}(?![A-Za-z0-9])/],
  ["a Slack token", /(?<![\w-])(?:xox[abeoprs]|xapp)-[\w-]{10,}/],
  ["a Telegram bot token", /(?<!\d)\d{8,10}:AA[\w-]{32,}/],
  ["a signed web token", /(?<![\w-])eyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]+/],
  ["a private key", /-----BEGIN [A-Z ]*PRIVATE KEY/],
];

const CREDENTIAL_NAME = /KEY|TOKEN|SECRET|PASSW|CREDENTIAL|_PAT$/i;
/** Shorter values, such as a flag or a user name, turn up in ordinary text. */
const SHORTEST_CREDENTIAL = 12;

/** The credentials an environment holds, as [name, value]. A path to a credential file is not one. */
function heldCredentials(env) {
  return Object.entries(env)
    .map(([name, value]) => [name, (value ?? "").trim()])
    .filter(([name, value]) => CREDENTIAL_NAME.test(name) && value.length >= SHORTEST_CREDENTIAL && !/^[~/]/.test(value));
}

/** Each credential in `text`, as { line, message }: a known shape, or the value of a variable in `env`. */
export function findCredentials(text, env = {}) {
  const held = heldCredentials(env);
  return text.split("\n").flatMap((content, index) => [
    ...SHAPES.filter(([, pattern]) => pattern.test(content)).map(([what]) => `looks like ${what}`),
    ...held.filter(([, value]) => content.includes(value)).map(([name]) => `holds the value of $${name}`),
  ].map((message) => ({ line: index + 1, message })));
}

/** The part of a message file that Git keeps: `git commit --verbose` puts the diff below a scissors line. */
export function keptMessage(text) {
  return text.split(/^. -+ >8 -+$/m)[0];
}

function git(cwd, ...args) {
  return execFileSync("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, stdio: ["ignore", "pipe", "pipe"] });
}

/** Every problem in the messages and identities of the commits reachable from `revisions`, and how many it read. */
export function scanHistory(cwd, { privateTerms = [], revisions = ["HEAD"] } = {}) {
  const records = git(cwd, "log", "--format=%h%x1f%an <%ae>%n%cn <%ce>%x1f%B%x1e", ...revisions, "--").split("\x1e").map((record) => record.trim()).filter(Boolean);
  const problems = records.flatMap((record) => {
    const [id, people, message] = record.split("\x1f");
    return [
      ...findPrivateContent(people, { privateTerms }).map((hit) => `commit ${id}: the ${hit.line === 1 ? "author" : "committer"} ${hit.message}`),
      ...[...findCredentials(message), ...findPrivateContent(message, { privateTerms })].map((hit) => `commit ${id}, message line ${hit.line}: ${hit.message}`),
    ];
  });
  return { problems, read: records.length };
}

const HOOKS = ".githooks";

/** What `git` prints, or undefined when it fails, as it does for a setting that is not there. */
function tryGit(cwd, ...args) {
  try {
    return git(cwd, ...args).trim();
  } catch {
    return undefined;
  }
}

/**
 * Point this clone at .githooks and say what happened; nothing to say when it already was. A folder
 * inside another repository, or a machine with hooks of its own, is left alone.
 */
export function enableHook(cwd) {
  if (tryGit(cwd, "rev-parse", "--show-prefix") !== "") return "";
  const own = tryGit(cwd, "config", "--get", "core.hooksPath");
  if (own === HOOKS) return "";
  if (own !== undefined) return `commit messages here are not checked before a commit: Git already takes its hooks from ${own}`;
  git(cwd, "config", "--local", "core.hooksPath", HOOKS);
  return `commit messages in this clone are now checked for credentials (${HOOKS}/commit-msg)`;
}

const HOW_TO_FIX = `The commit was not made. If the shell put this here: inside double quotes it replaces $NAME with the
variable's value. Write the message to a file and run \`git commit -F FILE\`, or pass it in a heredoc whose
marker is quoted (<<'EOF').`;

if (isMain(import.meta.url)) {
  const [argument, ...revisions] = process.argv.slice(2);
  if (argument === "--enable") {
    const said = enableHook(process.cwd());
    if (said) console.log(said);
  } else if (argument === "--history") {
    const { problems, read } = scanHistory(process.cwd(), {
      privateTerms: parsePrivateTerms(process.env.PRIVATE_TERMS),
      revisions: revisions.length > 0 ? revisions : undefined,
    });
    if (problems.length > 0) {
      console.error(problems.join("\n"));
      console.error("A pushed credential is public from that moment: revoke it first, then fix the commit.");
      process.exitCode = 1; // process.exit would cut a long list short on a pipe
    } else {
      console.log(`commit messages ok: ${read} checked`);
    }
  } else if (argument) {
    const found = findCredentials(keptMessage(readFileSync(argument, "utf8")), process.env);
    if (found.length > 0) {
      console.error(found.map((hit) => `commit message line ${hit.line}: ${hit.message}`).join("\n"));
      console.error(HOW_TO_FIX);
      process.exitCode = 1;
    }
  } else {
    console.error("usage: node scripts/commit-messages.mjs FILE | --history [REVISION...] | --enable");
    process.exitCode = 2;
  }
}
