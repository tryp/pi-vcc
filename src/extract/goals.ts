import type { NormalizedBlock } from "../types";
import { clipSentence } from "../core/content";
import { stripInjectedNotices } from "../core/filter-noise";
import { collapseSkillLines } from "../core/skill-collapse";

const SCOPE_CHANGE_RE =
  /\b(instead|actually|change of plan|forget that|new task|switch to|now I want|pivot|let'?s do|stop .* and)\b/i;

const TASK_RE =
  /\b(fix|implement|add|create|build|refactor|debug|investigate|update|remove|delete|migrate|deploy|test|write|set up)\b/i;

const NOISE_SHORT_RE = /^(ok|yes|no|sure|yeah|yep|go|hi|hey|thx|thanks|ok\b.*|y|n|k)\s*[.!?]*$/i;
const CONTINUATION_BOILERPLATE_RE = /^(?:please )?continue(?: this repository'?s? work)?(?: from where you left off)?[.!?]*$/i;

// Reject lines that are clearly not user goals (pasted output, code, paths, tool dumps)
// or meta-prompt boilerplate (command templates like `/issues` that start with "For each issue:"
// followed by numbered "Read the issue in full..." steps).
const NON_GOAL_RE =
  /^\s*[\[│├└─╭╰]|```|^\s*(=[A-Z]+\(|function |const |let |var |import |export |class )|^(https?:|file:|\/[A-Za-z])|\\n|^\s*For each\b|\bin full\b[^\n]*\b(comments|issue|issues|PRs?|linked)\b|^\s*#{1,6}\s/;

// Signals that the rest of the user message is a command template (e.g. /issues),
// in which case we should stop collecting goals at the signal line.
const TEMPLATE_SIGNAL_RE =
  /^\s*(For each\b|Do NOT implement\b|Analyze and propose\b|If Task\/context\b|Output:\s*$)/i;

const truncateAtTemplate = (lines: string[]): string[] => {
  const idx = lines.findIndex((l) => TEMPLATE_SIGNAL_RE.test(l));
  return idx >= 0 ? lines.slice(0, idx) : lines;
};

const stripLeadingBullet = (line: string): string =>
  line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim();

const MAX_GOAL_CHARS = 200;

const STRUCTURAL_LINE_RE = /^\s*(?:[-*+]\s+|\d+\.\s+|#{1,6}\s+|```|>\s*|<)/;
const endsSentence = (line: string): boolean => /[.!?]["'`)\]]*\s*$/.test(line.trimEnd());

const looksLikeWrappedContinuation = (prev: string, next: string): boolean => {
  const prevTrim = prev.trimEnd();
  if (prevTrim.length < 50) return false;
  if (STRUCTURAL_LINE_RE.test(next)) return false;
  if (endsSentence(prevTrim)) return false;
  if (/^[a-z`'"([{]/.test(next.trimStart())) return true;
  return /(?:,|;|:|\b(?:and|or|the|a|an|to|of|in|for|with|by|on|as|that|which|is|are|be|can|will|from))$/.test(prevTrim);
};

/**
 * Rejoin hard-wrapped prose before extracting goals. Prompt templates are often
 * wrapped at ~80 columns; treating every physical line as its own goal filled
 * the six-line cap with sentence fragments and dropped the rest of the brief.
 * Short independent lines (common in tests and terse prompts) stay separate.
 */
const logicalProseLines = (text: string): string[] => {
  const out: string[] = [];
  let current: string | null = null;
  let prevPhysical = "";
  const flush = () => {
    if (current !== null) {
      out.push(current);
      current = null;
    }
  };
  for (const rawLine of text.split("\n")) {
    const line = rawLine.trim();
    if (!line) {
      flush();
      prevPhysical = "";
      continue;
    }
    if (STRUCTURAL_LINE_RE.test(line)) {
      flush();
      current = line;
      prevPhysical = line;
      continue;
    }
    if (current !== null && looksLikeWrappedContinuation(prevPhysical, line)) {
      current = `${current} ${line}`;
    } else {
      flush();
      current = line;
    }
    prevPhysical = line;
  }
  flush();
  return out;
};

const clipGoal = (line: string): string => {
  if (line.length <= MAX_GOAL_CHARS) return line;
  const clipped = clipSentence(line, MAX_GOAL_CHARS - 4).trimEnd();
  return `${clipped} ...`;
};

const isSubstantiveGoal = (text: string): boolean => {
  const t = text.trim();
  if (t.length <= 5) return false;
  if (NOISE_SHORT_RE.test(t) || CONTINUATION_BOILERPLATE_RE.test(t)) return false;
  if (NON_GOAL_RE.test(t)) return false;
  return true;
};

// Test scope-change / task intent only on the leading portion of a user block
// so that pasted outputs below the actual instruction do not trigger matches.
const LEADING_CHARS = 200;

export const extractGoals = (blocks: NormalizedBlock[]): string[] => {
  const goals: string[] = [];
  let latestScopeChange: string[] | null = null;

  for (const b of blocks) {
    if (b.kind !== "user") continue;
    // Callback wakes and job-progress notices arrive as user turns. Extracting
    // goals from their bodies is what pushed real goals out of [Session Goal]
    // (the section keeps only its last 8 lines).
    const text = stripInjectedNotices(b.text);
    if (!text) continue;
    const rawLines = logicalProseLines(text);
    const truncated = truncateAtTemplate(rawLines);
    // A one-line user request can be longer than MAX_GOAL_CHARS (observed:
    // a 448-char original prompt was dropped while the short standing-brief
    // lines below it became the Session Goal). Keep substantive prose and clip
    // it, rather than rejecting the line outright.
    const lines = collapseSkillLines(truncated.filter(isSubstantiveGoal))
      .map((l) => clipGoal(stripLeadingBullet(l)))
      .filter((l) => l.length > 5);
    if (lines.length === 0) continue;

    if (goals.length === 0) {
      goals.push(...lines.slice(0, 6));
      continue;
    }

    const leading = text.slice(0, LEADING_CHARS);
    if (SCOPE_CHANGE_RE.test(leading)) {
      latestScopeChange = lines.slice(0, 3);
    } else if (TASK_RE.test(leading) && lines[0].length > 15) {
      latestScopeChange = lines.slice(0, 2);
    }
  }

  // Only emit the [Scope change] marker when we actually captured bullets.
  if (latestScopeChange && latestScopeChange.length > 0) {
    goals.push("[Scope change]", ...latestScopeChange);
  }

  return goals.slice(0, 8);
};
