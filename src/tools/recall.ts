import { Type } from "typebox";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { loadAllMessages } from "../core/load-messages";
import { searchEntriesDetailed, getTouchedFiles } from "../core/search-entries";
import { formatRecallOutput, formatTouchedOutput } from "../core/format-recall";
import { getActiveLineageEntryIds } from "../core/lineage";
import { normalizeRecallScope, normalizeRecallMode } from "../core/recall-scope";
import { parseDrillDown, expandEntryFile } from "../core/drill-down";

const DEFAULT_RECENT = 25;
const PAGE_SIZE = 5;
const RESULT_BYTE_BUDGET = 20 * 1024;
const RESPONSE_BYTE_BUDGET = 48 * 1024;
const MAX_EXPAND_INDICES = 20;

const refinementGuidance =
  'Refine with a narrower query, mode:"touched", or #N:path.';

export const boundRecallText = (text: string, budget: number): string => {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= budget) return text;

  const lines = text.split("\n");
  let kept = "";
  let keptBytes = 0;
  for (const line of lines) {
    const candidate = (kept ? `${kept}\n` : "") + line;
    const candidateBytes = encoder.encode(candidate).byteLength;
    if (candidateBytes + 256 > budget) break;
    kept = candidate;
    keptBytes = candidateBytes;
  }
  const makeNotice = (prefix: string) => {
    const withheld = prefix ? text.slice(prefix.length) : text;
    const retainedLines = prefix ? prefix.split("\n").length : 0;
    const withheldLines = Math.max(1, lines.length - retainedLines);
    return `\n[truncated: withheld ${Array.from(withheld).length} chars across ${withheldLines} lines; ${refinementGuidance}]`;
  };
  let notice = makeNotice(kept);
  while (keptBytes + encoder.encode(notice).byteLength > budget && kept) {
    const lastBreak = kept.lastIndexOf("\n");
    kept = lastBreak < 0 ? "" : kept.slice(0, lastBreak);
    keptBytes = encoder.encode(kept).byteLength;
    notice = makeNotice(kept);
  }
  return kept + notice;
};

export const invalidExpandIndices = (requested: number[], available: Set<number>): number[] =>
  requested.filter((i) => !Number.isInteger(i) || !available.has(i));

type RecallParams = {
  query?: string;
  expand?: number[];
  page?: number;
  scope?: "lineage" | "all";
  mode?: "hybrid" | "touched";
};

