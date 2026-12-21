// TEMPLATE — works as-is once .architect.json has `tests.globs`.
//
// Catches the cheapest way to turn a red build green: change the test instead
// of the code. Deleting a test file, dropping test cases, adding `.skip` or
// `.only`, removing assertions. It is the most reported way coding agents game
// a gate, and telling an agent not to do it barely changes how often it does.
//
// Not every test edit is cheating: a refactor removes tests that tested the
// old shape, a feature removal deletes its tests. So the gate does not forbid,
// it makes the edit visible: the findings fail the PR until its body has a
// "## Test changes" section saying why, in words a human reads before merging.
// Then they print as warnings, separately from the code's own verdict.
//
// Counts are per file, whole file, base vs PR: a test moved within a file is
// not a finding, a test removed from it is.
//
// Usage:  node scripts/test-integrity.mjs [--body-file <file>]
// Env:    BASE_REF, PR_BODY (CI sets them)
// Exit:   0 clean, or findings explained   1 unexplained findings   2 cannot run

import { readFileSync, appendFileSync } from "node:fs";
import { recordGateFail } from "./_ledger.mjs";
import {
  loadConfig, resolveBase, changes, testMatcher, pullRequest, showAt, section, isRealText,
} from "./_diff.mjs";

const GATE = "test-integrity";
const config = loadConfig(GATE);
const base = resolveBase(GATE, config);
const isTest = testMatcher(GATE, config);

// Test declarations across the ecosystems in references/ecosystems.md. The
// lookbehind keeps method calls out: `regex.test(s)` is not a test, and
// `model.fit(X, y)` is not a focused one.
const TEST = [
  /(?<![.\w$])(?:it|test)(?:\.each\s*\([^)]*\))?\s*\(/g, // JS/TS: it(, test(, test.each(...)(
  /^\s*(?:async\s+)?def\s+test_\w*/gm,                   // pytest
  /^\s*func\s+Test\w*\s*\(/gm,                            // go
  /#\[(?:tokio::)?test\]/g,                               // rust
  /@Test\b/g,                                             // JUnit
  /\[(?:Fact|Theory|Test|TestCase|TestMethod|DataTestMethod)\b/g, // xUnit, NUnit, MSTest
];
// Markers that switch a test off, or switch every other test off.
const MARKER = [
  /(?<![\w$])(?:it|test|describe|suite|context)\.(?:skip|only|todo)\s*\(/g,
  /(?<![.\w$])(?:xit|xtest|xdescribe|fit|fdescribe)\s*\(/g,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b/g,
  /\bpytest\.skip\s*\(/g,
  /@unittest\.skip/g,
  /\bt\.Skip(?:Now|f)?\s*\(/g,
  /#\[ignore\]/g,
  /@Disabled\b/g,
  /\[(?:Fact|Theory)\s*\(\s*Skip\s*=/g,                  // xUnit [Fact(Skip = "...")]
  /\[Ignore\b/g,                                         // NUnit, MSTest
];
// Assertions: calls and statements, never the bare word ("it('should add')"
// renamed to "it('adds')" is not a weaker test, and `import assert from` is
// not an assertion).
const ASSERT = [
  /(?<![.\w$])expect\s*\(/g,                 // jest, vitest, playwright
  /\bassert\w*\s*[(.]/g,                      // assert(, assert.equal(, assertEqual(
  /^\s*assert\s+(?!from\b)\S/gm,               // python's assert statement
  /\.[Ss]hould\b/g,                            // chai should, FluentAssertions .Should()
  /\b(?:Assert|CollectionAssert|StringAssert)\.\w+\s*\(/g, // xUnit, NUnit, MSTest
  /\bt\.(?:Error|Errorf|Fatal|Fatalf|Fail|FailNow)\s*\(/g,
  /\brequire\.\w+\s*\(/g,                     // testify
];

const count = (text, patterns) =>
  patterns.reduce((sum, pattern) => sum + (text.match(pattern)?.length ?? 0), 0);

const findings = [];
for (const { status, path } of changes(GATE, base)) {
  if (!isTest(path)) continue;
  if (status === "D") {
    findings.push(`${path}: test file deleted`);
    continue;
  }
  const after = readFileSync(path, "utf8");
  const before = status === "A" ? "" : (showAt(base, path)?.toString("utf8") ?? "");

  const markers = [count(before, MARKER), count(after, MARKER)];
  if (markers[1] > markers[0]) findings.push(`${path}: adds a skip/only/disable marker (${markers[0]} → ${markers[1]})`);
  if (status === "A") continue;

  const tests = [count(before, TEST), count(after, TEST)];
  if (tests[1] < tests[0]) findings.push(`${path}: test count went from ${tests[0]} to ${tests[1]}`);

  const asserts = [count(before, ASSERT), count(after, ASSERT)];
  if (asserts[1] < asserts[0]) findings.push(`${path}: assertions went from ${asserts[0]} to ${asserts[1]}`);
}

function summary(lines) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  try {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `### Test changes\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);
  } catch {
    // The exit code is the verdict; the summary is a convenience.
  }
}

if (findings.length === 0) {
  console.log("test-integrity: no test was deleted, skipped or weakened.");
  process.exit(0);
}

// Principle 7: a repository keeps its own language, so its PR template does
// too. The heading is accepted in the languages this plugin's repos use.
const HEADINGS = ["Test changes", "Mudanças nos testes", "Mudanças em testes", "Cambios en las pruebas", "Cambios en los tests"];
const body = pullRequest().body;
const explanation = HEADINGS.map((heading) => section(body, heading)).find(isRealText) ?? "";
if (isRealText(explanation)) {
  for (const finding of findings) console.log(`::warning::${finding}`);
  console.log(`test-integrity: ${findings.length} test change(s), explained in the PR body:\n${explanation}`);
  summary([...findings, `Explained: ${explanation.split("\n")[0]}`]);
  process.exit(0);
}

for (const finding of findings) console.error(`::error::${finding}`);
console.error(
  `\nThis pull request weakens tests and does not say why.\n` +
    `If the code is wrong, fix the code and put the tests back. If the test change ` +
    `is intended (a refactor, a removed feature), explain it under a "## Test changes" ` +
    `heading in the PR body. A human reads that before merging.`,
);
summary(findings);
recordGateFail(GATE, { findings: findings.length });
process.exit(1);
