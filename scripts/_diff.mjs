// TEMPLATE — no adaptation needed. Shared by the two gates that judge a pull
// request's tests against its base: fail-to-pass.mjs and test-integrity.mjs.
//
// Both need the same four things: the config, the comparison base, what the
// branch changed, and which of those files are tests. Two copies of the base
// resolution would drift, and the one that drifts is the one nobody runs
// locally.

import { readFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function cannotRun(gate, message) {
  console.error(`::error::${gate} could not run: ${message}`);
  process.exit(2);
}

export function loadConfig(gate) {
  if (!existsSync(".architect.json")) cannotRun(gate, ".architect.json not found. Run /organize.");
  try {
    return JSON.parse(readFileSync(".architect.json", "utf8"));
  } catch (error) {
    return cannotRun(gate, `.architect.json is not valid JSON: ${error.message}`);
  }
}

export function git(...args) {
  return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
}

/** A file's bytes at a commit, or null when it does not exist there. */
export function showAt(ref, path) {
  try {
    return execFileSync("git", ["show", `${ref}:${path}`], { stdio: ["ignore", "pipe", "pipe"] });
  } catch {
    return null;
  }
}

function resolves(ref) {
  try {
    git("rev-parse", "--verify", "--quiet", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

/** BASE_REF (CI sets it to the PR base), else origin/<production>, else the
 *  local production branch, so the gate also runs from a developer machine. */
export function resolveBase(gate, config) {
  const production = config.productionBranch ?? "main";
  const wanted = process.env.BASE_REF ?? `origin/${production}`;
  if (resolves(wanted)) return wanted;
  if (resolves(production)) return production;
  return cannotRun(
    gate,
    `neither "${wanted}" nor "${production}" resolves to a commit. In CI, check out ` +
      `with fetch-depth: 0 and fetch the base branch; locally, run \`git fetch origin ${production}\`.`,
  );
}

/** What this branch changed since it diverged: [{ status: "A"|"M"|"D", path }].
 *  Renames are split into a delete and an add, so a moved test file is seen as
 *  a deleted one plus a new one, which is what a reviewer needs to notice. */
export function changes(gate, base) {
  let raw;
  try {
    // -z and quotePath off: otherwise git quotes a non-ASCII name
    // ("src/a\303\247\303\243o.test.mjs"), no glob matches it, and a deleted
    // test with an accent in its name goes unnoticed.
    raw = git("-c", "core.quotePath=false", "diff", "--name-status", "--no-renames", "-z", `${base}...HEAD`);
  } catch (error) {
    return cannotRun(gate, `git diff against ${base} failed: ${error.message.split("\n")[0]}`);
  }
  const fields = raw.split("\0").filter(Boolean);
  const out = [];
  for (let i = 0; i + 1 < fields.length; i += 2) out.push({ status: fields[i][0], path: fields[i + 1] });
  return out;
}

export function globToRegExp(glob) {
  return new RegExp(`^${globSource(glob)}$`);
}

// Same matcher as the hooks' _lib.mjs, braces included (references/ecosystems.md
// recommends "**/*.{test,spec}.ts").
function globSource(glob) {
  let source = "";
  for (let i = 0; i < glob.length; i++) {
    const char = glob[i];
    if (char === "*" && glob[i + 1] === "*") {
      i++;
      if (glob[i + 1] === "/") {
        i++;
        source += "(?:[^/]*/)*";
      } else {
        source += ".*";
      }
    } else if (char === "*") {
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else if (char === "{") {
      let depth = 0;
      let end = i;
      for (; end < glob.length; end++) {
        if (glob[end] === "{") depth++;
        else if (glob[end] === "}" && --depth === 0) break;
      }
      if (end >= glob.length) {
        source += "\\{";
        continue;
      }
      const parts = [];
      let start = i + 1;
      depth = 0;
      for (let j = i + 1; j < end; j++) {
        if (glob[j] === "{") depth++;
        else if (glob[j] === "}") depth--;
        else if (glob[j] === "," && depth === 0) {
          parts.push(glob.slice(start, j));
          start = j + 1;
        }
      }
      parts.push(glob.slice(start, end));
      source += `(?:${parts.map(globSource).join("|")})`;
      i = end;
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return source;
}

const matcher = (globs) => {
  const patterns = globs.map(globToRegExp);
  return (path) => patterns.some((pattern) => pattern.test(path));
};

/** Tests that need a running app or browser (Playwright and the like). They
 *  count for trace-check like any test, but fail-to-pass cannot run them with
 *  the unit runner, so `tests.e2e` names them and they are left out there. */
export function e2eMatcher(config) {
  return matcher(config.tests?.e2e ?? []);
}

/** Test support: fixtures, helpers, conftest. Not tests themselves, but they
 *  belong to the PR's tests: swapping them back to the base would make a new
 *  test fail for a missing fixture and count that as proof. `tests.support`
 *  adds globs to the defaults. */
export function supportMatcher(config) {
  const defaults = [
    "**/conftest.py", "**/fixtures/**", "**/__fixtures__/**", "**/__mocks__/**",
    "**/test-utils/**", "**/testutils/**", "**/testdata/**", "**/__tests__/**",
    "tests/**", "test/**", "spec/**", "e2e/**",
  ];
  return matcher([...defaults, ...(config.tests?.support ?? [])]);
}

export function testMatcher(gate, config) {
  const globs = config.tests?.globs ?? [];
  if (globs.length === 0) {
    cannotRun(gate, "`tests.globs` is not set in .architect.json, so no file can be told apart as a test.");
  }
  const patterns = globs.map(globToRegExp);
  return (path) => patterns.some((pattern) => pattern.test(path));
}

/** Files that change behaviour. Documentation, specs, the harness's own config
 *  and CI definitions are not source: a PR that only touches them has no
 *  behaviour for a test to prove. */
export function sourceMatcher(config, isTest) {
  const specsDir = config.specs?.dir ?? "docs/specs";
  const isSupport = supportMatcher(config);
  return (path) =>
    !isTest(path) &&
    !isSupport(path) &&
    !/\.(md|mdx|txt|rst)$/i.test(path) &&
    !path.startsWith(`${specsDir}/`) &&
    !path.startsWith(".github/") &&
    !path.startsWith(".claude/") &&
    !path.startsWith(".changeset/") &&
    path !== ".architect.json";
}

/** Title, branch and body of the pull request. CI passes title and body
 *  through env (never interpolated into the script); locally the branch comes
 *  from git and the body from --body-file. */
export function pullRequest() {
  let branch = process.env.GITHUB_HEAD_REF || "";
  if (!branch) {
    try {
      branch = git("branch", "--show-current").trim();
    } catch {
      branch = "";
    }
  }
  const flag = process.argv.indexOf("--body-file");
  const body =
    flag !== -1 && process.argv[flag + 1] && existsSync(process.argv[flag + 1])
      ? readFileSync(process.argv[flag + 1], "utf8")
      : (process.env.PR_BODY ?? "");
  return { title: process.env.PR_TITLE ?? "", branch, body };
}

/** A bug fix, by the conventions this harness generates: a conventional-commit
 *  title (`fix:`, `fix(scope):`, `fix!:`) or a `fix/` branch. */
export function isBugFix({ title, branch }) {
  return /^fix\b/i.test(title.trim()) || /^fix\//.test(branch) || process.argv.includes("--fix");
}

/** The text under a "## <heading>" in the PR body, template comments removed. */
export function section(body, heading) {
  // A Unicode-aware end of word rather than \b, which is ASCII-only: a
  // translated heading ending in "ç" or "ã" would never match \b.
  const match = body.match(new RegExp(`^##\\s+${heading}(?![\\p{L}\\d])[^\\n]*\\n([\\s\\S]*?)(?=\\n##\\s|(?![\\s\\S]))`, "miu"));
  if (!match) return "";
  return match[1].replace(/<!--[\s\S]*?-->/g, "").trim();
}

/** Empty, "none", "n/a" or a placeholder is not an explanation. */
export function isRealText(text) {
  // "<why, per file>" is the template's placeholder, not an answer.
  const plain = text.replace(/<[^>\n]*>/g, " ").replace(/[\s*_`>-]/g, " ").trim();
  return plain.length >= 20 && !/^(none|n\/?a|no|nothing|tbd)[.!]?$/i.test(plain) && !plain.includes("{{");
}
