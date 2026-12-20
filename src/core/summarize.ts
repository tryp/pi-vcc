import type { Message } from "@earendil-works/pi-ai";
import type { FileOps } from "../types";
import { normalize, type NormalizableMessage } from "./normalize";
import { filterNoise } from "./filter-noise";
import { buildSections } from "./build-sections";
import { formatSummary, capBrief, BRIEF_MAX_LINES, RECALL_NOTE, wrapLongLines } from "./format";
import { selectRankedBriefBlocks, type BriefRankingOptions } from "./rank";

export interface CompileInput {
  /**
   * Provider messages (`Message[]`) or raw session messages. The wider form is
   * what preserves extension provenance: a `custom` message keeps its
   * customType instead of arriving pre-flattened to `role: "user"`.
   */
  messages: (Message | NormalizableMessage)[];
  previousSummary?: string;
  fileOps?: FileOps;
  additionalHeaderSections?: Partial<Record<"Resume Point" | "Where To Look" | "Omission Manifest" | "Boundary Continuity", string>>;
  /**
   * Session-global `#N` index per message position, parallel to `messages`.
   * A missing entry renders no ref (fail-closed). Omitted -> legacy positional
   * numbering, which is wrong for anything but a first-cycle summary.
   */
  sourceIndices?: Array<number | undefined>;
}

export interface RankedCompileInput extends CompileInput {
  ranking?: BriefRankingOptions;
}

const HEADER_NAMES = ["Session Goal", "Open Tasks", "Files And Changes", "Commits", "Outstanding Context", "User Preferences", "Resume Point", "Where To Look", "Omission Manifest", "Boundary Continuity"];

const SEPARATOR = "\n\n---\n\n";

/** Extract a named section from summary text */
/**
 * Header area and brief transcript.
 *
 * A header section is a bare `[Title Case]` line in the area before the first
 * separator, followed by lines up to the next blank line. Sections are joined
 * by blank lines and contain none of their own.
 *
 * The distinction matters because the brief's blocks are `[user]` /
 * `[assistant]`, and a transcript line can *begin* with `[Some Title]` and
 * continue. Searching the whole text for `[Header]` therefore let a transcript
 * line be read as that section and copied into the header area on every merge,
 * where it then persisted forever. Without a leading header line the whole text
 * is the brief; a headers-only summary (no separator) has no brief.
 */
const HEADER_LINE_RE = /^\[[A-Z][^\]\n]*\]$/;

const splitSummary = (text: string): { head: string; brief: string } => {
  const firstLine = text.split("\n", 1)[0] ?? "";
  if (!HEADER_LINE_RE.test(firstLine)) return { head: "", brief: text.trim() };
  const idx = text.indexOf(SEPARATOR);
  if (idx < 0) return { head: text, brief: "" };
  return { head: text.slice(0, idx), brief: text.slice(idx + SEPARATOR.length).trim() };
};

/** Extract a named section from summary text */
export const sectionOf = (text: string, header: string): string => {
  const lines = splitSummary(text).head.split("\n");
  const start = lines.indexOf(`[${header}]`);
  if (start < 0) return "";
  let end = start + 1;
  while (end < lines.length && lines[end].trim() !== "") end++;
  return lines.slice(start, end).join("\n").trim();
};

/** Extract the brief transcript part (everything after ---) */
export const briefOf = (text: string): string => splitSummary(text).brief;

/**
 * `[Outstanding Context]` carries unresolved work forward. An item leaves the
 * section for exactly two reasons: a later cycle records it resolved, or it is
 * older than `OUTSTANDING_MAX_ITEMS` and falls off the end of the list.
 *
 * This section carries blockers across cuts the extractor can no longer see,
 * but each carried item ages in a compact marker and expires after a bounded
 * number of merges. Fresh items are unaged and take priority under the cap.
 */
export const OUTSTANDING_MAX_ITEMS = 8;
/** The marker `build-sections` writes ahead of a line that records completion. */
const RESOLVED_MARKER = "[resolved]";

interface CarriedOutstandingItem {
  text: string;
}

const parseOutstandingItems = (text: string): string[] =>
  text
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("- "))
    .map((line) => line.slice(2).trim())
    .filter(Boolean);

