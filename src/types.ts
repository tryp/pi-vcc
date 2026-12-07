import type { Message } from "@earendil-works/pi-ai";

/**
 * Why a compaction ran.
 *
 * - `manual`: a user asked for it (`/compact`, `/pi-vcc`).
 * - `threshold`: pi's own pre-send/after-turn threshold compaction.
 * - `overflow`: pi's recovery after a context-overflow rejection.
 * - `extension`: an extension asked for it through `ctx.compact()`, which pi core
 *   reports distinctly from `manual`. Treat it as a caller-requested compaction:
 *   it is a deliberate request, not one of the two automatic recovery paths, so
 *   the source-message floor and the overflow fallback must not apply to it.
 * - `cache-expiry`: pi core's opt-in preflight that compacts before submitting
 *   when the prompt cache has expired and the context is large. It is
 *   host-initiated (not caller-requested) and neither a threshold compaction nor
 *   a recovery, so the source-message floor does not apply and nothing must
 *   schedule a continuation for it.
 */
export type CompactionReason = "manual" | "threshold" | "overflow" | "extension" | "cache-expiry";

export interface FileOps {
  readFiles?: string[];
  modifiedFiles?: string[];
  createdFiles?: string[];
}

export interface PerFileDetail {
  path: string;
  ops: Array<{ tool: string; timestamp: number }>;
  status?: string;
}

export interface FileActivity {
  read: Set<string>;
  modified: Set<string>;
  created: Set<string>;
  details: Map<string, PerFileDetail>;
}

export type NormalizedBlock =
  | { kind: "user"; text: string; sourceIndex?: number }
  | { kind: "assistant"; text: string; sourceIndex?: number }
  | { kind: "tool_call"; name: string; args: Record<string, unknown>; sourceIndex?: number }
  /**
   * `details` is the structured result the tool returned alongside its text.
   * It is carried only so a state-shaped tool can be read as state: tau's
   * `task` tool returns the whole task list in `details.tasks`, and the
   * rendered text is a tree that the brief's result regex reduces to one
   * matching line. Without the field the list is unrecoverable from a summary;
   * measured over 3,000 session files, 1,720 of 1,837 compaction cuts had open
   * tasks (median 6) and none of them survived as state.
   */
  | { kind: "tool_result"; name: string; text: string; isError?: boolean; details?: unknown; sourceIndex?: number }
  | { kind: "bash"; command: string; output: string; exitCode: number | undefined; sourceIndex?: number }
  /**
   * An extension-injected message: a subagent notification, an intercom ask, a
   * background-job completion, an LSP auto-diag, or anything else an extension
   * delivered via sendMessage(). These are NOT human turns — they carry their
   * own provenance so the summary can name the source instead of mislabeling
   * them `[user]`.
   */
  | { kind: "custom"; customType: string; text: string; details?: unknown; sourceIndex?: number };
