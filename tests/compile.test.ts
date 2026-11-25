import { describe, it, expect } from "bun:test";
import { compile, compileRanked } from "../src/core/summarize";
import {
  userMsg,
  assistantText,
  assistantWithToolCall,
  toolResult,
} from "./fixtures";

describe("compile", () => {
  it("returns empty string for no messages", () => {
    expect(compile({ messages: [] })).toBe("");
  });

  it("produces hybrid output with header + brief transcript", () => {
    const r = compile({
      messages: [
        userMsg("Fix login bug"),
        assistantWithToolCall("Read", { path: "auth.ts" }),
        assistantText("Found the issue.\n1. Fix validation"),
      ],
    });
    expect(r).toContain("[Session Goal]");
    expect(r).toContain("Fix login bug");
    expect(r).toContain("---");
    expect(r).toContain("[user]\nFix login bug");
    expect(r).toContain('* Read "auth.ts"');
    expect(r).toContain("Found the issue.");
  });

  it("merges previous summary goals", () => {
    const r = compile({
      messages: [userMsg("New task")],
      previousSummary: "[Session Goal]\n- Original goal\n\n---\n\n[user]\nOriginal goal",
    });
    expect(r).toContain("- Original goal");
    expect(r).toContain("- New task");
  });

  it("appends brief transcript on merge", () => {
    const previousSummary = [
      "[Session Goal]\n- Original goal",
      "---",
      "[user]\nOriginal goal\n\n[assistant]\n* Read \"old.ts\"",
    ].join("\n\n");
    const r = compile({
      previousSummary,
      messages: [
        userMsg("Next step"),
        assistantWithToolCall("Read", { path: "new.ts" }),
      ],
    });
    expect(r).toContain('* Read "old.ts"');
    expect(r).toContain('* Read "new.ts"');
    expect(r).toContain("Next step");
  });

  it("outstanding context is volatile (fresh only)", () => {
    const previousSummary = "[Outstanding Context]\n- old blocker\n\n---\n\n[user]\nhi";
    const r = compile({
      previousSummary,
      messages: [userMsg("continue")],
    });
    expect(r).not.toContain("old blocker");
  });

  it("caps long brief transcript with proportional rolling window", () => {
    // Build a very long previous transcript (3000 lines, exceeds BRIEF_MAX_LINES=2000)
    const longTranscript = Array.from({ length: 3000 }, (_, i) =>
      `[user]\nmessage ${i}`
    ).join("\n\n");
    const previousSummary = `[Session Goal]\n- goal\n\n---\n\n${longTranscript}`;
    const r = compile({
      previousSummary,
      messages: [userMsg("latest")],
    });
    expect(r).toContain("earlier lines omitted");
    expect(r).toContain("latest");
  });

  it("wraps final output including recall note", () => {
    const r = compile({
      messages: [userMsg("check final summary wrapping")],
    });
    const maxLineLength = Math.max(...r.split("\n").map((line) => line.length));
    expect(r).toContain("vcc_recall");
    expect(maxLineLength).toBeLessThanOrEqual(120);
  });
});

describe("ranked additional summary sections", () => {
  it("preserves sections across compaction and spends their bytes from the ranked budget", () => {
    const messages = Array.from({ length: 80 }, (_, i) =>
      i % 2 === 0 ? userMsg(`request ${i} with substantial unique detail`) : assistantText(`Response ${i}: ${"distinctive output ".repeat(18)}`),
    );
    const ranking = { maxBriefChars: 1_600, maxBriefCharsCeiling: 1_600, briefCharsPerBlock: 0 };
    const baseline = compileRanked({ messages, ranking });
    const whereToLook = `Boundary id first-kept-42; ${"pointer-id ".repeat(90)}`;
    const sections = {
      "Resume Point": "Last assistant response: unique_resume_payload",
      "Where To Look": whereToLook,
    };
    const augmented = compileRanked({ messages, ranking, additionalHeaderSections: sections });
    expect(augmented).toContain("[Resume Point]");
    expect(augmented).toContain("[Where To Look]");
    expect(augmented.length).toBeLessThanOrEqual(baseline.length);
    const merged = compileRanked({ messages: [userMsg("next")], previousSummary: augmented });
    expect(merged).toContain("unique_resume_payload");
    expect(merged).toContain("Boundary id first-kept-42");
  });
});

describe("compile fileOps wiring", () => {
  it("renders hook-provided file ops in the summary", () => {
    // Guards the seam: CompileInput.fileOps -> buildSections -> extractFiles.
    // Without it the hook's authoritative read/modified sets are silently dropped.
    const out = compile({
      messages: [userMsg("check the config")],
      fileOps: { readFiles: ["src/only-from-hook.ts"], modifiedFiles: ["src/changed-by-hook.ts"] },
    });
    expect(out).toContain("only-from-hook.ts");
    expect(out).toContain("changed-by-hook.ts");
  });
});