/** The comparison key: whitespace and bullet noise removed, case folded. */
const OUTSTANDING_AGE_RE = /\s*<!--vcc-age:(\d+)-->/;
const OUTSTANDING_MAX_AGE = 5;
const outstandingAge = (text: string): number => Number(OUTSTANDING_AGE_RE.exec(text)?.[1] ?? 0);
const withoutOutstandingAge = (text: string): string => text.replace(OUTSTANDING_AGE_RE, "").trim();
const outstandingKey = (text: string): string => withoutOutstandingAge(text).replace(/\s+/g, " ").trim().toLowerCase();

/** The subject an item is about: its first few words, which survive restatement. */
const outstandingSubject = (text: string): string =>
  outstandingKey(text).split(" ").slice(0, 6).join(" ");

/**
 * The identity an item is filed under: its leading bracketed tag, minus the
 * lifecycle suffix `build-sections` appends (`[job:X · completed]`).
 *
 * This is the anchor the corpus actually needs. Of 3,626 shipped summaries, an
 * item's retirement pair is always tag-to-tag (`[job:tmux-…]` against
 * `[job:tmux-… · completed]`), never a reworded phrase; intersecting loose
 * identifiers instead matched 117 against 121 in the same session and would
 * have retired an unrelated job.
 */
const outstandingTag = (text: string): string => {
  const match = /^\s*\[([^\]]{3,80})\]/.exec(text);
  if (!match) return "";
  return outstandingKey(match[1].split(" · ")[0].trim());
};

const mergeOutstandingItems = (prev: string, fresh: string): string => {
  const carried = new Map<string, CarriedOutstandingItem>();
  for (const item of parseOutstandingItems(prev)) {
    const key = outstandingKey(item);
    const age = outstandingAge(item) + 1;
    if (age >= OUTSTANDING_MAX_AGE) continue;
    if (!carried.has(key)) carried.set(key, { text: `${withoutOutstandingAge(item)} <!--vcc-age:${age}-->` });
  }

  const freshItems = parseOutstandingItems(fresh);
  const resolutions = freshItems
    .filter((item) => item.startsWith(RESOLVED_MARKER))
    .map((item) => outstandingKey(item.slice(RESOLVED_MARKER.length)));

  // A resolution retires every carried item it names, by one of two anchors:
  // the leading tag (`[job:X]` -> `[job:X · completed]`), or the carried item's
  // opening words appearing verbatim in the resolution. Whole-line equality is
  // not enough: the resolution line is quoted back with a status suffix.
  //
  // The phrase anchor is weaker than it sounds and deliberately left that way:
  // a reworded resolution ("lane13 landed on master") does not retire "lane13
  // blocking on review", because matching on a shared identifier would also
  // retire an unrelated job (117 against 121 in one session on the corpus). A
  // blocker that is never restated verbatim is aged out after bounded merges.
  for (const resolution of resolutions) {
    const resolutionTag = outstandingTag(resolution);
    for (const key of [...carried.keys()]) {
      const carriedTag = outstandingTag(key);
      if (carriedTag && carriedTag === resolutionTag) {
        carried.delete(key);
        continue;
      }
      const subject = outstandingSubject(key);
      if (subject && resolution.includes(subject)) carried.delete(key);
    }
  }

  const outstanding = freshItems.filter((item) => !item.startsWith(RESOLVED_MARKER));
  const freshKeys = new Set(outstanding.map(outstandingKey));
  // Fresh items follow carried ones, so the cap retains the newest items and
  // never crowds out a blocker first seen this cycle.
  const merged: string[] = [];
  for (const [key, record] of carried) {
    if (freshKeys.has(key)) continue;
    merged.push(record.text);
  }
  merged.push(...outstanding);

  const deduped: string[] = [];
  const seen = new Set<string>();
  for (const item of merged) {
    const key = outstandingKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(item);
  }
  // Keep the newest items when over the cap: the item that falls off should be
  // the oldest, not the one just discovered.
  const capped = deduped.length > OUTSTANDING_MAX_ITEMS
    ? deduped.slice(-OUTSTANDING_MAX_ITEMS)
    : deduped;
  return capped.length ? `[Outstanding Context]\n${capped.map((item) => `- ${item}`).join("\n")}` : "";
};

/** Merge a header section */
/**
 * Rewrite a carried snapshot's provenance line so it cannot be mistaken for one
 * this cycle observed. The body is the newest list *at the previous cut*, which
 * is still the best available answer -- tau replays the same branch, so the ids
 * are live -- but a task may have moved since, and a header that reads "as of
 * this cycle" over a list this cycle never saw is the same stale-as-current
 * failure a merged snapshot would be.
 */
