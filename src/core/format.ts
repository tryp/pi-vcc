import type { SectionData } from "../sections";
import { RESOLVED_MARKER } from "./build-sections";

const section = (title: string, items: string[]): string => {
  if (items.length === 0) return "";
  const body = items.map((i) => `- ${i}`).join("\n");
  return `[${title}]\n${body}`;
};

export const BRIEF_MIN_LINES = 400;
export const BRIEF_MAX_LINES = 2000;
export const BRIEF_KEEP_FRACTION = 0.65;
const TUI_SAFE_LINE_CHARS = 120;

const wrapLine = (line: string, maxChars: number): string[] => {
  if (line.length <= maxChars) return [line];

  const indent = line.match(/^\s*(?:[-*]\s+|\d+\.\s+)?/)?.[0] ?? "";
  const continuationIndent = indent ? " ".repeat(Math.min(indent.length, 8)) : "";
  const wrapped: string[] = [];
  let remaining = line;
  let prefix = "";

  while (prefix.length + remaining.length > maxChars) {
    const available = Math.max(20, maxChars - prefix.length);
    let splitAt = remaining.lastIndexOf(" ", available);
    if (splitAt < Math.floor(available * 0.5)) splitAt = available;

    wrapped.push(prefix + remaining.slice(0, splitAt).trimEnd());
    remaining = remaining.slice(splitAt).trimStart();
    prefix = continuationIndent;
  }

  if (remaining) wrapped.push(prefix + remaining);
  return wrapped;
};

export const wrapLongLines = (text: string, maxChars = TUI_SAFE_LINE_CHARS): string =>
  text.split("\n").flatMap((line) => wrapLine(line, maxChars)).join("\n");

export const capBrief = (text: string): string => {
  const lines = text.split("\n");
  // Proportional: keep at least BRIEF_MIN_LINES, but if the brief is very long,
  // keep a higher proportion (up to BRIEF_KEEP_FRACTION of total, capped at BRIEF_MAX_LINES)
  const keep = Math.min(Math.max(BRIEF_MIN_LINES, Math.floor(lines.length * BRIEF_KEEP_FRACTION)), BRIEF_MAX_LINES);
  if (lines.length <= keep) return text;
  const omitted = lines.length - keep;
  const kept = lines.slice(-keep);
  // Find first section header to avoid cutting mid-section
  const firstHeader = kept.findIndex((l) => /^\[.+\]/.test(l));
  const clean = firstHeader > 0 ? kept.slice(firstHeader) : kept;
  return `...(${omitted} earlier lines omitted)\n\n${clean.join("\n")}`;
};

export const RECALL_NOTE =
  "Use `vcc_recall` to search for prior work, decisions, and context from before this summary. " +
  "Do not redo work already completed.";

export interface FormatSummaryOptions {
  capBriefTranscript?: boolean;
  /**
   * Keep `[resolved]` marker lines in `[Outstanding Context]`.
   *
   * A marker is a message to the *next* merge, not to the reader: it says the
   * item it names is done. A summary with no predecessor has nothing to
   * retire, so the markers are dropped and the section shows only live work.
   * `compile` keeps them for its merge pass and strips them from the result.
   */
  keepResolutionMarkers?: boolean;
}

export const formatSummary = (data: SectionData, options: FormatSummaryOptions = {}): string => {
  const capBriefTranscript = options.capBriefTranscript ?? true;
  // `[resolved]` lines exist so a later merge can retire the item they refer to.
  // With no predecessor there is nothing to retire, and showing the marker
  // would present a completed item as outstanding work.
  const outstanding = options.keepResolutionMarkers
    ? data.outstandingContext
    : data.outstandingContext.filter((line) => !line.trimStart().startsWith(RESOLVED_MARKER));
  const headerParts = [
    section("Session Goal", data.sessionGoal),
    section("Files And Changes", data.filesAndChanges),
    section("Commits", data.commits),
    section("Open Tasks", data.openTasks ?? []),
    section("Outstanding Context", outstanding),
    section("User Preferences", data.userPreferences),
  ].filter(Boolean);

  const parts: string[] = [];
  if (headerParts.length > 0) {
    parts.push(headerParts.join("\n\n"));
  }
  if (data.briefTranscript) {
    parts.push(capBriefTranscript ? capBrief(data.briefTranscript) : data.briefTranscript);
  }

  if (parts.length === 0) return "";

  // NOTE: RECALL_NOTE is intentionally NOT appended here.
  // It is appended once by `compile()` at the very end, after merge-with-previous,
  // to avoid the note compounding inside the brief transcript across compactions.
  return wrapLongLines(parts.join("\n\n---\n\n"));
};
