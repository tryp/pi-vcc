import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { writeFileSync } from "fs";
import { compileRanked } from "../core/summarize";
import { buildGlobalIndexById, sourceIndicesFor } from "../core/global-indices";
import type { NormalizableMessage } from "../core/normalize";
import { parseKeepAndPrompt, PI_VCC_COMPACT_INSTRUCTION } from "../core/compact-args";
import { DEFAULT_SETTINGS, loadSettings, type PiVccSettings } from "../core/settings";
import { readHostCompactionLimits, resolveSummaryBudgets, resolveTailBudgetDecision } from "../core/compaction-limits";
import { calibrateCharsPerToken, estimateMessageContentChars, estimateMessageContentTokens, estimateTokensFromChars } from "../core/token-estimate";
import type { PiVccCompactionDetails } from "../details";
import type { CompactionReason, FileOps } from "../types";

export { PI_VCC_COMPACT_INSTRUCTION } from "../core/compact-args";

export interface CompactionStats {
  summarized: number;
  kept: number;
  keptUserTurns: number;
  totalUserTurns: number;
  requestedKeepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  keepFallbackToCompactAll: boolean;
  /** Set when the tail came from a token-budget cut instead of a user-turn cut. */
  budgetCut?: BudgetCutKind;
  keptTokensEst: number;
  /** True when smart-keep boosted the default keep beyond 1. */
  smartKeepAdjusted?: boolean;
  /** Base keep before smart adjustment (for toast like "1→3"). */
  smartFromKeep?: number;
  reason?: CompactionReason;
  willRetry?: boolean;
}

export type BudgetCutKind = "no_anchor" | "no_anchor_inflight" | "no_anchor_textonly" | "no_anchor_idless" | "oversized_tail" | "explicit_keep";
export const OVERSIZED_TAIL_FACTOR = DEFAULT_SETTINGS.oversizedTailFactor;
/** The measured 1–2 and 3–9 source-message buckets together account for 47.4% of compactions. */
export const MIN_COMPACTION_SOURCE_MESSAGES = 10;

let lastStats: CompactionStats | null = null;
let lastCompactFollowedError = false;
let lastCompactWasPiVcc = false;
let pendingFollowUpPrompt: string | null = null;
let pendingAutoContinueTimer: ReturnType<typeof setTimeout> | null = null;

// Invisible auto-continue: resume the agent after compaction without polluting
// the LLM context with a user-visible continue prompt. triggerInvisibleContinue
// sends a custom message marked with a dedicated customType (content:[],
// display:false, triggerTurn:true, deliverAs:'followUp') so Pi's queue/busy-state
// stays coherent; the on('context') filter registered in registerBeforeCompactHook
// removes that message (by customType ONLY) from the LLM payload — the model
// simply continues from the compaction summary.
//
// Ported from monotykamary/pi-vcc branch 'tom'
// (https://github.com/monotykamary/pi-vcc, MIT) — a pi-vcc derivative.
export const AUTO_CONTINUE_CUSTOM_TYPE = "pi-vcc-auto-continue";

export const triggerInvisibleContinue = (pi: ExtensionAPI): void => {
  pi.sendMessage(
    {
      customType: AUTO_CONTINUE_CUSTOM_TYPE,
      content: [],
      display: false,
      details: undefined,
    },
    {
      triggerTurn: true,
      deliverAs: "followUp",
    },
  );
};

const clearPendingAutoContinue = () => {

  if (pendingAutoContinueTimer) {
    clearTimeout(pendingAutoContinueTimer);
    pendingAutoContinueTimer = null;
  }
};

const scheduleAutoContinue = (pi: any) => {
  clearPendingAutoContinue();
  pendingAutoContinueTimer = setTimeout(() => {
    pendingAutoContinueTimer = null;
    try {
      triggerInvisibleContinue(pi);
    } catch {}
  }, 0);
};

export const getLastCompactionStats = () => lastStats;

/**
 * Append an analysis diagnostic, retrying once with a minimal payload if the full
 * write throws.
 *
 * These entries are the only durable record that a compaction used host limits, or
 * that it was skipped. Swallowing the failure made a compaction that fell back to
 * legacy budgets indistinguishable from one that never ran, so the analysis counted
 * a lost diagnostic as "no compaction happened".
 */
const appendDiagnostic = (
  pi: any,
  customType: string,
  payload: Record<string, unknown>,
  minimal: Record<string, unknown>,
): void => {
  try {
    pi.appendEntry(customType, payload);
    return;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    try {
      pi.appendEntry(`${customType}-failed`, { ...minimal, error: message });
      return;
    } catch {}
    // Both writes failed, so nothing can be persisted. Leave a trace where an operator
    // will see it: the failure is now visible instead of invisible.
    console.error(`[pi-vcc] could not record ${customType} diagnostic: ${message}`);
  }
};

const formatTokens = (n: number): string => {
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
};

export const formatCompactionStats = (stats: CompactionStats): string => {
  if (stats.budgetCut) {
    const reason = stats.budgetCut.startsWith("no_anchor") ? "no user anchor" : stats.budgetCut === "explicit_keep" ? "explicit keep budget" : "oversized tail";
    return `pi-vcc: kept ~${formatTokens(stats.keptTokensEst)} tok tail (mid-turn cut, ${reason}), summarized ${stats.summarized}.`;
  }
  const notes: string[] = [`summarized ${stats.summarized}`];
  if (stats.smartKeepAdjusted) {
    notes.push("smart-keep");
  }
  return `pi-vcc: kept ${stats.keptUserTurns}/${stats.totalUserTurns} turns, ~${formatTokens(stats.keptTokensEst)} tok (${notes.join(", ")}).`;
};

const KNOWN_COMPACTION_REASONS: readonly CompactionReason[] = ["manual", "threshold", "overflow", "extension", "cache-expiry"];

const isCompactionReason = (value: unknown): value is CompactionReason =>
  typeof value === "string" && (KNOWN_COMPACTION_REASONS as readonly string[]).includes(value);

const readCompactionEventContext = (event: unknown): { reason?: CompactionReason; willRetry: boolean } => {
  const raw = event as { reason?: unknown; willRetry?: unknown };
  // An unrecognised reason stays undefined on purpose: a future core reason must not
  // be silently coerced into a known one. `details.reason` records the gap.
  const reason = isCompactionReason(raw.reason) ? raw.reason : undefined;
  return { reason, willRetry: raw.willRetry === true };
};

/**
 * Whether the compaction was requested by a caller (a user command, or an
 * extension through `ctx.compact()`) rather than by one of pi's automatic
 * recovery paths. Both caller-requested reasons behave the same way here: they
 * are not subject to the source-message floor, and they can need the invisible
 * auto-continue after a failed turn because nothing else resumes the agent.
 */
const isCallerRequestedCompaction = (reason: CompactionReason | undefined): boolean =>
  reason === "manual" || reason === "extension";

export const scheduleCompactionStatsNotify = (ctx: any, stats: CompactionStats) => {
  setTimeout(() => {
    try {
      ctx?.ui?.notify?.(
        formatCompactionStats(stats),
        "info",
      );
    } catch {}
  }, 500);
};

const parseCompactionInstructions = (customInstructions?: string, defaultKeepUserTurns = 1): {
  isPiVcc: boolean;
  keepUserTurns: number;
  keepUserTurnsExplicit: boolean;
  followUpPrompt: string | null;
} => {
  const trimmed = customInstructions?.trim();
  if (trimmed === PI_VCC_COMPACT_INSTRUCTION) {
    return { isPiVcc: true, keepUserTurns: defaultKeepUserTurns, keepUserTurnsExplicit: false, followUpPrompt: null };
  }

  const keepPrefix = `${PI_VCC_COMPACT_INSTRUCTION} `;
  if (trimmed?.startsWith(keepPrefix)) {
    const parsed = parseKeepAndPrompt(trimmed.slice(keepPrefix.length));
    return {
      isPiVcc: true,
      keepUserTurns: parsed.keepUserTurns ?? defaultKeepUserTurns,
      keepUserTurnsExplicit: parsed.keepUserTurnsExplicit,
      followUpPrompt: null,
    };
  }

  const parsed = parseKeepAndPrompt(customInstructions);
  return {
    isPiVcc: false,
    keepUserTurns: parsed.keepUserTurns ?? defaultKeepUserTurns,
    keepUserTurnsExplicit: parsed.keepUserTurnsExplicit,
    followUpPrompt: parsed.followUpPrompt || null,
  };
};

const normalizeKeepUserTurns = (keepUserTurns: number): number => {
  if (!Number.isFinite(keepUserTurns)) return 0;
  return Math.max(0, Math.floor(keepUserTurns));
};

const dbg = (settings: PiVccSettings, data: Record<string, unknown>) => {
  if (!settings.debug) return;
  try { writeFileSync("/tmp/pi-vcc-debug.json", JSON.stringify(data, null, 2)); } catch {}
};

/** Maximum messages to retain while extending the tail for active files. */
const TAIL_MAX_MESSAGES = 30;