const stampCarriedSnapshot = (section: string): string => {
  if (!section) return "";
  const lines = section.split("\n");
  const at = lines.findIndex((line) => line.startsWith("- "));
  if (at < 0) return section;
  const body = lines[at].slice(2);
  const counts = /\(([^)]*)\)\s*$/.exec(body)?.[1];
  lines[at] = counts
    ? `- carried from the previous summary; re-list before acting (${counts})`
    : "- carried from the previous summary; re-list before acting";
  return lines.join("\n");
};

const COMMITS_CAP = 8;
const COMMIT_HASH_RE = /^- [0-9a-f]{7,12}: /;
const bareCommit = (line: string): string => line.replace(COMMIT_HASH_RE, "- ");

/**
 * One line per commit, first-seen order.
 *
 * A hashless line is the same commit as a hashed line with its message -- one
 * side did not capture the hash -- so keep the hashed one, in the earlier
 * line's place. Plain line dedup cannot see that: the two lines differ, so
 * both survived, and `slice(-CAP)` then dropped the hashed form whenever the
 * hashless one was older.
 */
const dedupCommitLines = (lines: string[]): string[] => {
  const out: string[] = [];
  for (const line of lines) {
    if (out.includes(line)) continue;
    const bare = bareCommit(line);
    if (COMMIT_HASH_RE.test(line)) {
      const hashless = out.findIndex((o) => o === bare);
      if (hashless >= 0) out[hashless] = line;
      else out.push(line);
    } else if (!out.some((o) => bareCommit(o) === bare)) {
      out.push(line);
    }
  }
  return out;
};

const mergeHeaderSection = (header: string, prev: string, fresh: string): string => {
  // Open Tasks is a snapshot of live state, not a log. The newest list wins
  // wholesale: merging two snapshots yields a list that never existed, and
  // keeping a stale one is worse than saying there is none, because a task id
  // that no longer exists reads exactly like one that does. `prev` is used only
  // when this cycle saw no task result at all.
  if (header === "Open Tasks") return fresh || stampCarriedSnapshot(prev);
  // Outstanding Context survives until an item is recorded resolved or ages
  // out; see `mergeOutstandingItems` for why fresh-only lost work.
  if (header === "Outstanding Context") {
    if (!prev) return fresh;
    if (!fresh) return mergeOutstandingItems(prev, "");
    return mergeOutstandingItems(prev, fresh);
  }
  // These live pointers are refreshed when available, but survive a compaction
  // whose cut does not produce a replacement pointer.
  if (header === "Resume Point" || header === "Where To Look") return fresh || prev;
  if (!prev) return fresh;
  // Files And Changes merges even when the fresh cycle saw none: carried
  // paths remain useful pointers, but their old per-cycle status is stale.
  if (header === "Files And Changes") {
    return mergeFileLines(prev, fresh);
  }
  if (!fresh) return prev;

  // These are cycle-produced manifests, not bullet lists. Refresh them from the
  // new cycle instead of applying the preference/goals bullet parser.
  if (header === "Omission Manifest" || header === "Boundary Continuity") return fresh || prev;

  // Session Goal, User Preferences: line-level dedup, cap
  const isClean = (l: string) => l.startsWith("- ") && !l.includes("<skill") && !l.includes("</skill");
  const prevLines = prev.split("\n").filter(isClean);
  const freshLines = fresh.split("\n").filter(isClean);
  const combined = header === "Commits"
    ? dedupCommitLines([...prevLines, ...freshLines])
    : [...new Set([...prevLines, ...freshLines])];
  const CAP = header === "Session Goal" ? 8 : header === "Commits" ? COMMITS_CAP : 15;
  const capped = combined.length > CAP
    ? header === "Session Goal"
      ? [...combined.slice(0, 1), ...combined.slice(-(CAP - 1))]
      : combined.slice(-CAP)
    : combined;
  if (capped.length === 0) return "";
  return `[${header}]\n${capped.join("\n")}`;
};

/**
 * Parse file paths from a single "[Files And Changes]" line.
 * Handles both formats:
 *   Old flat: "- Modified: file1, file2 (+N more)"
 *   New per-file: "- Modified: path — description. Status: status"
 * Returns array of { category, path, status?, description? }.
 */
interface FileEntry {
  category: "Modified" | "Created" | "Read";
  path: string;
  status?: string;
  description?: string;
}

