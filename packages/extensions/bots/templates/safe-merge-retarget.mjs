#!/usr/bin/env node
// Safe GitHub PR merger + child-PR retargeter using GitHub REST API only (never `gh pr edit`,
// which breaks on orgs with deprecated classic Projects GraphQL errors).
//
// Usage:
//   node ~/.pi/agent/bots/_shared/safe-merge-retarget.mjs <pr-url> \
//     [--match-head-commit <sha>] [--method squash|merge|rebase] [--delete-branch] [--dry-run]
//
// Guarantees:
// 1. Verifies the parent PR is open, non-draft, and matches expected head SHA (if provided).
// 2. Finds every open child PR whose base branch equals the parent's head branch.
// 3. Retargets every child PR to the parent's base branch via REST PATCH and verifies each moved
//    BEFORE merging the parent (preventing GitHub from auto-closing child PRs if the branch deletes).
// 4. Merges the parent PR via REST PUT with atomic `sha` pinning (and optional branch deletion only
//    after all children are safely retargeted).

import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const PR_URL_RE = /github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i;

export function parsePrArg(arg) {
  const m = String(arg || "").match(PR_URL_RE);
  if (!m) throw new Error(`Invalid GitHub PR URL: "${arg}"`);
  return { repo: m[1], number: Number(m[2]) };
}

async function defaultGhApi(endpoint, { method = "GET", fields = null, paginate = false } = {}) {
  const args = ["api"];
  if (method && method !== "GET") args.push("-X", method);
  if (paginate) args.push("--paginate", "--slurp");
  args.push(endpoint);
  if (fields) {
    for (const [k, v] of Object.entries(fields)) {
      if (v === undefined || v === null) continue;
      args.push("-f", `${k}=${String(v)}`);
    }
  }
  const { stdout } = await execFileAsync("gh", args, { timeout: 30_000, maxBuffer: 4 * 1024 * 1024 });
  const trimmed = (stdout || "").trim();
  return trimmed ? JSON.parse(trimmed) : null;
}

export async function safeMergeRetarget(
  { repo, number, matchHeadCommit = "", method = "squash", deleteBranch = false, dryRun = false },
  deps = {},
) {
  const ghApi = deps.ghApi || defaultGhApi;
  if (!["squash", "merge", "rebase"].includes(method)) {
    throw new Error(`Unsupported merge method "${method}" (use squash, merge, or rebase).`);
  }

  const pr = await ghApi(`repos/${repo}/pulls/${number}`);
  if (!pr || pr.state !== "open") {
    throw new Error(`PR ${repo}#${number} is not open (state=${pr?.state ?? "unknown"}).`);
  }
  if (pr.draft) {
    throw new Error(`PR ${repo}#${number} is still a draft.`);
  }

  const headSha = String(pr.head?.sha || "");
  const headRef = String(pr.head?.ref || "");
  const baseRef = String(pr.base?.ref || "");
  if (!headSha || !headRef || !baseRef) {
    throw new Error(`PR ${repo}#${number} is missing head/base metadata.`);
  }

  if (matchHeadCommit) {
    const expected = String(matchHeadCommit).trim().toLowerCase();
    if (expected.length < 7 || !headSha.toLowerCase().startsWith(expected)) {
      throw new Error(
        `Head SHA mismatch on ${repo}#${number}: expected prefix "${matchHeadCommit}", actual "${headSha}".`,
      );
    }
  }

  // Enumerate all open child PRs targeting this PR's head branch (same-repo head only)
  const rawPages = await ghApi(
    `repos/${repo}/pulls?state=open&base=${encodeURIComponent(headRef)}&per_page=100`,
    { paginate: true },
  );
  const children = (Array.isArray(rawPages) ? rawPages.flat() : []).filter(
    (c) => c && c.number !== number && c.base?.ref === headRef,
  );

  const retargetedChildren = [];
  for (const child of children) {
    if (dryRun) {
      retargetedChildren.push({
        number: child.number,
        url: child.html_url || `https://github.com/${repo}/pull/${child.number}`,
        oldBase: headRef,
        newBase: baseRef,
        dryRun: true,
      });
      continue;
    }
    const updated = await ghApi(`repos/${repo}/pulls/${child.number}`, {
      method: "PATCH",
      fields: { base: baseRef },
    });
    if (updated?.base?.ref !== baseRef) {
      throw new Error(
        `Failed to verify retarget of child PR ${repo}#${child.number}: base is "${updated?.base?.ref}" (expected "${baseRef}"). Aborting merge of #${number}.`,
      );
    }
    retargetedChildren.push({
      number: child.number,
      url: updated.html_url || child.html_url || `https://github.com/${repo}/pull/${child.number}`,
      oldBase: headRef,
      newBase: updated.base.ref,
    });
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      repo,
      number,
      headRef,
      headSha,
      baseRef,
      method,
      deleteBranch,
      retargetedChildren,
    };
  }

  const mergeRes = await ghApi(`repos/${repo}/pulls/${number}/merge`, {
    method: "PUT",
    fields: {
      sha: headSha,
      merge_method: method,
    },
  });

  if (!mergeRes?.merged) {
    throw new Error(`GitHub refused merge of ${repo}#${number}: ${mergeRes?.message || JSON.stringify(mergeRes)}`);
  }

  let branchDeleted = false;
  if (deleteBranch && pr.head?.repo?.full_name?.toLowerCase() === repo.toLowerCase()) {
    try {
      await ghApi(`repos/${repo}/git/refs/heads/${encodeURIComponent(headRef)}`, { method: "DELETE" });
      branchDeleted = true;
    } catch {
      // GitHub auto-delete-head-branches may already have deleted it — non-fatal.
      branchDeleted = false;
    }
  }

  return {
    ok: true,
    repo,
    number,
    url: pr.html_url || `https://github.com/${repo}/pull/${number}`,
    headRef,
    headSha,
    baseRef,
    method,
    merged: true,
    mergeCommitSha: mergeRes.sha || "",
    branchDeleted,
    retargetedChildren,
  };
}

function parseCliArgs(argv) {
  const opts = { prUrl: "", matchHeadCommit: "", method: "squash", deleteBranch: false, dryRun: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--match-head-commit") opts.matchHeadCommit = argv[++i] || "";
    else if (a === "--method") opts.method = argv[++i] || "squash";
    else if (a === "--delete-branch") opts.deleteBranch = true;
    else if (a === "--dry-run") opts.dryRun = true;
    else if (!a.startsWith("-") && !opts.prUrl) opts.prUrl = a;
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (!opts.prUrl) {
    throw new Error(
      "Usage: safe-merge-retarget.mjs <pr-url> [--match-head-commit <sha>] [--method squash|merge|rebase] [--delete-branch] [--dry-run]",
    );
  }
  return opts;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    const cli = parseCliArgs(process.argv.slice(2));
    const { repo, number } = parsePrArg(cli.prUrl);
    const result = await safeMergeRetarget({
      repo,
      number,
      matchHeadCommit: cli.matchHeadCommit,
      method: cli.method,
      deleteBranch: cli.deleteBranch,
      dryRun: cli.dryRun,
    });
    console.log(JSON.stringify(result, null, 2));
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  }
}
