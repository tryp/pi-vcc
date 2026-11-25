/**
 * Deterministic summary-vs-recall instrument. The audit harness that justified
 * the shipped budget constants lives in a gitignored research/ tree and is
 * absent from this checkout; this committed instrument makes the measurement
 * reproducible without relying on that private artifact.
 *
 * Default mode never calls a model. `--model` is reserved for optional
 * model-based evaluation and costs API calls; it is deliberately not run here.
 * Usage: bun run scripts/summary-recall.ts [sessionCount]
 */
import { compileRanked } from "../src/core/summarize";
import { renderMessage } from "../src/core/render-entries";
import { searchEntriesDetailed } from "../src/core/search-entries";
import { prepareSessionSamples } from "../tests/support/real-sessions";
import { loadSessionMessages } from "../tests/support/load-session";

const sessionCount = Number(process.argv[2] ?? 25);
const modelMode = process.argv.includes("--model");
if (!Number.isInteger(sessionCount) || sessionCount < 1) throw new Error("sessionCount must be a positive integer");

const textOf = (message: any): string => {
  const content = message.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part: any) => {
    if (part.type === "text") return part.text ?? "";
    if (part.type === "toolCall") return `${part.name} ${JSON.stringify(part.arguments ?? {})}`;
    return "";
  }).join(" ");
};

// Keep distinctive source phrases (paths, identifiers, error fragments), not
// generated facts. Exclude anything repeated in the retained tail.
const factsFrom = (messages: any[], tailText: string): string[] => {
  const facts = new Set<string>();
  for (const message of messages) {
    const text = textOf(message);
    const matches = text.match(/(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|[A-Za-z_$][A-Za-z0-9_$]{5,}|(?:Error|error|failed|FAIL)[^\n]{8,80}/g) ?? [];
    for (const match of matches) {
      const fact = match.trim().replace(/[.,;:]+$/, "");
      if (fact.length >= 7 && !tailText.toLowerCase().includes(fact.toLowerCase())) facts.add(fact);
    }
  }
  return [...facts].slice(0, 30);
};

const totals = { present: 0, retrievable: 0, neither: 0, facts: 0, sessions: 0 };
const samples = await prepareSessionSamples(sessionCount);
for (const sample of samples) {
  let loaded;
  try { loaded = loadSessionMessages(sample.copy); } catch { continue; }
  const messages = loaded.messages;
  if (messages.length < 20) continue;
  // Use a deterministic 80/20 cut. Resume carry-over is simulated only when
  // the branch's last assistant message falls inside the summarized prefix.
  const cut = Math.max(1, Math.floor(messages.length * 0.8));
  const lastAssistantIndex = messages.findLastIndex((message) => message.role === "assistant");
  const summarized = messages.slice(0, cut);
  const keptTail = messages.slice(cut);
  const tailText = keptTail.map(textOf).join("\n");
  const lastAssistant = messages[lastAssistantIndex];
  const assistantText = lastAssistant
    ? (typeof lastAssistant.content === "string" ? lastAssistant.content : Array.isArray(lastAssistant.content)
      ? lastAssistant.content.filter((part: any) => part.type === "text").map((part: any) => part.text ?? "").join("\n")
      : "").slice(0, 4_800)
    : "";
  const toolCalls = lastAssistant && Array.isArray(lastAssistant.content)
    ? lastAssistant.content.filter((part: any) => part.type === "toolCall").map((part: any) => {
        const args = part.arguments ?? {};
        const target = args.file_path ?? args.path ?? args.command ?? args.cmd ?? JSON.stringify(args);
        return `- ${part.name}: ${String(target).replace(/\s+/g, " ").slice(0, 300)}`;
      })
    : [];
  const lastToolResult = messages.slice(lastAssistantIndex + 1, cut).reverse().find((message) => message.role === "toolResult");
  const toolResultText = lastToolResult ? textOf(lastToolResult).slice(0, 1_200) : "";
  const additionalHeaderSections: Record<string, string> = {
    "Where To Look": `summarized messages 0..${cut - 1} (${cut} messages); first kept message index ${cut}. vcc_recall searches pre-compaction history: keywords, mode:"touched", #N:path. context_search/context_get hold oversized tool output; child transcripts: pi-subagents asyncDir.`,
  };
  if (lastAssistantIndex >= 0 && lastAssistantIndex < cut) {
    additionalHeaderSections["Resume Point"] = [
      assistantText ? `Last assistant response (capped at ~1,200 tokens):\n${assistantText}` : "Last assistant response: (no text)",
      ...(toolCalls.length ? ["Tool calls:", ...toolCalls] : []),
      ...(toolResultText ? [`Final tool result (~300-token cap):\n${toolResultText}`] : []),
    ].join("\n");
  }
  const charsPerToken = 4;
  const summary = compileRanked({
    messages: summarized,
    additionalHeaderSections,
    ranking: {
      maxBriefChars: 1_100 * charsPerToken,
      maxBriefCharsCeiling: 2_000 * charsPerToken,
      briefCharsPerBlock: 15 * charsPerToken,
    },
  });
  const rendered = messages.map((message, index) => renderMessage(message, index, true));
  totals.sessions++;
  for (const fact of factsFrom(summarized, tailText)) {
    totals.facts++;
    if (summary.toLowerCase().includes(fact.toLowerCase())) {
      totals.present++;
      continue;
    }
    const hits = searchEntriesDetailed(rendered, messages, fact).hits;
    if (hits.some((hit) => hit.index < cut)) totals.retrievable++;
    else totals.neither++;
  }
}
console.log(modelMode ? "--model requested: model mode is not implemented; no API calls were made." : "Deterministic mode: no model/API calls.");
console.log(`sessions=${totals.sessions} facts=${totals.facts}`);
console.log(`(a) present in summary: ${totals.present}`);
console.log(`(b) absent but retrievable via vcc_recall search: ${totals.retrievable}`);
console.log(`(c) neither present nor retrievable (number to move): ${totals.neither}`);