const parseFileEntries = (line: string): FileEntry[] => {
  const categories = ["Modified", "Created", "Read"] as const;
  for (const cat of categories) {
    const prefix = `- ${cat}: `;
    if (!line.startsWith(prefix)) continue;
    const rest = line.slice(prefix.length);

    // New per-file format: "path — description[. Status: status]"
    const newFormatMatch = rest.match(/^(.+?) — (.+)$/);
    if (newFormatMatch) {
      const path = newFormatMatch[1].trim();
      const descPart = newFormatMatch[2];
      const statusMatch = descPart.match(/^(.+?)\. Status: (.+)$/);
      return [{
        category: cat,
        path,
        description: statusMatch ? statusMatch[1].trim() : descPart.trim(),
        status: statusMatch ? statusMatch[2].trim() : undefined,
      }];
    }

    // Old flat format: "file1, file2 (+N more)"
    const flatClean = rest.replace(/\s*\(\+\d+ more\)\s*$/, "").trim();
    if (!flatClean) continue;
    return flatClean.split(",").map((p) => p.trim()).filter(Boolean).map((path) => ({
      category: cat,
      path,
    }));
  }
  return [];
};

/** Merge Files And Changes by path, keeping most recent information */
const mergeFileLines = (prev: string, fresh: string): string => {
  // Collect entries: fresh takes priority, then prev. Normalize absolute and
  // relative spellings so the same file cannot consume multiple slots.
  const entries = new Map<string, FileEntry>();
  const freshPaths = new Set<string>();
  const normalizedPath = (path: string): string => {
    const normalized = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/\/\.($|\/)/g, "/").replace(/\/[^/]+\/\.\.($|\/)/g, "/");
    return normalized.replace(/^\/+/, "").replace(/\/$/, "");
  };
  const artifactPath = (path: string): boolean => {
    const p = normalizedPath(path);
    return /(^|\/)tmp\/agent-worktrees(?:\/|$)/.test(p)
      || /(^|\/)\.agent-brief\.md$/.test(p)
      || /(^|\/)\.pi-subagents\/artifacts(?:\/|$)/.test(p);
  };

  const collect = (text: string, isFresh: boolean) => {
    for (const line of text.split("\n")) {
      for (const entry of parseFileEntries(line)) {
        if (!entry.path || artifactPath(entry.path)) continue;
        const key = normalizedPath(entry.path);
        const existingKey = [...entries.keys()].find((candidate) =>
          candidate === key || candidate.endsWith(`/${key}`) || key.endsWith(`/${candidate}`));
        const canonical = existingKey ?? key;
        // Fresh entries override; prev entries fill gaps. A carried status is a
        // snapshot from the cycle that saw the edit, not a current assertion:
        // keep the path pointer but drop the stale "done"/"needs fix" claim.
        if (!entries.has(canonical) || isFresh) {
          if (isFresh) {
            entries.delete(canonical);
            freshPaths.add(canonical);
          }
          entries.set(canonical, { ...entry, path: canonical, status: isFresh ? entry.status : undefined });
        }
      }
    }
  };

  collect(prev, false);
  collect(fresh, true);

  // Dedup: if a path is both Modified and Created, keep Modified
  const modifiedPaths = new Set<string>();
  for (const [path, entry] of entries) {
    if (entry.category === "Modified") modifiedPaths.add(path);
  }
  for (const path of modifiedPaths) {
    const entry = entries.get(path);
    if (entry && entry.category === "Created") entries.delete(path);
  }

  // Build output in per-file format, grouped by category
  const modifiedLines: string[] = [];
  const createdLines: string[] = [];
  const readLines: string[] = [];

  for (const [path, entry] of entries) {
    // Skip Created if Modified exists (handled above, but double-check)
    if (entry.category === "Created" && modifiedPaths.has(path)) continue;

    const desc = entry.description
      ? ` — ${entry.description}${entry.status ? `. Status: ${entry.status}` : ""}`
      : "";
    const line = `- ${entry.category}: ${path}${desc}`;
    if (entry.category === "Modified") modifiedLines.push(line);
    else if (entry.category === "Created") createdLines.push(line);
    else readLines.push(line);
  }

  const allLines = [...modifiedLines, ...createdLines, ...readLines];
  if (allLines.length === 0) return "";
  const pathOf = (line: string): string => line.match(/^- (?:Modified|Created|Read): (.+?)(?: — |$)/)?.[1] ?? "";
  const capped = allLines.sort((a, b) => Number(freshPaths.has(pathOf(b))) - Number(freshPaths.has(pathOf(a)))).slice(0, 15);
  return `[Files And Changes]\n${capped.join("\n")}`;
};

