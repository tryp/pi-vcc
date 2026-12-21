import type { FileOps, NormalizedBlock, PerFileDetail } from "../types";
import { clipSentence, nonEmptyLines, firstLine } from "./content";
import type { SectionData } from "../sections";
import { extractGoals } from "../extract/goals";
import { extractFiles } from "../extract/files";
import { extractPreferences, dedupPreferencesAgainstGoals } from "../extract/preferences";
import { extractCommits, formatCommits } from "../extract/commits";
import { buildBriefSections, stringifyBrief } from "./brief";
import { describeCustom, labelToken } from "./provenance";

export interface BuildSectionsInput {
  blocks: NormalizedBlock[];
  briefBlocks?: NormalizedBlock[];
  /** Hook-provided file activity; authoritative for files touched before this compaction. */
  fileOps?: FileOps;
}

/**
 * A line that records work as finished. `Outstanding Context` retires an item
 * only when a later cycle says it is done, so the extractor has to surface
 * those lines too -- otherwise the section can only ever grow.
 *
 * The marker is internal: `format.ts` drops `[resolved]` lines at render time
 * (a summary with no predecessor has nothing to retire), and `summarize.ts`
 * consumes them during merge.
 */
export const RESOLVED_MARKER = "[resolved]";
const RESOLVED_RE =
  /\b(?:resolved|fixed|closed|landed|completed|no longer (?:blocked|failing|broken)|green now)\b/i;