const WHERE_TO_LOOK_SECTION_MAX_CHARS = 1_200;
const WHERE_TO_LOOK_MAX_CHARS = WHERE_TO_LOOK_SECTION_MAX_CHARS - "[Where To Look]\n".length;
const WHERE_TO_LOOK_MAX_LINE_CHARS = 120;
const MAX_JOB_POINTERS = 5;
const MAX_SOURCE_POINTERS = 5;
const MAX_CHILD_POINTERS = 3;
const BOUNDARY_CAPSULE_MAX_ITEMS = 5;
const BOUNDARY_CAPSULE_MAX_CHARS = 760;

const textFromEntry = (entry: any): string[] => {
  const content = entry?.message?.content ?? entry?.content;
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part: any) => part?.type === "text" && typeof part.text === "string" ? [part.text] : []);
};

const addUnique = (values: string[], value: unknown) => {
  if (typeof value !== "string") return;
  const normalized = value.trim();
  if (normalized && !values.includes(normalized)) values.push(normalized);
};

const collectJobIds = (value: any, ids: string[], depth = 0) => {
  if (depth > 5 || value == null) return;
  if (typeof value === "string") {
    const labeled = /\bjob[\s_-]*id\s*[:=]\s*[\"']?([A-Za-z0-9][A-Za-z0-9._:/-]*)/gi;
    const tmux = /\btmux-\d+-[A-Za-z0-9][A-Za-z0-9-]*/g;
    for (const match of value.matchAll(labeled)) addUnique(ids, match[1]);
    for (const match of value.matchAll(tmux)) addUnique(ids, match[0]);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectJobIds(item, ids, depth + 1);
    return;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      if (/^job_?id$/i.test(key)) addUnique(ids, child);
      collectJobIds(child, ids, depth + 1);
    }
  }
};

/**
 * Live job ids as of the cut, read from what the transcript already recorded.
 *
 * Two sources, both plain session entries, so this hook stays independent of
 * the background extension:
 *
 * * pi-tau's `jobs list` output, one line per job: `<jobId>: <cmd> - <status>`.
 *   `◐ running` and `▶ running` are the live states.
 * * pi-tau's `background-job-liveness` telemetry, one `heartbeat` per interval
 *   and one `terminal` at the end. A job with a heartbeat and no terminal
 *   before the cut is live. This covers the case the listing cannot: a session
 *   that never listed jobs.
 *
 * Both sources are folded in document order, so the newest observation of a
 * job wins. Reading "any source ever said running" would re-introduce the
 * carry-over bug this function exists to fix: a job that finished an hour
 * before the cut must not be ranked as live.
 */
const JOBS_LIST_LINE = /^((?:tmux|job)-\d+-[\w-]+): .* - (◐ running|▶ running|✅ completed|❌ failed|🛑 killed)/gm;

const applyListing = (text: string, live: string[]): void => {
  for (const match of text.matchAll(JOBS_LIST_LINE)) {
    const id = match[1];
    const isLive = match[2].startsWith("◐") || match[2].startsWith("▶");
    const at = live.indexOf(id);
    if (isLive) {
      if (at < 0) live.push(id);
    } else if (at >= 0) {
      live.splice(at, 1);
    }
  }
};

const applyLiveness = (
  data: Record<string, unknown> | undefined,
  live: string[],
): void => {
  if (!data) return;
  const id = data.jobId;
  if (typeof id !== "string" || !id) return;
  const event = data.event;
  const at = live.indexOf(id);
  if (event === "terminal") {
    if (at >= 0) live.splice(at, 1);
    return;
  }
  if ((event === "heartbeat" || event === "heartbeat_cap_reached") && at < 0) {
    live.push(id);
  }
};

const collectLiveJobIds = (entries: any[]): string[] => {
  const live: string[] = [];
  for (const entry of entries) {
    const customType = entry?.customType;
    if (customType === "background-job-liveness") {
      applyLiveness(entry?.data, live);
      continue;
    }
    for (const text of textFromEntry(entry)) {
      if (text.startsWith("Background Jobs:")) applyListing(text, live);
    }
  }
  return live;
};