const mergeBriefTranscript = (prev: string, fresh: string): string => {
  if (!prev) return fresh;
  if (!fresh) return prev;
  return prev + "\n\n" + fresh;
};

const briefLineCount = (text: string): number =>
  text ? text.split("\n").length : 0;

const capBriefToLineBudget = (text: string, maxLines: number): string => {
  if (!text || maxLines <= 0) return "";
  const lines = text.split("\n");
  if (lines.length <= maxLines) return text;
  const kept = lines.slice(-maxLines);
  const firstHeader = kept.findIndex((l) => /^\[.+\]/.test(l));
  const clean = firstHeader > 0 ? kept.slice(firstHeader) : kept;
  const omitted = lines.length - clean.length;
  return `...(${omitted} earlier lines omitted)\n\n${clean.join("\n")}`;
};

const transientBriefBlock = (block: string): boolean =>
  /\[(?:job:|notification:|recall note)|autonomous-wake|job progress:|<callback>|awaiting your decision|no output for/i.test(block);

const mergeBriefTranscriptWithFreshBudget = (prev: string, fresh: string, maxChars?: number): string => {
  if (maxChars === undefined) {
    if (!prev) return fresh;
    if (!fresh) return capBrief(prev);
    const freshLines = briefLineCount(fresh);
    const remainingPrevLines = Math.max(0, BRIEF_MAX_LINES - freshLines);
    const prevTail = capBriefToLineBudget(prev, remainingPrevLines);
    return prevTail ? `${prevTail}\n\n${fresh}` : fresh;
  }
  const freshBlocks = fresh.split(/\n\n(?=\[)/).filter(Boolean);
  const previousBlocks = prev.split(/\n\n(?=\[)/).filter(Boolean);
  const keepFresh = freshBlocks.join("\n\n");
  let remaining = Math.max(0, maxChars - keepFresh.length - (keepFresh ? 2 : 0));
  if (!remaining) return keepFresh;
  const candidates = previousBlocks
    .map((text, index) => ({ text, index, transient: transientBriefBlock(text) }))
    .sort((a, b) => Number(a.transient) - Number(b.transient) || b.index - a.index);
  const selected: typeof candidates = [];
  for (const candidate of candidates) {
    const cost = candidate.text.length + (selected.length || keepFresh ? 2 : 0);
    if (cost > remaining) continue;
    selected.push(candidate);
    remaining -= cost;
  }
  const carried = selected.sort((a, b) => a.index - b.index).map((item) => item.text).join("\n\n");
  return carried ? `${carried}${keepFresh ? `\n\n${keepFresh}` : ""}` : keepFresh;
};

const mergePrevious = (prev: string, fresh: string, options: { preserveFreshBrief?: boolean; maxBriefChars?: number } = {}): string => {
  // Merge header sections
  const headers = HEADER_NAMES
    .map((header) => {
      const freshSec = sectionOf(fresh, header);
      // The stored summary went through wrapLongLines; rejoin each item's
      // indented continuation lines so the per-section merges, which read only
      // "- " lines, see whole items. Without this a long Session Goal item lost
      // its tail at every merge -- measured: a 150-char goal came back cut at
      // "keep the retry".
      const prevSec = sectionOf(prev, header).replace(/\n[ \t]+(?=\S)/g, " ");
      return mergeHeaderSection(header, prevSec, freshSec);
    })
    .filter(Boolean);

  // Merge brief transcript
  const prevBrief = briefOf(prev);
  const freshBrief = briefOf(fresh);
  const mergedBrief = options.preserveFreshBrief
    ? mergeBriefTranscriptWithFreshBudget(prevBrief, freshBrief, options.maxBriefChars)
    : mergeBriefTranscript(prevBrief, freshBrief);

  const parts: string[] = [];
  if (headers.length > 0) {
    parts.push(headers.join("\n\n"));
  }
  if (mergedBrief) {
    parts.push(options.preserveFreshBrief ? mergedBrief : capBrief(mergedBrief));
  }

  return parts.join(SEPARATOR);
};

interface CompileWithBriefBlocksOptions {
  briefBlocksFor?: (blocks: ReturnType<typeof normalize>) => ReturnType<typeof normalize>;
  capFreshBrief?: boolean;
  preserveFreshBriefOnMerge?: boolean;
  maxBriefChars?: number;
}

const compileWithBriefBlocks = (input: CompileInput, options: CompileWithBriefBlocksOptions = {}): string => {
  const blocks = filterNoise(normalize(input.messages, input.sourceIndices));
  const briefBlocks = options.briefBlocksFor?.(blocks);
  const data = buildSections({ blocks, briefBlocks, fileOps: input.fileOps });
  const hasPredecessor = Boolean(input.previousSummary);
  let fresh = formatSummary(data, {
    capBriefTranscript: options.capFreshBrief ?? true,
    // The merge pass consumes `[resolved]` markers; a first summary has no
    // predecessor, so it renders without them.
    keepResolutionMarkers: hasPredecessor,
  });
  const additional = Object.entries(input.additionalHeaderSections ?? {})
    .filter(([, body]) => typeof body === "string" && body.trim())
    .map(([name, body]) => `[${name}]\n${body!.trim()}`);
  if (additional.length) {
    const hasHeader = HEADER_LINE_RE.test(fresh.split("\n", 1)[0] ?? "");
    const separatorAt = fresh.indexOf(SEPARATOR);
    const headers = hasHeader ? (separatorAt < 0 ? fresh : fresh.slice(0, separatorAt)) : "";
    const brief = hasHeader ? (separatorAt < 0 ? "" : fresh.slice(separatorAt)) : fresh;
    const prefix = [headers, ...additional].filter(Boolean).join("\n\n");
    fresh = hasHeader
      ? prefix + brief
      : `${prefix}${brief ? `${SEPARATOR}${brief}` : ""}`;
  }
  // Strip any legacy RECALL_NOTE baked into prev summary (pre-fix format)
  // so merge doesn't re-stack it inside the brief.
  const prev = input.previousSummary
    ? stripRecallNote(input.previousSummary)
    : undefined;
  const merged = prev ? mergePrevious(prev, fresh, { preserveFreshBrief: options.preserveFreshBriefOnMerge, maxBriefChars: options.maxBriefChars }) : fresh;
  if (!merged) return "";
  // Markers are merge instructions; they must not reach the model as prose.
  const withoutMarkers = merged
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(`- ${RESOLVED_MARKER}`))
    .join("\n");
  const cleaned = withoutMarkers === merged ? merged : withoutMarkers;
  return wrapLongLines(cleaned + SEPARATOR + RECALL_NOTE);
};

export const compile = (input: CompileInput): string =>
  compileWithBriefBlocks(input);

export const compileRanked = (input: RankedCompileInput): string => {
  const extraChars = Object.entries(input.additionalHeaderSections ?? {})
    .reduce((sum, [name, body]) => sum + (body?.trim() ? name.length + body.trim().length + 3 : 0), 0);
  // Reserve the section bytes plus a small block-boundary margin: ranked
  // transcript blocks are indivisible, so an exact subtraction can exceed the
  // original total-size ceiling by one selected block.
  const reserveChars = extraChars ? extraChars + 128 : 0;
  const ranking = reserveChars && input.ranking ? {
    ...input.ranking,
    ...(input.ranking.maxBriefChars !== undefined
      ? { maxBriefChars: Math.max(0, input.ranking.maxBriefChars - reserveChars) }
      : {}),
    ...(input.ranking.maxBriefCharsCeiling !== undefined
      ? { maxBriefCharsCeiling: Math.max(0, input.ranking.maxBriefCharsCeiling - reserveChars) }
      : {}),
  } : input.ranking;
  return compileWithBriefBlocks(input, {
    briefBlocksFor: (blocks) => selectRankedBriefBlocks(blocks, {
      ...ranking,
      fileOps: ranking?.fileOps ?? input.fileOps,
    }),
    capFreshBrief: false,
    preserveFreshBriefOnMerge: true,
    maxBriefChars: ranking?.maxBriefCharsCeiling,
  });
};

const stripRecallNote = (text: string): string => {
  // wrapLongLines can split the note across indented continuation lines.
  // The note's leading prefix is shorter than the wrap width, so it remains
  // contiguous even when its trailing text wraps. Search the original text and
  // remove only the suffix, preserving all earlier indentation and code blocks.
  const noteStart = RECALL_NOTE.slice(0, 48);
  const idx = text.lastIndexOf(noteStart);
  if (idx < 0) return text;
  return text.slice(0, idx).replace(/\s*(?:\n\n---\n\n)?\s*$/, "").trimEnd();
};
