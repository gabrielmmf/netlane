// TEMPLATE — no adaptation needed.
//
// PostToolUse(Edit|Write|NotebookEdit|Bash|screenshot tools). Keeps the
// timestamps the Stop gate compares: when code was last changed, when
// verification last passed, and — for repositories that declare `ui.paths` in
// .architect.json — when a UI file last changed and when someone last LOOKED at
// the screen.
//
// "Looked" means a screenshot tool returned successfully: the built-in browser's
// or Chrome's `computer` tool with action screenshot/zoom, or any MCP tool whose
// name says screenshot (Playwright MCP's browser_take_screenshot). It proves the
// agent saw the page after the change, not that what it saw was right — that
// judgement stays with the agent and the human reading the PR's screenshots.
// Saved files under `ui.evidenceDir` count too; stop-verify checks those itself.
//
// PostToolUse fires only when a tool SUCCEEDS (failures go to PostToolUseFailure),
// so a verify command reaching this hook is a verify command that exited zero.
// The Stop gate is bounded anyway, so if that assumption is ever wrong on some
// tool the worst case is one redundant nudge, not a stuck session.
//
// Documentation edits do not set the flag. Requiring a full build because a
// paragraph in a spec changed is exactly the kind of friction that gets a guard
// switched off within a week.

import { writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { readInput, config, projectDir, repoPath, globToRegExp } from "./_lib.mjs";

const STATE = join(projectDir, ".claude", ".architect-state.json");

function read() {
  if (!existsSync(STATE)) return {};
  try {
    return JSON.parse(readFileSync(STATE, "utf8"));
  } catch {
    return {};
  }
}

function write(state) {
  mkdirSync(dirname(STATE), { recursive: true });
  writeFileSync(STATE, JSON.stringify(state, null, 2));
}

const input = await readInput();
const settings = config();
if (!settings) process.exit(0);

const state = read();
const now = Date.now();

const toolName = input.tool_name ?? "";
if (toolName.startsWith("mcp__")) {
  const action = input.tool_input?.action ?? "";
  if (/screenshot/i.test(toolName) || ["screenshot", "zoom"].includes(action)) {
    state.lastVisualAt = now;
    state.stopBlocks = 0;
    write(state);
  }
  process.exit(0);
}

if (toolName === "Bash") {
  const command = input.tool_input?.command ?? "";
  const verify = settings.commands?.verify ?? "";
  // Match on the verify command's own text so `npm run verify` counts however
  // it was wrapped — `cd . && npm run verify`, `time npm run verify`.
  if (verify && command.includes(verify)) {
    state.lastVerifyAt = now;
    state.stopBlocks = 0;
    write(state);
  }
  process.exit(0);
}

const file = input.tool_input?.file_path;
if (!file) process.exit(0);

const path = repoPath(file);
const specsDir = settings.specs?.dir ?? "docs/specs";
const isDocumentation = path.endsWith(".md") || path.startsWith(`${specsDir}/`);
if (isDocumentation) process.exit(0);

state.lastEditAt = now;
state.lastEditFile = path;
state.stopBlocks = 0;
const uiPaths = settings.ui?.paths ?? [];
if (uiPaths.some((glob) => globToRegExp(glob).test(path))) {
  state.lastUiEditAt = now;
  state.lastUiEditFile = path;
}
write(state);