const collectWhereToLookPointers = (entries: any[]) => {
  const jobs: string[] = [];
  const sourcePointers: string[] = [];
  const children: string[] = [];
  for (const entry of entries) {
    const content = entry?.message?.content ?? entry?.content;
    let childPathAdded = false;
    for (const text of textFromEntry(entry)) {
      collectJobIds(text, jobs);
      // Anchor to the sidecar notice's own line and reject code/prose that merely
      // contains `source:` (for example TypeScript parameters or "Production
      // source:"). A token also has to look like an identifier, not punctuation
      // or a fenced path.
      const sourcePattern = /(?:^|\n)[ \t]*Source:\s*([^\s`"',;]+)/g;
      const chunkPattern = /(?:^|\n)[ \t]*First chunk id:\s*([^\s`"',;]+)/g;
      const cleanId = (token: string) => token.replace(/[.,;:]+$/, "");
      const sourceMatches = [...text.matchAll(sourcePattern)]
        .map((match) => ({ match, id: cleanId(match[1]) }))
        .filter(({ id }) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id));
      const chunkMatches = [...text.matchAll(chunkPattern)]
        .map((match) => ({ match, id: cleanId(match[1]) }))
        .filter(({ id }) => /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(id));
      sourceMatches.forEach(({ match: sourceMatch, id: sourceId }, index) => {
        const nextSourceIndex = sourceMatches[index + 1]?.match.index ?? text.length;
        const chunkMatch = chunkMatches.find(({ match }) => match.index! > sourceMatch.index! && match.index! < nextSourceIndex);
        addUnique(sourcePointers, chunkMatch ? `${sourceId} (first chunk ${chunkMatch.id})` : sourceId);
      });
      const pathPatterns = [
        /(?:^|\n)\s*Async dir:\s*([^\r\n]+)/gim,
        /(?:^|\n)\s*Session:\s*([^\r\n]*?\.jsonl)\b/gim,
        /(?:^|\n)\s*Worktree:\s*([^\r\n]+)/gim,
      ] as const;
      for (const pattern of pathPatterns) {
        const path = pattern.exec(text)?.[1]?.trim();
        if (path) {
          if (!childPathAdded) addUnique(children, path);
          childPathAdded = true;
          break;
        }
      }
    }
    if (Array.isArray(content)) {
      for (const part of content) {
        if (part?.type === "toolCall") collectJobIds(part.arguments, jobs);
      }
    }
  }
  return { jobs, live: collectLiveJobIds(entries), sources: sourcePointers, children };
};

export const renderWhereToLook = (boundary: string, entries: any[]): string => {
  const lines = [`${boundary}.`.slice(0, WHERE_TO_LOOK_MAX_CHARS)];
  const pointers = collectWhereToLookPointers(entries);
  const append = (label: string, values: string[], limit: number) => {
    const included: string[] = [];
    for (const value of values.slice(0, limit)) {
      const candidate = `${label}: ${[...included, value].join(", ")}`;
      if (lines.join("\n").length + 1 + candidate.length > WHERE_TO_LOOK_MAX_CHARS) break;
      included.push(value);
    }
    if (included.length) lines.push(`${label}: ${included.join(", ")}`);
  };
  // The block used to be purely window-ordered and capped at five, so a summary
  // carried whichever ids appeared first in the summarized range -- on the
  // corpus, all five were already terminal while the one live job was dropped.
  // Live ids go first; the rest are labelled as history so the list is not read
  // as a live set.
  const liveSet = new Set(pointers.live);
  const historical = pointers.jobs.filter((id) => !liveSet.has(id));
  const ordered = [...pointers.live, ...historical];
  append("Job ids", ordered, MAX_JOB_POINTERS);
  if (pointers.live.length) {
    const shownLive = ordered.slice(0, MAX_JOB_POINTERS).filter((id) => liveSet.has(id));
    const droppedLive = pointers.live.filter((id) => !shownLive.includes(id));
    if (droppedLive.length) {
      // Silence here is how the omission went unnoticed: the block looked
      // complete. Say how many live ids the cap pushed out.
      lines.push(`(${droppedLive.length} more live job id(s) omitted by the pointer cap)`);
    }
  }
  append("Context source ids", pointers.sources, MAX_SOURCE_POINTERS);
  const childPaths: string[] = [];
  for (const path of pointers.children.slice(0, MAX_CHILD_POINTERS)) {
    const displayPath = path.length <= WHERE_TO_LOOK_MAX_LINE_CHARS
      ? path
      : path.replace(/^\/home\/[^/]+(?=\/)/, "~");
    if (displayPath.length > WHERE_TO_LOOK_MAX_LINE_CHARS) continue;
    const candidateLines = [...lines, ...(childPaths.length ? ["Child run paths:", ...childPaths] : ["Child run paths:"]), displayPath];
    if (candidateLines.join("\n").length > WHERE_TO_LOOK_MAX_CHARS) break;
    childPaths.push(displayPath);
  }
  if (childPaths.length) lines.push("Child run paths:", ...childPaths);
  return lines.join("\n");
};

export const capWithOverflow = (text: string, maxChars: number): string => {
  if (text.length <= maxChars) return text;
  const marker = "...[OVERFLOW]";
  return `${text.slice(0, Math.max(0, maxChars - marker.length))}${marker}`;
};

export const cappedBoundaryItems = (items: string[], maxItems = BOUNDARY_CAPSULE_MAX_ITEMS, maxChars = BOUNDARY_CAPSULE_MAX_CHARS): string => {
  const kept: string[] = [];
  let used = 0;
  let overflow = items.length > maxItems;
  for (const item of items.slice(0, maxItems)) {
    const line = `- ${item}`;
    if (used + line.length + 1 > maxChars) { overflow = true; break; }
    kept.push(line);
    used += line.length + 1;
  }
  if (overflow) {
    const marker = `- [OVERFLOW: ${Math.max(1, items.length - kept.length)} omitted]`;
    while (kept.length && kept.join("\n").length + marker.length + 1 > maxChars) kept.pop();
    kept.push(marker);
  }
  return kept.join("\n");
};

const textFromMessage = (entry: any): string => textFromEntry(entry).join("\n");

const normalizedSubstantiveText = (entry: any): string => {
  if (entry?.type !== "message" || entry.message?.role === "toolResult") return "";
  const text = textFromMessage(entry).replace(/\s+/g, " ").trim();
  if (text.length < 24 || /^(?:New intercom message above|\[intercom:|\*\*From )/i.test(text)) return "";
  if (/\bJob\b[\s\S]*\bcompleted\b/i.test(text)) return "";
  return text;
};

const clipOnWordBoundary = (text: string, maxChars: number): string => {
  const clipped = text.slice(0, maxChars);
  if (clipped.length === text.length) return clipped;
  const boundary = clipped.lastIndexOf(" ");
  return boundary > 0 ? clipped.slice(0, boundary) : clipped;
};

const OPEN_TASK_STATUSES = new Set(["todo", "in-progress", "blocked"]);

/**
 * The highest-priority open task named by the newest tau `task` result, as
 * `#id [status] title`. Reads `details.tasks` rather than the rendered tree,
 * because the tree's status glyphs are presentation and the status field is
 * the fact. In-progress outranks todo so the line names what is actually being
 * worked on; within a status, the lowest id (the oldest open item) wins.
 */
const lastOpenTaskLine = (entries: any[]): string => {
  const RANK: Record<string, number> = { "in-progress": 0, blocked: 1, todo: 2 };
  for (const entry of [...entries].reverse()) {
    const message = entry?.message;
    if (message?.role !== "toolResult" || message?.toolName !== "task") continue;
    const tasks = (message.details as { tasks?: unknown } | undefined)?.tasks;
    if (!Array.isArray(tasks)) continue;
    const open = tasks
      .filter((t: any) => t && typeof t.id === "number" && typeof t.title === "string" && OPEN_TASK_STATUSES.has(t.status))
      .sort((a: any, b: any) => (RANK[a.status] - RANK[b.status]) || (a.id - b.id));
    if (open.length === 0) return "";
    const top = open[0];
    const suffix = open.length > 1 ? ` (+${open.length - 1} more open)` : "";
    return `#${top.id} [${top.status}] ${top.title.replace(/\s+/g, " ").trim().slice(0, 120)}${suffix}`;
  }
  return "";
};

const lastSubstantiveText = (entries: any[], role: string): string => {
  const entry = [...entries].reverse().find((candidate) =>
    candidate.message?.role === role && normalizedSubstantiveText(candidate),
  );
  return entry ? normalizedSubstantiveText(entry) : "";
};

export const buildRecallQuery = (entries: any[], fallbackId: string): string => {
  const firstSubstantive = entries.map(normalizedSubstantiveText).find(Boolean) ?? "";
  return clipOnWordBoundary(firstSubstantive || lastSubstantiveText(entries, "assistant") || fallbackId, 90);
};

export const buildOmissionManifest = (firstId: string, lastId: string, messageCount: number, firstKeptEntryId: string, query: string): string => {
  const manifestText = (safeQuery: string) => `SUMMARIZED entries ${firstId}..${lastId}; messages=${messageCount}; vcc_recall({query:${JSON.stringify(safeQuery)}}); first kept entry id ${firstKeptEntryId || "none (entire active branch summarized)"}; RAW_RETAINED_TAIL starts at entry ${firstKeptEntryId || "none"}`;
  let safeQuery = clipOnWordBoundary(query, 90);
  while (safeQuery && manifestText(safeQuery).length > 320) {
    safeQuery = clipOnWordBoundary(safeQuery, Math.max(0, safeQuery.lastIndexOf(" ")));
  }
  const manifest = manifestText(safeQuery);
  return manifest.length <= 320
    ? manifest
    : `SUMMARIZED entries; messages=${messageCount}; vcc_recall({query:""}); first kept entry id none; RAW_RETAINED_TAIL starts at entry none`;
};

const cleanBoundaryPath = (raw: string): string =>
  raw
    .replace(/^[`"'(\[{]+/, "")
    .replace(/[`"')\]},.;:!?]+$/, "");

const isPlausibleBoundaryPath = (raw: string): boolean => {
  const path = cleanBoundaryPath(raw);
  if (!path || path.length > 500) return false;
  if (path.startsWith("//") || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(path)) return false;
  if (path.startsWith("/")) {
    const segments = path.split("/").filter(Boolean);
    return segments.length >= 2 && !segments.some((segment) => /[?<>]/.test(segment));
  }
  return /^[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]+$/.test(path);
};

export const boundaryCapsule = (summarizedEntries: any[], retainedEntries: any[]): string => {
  const rawTail = retainedEntries.slice(0, 30).map(textFromMessage).join("\n").slice(-6_000);
  const references = [...rawTail.matchAll(/\b(?:this|that|these|those|it|they|above|below|former|latter)\b[^\n.!?]{0,90}/gi)]
    .map((match) => `Tail deictic: ${match[0].trim()}`);
  const prior = summarizedEntries.slice(-30).map(textFromMessage).join("\n").slice(-6_000);
  const paths = [...prior.matchAll(/(?:\/[^\s\"'<>]+|(?:[\w.-]+\/)+[\w.-]+\.[A-Za-z0-9]+)/g)]
    .map((match) => cleanBoundaryPath(match[0]))
    .filter(isPlausibleBoundaryPath);
  const latestPath = paths.at(-1);
  const lastAssistant = [...summarizedEntries].reverse().find((entry) => entry.type === "message" && entry.message?.role === "assistant");
  // Prefer the live task list over prose: tau's `task` tool publishes the whole
  // list in `details.tasks`, so "Pending task: uncertain (not identified)"
  // beside an [Open Tasks] section listing five in-progress items was one
  // summary contradicting itself. Prose remains the fallback for a session that
  // never used the tool.
  const liveTask = lastOpenTaskLine(summarizedEntries);
  const task = liveTask || lastSubstantiveText(summarizedEntries, "user") || lastSubstantiveText(summarizedEntries, "assistant");
  const assistantText = textFromMessage(lastAssistant ?? {}).replace(/\s+/g, " ").trim();
  const approach = assistantText.slice(0, 120);
  const items = [
    `Tail deictic references: ${references.length ? references.slice(-3).map((ref) => ref.replace("Tail deictic: ", "")).join(" | ") : "none detected"}`,
    `Active file/approach at cut: ${latestPath ?? "file uncertain"}; approach: ${approach || "uncertain (not identified)"}`,
    `Pending task: ${task ? `${task.slice(0, 150)}${task.length > 150 ? " [clipped]" : ""}` : "uncertain (not identified)"}`,
    "Dependencies referenced only in summarized text: uncertain; recall before relying on them.",
  ];
  return `Tail continuity (tail is raw; dependencies from summary may be uncertain):\n${cappedBoundaryItems(items)}`;
};

const resumePointSections = (branchEntries: any[], firstKeptEntryId: string, lastCompactionIdx: number) => {
  const keptIdx = firstKeptEntryId
    ? branchEntries.findIndex((entry) => entry.id === firstKeptEntryId)
    : branchEntries.length;
  if (keptIdx < 0) return {};
  // The live range this compaction summarized starts at the previous
  // compaction's kept boundary, not at the previous compaction entry itself.
  // With smart-keep the new cut can land before that entry; slicing from
  // `lastCompactionIdx + 1` then produced an empty range and `unknown..unknown`
  // metadata. Keep custom entries too: liveness telemetry and notices are
  // pointers the Where To Look section needs.
  let startIdx = 0;
  if (lastCompactionIdx >= 0) {
    const previousCompaction = branchEntries[lastCompactionIdx];
    const previousKeptIdx = previousCompaction?.firstKeptEntryId
      ? branchEntries.findIndex((entry) => entry.id === previousCompaction.firstKeptEntryId)
      : -1;
    startIdx = previousKeptIdx >= 0 ? previousKeptIdx : lastCompactionIdx + 1;
  }
  const summarizedEntries = branchEntries
    .slice(startIdx, keptIdx)
    .filter((entry) => entry.type !== "compaction");
  const retainedEntries = branchEntries
    .slice(keptIdx)
    .filter((entry) => entry.type !== "compaction");
  const keptIds = new Set(branchEntries.slice(keptIdx).map((entry) => entry.id));
  const lastAssistant = [...branchEntries.slice(startIdx)].reverse().find(
    (entry) => entry.type === "message" && entry.message?.role === "assistant",
  );
  const sections: Record<string, string> = {};
  const firstId = summarizedEntries.find((entry) => entry.id)?.id ?? "unknown";
  const lastId = summarizedEntries.at(-1)?.id ?? firstId;
  const messageCount = summarizedEntries.filter((entry) => entry.type === "message").length;
  const recallQuery = buildRecallQuery(summarizedEntries, firstId);
  const boundary = `summarized entries ${firstId}..${lastId} (${messageCount} messages); first kept entry id ${firstKeptEntryId || "none (entire active branch summarized)"}`;
  const manifest = buildOmissionManifest(firstId, lastId, messageCount, firstKeptEntryId, recallQuery);
  sections["Omission Manifest"] = manifest;
  sections["Boundary Continuity"] = boundaryCapsule(summarizedEntries, retainedEntries);
  sections["Where To Look"] = renderWhereToLook(boundary, summarizedEntries);

  if (lastAssistant && !keptIds.has(lastAssistant.id)) {
    const message = lastAssistant.message;
    const content = Array.isArray(message.content) ? message.content : [];
    const response = (typeof message.content === "string" ? message.content : content
      .filter((part: any) => part?.type === "text")
      .map((part: any) => part.text ?? "").join("\n")).slice(0, 4_800);
    const calls = content.filter((part: any) => part?.type === "toolCall").map((part: any) => {
      const args = part.arguments ?? {};
      const target = args.file_path ?? args.path ?? args.command ?? args.cmd ?? JSON.stringify(args);
      return `- ${part.name}: ${String(target).replace(/\s+/g, " ").slice(0, 300)}`;
    });
    const lastAssistantIdx = summarizedEntries.findIndex((entry) => entry.id === lastAssistant.id);
    const toolResult = summarizedEntries.slice(lastAssistantIdx + 1).reverse().find(
      (entry) => entry.type === "message" && entry.message?.role === "toolResult",
    );
    const resultText = toolResult
      ? (typeof toolResult.message.content === "string"
        ? toolResult.message.content
        : Array.isArray(toolResult.message.content)
          ? toolResult.message.content.filter((part: any) => part?.type === "text").map((part: any) => part.text ?? "").join("\n")
          : "").slice(0, 1_200)
      : "";
    sections["Resume Point"] = [
      response ? `Last assistant response (capped at ~1,200 tokens):\n${response}` : "Last assistant response: (no text)",
      ...(calls.length ? ["Tool calls:", ...calls] : []),
      ...(resultText ? [`Final tool result (~300-token cap):\n${resultText}`] : []),
    ].join("\n");
  }
  return sections;
};

const previewContent = (content: unknown): string => {
  if (typeof content === "string") return content.slice(0, 300);
  if (Array.isArray(content)) {
    return content
      .map((c: any) => {
        if (c?.type === "text") return c.text ?? "";
        if (c?.type === "toolCall") return `[toolCall:${c.name}]`;
        if (c?.type === "thinking") return `[thinking]`;
        if (c?.type === "image") return `[image:${c.mimeType}]`;
        return `[${c?.type ?? "unknown"}]`;
      })
      .join("\n")
      .slice(0, 300);
  }
  return "";
};

interface EntryWithMessage {
  entry: { id: string; type: string };
  message: { role: string; content: unknown };
}

// Convert a non-message entry that carries LLM-context text (custom_message /
// branch_summary) into its agent-message form, mirroring pi-core's
// createCustomMessage / createBranchSummaryMessage (not root-exported, so inlined).
const toLiveMessage = (entry: any): { role: string; content: unknown; [key: string]: unknown } | null => {
  if (entry.type === "message" && entry.message) return entry.message;
  if (entry.type === "custom_message") {
    return {
      role: "custom",
      customType: entry.customType,
      content: entry.content,
      display: entry.display,
      details: entry.details,
      timestamp: entry.timestamp != null ? new Date(entry.timestamp).getTime() : undefined,
    };
  }
  if (entry.type === "branch_summary") {
    return {
      role: "branchSummary",
      summary: entry.summary,
      fromId: entry.fromId,
      content: undefined,
      timestamp: entry.timestamp != null ? new Date(entry.timestamp).getTime() : undefined,
    };
  }
  return null;
};

export type OwnCutCancelReason =
  | "no_live_messages"
  | "too_few_live_messages";

export type OwnCutResult =
  | {
      ok: true;
      messages: any[];
      /** Entry id per message, parallel to `messages`; maps into the `#N` space. */
      selectedIds: (string | undefined)[];
      firstKeptEntryId: string;
      compactAll: boolean;
      keptUserTurns: number;
      totalUserTurns: number;
      requestedKeepUserTurns: number;
      keepFallbackToCompactAll: boolean;
      budgetCut?: BudgetCutKind;
    }
  | { ok: false; reason: OwnCutCancelReason };

const collectLiveMessages = (branchEntries: any[]): EntryWithMessage[] => {
  // Find the last compaction entry and its firstKeptEntryId
  let lastCompactionIdx = -1;
  let lastKeptId: string | undefined;
  for (let i = branchEntries.length - 1; i >= 0; i--) {
    if (branchEntries[i].type === "compaction") {
      lastCompactionIdx = i;
      lastKeptId = branchEntries[i].firstKeptEntryId;
      break;
    }
  }

  // Orphan recovery: triggers when lastKeptId is set to "" (sentinel from prior
  // compact-all) OR set to an id that no longer exists in the branch. In both cases,
  // start collecting from right after the last compaction entry.
  const hasPriorCompaction = lastCompactionIdx >= 0;
  const hasValidKeptId = !!lastKeptId && branchEntries.some((e: any) => e.id === lastKeptId);
  const orphanRecovery = hasPriorCompaction && !hasValidKeptId;

  // Collect live messages
  const liveMessages: EntryWithMessage[] = [];
  if (orphanRecovery) {
    for (let i = lastCompactionIdx + 1; i < branchEntries.length; i++) {
      const e = branchEntries[i];
      if (e.type === "compaction") continue;
      const m = toLiveMessage(e);
      if (m) liveMessages.push({ entry: e, message: m });
    }
  } else {
    let foundKept = !lastKeptId; // if no prior compaction, start collecting immediately
    for (const e of branchEntries) {
      if (!foundKept && e.id === lastKeptId) foundKept = true;
      if (!foundKept) continue;
      if (e.type === "compaction") continue;
      const m = toLiveMessage(e);
      if (m) liveMessages.push({ entry: e, message: m });
    }
  }
  return liveMessages;
};

/** Extract text from message content for working-set matching. */
const extractContentString = (content: unknown): string => {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((p: any) => p?.type === "text" || typeof p === "string")
      .map((p: any) => (typeof p === "string" ? p : p.text || ""))
      .join("\n")
      .trim();
  }
  return "";
};

/** Collect full paths, basenames, and stem names for working-set matching. */
const collectWorkingFiles = (fileOps: FileOps): Set<string> => {
  const files = new Set<string>();
  for (const f of [
    ...(fileOps.readFiles ?? []),
    ...(fileOps.modifiedFiles ?? []),
    ...(fileOps.createdFiles ?? []),
  ]) {
    files.add(f);
    const basename = f.split("/").pop();
    if (basename) {
      files.add(basename);
      const dotIdx = basename.lastIndexOf(".");
      if (dotIdx > 0) files.add(basename.slice(0, dotIdx));
    }
  }
  return files;
};

/** Extend the retained tail to preserve recent messages about active files. */
const extendTailForWorkingSet = (
  liveMessages: EntryWithMessage[],
  currentCutIdx: number,
  fileOps?: FileOps,
): number => {
  if (!fileOps || currentCutIdx <= 0) return currentCutIdx;
  const workingFiles = collectWorkingFiles(fileOps);
  if (workingFiles.size === 0) return currentCutIdx;

  const minAllowedIdx = Math.max(0, liveMessages.length - TAIL_MAX_MESSAGES);
  let extendedCutIdx = currentCutIdx;
  for (let i = currentCutIdx - 1; i >= minAllowedIdx; i--) {
    const message = liveMessages[i].message;
    if (message.role === "user") break;
    if (message.role !== "assistant" && message.role !== "toolResult") continue;
    const content = extractContentString(message.content);
    if ([...workingFiles].some((file) => content.includes(file))) {
      extendedCutIdx = i;
    }
  }

  // Never cut at a tool result without retaining its tool-call assistant.
  while (
    extendedCutIdx > 0 &&
    extendedCutIdx < liveMessages.length &&
    liveMessages[extendedCutIdx].message.role === "toolResult"
  ) {
    extendedCutIdx--;
  }
  return extendedCutIdx;
};

export function buildOwnCut(
  branchEntries: any[],
  keepUserTurnsOrFileOps: number | FileOps = 1,
  maybeFileOps?: FileOps,
): OwnCutResult {
  const keepUserTurns = typeof keepUserTurnsOrFileOps === "number" ? keepUserTurnsOrFileOps : 1;
  const fileOps = typeof keepUserTurnsOrFileOps === "number" ? maybeFileOps : keepUserTurnsOrFileOps;
  const normalizedKeepUserTurns = normalizeKeepUserTurns(keepUserTurns);
  const liveMessages = collectLiveMessages(branchEntries);

  if (liveMessages.length === 0) return { ok: false, reason: "no_live_messages" };
  if (liveMessages.length <= 2) return { ok: false, reason: "too_few_live_messages" };

  const userIndices = liveMessages.reduce<number[]>((acc, e, i) => {
    if (e.message.role === "user") acc.push(i);
    return acc;
  }, []);
  const compactAll = (keepFallbackToCompactAll: boolean) => ({
    ok: true as const,
    messages: liveMessages.map((e) => e.message),
    selectedIds: liveMessages.map((e) => e.entry?.id),
    firstKeptEntryId: "",
    compactAll: true,
    keptUserTurns: 0,
    totalUserTurns: userIndices.length,
    requestedKeepUserTurns: normalizedKeepUserTurns,
    keepFallbackToCompactAll,
  });

  if (normalizedKeepUserTurns <= 0) return compactAll(false);

  // Summarize all messages before the requested kept user-turn tail.
  const targetUserIdx = userIndices.length - normalizedKeepUserTurns;
  const cutIdx = targetUserIdx >= 0 ? userIndices[targetUserIdx] : -1;

  if (cutIdx <= 0) {
    // Keep request cannot form a safe boundary (single user prompt, no user prompt,
    // or keep larger than available user turns), so compact EVERYTHING and keep no tail.
    // firstKeptEntryId="" is a sentinel: pi-core's buildSessionContext won't match it
    // (so 0 kept from pre-compaction), and next buildOwnCut triggers orphan recovery.
    return compactAll(true);
  }

  // Preserve recent assistant/tool context for files in the active working set.
  const extendedCutIdx = extendTailForWorkingSet(liveMessages, cutIdx, fileOps);

  return {
    ok: true,
    messages: liveMessages.slice(0, extendedCutIdx).map((e) => e.message),
    selectedIds: liveMessages.slice(0, extendedCutIdx).map((e) => e.entry?.id),
    firstKeptEntryId: liveMessages[extendedCutIdx].entry.id,
    compactAll: false,
    keptUserTurns: userIndices.length - targetUserIdx,
    totalUserTurns: userIndices.length,
    requestedKeepUserTurns: normalizedKeepUserTurns,
    keepFallbackToCompactAll: false,
  };
}

// Find the point where the recent tail first reaches maxTokens, then scan
// forward for the earliest safe budget boundary: a user turn or a complete
// assistant/tool pair whose tail fits under the cap. Returning the earliest
// safe boundary keeps the retained tail near its token target; a user anchor
// near the very end (the triggering pre-send prompt, or a synthetic callback)
// used to win and collapse the tail to a few dozen tokens.
const findBudgetCrossing = (
  live: EntryWithMessage[],
  maxTokens: number,
  charsPerToken?: number,
): number => {
  let acc = 0;
  for (let i = live.length - 1; i >= 0; i--) {
    acc += estimateMessageContentTokens(live[i].message.content, charsPerToken);
    if (acc >= maxTokens) return i;
  }
  return -1;
};

interface BudgetBoundaryScan {
  idx: number;
  isUser: boolean;
  sawIdlessToolPair: boolean;
  sawOversizedInFlightPair: boolean;
}

const scanBudgetBoundary = (
  live: EntryWithMessage[],
  start: number,
  capTokens: number,
  charsPerToken?: number,
): BudgetBoundaryScan => {
  let sawIdlessToolPair = false;
  let sawOversizedInFlightPair = false;
  for (let idx = start; idx < live.length; idx++) {
    const role = live[idx].message.role;
    if (role === "toolResult") continue;
    const isUser = role === "user";
    if (!isUser) {
      const pairState = inFlightToolPairStateAt(live, idx);
      if (pairState === "idless") sawIdlessToolPair = true;
      if (pairState !== "matched") continue;
    }
    if (tailTokensFrom(live, idx, charsPerToken) > capTokens) {
      if (!isUser) sawOversizedInFlightPair = true;
      continue;
    }
    return { idx, isUser, sawIdlessToolPair, sawOversizedInFlightPair };
  }
  return { idx: -1, isUser: false, sawIdlessToolPair, sawOversizedInFlightPair };
};

export const findBudgetCutIndex = (
  live: EntryWithMessage[],
  maxTokens: number,
  charsPerToken?: number,
  capTokens?: number,
): number => {
  const crossed = findBudgetCrossing(live, maxTokens, charsPerToken);
  if (crossed < 0) return -1;
  const cap = capTokens ?? maxTokens * OVERSIZED_TAIL_FACTOR;
  return scanBudgetBoundary(live, Math.max(crossed, 1), cap, charsPerToken).idx;
};

const tailTokensFrom = (live: EntryWithMessage[], idx: number, charsPerToken?: number): number => {
  let tokens = 0;
  for (let i = idx; i < live.length; i++) {
    tokens += estimateMessageContentTokens(live[i].message.content, charsPerToken);
  }
  return tokens;
};

type InFlightPairState = "matched" | "idless" | "none";

const inFlightToolPairStateAt = (live: EntryWithMessage[], idx: number): InFlightPairState => {
  const assistant = live[idx]?.message;
  if (assistant?.role !== "assistant" || !Array.isArray(assistant.content)) return "none";
  const calls = assistant.content.filter((part: any) => part?.type === "toolCall" || part?.type === "tool_use");
  if (calls.length === 0) return "none";
  let idless = false;
  for (const { message } of live.slice(idx + 1)) {
    if (message.role !== "toolResult") continue;
    const resultId = (message as any).toolCallId ?? (message as any).toolUseId;
    for (const call of calls as any[]) {
      if (!resultId || !call.id) {
        idless = true;
      } else if (resultId === call.id) {
        return "matched";
      }
    }
  }
  return idless ? "idless" : "none";
};

export const applyTailBudget = (
  branchEntries: any[],
  cut: OwnCutResult,
  opts: { maxTokens?: number; oversizedFactor?: number; charsPerToken?: number; explicitKeep?: boolean } = {},
): OwnCutResult => {
  if (!cut.ok) return cut;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const factor = opts.oversizedFactor ?? OVERSIZED_TAIL_FACTOR;
  const cap = maxTokens * factor;
  const live = collectLiveMessages(branchEntries);
  if (cut.compactAll && cut.requestedKeepUserTurns === 0 && !cut.keepFallbackToCompactAll) return cut;
  if (cut.compactAll && tailTokensFrom(live, 0, opts.charsPerToken) <= maxTokens) return cut;

  const compactAllResult = (budgetCut: BudgetCutKind): OwnCutResult => ({
    ok: true,
    messages: live.map((m) => m.message),
    selectedIds: live.map((m) => m.entry?.id),
    firstKeptEntryId: "",
    compactAll: true,
    keptUserTurns: 0,
    totalUserTurns: live.filter((m) => m.message.role === "user").length,
    requestedKeepUserTurns: cut.requestedKeepUserTurns,
    keepFallbackToCompactAll: true,
    budgetCut,
  });
  const budgetResult = (idx: number, budgetCut: BudgetCutKind): OwnCutResult => ({
    ok: true,
    messages: live.slice(0, idx).map((m) => m.message),
    selectedIds: live.slice(0, idx).map((m) => m.entry?.id),
    firstKeptEntryId: live[idx].entry.id,
    compactAll: false,
    keptUserTurns: live.slice(idx).filter((m) => m.message.role === "user").length,
    totalUserTurns: live.filter((m) => m.message.role === "user").length,
    requestedKeepUserTurns: cut.requestedKeepUserTurns,
    keepFallbackToCompactAll: false,
    budgetCut,
  });

  const tailStart = cut.compactAll ? 0 : cut.messages.length;
  const currentTail = cut.compactAll ? Number.POSITIVE_INFINITY : tailTokensFrom(live, tailStart, opts.charsPerToken);
  if (!cut.compactAll && currentTail <= cap) return cut;

  const crossed = findBudgetCrossing(live, maxTokens, opts.charsPerToken);
  if (crossed < 0) return compactAllResult(opts.explicitKeep ? "explicit_keep" : "oversized_tail");
  const start = Math.max(crossed, 1);
  const candidateStart = cut.compactAll ? start : Math.max(start, tailStart + 1);
  const scan = scanBudgetBoundary(live, candidateStart, cap, opts.charsPerToken);
  if (scan.idx >= 0) {
    const kind: BudgetCutKind = opts.explicitKeep
      ? "explicit_keep"
      : cut.compactAll
        ? (scan.isUser ? "no_anchor" : "no_anchor_inflight")
        : "oversized_tail";
    return budgetResult(scan.idx, kind);
  }
  const hasUserAnchor = live.slice(start).some(({ message }) => message.role === "user");

  // If a valid in-flight pair alone exceeds the tail cap, deliberately summarize
  // it rather than retaining an over-budget tail. If IDs are missing, count that
  // uncertainty separately and likewise refuse to guess that the pair is intact.
  const fallbackKind: BudgetCutKind = cut.compactAll && !hasUserAnchor
    ? scan.sawIdlessToolPair ? "no_anchor_idless" : scan.sawOversizedInFlightPair ? "oversized_tail" : "no_anchor_textonly"
    : opts.explicitKeep ? "explicit_keep" : "oversized_tail";
  return compactAllResult(fallbackKind);
};

// ── smart keep-tail: boost default keep when tail is small ──

export const MIN_SMART_TAIL_TOKENS = DEFAULT_SETTINGS.smartKeepTailLegacyMinTokens;
export const MAX_SMART_TAIL_TOKENS = DEFAULT_SETTINGS.legacyTailTokens;

export interface ResolveSmartKeepOptions {
  branchEntries: any[];
  /** Requested keep:N; null when user did not specify (default path). */
  requestedKeepUserTurns: number | null;
  /** True when user typed keep:N explicitly — always respected. */
  explicit: boolean;
  /** Setting toggle. */
  smartKeepTail: boolean;
  /** Injectable thresholds for tests. */
  minTokens?: number;
  maxTokens?: number;
  /** Calibrated chars/token for the current session; defaults to heuristic when omitted. */
  charsPerToken?: number;
}

export interface ResolveSmartKeepResult {
  keepUserTurns: number;
  smartAdjusted: boolean;
  /** Original base keep, for toast like "1→3". */
  fromKeep: number;
}

/**
 * Estimate tail tokens for a given keep:N.
 * Returns null when keep would trigger compact-all (tail lost) or cancel,
 * so the resolver can stop growing instead of selecting a value that
 * discards the tail entirely.
 */
const tailTokensForKeep = (branchEntries: any[], keepUserTurns: number, charsPerToken?: number): number | null => {
  const cut = buildOwnCut(branchEntries, keepUserTurns);
  if (!cut.ok || cut.compactAll) return null;
  const idx = branchEntries.findIndex((e: any) => e.id === cut.firstKeptEntryId);
  if (idx < 0) return null;
  const kept = branchEntries.slice(idx).filter((e: any) => e.type === "message");
  const chars = kept.reduce(
    (sum: number, e: any) => sum + estimateMessageContentChars(e.message?.content),
    0,
  );
  return estimateTokensFromChars(chars, charsPerToken);
};

/**
 * Resolve the effective keep:N.
 * - Explicit keep:N from the user is always respected.
 * - smartKeepTail=false → old behavior (default keep:1).
 * - smartKeepTail=true → if keep:1 tail <= minTokens, grow keep to the
 *   largest N whose tail stays <= maxTokens. Stops at compact-all boundary.
 */
export const resolveSmartKeepUserTurns = (opts: ResolveSmartKeepOptions): ResolveSmartKeepResult => {
  const minTokens = opts.minTokens ?? MIN_SMART_TAIL_TOKENS;
  const maxTokens = opts.maxTokens ?? MAX_SMART_TAIL_TOKENS;
  const baseKeep = opts.requestedKeepUserTurns ?? 1;

  if (opts.explicit || !opts.smartKeepTail) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseTokens = tailTokensForKeep(opts.branchEntries, baseKeep, opts.charsPerToken);
  // base tail already above min (or unmeasurable / compact-all) → don't grow.
  if (baseTokens == null || baseTokens > minTokens) {
    return { keepUserTurns: baseKeep, smartAdjusted: false, fromKeep: baseKeep };
  }

  const baseCut = buildOwnCut(opts.branchEntries, baseKeep);
  const totalUserTurns = baseCut.ok ? baseCut.totalUserTurns : 0;

  let selected = baseKeep;
  for (let k = baseKeep + 1; k <= totalUserTurns; k++) {
    const tokens = tailTokensForKeep(opts.branchEntries, k, opts.charsPerToken);
    if (tokens == null || tokens > maxTokens) break;
    selected = k;
  }

  return {
    keepUserTurns: selected,
    smartAdjusted: selected !== baseKeep,
    fromKeep: baseKeep,
  };
};

const REASON_MESSAGES: Record<OwnCutCancelReason, string> = {
  no_live_messages: "pi-vcc: Nothing to compact (no live messages)",
  too_few_live_messages: "pi-vcc: Too few messages to compact",
};

export const registerBeforeCompactHook = (pi: ExtensionAPI) => {
  // Filter our invisible-continue marker out of the LLM context payload so the
  // model just continues from the compaction summary (matched by customType ONLY).
  pi.on("context", (event) => {
    const messages = event.messages.filter((message) => {
      if (message.role !== "custom") return true;
      return message.customType !== AUTO_CONTINUE_CUSTOM_TYPE;
    });
    if (messages.length !== event.messages.length) return { messages };
  });

  pi.on("before_agent_start", () => {
    clearPendingAutoContinue();
  });

  pi.on("session_before_compact", (event, ctx) => {
    lastCompactFollowedError = false;
    const { preparation, branchEntries, customInstructions } = event;
    const { reason, willRetry } = readCompactionEventContext(event);
    const settings = loadSettings();
    const resolvedLimits = readHostCompactionLimits(event);
    const effectiveBudget = resolvedLimits.limits?.effectiveBudget ?? null;
    const summaryBudgets = resolveSummaryBudgets(
      effectiveBudget,
      settings.summaryFloorFraction,
      settings.summaryCeilingFraction,
      settings.summaryCeilingMaxTokens,
      settings.summaryReferenceBudgetTokens,
    );
    const tailBudgetDecision = resolveTailBudgetDecision(
      effectiveBudget,
      resolvedLimits.limits?.reserveTokens ?? null,
      resolvedLimits.limits?.tailBudgetTokens ?? null,
      settings.tailBudgetTokens,
      settings.tailBudgetFraction,
      settings.tailBudgetMinFraction,
      settings.legacyTailTokens,
      settings.oversizedTailFactor,
      summaryBudgets.ceilingTokens,
    );
    const tailBudgetUsed = tailBudgetDecision.tokens;

    // Always handle explicit /pi-vcc marker.
    // Otherwise, only handle when user opted in via settings.
    const { isPiVcc, keepUserTurns, keepUserTurnsExplicit, followUpPrompt } = parseCompactionInstructions(
      customInstructions,
      settings.keepUserTurns,
    );
    pendingFollowUpPrompt = null;
    if (!isPiVcc && !settings.overrideDefaultCompaction) return;

    // Record the exact host limits and VCC budgets used. Old hosts omit these
    // fields; that path preserves the legacy absolute tail budget and is explicit
    // in the diagnostic rather than guessing a model window.
    appendDiagnostic(
      pi,
      "pi-vcc-compaction-limits",
      {
        effectiveContextWindow: resolvedLimits.limits?.effectiveContextWindow ?? null,
        effectiveBudget,
        hardLimit: resolvedLimits.limits ? Math.max(0, resolvedLimits.limits.effectiveBudget - resolvedLimits.limits.reserveTokens) : null,
        // The event has no extension/command identity, so caller is the most specific provenance available.
        requestedBy: reason === "threshold"
          ? (willRetry ? "host-recovery" : "host")
          : reason === "cache-expiry"
            // Host-initiated preflight, not a caller request and not a recovery.
            ? "host"
            : reason === "overflow"
              ? "overflow"
              : reason === "manual" || reason === "extension"
                ? "caller"
                : "unknown",
        firstCostTierBoundary: resolvedLimits.limits?.firstCostTierBoundary ?? null,
        triggerTokens: resolvedLimits.limits?.triggerTokens ?? null,
        triggerFraction: resolvedLimits.limits?.triggerFraction ?? null,
        reserveTokens: resolvedLimits.limits?.reserveTokens ?? null,
        windowSource: resolvedLimits.limits?.windowSource ?? "unavailable",
        tailBudgetUsed,
        tailBudgetFraction: settings.tailBudgetFraction,
        tailBudgetSource: tailBudgetDecision.source,
        tailBudgetSafetyClamped: tailBudgetDecision.safetyClamped,
        hostAbsoluteTailTokens: resolvedLimits.limits?.tailBudgetTokens ?? null,
        settingsAbsoluteTailTokens: settings.tailBudgetTokens,
        hostLimitsReason: resolvedLimits.reason,
        hostLimitsFailedKey: resolvedLimits.failedKey,
        capApplied: resolvedLimits.capApplied,
        capValue: resolvedLimits.capValue,
        capSource: resolvedLimits.capSource,
        capMetadataInvalid: resolvedLimits.capMetadataInvalid,
        limitsFromHost: resolvedLimits.fromHost,
      },
      {
        limitsFromHost: resolvedLimits.fromHost,
        hostLimitsReason: resolvedLimits.reason,
        hostLimitsFailedKey: resolvedLimits.failedKey,
        effectiveBudget,
        tailBudgetUsed,
      },
    );

    const liveMessages = collectLiveMessages(branchEntries as any[]);
    const lastLiveAssistant = [...liveMessages].reverse().find((entry) => entry.message.role === "assistant");
    lastCompactFollowedError = lastLiveAssistant?.message.stopReason === "error";

    const calibrationCut = buildOwnCut(branchEntries as any[], 0);
    const calibrationMessageChars = calibrationCut.ok
      ? calibrationCut.messages.reduce(
          (sum: number, message: any) => sum + estimateMessageContentChars(message.content),
          0,
        )
      : 0;
    const calibrationSummaryChars = typeof preparation.previousSummary === "string"
      ? preparation.previousSummary.length
      : 0;
    const tokenEstimate = calibrateCharsPerToken(
      calibrationMessageChars + calibrationSummaryChars,
      preparation.tokensBefore,
    );

    // Smart keep-tail: boost default keep when the tail is small.
    // Explicit keep:N from the user is always respected (resolver no-ops).
    const smartKeep = resolveSmartKeepUserTurns({
      branchEntries: branchEntries as any[],
      requestedKeepUserTurns: keepUserTurnsExplicit ? keepUserTurns : settings.keepUserTurns,
      explicit: keepUserTurnsExplicit,
      smartKeepTail: settings.smartKeepTail,
      ...(resolvedLimits.fromHost ? { minTokens: Math.min(settings.smartKeepTailLegacyMinTokens, Math.floor(tailBudgetUsed * settings.smartKeepTailMinFraction)), maxTokens: tailBudgetUsed } : {}),
      charsPerToken: tokenEstimate.charsPerToken,
    });
    const fileOps: FileOps = {
      readFiles: [...preparation.fileOps.read],
      modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
    };
    let ownCut = buildOwnCut(branchEntries as any[], smartKeep.keepUserTurns, fileOps);
    // Bound every retained tail, including explicit keep:N. Explicit keep:0 is
    // the user's deliberate compact-all request and remains an exact no-op.
    if (ownCut.ok) {
      ownCut = applyTailBudget(branchEntries as any[], ownCut, {
        charsPerToken: tokenEstimate.charsPerToken,
        explicitKeep: keepUserTurnsExplicit,
        ...(resolvedLimits.fromHost ? { maxTokens: tailBudgetUsed, oversizedFactor: settings.oversizedTailFactor } : {}),
      });
    }

    // The source-message floor is only an optimization when the retained tail is
    // trivial and there is measured headroom to the provider's usable hard limit.
    // Measured skip-to-next-compaction growth had p90 12,847 and max 23,677 tokens;
    // the 40k default leaves margin above that observed tail. Unknown limits fail
    // safe by compacting. Recovery paths and caller-requested compactions never
    // enter this gate, and explicit keep:0 remains honored.
    const skippedKeptIdx = ownCut?.ok
      ? ownCut.compactAll
        ? -1
        : (branchEntries as any[]).findIndex((e: any) => e.id === ownCut.firstKeptEntryId)
      : -1;
    const skippedKeptChars = !ownCut?.ok || skippedKeptIdx < 0
      ? 0
      : (branchEntries as any[]).slice(skippedKeptIdx).filter((e: any) => e.type === "message")
          .reduce((sum: number, e: any) => sum + estimateMessageContentChars(e.message?.content), 0);
    const keptTokensEst = estimateTokensFromChars(skippedKeptChars, tokenEstimate.charsPerToken);
    const hardLimit = resolvedLimits.limits
      ? Math.max(0, resolvedLimits.limits.effectiveBudget - resolvedLimits.limits.reserveTokens)
      : null;
    const headroomTokens = hardLimit === null ? null : hardLimit - preparation.tokensBefore;
    const sourceMessageCountBelowMinimum = !!ownCut?.ok && ownCut.messages.length < MIN_COMPACTION_SOURCE_MESSAGES;
    const keptTailBelowThreshold = keptTokensEst < settings.minSourceMessageFloorKeptTokens;
    const hardLimitHeadroomSufficient = hardLimit !== null && headroomTokens !== null && headroomTokens > settings.minSourceMessageFloorHeadroomTokens;
    if (
      ownCut.ok && reason === "threshold" && !willRetry && sourceMessageCountBelowMinimum &&
      keptTailBelowThreshold && hardLimitHeadroomSufficient &&
      !(keepUserTurnsExplicit && keepUserTurns === 0)
    ) {
      const skipped = {
        reason: "source_message_floor",
        floorDecision: "cancelled_all_floor_guards_passed",
        sourceMessageCount: ownCut.messages.length,
        minimumSourceMessageCount: MIN_COMPACTION_SOURCE_MESSAGES,
        keptTokensEst,
        minSourceMessageFloorKeptTokens: settings.minSourceMessageFloorKeptTokens,
        hardLimit,
        headroomTokens,
        minSourceMessageFloorHeadroomTokens: settings.minSourceMessageFloorHeadroomTokens,
        cancellationConditions: {
          sourceMessageCountBelowMinimum,
          keptTailBelowThreshold,
          hardLimitKnown: hardLimit !== null,
          hardLimitHeadroomSufficient,
        },
        budgetCut: ownCut.budgetCut,
        tokensBefore: preparation.tokensBefore,
        triggerTokens: resolvedLimits.limits?.triggerTokens ?? null,
        triggerHeadroom: resolvedLimits.limits ? resolvedLimits.limits.triggerTokens - preparation.tokensBefore : null,
        hostLimitsReason: resolvedLimits.reason,
        hostLimitsFailedKey: resolvedLimits.failedKey,
        capApplied: resolvedLimits.capApplied,
        capValue: resolvedLimits.capValue,
        capSource: resolvedLimits.capSource,
        capMetadataInvalid: resolvedLimits.capMetadataInvalid,
        limitsFromHost: resolvedLimits.fromHost,
        compactionReason: reason,
      };
      appendDiagnostic(pi, "pi-vcc-compaction-skipped", skipped, {
        reason: skipped.reason,
        sourceMessageCount: skipped.sourceMessageCount,
        keptTokensEst,
        minSourceMessageFloorKeptTokens: settings.minSourceMessageFloorKeptTokens,
        hardLimit,
        headroomTokens,
        minSourceMessageFloorHeadroomTokens: settings.minSourceMessageFloorHeadroomTokens,
        cancellationConditions: skipped.cancellationConditions,
        limitsFromHost: resolvedLimits.fromHost,
        hostLimitsReason: resolvedLimits.reason,
      });
      try { ctx?.ui?.notify?.(`pi-vcc: skipped compaction (${skipped.sourceMessageCount} source messages; minimum ${MIN_COMPACTION_SOURCE_MESSAGES}).`, "info"); } catch {}
      dbg(settings, { skippedCompaction: skipped });
      pendingFollowUpPrompt = null;
      return { cancel: true };
    }

    if (!ownCut.ok) {
      const lastComp = [...branchEntries].reverse().find((e: any) => e.type === "compaction");
      const lastCompIdx = lastComp ? (branchEntries as any[]).indexOf(lastComp) : -1;

      // Recompute liveMessages view (same logic as buildOwnCut) for diagnostic
      const lastKeptId: string | undefined = lastComp?.firstKeptEntryId;
      const hasPriorCompaction = lastCompIdx >= 0;
      const hasValidKeptId = !!lastKeptId && (branchEntries as any[]).some((e: any) => e.id === lastKeptId);
      const diagOrphan = hasPriorCompaction && !hasValidKeptId;
      const liveRoles: string[] = [];
      if (diagOrphan) {
        for (let i = lastCompIdx + 1; i < branchEntries.length; i++) {
          const e = (branchEntries as any[])[i];
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      } else {
        let foundKept = !lastKeptId;
        for (const e of branchEntries as any[]) {
          if (!foundKept && e.id === lastKeptId) foundKept = true;
          if (!foundKept) continue;
          if (e.type === "compaction") continue;
          if (e.type === "message" && e.message) liveRoles.push(e.message.role);
        }
      }
      const userIndices = liveRoles.reduce<number[]>((acc, r, i) => (r === "user" ? (acc.push(i), acc) : acc), []);

      pendingFollowUpPrompt = null;
      const fallbackToCore = !isPiVcc && (reason === "overflow" || willRetry);
      dbg(settings, {
        cancelled: !fallbackToCore,
        fallbackToCore,
        reason: ownCut.reason,
        compaction: { reason, willRetry },
        isPiVcc,
        counts: {
          total: branchEntries.length,
          messages: (branchEntries as any[]).filter((e: any) => e.type === "message").length,
          compactions: (branchEntries as any[]).filter((e: any) => e.type === "compaction").length,
          entriesAfterLastCompaction: lastCompIdx >= 0 ? branchEntries.length - lastCompIdx - 1 : null,
        },
        liveMessages: {
          count: liveRoles.length,
          userCount: userIndices.length,
          firstUserIdx: userIndices[0] ?? null,
          lastUserIdx: userIndices[userIndices.length - 1] ?? null,
          roleSequence: liveRoles.length <= 30
            ? liveRoles
            : [...liveRoles.slice(0, 10), "...", ...liveRoles.slice(-10)],
        },
        lastCompaction: lastComp ? {
          hasFirstKeptEntryId: !!lastComp.firstKeptEntryId,
          foundInBranch: lastComp.firstKeptEntryId
            ? (branchEntries as any[]).some((e: any) => e.id === lastComp.firstKeptEntryId)
            : null,
        } : null,
        tail: (branchEntries as any[]).slice(-5).map((e: any) => ({
          type: e.type,
          role: e.type === "message" ? e.message?.role : undefined,
          hasContent: e.type === "message" ? e.message?.content != null : undefined,
        })),
      });

      if (fallbackToCore) return;

      try {
        ctx?.ui?.notify?.(REASON_MESSAGES[ownCut.reason], "warning");
      } catch {}
      return { cancel: true };
    }

    pendingFollowUpPrompt = followUpPrompt;
    const agentMessages = ownCut.messages;
    const firstKeptEntryId = ownCut.firstKeptEntryId;
    // Deliberately NOT convertToLlm(): that flattens every extension-injected
    // message (subagent intercom, job completion, LSP auto-diag) to role
    // "user" and drops customType, so the summary attributed all of them to
    // the human. normalize() understands the session shapes directly.

    // Count kept messages and estimate tokens
    const keptIdx = (branchEntries as any[]).findIndex((e: any) => e.id === firstKeptEntryId);
    const keptEntries = keptIdx >= 0
      ? (branchEntries as any[]).slice(keptIdx).filter((e: any) => e.type === "message")
      : [];
    const keptChars = keptEntries.reduce(
      (sum: number, e: any) => sum + estimateMessageContentChars(e.message?.content),
      0,
    );
    lastStats = {
      summarized: agentMessages.length,
      kept: keptEntries.length,
      keptUserTurns: ownCut.keptUserTurns,
      totalUserTurns: ownCut.totalUserTurns,
      requestedKeepUserTurns: ownCut.requestedKeepUserTurns,
      keepUserTurnsExplicit,
      keepFallbackToCompactAll: ownCut.keepFallbackToCompactAll,
      keptTokensEst: estimateTokensFromChars(keptChars, tokenEstimate.charsPerToken),
      smartKeepAdjusted: smartKeep.smartAdjusted,
      smartFromKeep: smartKeep.fromKeep,
      budgetCut: ownCut.ok ? ownCut.budgetCut : undefined,
      reason,
      willRetry,
    };

    const config = settings;

    // Ranked compaction: keep the highest-signal blocks under a token budget
    // instead of the old unranked compile() (fixed 120-line cap). The token
    // budget is converted to a char budget via the session's calibrated
    // charsPerToken so the summary targets ~RANKED_BRIEF_BUDGET_TOKENS tokens
    // regardless of content density.
    //
    // The budget is SIZE-RELATIVE: it scales with transcript length between a
    // floor (RANKED_BRIEF_BUDGET_TOKENS) and a ceiling (RANKED_BRIEF_CEILING_TOKENS)
    // at RANKED_BRIEF_CHARS_PER_BLOCK per normalized block. Small/medium sessions
    // stay at the floor (size parity with the old cap); very large transcripts --
    // which carry far more high-value long-tail (edits, commands, tests) than the
    // old 120-line brief could hold -- earn more budget up to the ceiling, while
    // the ceiling keeps growth bounded (no return of the ~60% bloat).
    // Audit (research/audit, 794 sessions, vs shipped master 0.3.18): SMALL/MED
    // unchanged; LARGE bucket paired recall -5.0pp -> -2.3pp (median to parity),
    // long-tail losers 100/369 -> 67/369; fact density stays ~1.4x master.
    const RANKED_BRIEF_BUDGET_TOKENS = summaryBudgets.floorTokens;
    const RANKED_BRIEF_CEILING_TOKENS = summaryBudgets.ceilingTokens;
    const RANKED_BRIEF_TOKENS_PER_BLOCK = 15;
    const lastCompactionEntry = [...branchEntries].reverse().find((entry: any) => entry.type === "compaction");
    const additionalHeaderSections = resumePointSections(
      branchEntries as any[],
      firstKeptEntryId,
      lastCompactionEntry ? (branchEntries as any[]).indexOf(lastCompactionEntry) : -1,
    );
    // Map each selected message to its session-global `#N`, the space
    // vcc_recall resolves against. Without this the summary numbered its own
    // window from zero and every ref past the first cycle retrieved an
    // unrelated entry.
    const globalIndexById = buildGlobalIndexById(branchEntries as any[]);
    const sourceIndices = sourceIndicesFor(ownCut.selectedIds, globalIndexById);
    const summary = compileRanked({
      messages: agentMessages as NormalizableMessage[],
      previousSummary: preparation.previousSummary,
      sourceIndices,
      additionalHeaderSections,
      fileOps: {
        readFiles: [...preparation.fileOps.read],
        modifiedFiles: [...preparation.fileOps.written, ...preparation.fileOps.edited],
      },
      ranking: {
        maxBriefChars: Math.round(RANKED_BRIEF_BUDGET_TOKENS * tokenEstimate.charsPerToken),
        maxBriefCharsCeiling: Math.round(RANKED_BRIEF_CEILING_TOKENS * tokenEstimate.charsPerToken),
        briefCharsPerBlock: Math.round(RANKED_BRIEF_TOKENS_PER_BLOCK * tokenEstimate.charsPerToken),
      },
    });

    const branchIds = branchEntries.map((e: any) => e.id);
    const cutIdx = branchIds.indexOf(firstKeptEntryId);
    const cutWindow = cutIdx >= 0
      ? branchEntries.slice(Math.max(0, cutIdx - 3), Math.min(branchEntries.length, cutIdx + 3)).map((e: any) => ({
          id: e.id,
          type: e.type,
          role: e.type === "message" ? e.message?.role : undefined,
          preview: e.type === "message" ? previewContent(e.message?.content) : undefined,
        }))
      : [];

    dbg(config, {
      usedOwnCut: true,
      budgetCut: ownCut.budgetCut,
      compaction: { reason, willRetry },
      messagesToSummarize: agentMessages.length,
      messagesPreviewHead: agentMessages.slice(0, 3).map((m: any) => ({ role: m.role, preview: previewContent(m.content) })),
      messagesPreviewTail: agentMessages.slice(-3).map((m: any) => ({ role: m.role, customType: m.customType, preview: previewContent(m.content) })),
      firstKeptEntryId,
      cutWindow,
      tokensBefore: preparation.tokensBefore,
      tokenEstimate,
      summaryLength: summary.length,
      summaryPreview: summary.slice(0, 500),
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
    });

    const details: PiVccCompactionDetails = {
      compactor: "pi-vcc",
      version: 1,
      sections: [...summary.matchAll(/^\[(.+?)\]/gm)].map((m) => m[1]),
      sourceMessageCount: agentMessages.length,
      previousSummaryUsed: Boolean(preparation.previousSummary),
      reason,
      willRetry,
      keptTokensEst: lastStats.keptTokensEst,
      budgetCut: lastStats.budgetCut,
    };

    lastCompactWasPiVcc = isPiVcc;

    return {
      compaction: {
        summary,
        details,
        tokensBefore: preparation.tokensBefore,
        firstKeptEntryId,
      },
    };
  });

  // Fire success toast for /compact path only (delayed to let UI settle).
  // /pi-vcc path uses its own onComplete callback in the command handler.
  pi.on("session_compact", async (event, ctx) => {
    const { reason, willRetry } = readCompactionEventContext(event);
    if (!event.fromExtension) return;
    const followUpPrompt = pendingFollowUpPrompt;
    pendingFollowUpPrompt = null;
    if (lastCompactWasPiVcc) return; // /pi-vcc handles its own toast via onComplete
    if (willRetry) return;
    const stats = lastStats;
    if (!stats) return;
    const settings = loadSettings();
    const shouldContinueAfterAutoCompact = (reason === "threshold" || reason === "overflow") && settings.continueAfterThresholdCompact;
    // `extension` is caller-requested like `manual`: a compaction an extension asked
    // for after an error leaves the turn dead with nothing scheduled to resume it,
    // so it takes the same continue path. The setting keeps its historical name; the
    // predicate above is what decides, not the absence of a match.
    const shouldContinueAfterCallerCompaction = isCallerRequestedCompaction(reason) && lastCompactFollowedError && settings.continueAfterManualCompactionOnError;
    const shouldContinue = shouldContinueAfterAutoCompact || shouldContinueAfterCallerCompaction;
    scheduleCompactionStatsNotify(ctx, stats);
    if (followUpPrompt) {
      try {
        await pi.sendUserMessage(followUpPrompt);
      } catch {}
    } else if (shouldContinue) {
      scheduleAutoContinue(pi);
    }
  });
};
