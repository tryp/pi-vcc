import { describe, it, expect } from "bun:test";
import { extractPreferences } from "../src/extract/preferences";
import type { NormalizedBlock } from "../src/types";

describe("extractPreferences", () => {
  it("returns empty for no blocks", () => {
    expect(extractPreferences([])).toEqual([]);
  });

  it("captures preference patterns from user", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "I prefer TypeScript over JavaScript" },
    ];
    expect(extractPreferences(blocks).length).toBe(1);
  });

  it("ignores assistant blocks", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "assistant", text: "I always use best practices" },
    ];
    expect(extractPreferences(blocks)).toEqual([]);
  });

  it("captures please use pattern", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "please use bun instead of node" },
    ];
    expect(extractPreferences(blocks).length).toBe(1);
  });

  // A preference must come from something the operator wrote. Callback wakes and
  // pending-callback lists are injected as user turns and carry prose that
  // matches the preference patterns ("never use", "please keep").
  it("ignores preference-shaped prose inside a callback notice", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: '<callback id="cb-7">\nnever use the staging queue for this\n</callback>' },
    ];
    expect(extractPreferences(blocks)).toEqual([]);
  });

  it("still captures a preference written next to a callback notice", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: '<callback id="cb-8">\nJob progress: running 1m\n</callback>\nplease use bun instead of node' },
    ];
    const prefs = extractPreferences(blocks);
    expect(prefs).toHaveLength(1);
    expect(prefs[0]).toContain("please use bun");
  });

  it("strips a bullet and the lowercase fragment before the preference sentence", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "change. Prefer the step that retires a lane over one that adds a diagnostic;" },
      { kind: "user", text: "- Address papercuts as they are observed. Prefer building durable tools." },
    ];
    const prefs = extractPreferences(blocks);
    expect(prefs[0]).toBe("Prefer the step that retires a lane over one that adds a diagnostic;");
    expect(prefs[1]).toBe("Address papercuts as they are observed. Prefer building durable tools.");
  });
});
