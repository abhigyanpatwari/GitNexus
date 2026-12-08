// Resolve the open pull request a fork's workflow_run belongs to.
//
// Used by sonarqube-fork.yml, which has no artifact to cross-check: the pull
// request comes from GitHub-controlled workflow_run fields alone
// (head_repository, head_branch, head_sha), through the same
// pulls?head=owner:branch lookup as verify-workflow-run-pr-identity.cjs.
//
// Outputs pr_number, head_sha, head_ref and base_ref. Leaves them empty, with
// a notice, when there is nothing to analyse: the pull request was closed, or
// its head moved past the commit that triggered this run (the newer commit
// has a run of its own). Two open pull requests from the same fork head are an
// error, as in the shared verifier.
'use strict';

const fs = require('node:fs');
const {
  IDENTITY_PATTERNS,
  allowlistAuthority,
  allowlistField,
  forkHeadOwner,
  listOpenPullsByHead,
  matchOpenPullsFromForkHead,
} = require('./verify-workflow-run-pr-identity.cjs');

function resolvePullRequest({ authority, pulls }) {
  const clean = allowlistAuthority(authority);
  const matched = matchOpenPullsFromForkHead(pulls, {
    headRepo: clean.head_repo,
    headBranch: clean.head_branch,
    baseRepo: clean.base_repo,
  });
  const head = `${clean.head_repo}:${clean.head_branch}`;
  if (matched.length === 0) {
    return { skipped: `No open pull request from ${head} targets ${clean.base_repo}.` };
  }
  if (matched.length !== 1) {
    const numbers = matched.map((pr) => pr.number).join(',');
    throw new Error(`Ambiguous open pull requests from ${head} (${numbers}) — refusing.`);
  }
  const [pr] = matched;
  if (pr.head.sha !== clean.head_sha) {
    return {
      skipped: `Pull request #${pr.number} moved to ${pr.head.sha}; ${clean.head_sha} is not analysed.`,
    };
  }
  return {
    pr_number: String(pr.number),
    head_sha: clean.head_sha,
    head_ref: clean.head_branch,
    base_ref: allowlistField('base_ref', pr.base.ref, IDENTITY_PATTERNS.head_ref),
  };
}

function main() {
  const authority = allowlistAuthority({
    head_sha: process.env.WF_HEAD_SHA,
    head_repo: process.env.WF_HEAD_REPO,
    head_branch: process.env.WF_HEAD_BRANCH,
    base_repo: process.env.GH_REPO,
  });
  const pulls = listOpenPullsByHead({
    ghRepo: authority.base_repo,
    headOwner: forkHeadOwner(authority.head_repo),
    headBranch: authority.head_branch,
  });
  const resolved = resolvePullRequest({ authority, pulls });
  if (resolved.skipped) {
    console.log(`::notice::${resolved.skipped}`);
    return;
  }
  console.log(`Analysing pull request #${resolved.pr_number} at ${resolved.head_sha}.`);
  const out = process.env.GITHUB_OUTPUT;
  if (!out) throw new Error('GITHUB_OUTPUT is unset');
  fs.appendFileSync(
    out,
    Object.entries(resolved)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n') + '\n',
  );
}

if (require.main === module) {
  try {
    main();
  } catch (err) {
    console.error(`::error::${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

module.exports = { resolvePullRequest, main };
