import type { NormalizedBlock } from "../types";

const NOISE_TOOLS = new Set([
  "TodoWrite", "TodoRead", "ToolSearch", "WebSearch",
  "AskUser", "ExitSpecMode", "GenerateDroid",
]);

const NOISE_STRINGS = [
  "Continue from where you left off.",
  "No response requested.",
  "IMPORTANT: TodoWrite was not called yet.",
];

const XML_WRAPPER_RE = /<(system-reminder|ide_opened_file|command-message|context-window-usage)[^>]*>[\s\S]*?<\/\1>/g;

/**
 * Notices pi injects as user turns: callback wakes and the pending-callback
 * list. Their bodies are the agent's own scheduling bookkeeping, so they must
 * not become goals or preferences -- a `[Session Goal]` section that absorbs
 * them evicts the real goal, because the section keeps only its last 8 lines.
 *
 * Deliberately separate from XML_WRAPPER_RE: the brief transcript should still
 * show that a callback fired, only the semantic sections must ignore it.
 */
const INJECTED_NOTICE_TAGS = ["callback", "other_callbacks_pending"] as const;
const INJECTED_NOTICE_RE = new RegExp(`<(${INJECTED_NOTICE_TAGS.join("|")})\\b[^>]*>[\\s\\S]*?<\\/\\1>`, "g");

/** Progress chatter that arrives outside a wrapper on some hosts. */
const JOB_PROGRESS_RE = /^\s*(?:[-*+]\s*)?(?:Job progress:|no output growth)/i;

/**
 * Remove injected-notice bodies and progress chatter from a user block before
 * goal/preference extraction. Returns "" when nothing authored by the user is
 * left, which callers treat as "skip this block".
 */
export const stripInjectedNotices = (text: string): string =>
  text
    .replace(INJECTED_NOTICE_RE, "")
    .split("\n")
    .filter((line) => !JOB_PROGRESS_RE.test(line))
    .join("\n")
    .trim();

const isNoiseUserBlock = (text: string): boolean => {
  const trimmed = text.trim();
  if (NOISE_STRINGS.some((s) => trimmed.includes(s))) return true;
  const stripped = trimmed.replace(XML_WRAPPER_RE, "").trim();
  return stripped.length === 0;
};

const cleanUserText = (text: string): string =>
  text.replace(XML_WRAPPER_RE, "").trim();

export const filterNoise = (blocks: NormalizedBlock[]): NormalizedBlock[] => {
  const out: NormalizedBlock[] = [];
  for (const b of blocks) {
    if (b.kind === "tool_call" && NOISE_TOOLS.has(b.name)) continue;
    if (b.kind === "tool_result" && NOISE_TOOLS.has(b.name)) continue;
    if (b.kind === "user") {
      if (isNoiseUserBlock(b.text)) continue;
      const cleaned = cleanUserText(b.text);
      if (!cleaned) continue;
      // Only the text changes: rebuild the block field by field and the #N ref
      // (sourceIndex) is dropped, so no [user] line in the transcript carried
      // one. The `custom` branch below always spread the block; this one did not.
      out.push({ ...b, text: cleaned });
      continue;
    }
    if (b.kind === "custom") {
      // Same noise stripping as a user turn, but the block keeps its kind:
      // rewriting it to `user` here is how provenance got lost in the first
      // place (see normalize.ts).
      if (isNoiseUserBlock(b.text)) continue;
      const cleaned = cleanUserText(b.text);
      if (!cleaned) continue;
      out.push({ ...b, text: cleaned });
      continue;
    }
    out.push(b);
  }
  return out;
};