const BLOCKER_RE =
  /\b(fail(ed|s|ure|ing)?|broken|cannot|can't|won't work|does not work|doesn't work|still (broken|failing|wrong)|blocked|blocker|not (fixed|resolved|working)|crash(es|ed|ing)?)\b/i;
const TRANSIENT_NOTICE_RE = /(?:\[job:|\[notification:|\[intercom:|\[subagent:|autonomous[- ]wake|job progress:|<callback>)/i;
const ACTIONABLE_RE = /\b(?:need(?:s)? to|must|should|todo|to do|still need|will fix|investigat(?:e|ing)|reproduc(?:e|tion)|pending|awaiting|blocked on|cannot proceed|still failing|fixture is missing|not found)\b/i;

const FAILURE_LINE_RE = /\b(error|failed|failure|assert(?:ion)?|fatal|traceback|exit(?:ed)?\s*(?:code)?\s*\d+|effective exit\s*=?\s*\d+)\b/i;
const COMMIT_OUTPUT_LINE_RE = /^[0-9a-f]{7,12}\s/;
const EFFECTIVE_COMMAND_RE = /^Effective command:/i;

/**
 * Pick the line that explains a failed tool result. A wrapper can contain a
 * long command preamble and unrelated output lines with words like "error"
 * (for example a git-log subject "fix ... without a usage error"), so match
 * strong failure markers from the bottom and ignore commit-hash output.
 */
const causalFailureLine = (text: string): string => {
  const lines = (text || "").split("\n").map((line) => line.trim()).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (COMMIT_OUTPUT_LINE_RE.test(line)) continue;
    if (EFFECTIVE_COMMAND_RE.test(line)) {
      const exits = [...line.matchAll(/Effective exit\s*=\s*(\d+)/gi)];
      const failed = exits.find((match) => match[1] !== "0");
      if (failed && failed.index !== undefined) return clipSentence(line.slice(failed.index), 200);
      continue;
    }
    const effectiveExit = /Effective exit\s*=\s*(\d+)/i.exec(line);
    if (effectiveExit) {
      if (effectiveExit[1] !== "0") return clipSentence(line.slice(effectiveExit.index), 200);
      continue;
    }
    if (FAILURE_LINE_RE.test(line)) return clipSentence(line, 200);
  }
  return clipSentence(firstLine(text || "(no output)", 200), 200);
};

const extractOutstandingContext = (blocks: NormalizedBlock[]): string[] => {
  const items: string[] = [];
  const tail = blocks.slice(-30);

  for (const b of tail) {
    if ("text" in b && TRANSIENT_NOTICE_RE.test(b.text || "") && !/completed|resolved|failed/i.test(b.text || "")) continue;
    if (b.kind === "tool_result" && b.isError) {
      const causal = causalFailureLine(b.text || "");
      // A failed command whose entire output is a number (for example `grep -c`
      // returning 0 with exit 1) has no causal text; a bare `[bash] 0` item is
      // noise in Outstanding Context.
      if (!/[A-Za-z]/.test(causal)) continue;
      const clipped = `[${b.name}] ${causal}`;
      if (!items.includes(clipped)) items.push(clipped);
      continue;
    }

    if (b.kind === "bash" && b.exitCode != null && b.exitCode !== 0) {
      const causal = causalFailureLine(b.output || "(no output)");
      const command = (b.command || "").trim();
      const clipped = `[bash exit ${b.exitCode}] ${command ? `${firstLine(command, 90)} — ` : ""}${causal}`;
      if (!items.includes(clipped)) items.push(clipped);
      continue;
    }

    if (b.kind === "assistant" || b.kind === "user" || b.kind === "custom") {
      for (const line of nonEmptyLines(b.text)) {
        if (TRANSIENT_NOTICE_RE.test(line) && !/completed|resolved|failed/i.test(line)) continue;
        if (!BLOCKER_RE.test(line)) {
          // A resolution is recorded so the next merge can retire the item it
          // refers to; it is never rendered as outstanding work. Unlike a
          // blocker, a resolution is usually a lowercase declarative ("lane13
          // landed on master"), so the sentence-start guard does not apply.
          if (RESOLVED_RE.test(line) && line.length >= 15 && !/^\s*[-*+>]\s/.test(line)) {
            const resolved = `${RESOLVED_MARKER} ${clipSentence(line, 150)}`;
            if (!items.includes(resolved)) items.push(resolved);
          }
          continue;
        }
        if (line.length < 15 || !ACTIONABLE_RE.test(line)) continue;
        // Skip continuation fragments (sub-bullets, parentheticals, dangling clauses)
        if (/^\s*[-*+>]\s/.test(line)) continue;
        if (/^\s*\(/.test(line)) continue;
        // Require sentence-like start: capital letter, code identifier, or quote
        if (!/^\s*["'`*_]?[A-Z`]/.test(line)) continue;
        // Attribute to whoever actually spoke: a subagent reporting a blocker
        // is outstanding context, but it is not the user's blocker.
        const speaker = b.kind === "user"
          ? "[user]"
          : b.kind === "custom" ? labelToken(describeCustom(b.customType, b.details, b.text)) : "";
        const clipped = speaker ? `${speaker} ${clipSentence(line, 150)}` : clipSentence(line, 150);
        if (!items.includes(clipped)) items.push(clipped);
        break;
      }
    }
  }

  return items.slice(0, 8);
};

const FILE_WRITE_COUNT_TOOLS = new Set([
  "Edit", "Write", "edit", "write", "edit_file", "write_file",
  "MultiEdit",
]);

const countWriteOps = (detail: PerFileDetail): number =>
  detail.ops.filter((o) => FILE_WRITE_COUNT_TOOLS.has(o.tool)).length;

const describeModified = (detail: PerFileDetail): string => {
  const edits = countWriteOps(detail);
  if (edits > 0) return `Edited (${edits} edit${edits !== 1 ? "s" : ""})`;
  return "Written";
};

const formatFileActivity = (blocks: NormalizedBlock[], fileOps?: FileOps): string[] => {
  const act = extractFiles(blocks, fileOps);

  // If no per-file details were collected (e.g., fileOps-only input), fall back to flat format
  if (act.details.size === 0) {
    const lines: string[] = [];
    const cap = (set: Set<string>, limit: number) => {
      const arr = [...set];
      if (arr.length <= limit) return arr.join(", ");
      return arr.slice(0, limit).join(", ") + ` (+${arr.length - limit} more)`;
    };
    if (act.modified.size > 0) lines.push(`Modified: ${cap(act.modified, 10)}`);
    if (act.created.size > 0) lines.push(`Created: ${cap(act.created, 10)}`);
    if (act.read.size > 0) lines.push(`Read: ${cap(act.read, 10)}`);
    return lines;
  }
  const lines: string[] = [];
  const MAX_ENTRIES = 15;
  let count = 0;

  // Modified files with details (status)
  for (const p of act.modified) {
    if (count >= MAX_ENTRIES) break;
    const detail = act.details.get(p);
    if (!detail) continue;
    const desc = describeModified(detail);
    const statusStr = detail.status ? `. Status: ${detail.status}` : "";
    lines.push(`Modified: ${p} — ${desc}${statusStr}`);
    count++;
  }

  // Created files
  for (const p of act.created) {
    if (count >= MAX_ENTRIES) break;
    const detail = act.details.get(p);
    const statusStr = detail?.status ? `. Status: ${detail.status}` : "";
    lines.push(`Created: ${p} — New file${statusStr}`);
    count++;
  }

  // Read files (no status)
  for (const p of act.read) {
    if (count >= MAX_ENTRIES) break;
    if (act.modified.has(p)) continue; // skip if already shown as modified
    lines.push(`Read: ${p} — Read`);
    count++;
  }

  return lines;
};

/**
 * The live task list, read from the newest tau `task` result.
 *
 * `details.tasks` is a snapshot, so the newest one wins outright -- merging two
 * snapshots would produce a list that never existed. Done and cancelled items
 * are dropped from the body but counted in the header: a section that simply
 * omits them reads as work that vanished.
 *
 * Deliberately tool-specific: only tau's `task` tool publishes this shape. Any
 * other tool's `details` is ignored rather than guessed at.
 */
const extractOpenTasks = (blocks: NormalizedBlock[]): string[] => {
  let newest: { tasks: unknown[]; nextId?: number } | null = null;
  for (const b of blocks) {
    if (b.kind !== "tool_result" || b.name !== "task") continue;
    const details = b.details as { tasks?: unknown; nextId?: unknown } | undefined;
    if (!details || !Array.isArray(details.tasks) || details.tasks.length === 0) continue;
    newest = {
      tasks: details.tasks,
      nextId: typeof details.nextId === "number" ? details.nextId : undefined,
    };
  }
  if (!newest) return [];

  const statusOf = (task: unknown): string => {
    const status = (task as { status?: unknown })?.status;
    return typeof status === "string" ? status : "";
  };
  const titleOf = (task: unknown): string => {
    const title = (task as { title?: unknown })?.title;
    return typeof title === "string" ? title.replace(/\s+/g, " ").trim() : "";
  };
  const idOf = (task: unknown): number | undefined => {
    const id = (task as { id?: unknown })?.id;
    return typeof id === "number" ? id : undefined;
  };

  const OPEN = new Set(["todo", "in-progress", "blocked"]);
  const open = newest.tasks.filter((task) => OPEN.has(statusOf(task)));
  const total = newest.tasks.length;
  const done = total - open.length;
  if (open.length === 0) {
    return [`as of this cycle's task result (no open tasks; ${done} done)`];
  }

  // Parent/child structure comes from `child-of` links, as in tau's own tree.
  const parentOf = new Map<number, number>();
  for (const task of newest.tasks) {
    const links = (task as { links?: unknown })?.links;
    if (!Array.isArray(links)) continue;
    const id = idOf(task);
    if (id === undefined) continue;
    for (const link of links) {
      const l = link as { type?: unknown; targetId?: unknown };
      if (l?.type === "child-of" && typeof l.targetId === "number") parentOf.set(id, l.targetId);
    }
  }
  const depthOf = (id: number): number => {
    let depth = 0;
    let current = parentOf.get(id);
    const seen = new Set<number>([id]);
    while (current !== undefined && !seen.has(current) && depth < 8) {
      seen.add(current);
      depth += 1;
      current = parentOf.get(current);
    }
    return depth;
  };

  const lines: string[] = [];
  for (const task of open) {
    const id = idOf(task);
    const status = statusOf(task);
    const title = titleOf(task);
    if (id === undefined || !title) continue;
    const indent = "  ".repeat(depthOf(id));
    lines.push(`${indent}#${id} [${status}] ${title.slice(0, 160)}`);
  }
  if (lines.length === 0) return [];
  lines.unshift(`as of this cycle's task result (${open.length} open, ${done} done)`);
  return lines;
};

export const buildSections = (input: BuildSectionsInput): SectionData => {
  const { blocks } = input;
  const briefSections = buildBriefSections(input.briefBlocks ?? blocks);
  const sessionGoal = extractGoals(blocks);
  const userPreferences = dedupPreferencesAgainstGoals(
    extractPreferences(blocks),
    sessionGoal,
  );
  return {
    sessionGoal,
    openTasks: extractOpenTasks(blocks),
    outstandingContext: extractOutstandingContext(blocks),
    filesAndChanges: formatFileActivity(blocks, input.fileOps),
    commits: formatCommits(extractCommits(blocks)),
    userPreferences,
    briefTranscript: stringifyBrief(briefSections),
  };
};