export const registerRecallTool = (pi: ExtensionAPI) => {
  pi.registerTool({
    name: "vcc_recall",
    label: "VCC Recall",
    description:
      "Search earlier parts of the current session — decisions, criteria, files touched, commands run, " +
      "and anything dropped by compaction. Defaults to active lineage; use scope:'all' for other " +
      "conversation branches. Plain keywords or regex patterns work; results support paging and expand. " +
      "Use mode:'touched' to list files with entry indices, or #N:path to drill into file content " +
      "(#N:path:full for all lines). Results are byte-bounded; refine with a narrower query, " +
      "mode:'touched', or #N:path when truncated. Only the current session is searchable — earlier sessions are not.",
    promptSnippet:
      "vcc_recall: search session history before saying context is gone. Default scope is active lineage; " +
      "use scope:'all', mode:'touched', or #N:path for broader/file-specific recall.",
    parameters: Type.Object({
      query: Type.Optional(
        Type.String({ description: "What to recall, in plain keywords (e.g. 'redis cache decision'). Multi-word queries are ranked by relevance. A regex pattern also works." }),
      ),
      expand: Type.Optional(
        Type.Array(Type.Number(), { description: `Entry indices to expand (maximum ${MAX_EXPAND_INDICES}); results may be truncated to fit the byte budget` }),
      ),
      page: Type.Optional(
        Type.Number({ description: "Page number (1-based) for paginated search results. Default: 1." }),
      ),
      scope: Type.Optional(
        Type.Union([
          Type.Literal("lineage"),
          Type.Literal("all"),
        ], { description: "Default 'lineage' covers the active conversation path. Use 'all' to also reach messages from other branches, such as turns that were edited or retried." }),
      ),
      mode: Type.Optional(
        Type.Union([
          Type.Literal("hybrid"),
          Type.Literal("touched"),
        ], { description: "What to show. hybrid (default) = normal search; touched = aggregated files-by-path with entry indices." }),
      ),
    }),
    async execute(
      _toolCallId: string,
      params: RecallParams,
      _signal: AbortSignal | undefined,
      _onUpdate: unknown,
      ctx: any,
    ) {
      const sessionFile = ctx.sessionManager.getSessionFile();
      if (!sessionFile) {
        return {
          content: [{ type: "text", text: "No session file available." }],
          details: undefined,
        };
      }

      const scope = normalizeRecallScope(params.scope);
      const lineageEntryIds = scope === "lineage"
        ? getActiveLineageEntryIds(ctx.sessionManager)
        : undefined;

      // Drill-down: #N:path resolves to file-scoped tool content. Anchored so
      // inline mentions like "see #42:auth.ts" are never treated as drill-down.
      // Honors scope like every other recall path: the target entry must be on
      // the active lineage unless scope:'all'. Membership is checked against
      // global indices; expandEntryFile keeps loading unfiltered so #N stays
      // aligned with the global message index.
      const q = params.query?.trim();
      if (q && parseDrillDown(q)) {
        const parsed = parseDrillDown(q)!;
        if (lineageEntryIds) {
          const { rendered } = loadAllMessages(sessionFile, false, lineageEntryIds);
          if (!rendered.some((m) => m.index === parsed.index)) {
            return {
              content: [{ type: "text", text: `Cannot expand indices outside active lineage: ${parsed.index}. Use scope:'all' to reach other branches.` }],
              details: undefined,
            };
          }
        }
        const text = expandEntryFile(
          sessionFile,
          parsed.index,
          parsed.pathPattern,
          parsed.full,
          parsed.offset,
          parsed.limit,
        );
        return {
          content: [{ type: "text", text }],
          details: undefined,
        };
      }

      // touched mode: aggregate file operations across the live window.
      if (normalizeRecallMode(params.mode) === "touched") {
        const { rendered, rawMessages } = loadAllMessages(sessionFile, false, lineageEntryIds);
        const touched = getTouchedFiles(rawMessages, rendered);
        const text = formatTouchedOutput(touched, params.page);
        return {
          content: [{ type: "text", text }],
          details: undefined,
        };
      }

      const expandIndices = params.expand ?? [];
      const expandSet = new Set(expandIndices);
      const hasExpand = expandSet.size > 0;

      if (expandIndices.length > MAX_EXPAND_INDICES) {
        return {
          content: [{ type: "text", text: `Too many expand indices: limit is ${MAX_EXPAND_INDICES}, requested ${expandIndices.length}.` }],
          details: undefined,
        };
      }

      if (hasExpand) {
        const { rendered: fullMsgs } = loadAllMessages(sessionFile, true, lineageEntryIds);
        const requested = [...expandSet];
        const byIndex = new Map(fullMsgs.map((m) => [m.index, m]));
        const invalid = invalidExpandIndices(requested, new Set(byIndex.keys()));
        if (invalid.length > 0) {
          return {
            content: [{ type: "text", text: `Cannot expand indices outside ${scope === "all" ? "session history" : "active lineage"}: ${invalid.join(", ")}` }],
            details: undefined,
          };
        }

        const expanded = requested.map((i) => byIndex.get(i)).filter((m): m is NonNullable<typeof m> => Boolean(m));
        const expandedOutput = expanded
          .map((entry) => boundRecallText(formatRecallOutput([entry]), RESULT_BYTE_BUDGET))
          .join("\n\n");
        const output = boundRecallText(
          (scope === "all" ? "Scope: all\n\n" : "") + expandedOutput,
          RESPONSE_BYTE_BUDGET,
        );
        return {
          content: [{ type: "text", text: output }],
          details: undefined,
        };
      }

      const { rendered: msgs, rawMessages } = loadAllMessages(sessionFile, false, lineageEntryIds);

      if (params.query?.trim()) {
        const { hits, totalBeforeCap, truncated } = searchEntriesDetailed(msgs, rawMessages, params.query);
        const page = Math.max(1, params.page ?? 1);
        // Single source of truth for page count: hits.length, the same array
        // that's actually paginated below (already floor-filtered and capped).
        const totalPages = Math.ceil(hits.length / PAGE_SIZE);
        const scopeSuffix = scope === "all" ? " (scope: all)" : "";
        // The hard cap can discard genuine matches; hits.length alone would
        // then understate the real total. Say so explicitly instead of
        // reporting the capped count as if it were everything. Neutral
        // wording ("showing", not "showing top"): regex-path hits are
        // boolean/chronological matches with no relevance score, so "top"
        // would falsely imply a ranking that only the BM25 path has.
        const truncationNote = truncated
          ? ` — showing ${hits.length} of ${totalBeforeCap} matches, refine your query for more precise results`
          : "";

        // The hard cap creates a fixed reachable page range (1..totalPages).
        // A page beyond it isn't "no matches" — matches exist, the page just
        // isn't reachable. Say so explicitly instead of falling through to
        // formatRecallOutput's zero-hit message, which would be false here.
        if (hits.length > 0 && page > totalPages) {
          // truncationNote already ends in "...refine your query" when the
          // hard cap kicked in — don't repeat that suggestion here, just say
          // which pages exist. Only add "or refine your query" when there's
          // no truncation note to have said it already.
          const guidance = truncated
            ? `Use a page between 1 and ${totalPages}.`
            : `Use a page between 1 and ${totalPages}, or refine your query.`;
          const text =
            `Page ${page} is outside the available range 1-${totalPages} ` +
            `(${hits.length} matches${scopeSuffix}${truncationNote}). ${guidance}`;
          return {
            content: [{ type: "text", text }],
            details: undefined,
          };
        }

        const start = (page - 1) * PAGE_SIZE;
        const pageResults = hits.slice(start, start + PAGE_SIZE);
        const header = totalPages > 1
          ? `Page ${page}/${totalPages} (${hits.length} total matches${scopeSuffix}${truncationNote})`
          : `${hits.length} matches${scopeSuffix}${truncationNote}`;
        const footer = page < totalPages
          ? `\n--- Use page:${page + 1}${scope === "all" ? " with scope:'all'" : ""} for more results ---`
          : "";
        const output = boundRecallText(
          formatRecallOutput(pageResults, params.query, header) + footer,
          RESULT_BYTE_BUDGET,
        );
        return {
          content: [{ type: "text", text: output }],
          details: undefined,
        };
      }

      const output = (scope === "all" ? "Scope: all\n\n" : "") + formatRecallOutput(msgs.slice(-DEFAULT_RECENT), params.query);
      return {
        content: [{ type: "text", text: output }],
        details: undefined,
      };
    },
  });
};

