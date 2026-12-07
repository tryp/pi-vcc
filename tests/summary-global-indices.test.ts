import { describe, expect, it } from "bun:test";
import { buildGlobalIndexById, isCountedMessageEntry, sourceIndicesFor } from "../src/core/global-indices";
import { compile } from "../src/core/summarize";
import { userMsg } from "./fixtures";

describe("session-global #N refs", () => {
  it("counts only message entries and keeps their session order", () => {
    // vcc_recall numbers every `type: "message"` entry in the session file, so
    // the summary must use the same slots. Compactions, branch summaries,
    // custom entries and labels take none.
    const entries = [
      { id: "a", type: "message", message: { role: "user" } },
      { id: "cmp", type: "compaction", summary: "x" },
      { id: "b", type: "message", message: { role: "assistant" } },
      { id: "cust", type: "custom", customType: "x" },
      { id: "bs", type: "branch_summary", summary: "y" },
      { id: "c", type: "message", message: { role: "user" } },
      { id: "empty", type: "message" },
    ];
    expect([...buildGlobalIndexById(entries).entries()]).toEqual([["a", 0], ["b", 1], ["c", 2]]);
    expect(isCountedMessageEntry({ id: "empty", type: "message" })).toBe(false);
  });

  it("gives an unmapped position no ref rather than a window-relative one", () => {
    const byId = buildGlobalIndexById([
      { id: "a", type: "message", message: { role: "user" } },
      { id: "b", type: "message", message: { role: "user" } },
    ]);
    expect(sourceIndicesFor(["b", undefined, "a"], byId)).toEqual([1, undefined, 0]);
  });

  it("a second-cycle summary refs the session position, not zero", () => {
    // The defect: the window was numbered from zero, so from the second
    // compaction on every (#N) retrieved an unrelated operation.
    const r = compile({ messages: [userMsg("second cycle work")], sourceIndices: [7] });
    expect(r).toContain("(#7)");
    expect(r).not.toContain("(#0)");
  });

  it("omitting sourceIndices keeps the legacy positional numbering", () => {
    // Callers with no index space (tests, standalone report builds) must keep
    // working; only the hook supplies the global mapping.
    const r = compile({ messages: [userMsg("first cycle")] });
    expect(r).toContain("(#0)");
  });
});
