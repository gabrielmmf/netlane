// TEMPLATE — works as-is once .architect.json has `tests.globs` and either
// `commands.testFiles` (a command with a {files} placeholder, reported per
// file) or `commands.test` (the whole suite, the fallback for any ecosystem).
//
// Proves what every bug-fix instruction in this harness only asks for: the
// regression test fails without the fix.
//
// A test written after the fix, by the agent that wrote the fix, usually passes
// either way: it asserts what the code now does, not what the bug report said
// was wrong. Without this gate "fixed, with a regression test" is a claim; with
// it, it is a result.
//
// How: keep the PR's tests, put the base branch's source back in place, run the
// tests. They must fail. Then put the PR's source back. The swap happens in the
// working tree (no second checkout, no second dependency install), so the gate
// refuses when the files it swaps have uncommitted changes, and always
// restores them in a `finally`. Tests listed in `tests.e2e` are left out (they
// need a running app); fixtures and helpers stay at the PR's version.
//
//   bug fix (title `fix…` or branch `fix/…`)
//     -> fail unless at least one added/changed test fails on the base source
//     -> fail when source changed and no test did
//   anything else
//     -> warn, naming added/changed tests that already passed on the base:
//        they may not prove anything this change did
//
// A test can fail on base because the code it imports does not exist there
// yet. For a feature that is expected. For a bug fix the code exists, so a
// failure means the test caught the bug.
//
// Usage:  node scripts/fail-to-pass.mjs [--fix] [--body-file <file>]
// Env:    BASE_REF, PR_TITLE, GITHUB_HEAD_REF (CI sets them)
// Exit:   0 proven or not applicable   1 not proven   2 cannot run

import { rmSync } from "node:fs";
import { execSync } from "node:child_process";
import { recordGateFail } from "./_ledger.mjs";
import {
  loadConfig, resolveBase, changes, testMatcher, sourceMatcher, e2eMatcher,
  pullRequest, isBugFix, git, showAt, cannotRun,
} from "./_diff.mjs";

const GATE = "fail-to-pass";
const config = loadConfig(GATE);
const base = resolveBase(GATE, config);
const isTest = testMatcher(GATE, config);
const isSource = sourceMatcher(config, isTest);
const pr = pullRequest();
const fix = isBugFix(pr);

const isE2e = e2eMatcher(config);
const changed = changes(GATE, base);
const allTests = changed.filter((c) => c.status !== "D" && isTest(c.path)).map((c) => c.path);
const tests = allTests.filter((path) => !isE2e(path));
const e2eOnly = allTests.length > 0 && tests.length === 0;
const sources = changed.filter((c) => isSource(c.path));

if (sources.length === 0) {
  console.log("fail-to-pass: no source change against the base, nothing to prove.");
  process.exit(0);
}

if (e2eOnly) {
  console.log(
    `::warning::Only end-to-end tests changed (tests.e2e), and they need a running app. ` +
      `fail-to-pass cannot run them${fix ? "; the verifier's report has to show the bug is gone" : ""}.`,
  );
  process.exit(0);
}

if (tests.length === 0) {
  if (!fix) {
    console.log("fail-to-pass: no test added or changed. (trace-check covers acceptance criteria.)");
    process.exit(0);
  }
  console.error(
    `::error::This is a bug fix and it changes source (${sources.length} file(s)) without ` +
      `adding or changing any test. A regression test is missing.\n` +
      `Write a test that reproduces the reported bug, watch it fail, then fix. ` +
      `See the fix-bug skill.`,
  );
  recordGateFail(GATE, { reason: "no-regression-test" });
  process.exit(1);
}

// ---------------------------------------------------------------- run

const perFile = (config.commands?.testFiles ?? "").includes("{files}");
const suite = config.commands?.test;
if (!perFile && !suite) {
  cannotRun(GATE, "neither `commands.testFiles` (with {files}) nor `commands.test` is set in .architect.json.");
}

// Swapping files in place on top of someone's uncommitted work would lose it.
// Scoped to the files this gate touches: an install step that rewrites a
// lockfile, or a test run that leaves coverage output behind, is not a reason
// to refuse, and is none of this gate's business.
const touched = [...sources.map((c) => c.path), ...tests];
const dirty = () => git("-c", "core.quotePath=false", "status", "--porcelain", "--", ...touched).trim();
if (dirty()) {
  cannotRun(GATE, `files it would swap have uncommitted changes. Commit or stash them first:\n${dirty()}`);
}

// Paths come from git, but a name can still hold `$(` or a backtick; quote for
// the shell that execSync actually uses.
const quote = (path) =>
  process.platform === "win32" ? `"${path}"` : `'${path.replace(/'/g, "'\\''")}'`;

function run(files) {
  const command = perFile
    ? config.commands.testFiles.replace("{files}", files.map(quote).join(" "))
    : suite;
  try {
    execSync(command, { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15 * 60 * 1000 });
    return { ok: true, output: "" };
  } catch (error) {
    return { ok: false, output: `${error.stdout ?? ""}${error.stderr ?? ""}` };
  }
}

const groups = perFile ? tests.map((t) => [t]) : [tests];
const label = (group) => (perFile ? group[0] : "the test suite");

// 1. On the PR's own source every added/changed test must pass, or the base
//    comparison means nothing.
for (const group of groups) {
  const result = run(group);
  if (!result.ok) {
    console.error(`::error::${label(group)} fails on this branch's own source. Fix that first.`);
    console.error(result.output.split("\n").slice(-20).join("\n"));
    recordGateFail(GATE, { reason: "fails-on-head" });
    process.exit(1);
  }
}

// 2. The same tests against the base's source. Swapped and restored with
//    `git checkout`, never by writing blob bytes: checkout applies the repo's
//    line-ending and filter rules, so a restored file is byte-identical to the
//    one that was there. Index and working tree both return to HEAD, which is
//    where they started (the tree was verified clean above).
const exists = (ref, path) => showAt(ref, path) !== null;
const inBase = sources.filter((c) => exists(base, c.path)).map((c) => c.path);
const onlyInHead = sources.filter((c) => !exists(base, c.path)).map((c) => c.path);
const inHead = sources.filter((c) => exists("HEAD", c.path)).map((c) => c.path);
const onlyInBase = sources.filter((c) => !exists("HEAD", c.path)).map((c) => c.path);

const onBase = [];
try {
  if (inBase.length) git("checkout", base, "--", ...inBase);
  for (const path of onlyInHead) rmSync(path, { force: true });
  for (const group of groups) onBase.push({ group, ...run(group) });
} finally {
  if (onlyInBase.length) git("rm", "-q", "-f", "--ignore-unmatch", "--", ...onlyInBase);
  if (inHead.length) git("checkout", "HEAD", "--", ...inHead);
  const left = dirty();
  if (left) {
    console.error(`::error::fail-to-pass could not restore the working tree. Left behind:\n${left}`);
    process.exit(2);
  }
}

const failedOnBase = onBase.filter((r) => !r.ok);
const passedOnBase = onBase.filter((r) => r.ok);

if (fix) {
  if (failedOnBase.length > 0) {
    console.log(
      `fail-to-pass: proven. ${failedOnBase.map((r) => label(r.group)).join(", ")} ` +
        `fail(s) on ${base}'s source and pass(es) with this fix.`,
    );
    process.exit(0);
  }
  console.error(
    `::error::Not proven: ${passedOnBase.map((r) => label(r.group)).join(", ")} ` +
      `already pass(es) on ${base}'s source, without the fix.\n` +
      `A regression test must reproduce the bug: it fails before the fix and passes ` +
      `after. This one would never have caught it. Rewrite it from the bug report's ` +
      `steps, then confirm it fails with the fix reverted.`,
  );
  recordGateFail(GATE, { reason: "passes-on-base" });
  process.exit(1);
}

if (passedOnBase.length > 0) {
  const names = passedOnBase.map((r) => label(r.group)).join(", ");
  console.log(
    `::warning::${names} already pass(es) on ${base}'s source, without this change. ` +
      `They may not prove anything this pull request does.`,
  );
}
console.log("fail-to-pass: not a bug fix; reported only.");
process.exit(0);
