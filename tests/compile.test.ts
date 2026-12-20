import { describe, it, expect } from "bun:test";
import { compile, compileRanked } from "../src/core/summarize";
import {
  userMsg,
  assistantText,
  assistantWithToolCall,
} from "./fixtures";

describe("compile", () => {
  it("returns empty string for no messages", () => {
    expect(compile({ messages: [] })).toBe("");
  });

  it("bounds the total merged ranked brief while retaining fresh content", () => {
    const ranking = { maxBriefChars: 700, maxBriefCharsCeiling: 700, briefCharsPerBlock: 0 };
    let summary = compileRanked({ messages: [userMsg("old entry " + "x".repeat(150))], ranking });
    for (let cycle = 0; cycle < 8; cycle++) {
      summary = compileRanked({ messages: [userMsg(`fresh-cycle-${cycle} ` + "y".repeat(130))], previousSummary: summary, ranking });
      const brief = summary.slice(summary.indexOf("---") + 3).split("\n\n---\n\n")[0];
      expect(brief.length).toBeLessThanOrEqual(700);
      expect(brief).toContain(`fresh-cycle-${cycle}`);
    }
  });

  it("retains Omission Manifest and Boundary Continuity and keeps them out of a headerless brief", () => {
    const first = compileRanked({ messages: [], additionalHeaderSections: { "Omission Manifest": "om-cycle-one", "Boundary Continuity": "bc-cycle-one" } });
    expect(first).toContain("[Omission Manifest]");
    expect(first).toContain("[Boundary Continuity]");
    const merged = compileRanked({ messages: [userMsg("fresh")], previousSummary: first, additionalHeaderSections: { "Omission Manifest": "om-cycle-two", "Boundary Continuity": "bc-cycle-two" } });
    expect(merged).toContain("om-cycle-two");
    expect(merged).toContain("bc-cycle-two");
    const headerless = compileRanked({ messages: [], additionalHeaderSections: { "Omission Manifest": "only-section" } });
    expect(headerless).toContain("[Omission Manifest]");
    expect(headerless).not.toContain("unknown / messages=0");

    const withBrief = compileRanked({
      messages: [assistantText("headerless fresh brief sentinel")],
      additionalHeaderSections: { "Omission Manifest": "manifest body" },
    });
    const manifest = withBrief.slice(withBrief.indexOf("[Omission Manifest]"), withBrief.indexOf("\n\n---"));
    expect(manifest).not.toContain("headerless fresh brief sentinel");
    expect(withBrief).toContain("\n\n---\n\n[assistant]");
    expect(withBrief).toContain("headerless fresh brief sentinel");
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

  it("outstanding context survives a cycle with no fresh item", ()  => {
    // The corpus case: across 60 multi-cycle sessions the section vanished
    // between consecutive cycles 79 times, because it was fresh-only while its
    // extractor only reads the last 30 blocks. An unresolved item now survives.
    const previousSummary = "[Outstanding Context]\n- old blocker\n\n---\n\n[user]\nhi";
    const r = compile({
      previousSummary,
      messages: [userMsg("continue")],
    });
    expect(r).toContain("[Outstanding Context]");
    expect(r).toContain("- old blocker");
  });

  it("an outstanding item leaves when a later cycle records it resolved", () => {
    const previousSummary = "[Outstanding Context]\n- land lane-13 blocking on review\n\n---\n\n[user]\nhi";
    const r = compile({
      previousSummary,
      messages: [userMsg("land lane-13 blocking on review — resolved, merged as 3106af0")],
    });
    // The resolution is still quoted in the goal and the brief; what must not
    // survive is the entry in [Outstanding Context].
    const section = r.split("[Outstanding Context]\n")[1]?.split("\n\n---")[0] ?? "";
    expect(section).not.toContain("land lane-13 blocking on review");
    expect(r).not.toContain("[resolved]");
  });

  it("ages out stale unresolved items after bounded merges", () => {
    let summary = "[Outstanding Context]\n- deploy gate is red\n\n---\n\n[user]\nstart";
    for (let cycle = 0; cycle < 6; cycle += 1) {
      summary = compile({ previousSummary: summary, messages: [userMsg("nothing to report")] });
      if (cycle === 0) expect(summary).toContain("<!--vcc-age:1-->");
    }
    expect(summary).not.toContain("deploy gate is red");
  });

  it("outstanding context keeps at most eight items, newest last", () => {
    const items = Array.from({ length: 12 }, (_, index) => `- item ${index}`).join("\n");
    const previousSummary = `[Outstanding Context]\n${items}\n\n---\n\n[user]\nhi`;
    const r = compile({ previousSummary, messages: [userMsg("continue")] });
    const section = r.split("[Outstanding Context]\n")[1]?.split("\n\n---")[0] ?? "";
    const lines = section.split("\n").filter((line) => line.startsWith("- "));
    expect(lines.length).toBeLessThanOrEqual(8);
    expect(lines.at(-1)?.replace(/ <!--vcc-age:\d+-->/, "")).toBe("- item 11");
  });

  it("a fresh blocker survives a section already at the cap", () => {
    // The merge builds carried-then-fresh and caps with slice(-8), so with the
    // order reversed a full section dropped the blocker just discovered --
    // exactly the case the section exists for. The corpus reaches the cap in
    // 2 of 3,626 summaries, which is why this needs a test and not a sample.
    const carried = Array.from({ length: 8 }, (_, i) => `- old blocker ${i}`).join("\n");
    const r = compile({
      previousSummary: `[Outstanding Context]\n${carried}\n\n---\n\n[user]\nold`,
      messages: [userMsg("We need to fix the build, which is broken and cannot produce artefacts")],
    });
    const section = r.split("[Outstanding Context]\n")[1]?.split("\n\n---")[0] ?? "";
    const lines = section.split("\n").filter((line) => line.startsWith("- "));
    expect(lines.length).toBe(8);
    expect(section).toContain("We need to fix the build");
    expect(section).not.toContain("old blocker 0");
  });

  it("retires a tagged item by its tag, and only that tag", () => {
    // The corpus pair is tag-to-tag: an item filed under [job:X] is restated as
    // [job:X · completed]. A loose identifier intersection would also match a
    // neighbouring job in the same session, so the tag must not be prefix- or
    // substring-matched.
    const tag = "[job:tmux-3882118-117] Command: pnpm test";
    const same = compile({
      previousSummary: `[Outstanding Context]\n- ${tag}\n\n---\n\n[user]\nold`,
      messages: [userMsg("[job:tmux-3882118-117 · completed] Command: pnpm test")],
    });
    const sameSection = same.split("[Outstanding Context]\n")[1]?.split("\n\n---")[0] ?? "";
    expect(sameSection).not.toContain("tmux-3882118-117");

    const other = compile({
      previousSummary: `[Outstanding Context]\n- ${tag}\n\n---\n\n[user]\nold`,
      messages: [userMsg("[job:tmux-3882118-121 · completed] Command: pnpm test")],
    });
    const otherSection = other.split("[Outstanding Context]\n")[1]?.split("\n\n---")[0] ?? "";
    expect(otherSection).toContain("tmux-3882118-117");
  });

  it("carries the live task list as state, not as a lucky regex line", () => {
    // Before this, `details` was dropped by normalize and only the brief's
    // result regex could surface anything -- and only if the text matched
    // /✓|✅|❌|.../, so a status-icon task tree became one line and a plain one
    // vanished. Measured over 3,000 session files: 1,720 of 1,837 cuts had open
    // tasks (median 6) and none survived as state.
    const details = {
      action: "list",
      nextId: 4,
      tasks: [
        { id: 1, title: "fix the launch notice", status: "done", links: [], createdAt: 1 },
        { id: 2, title: "carry open tasks through compaction", status: "in-progress", links: [], createdAt: 2 },
        { id: 3, title: "child work", status: "todo", links: [{ type: "child-of", targetId: 2 }], createdAt: 3 },
      ],
    };
    const r = compile({
      messages: [
        { role: "assistant", content: [{ type: "toolCall", name: "task", arguments: { action: "list" } }], timestamp: 2 },
        { role: "toolResult", toolName: "task", content: "tree", details, timestamp: 3 },
      ] as any,
    });
    const section = r.split("[Open Tasks]\n")[1]?.split("\n\n")[0] ?? "";
    expect(section).toContain("#2 [in-progress] carry open tasks through compaction");
    expect(section).toContain("  #3 [todo] child work");
    expect(section).not.toContain("#1 ");
    // Done items are counted, not printed: silently omitting them reads as work
    // that vanished rather than work that finished.
    expect(section).toContain("(2 open, 1 done)");
    expect(section).toContain("as of this cycle's task result");
  });

  it("the newest task snapshot wins wholesale and is never merged", () => {
    const first = { action: "list", nextId: 3, tasks: [
      { id: 2, title: "alpha", status: "in-progress", links: [], createdAt: 2 },
    ]};
    const second = { action: "update", nextId: 4, tasks: [
      { id: 2, title: "alpha", status: "done", links: [], createdAt: 2 },
      { id: 9, title: "gamma", status: "blocked", links: [], createdAt: 9 },
    ]};
    const r = compile({ messages: [
      { role: "assistant", content: [{ type: "toolCall", name: "task", arguments: {} }], timestamp: 1 },
      { role: "toolResult", toolName: "task", content: "x", details: first, timestamp: 2 },
      { role: "assistant", content: [{ type: "toolCall", name: "task", arguments: {} }], timestamp: 3 },
      { role: "toolResult", toolName: "task", content: "x", details: second, timestamp: 4 },
    ] as any });
    const section = r.split("[Open Tasks]\n")[1]?.split("\n\n")[0] ?? "";
    expect(section).toContain("#9 [blocked] gamma");
    expect(section).not.toContain("#2 ");
    expect(section).toContain("(1 open, 1 done)");
  });

  it("a carried snapshot is labelled as carried, never as this cycle's", () => {
    // The failure this prevents is its own: a list this cycle never observed,
    // presented with a header that says it did. tau replays the same branch so
    // the ids are live, but a status may have moved since the cut.
    const previousSummary =
      "[Session Goal]\n- work\n\n[Open Tasks]\n- as of this cycle's task result (2 open, 0 done)\n- #2 [in-progress] alpha\n\n---\n\n[user]\nold";
    const r = compile({ messages: [userMsg("continue")], previousSummary });
    const section = r.split("[Open Tasks]\n")[1]?.split("\n\n")[0] ?? "";
    expect(section).toContain("carried from the previous summary");
    expect(section).toContain("re-list before acting");
    expect(section).toContain("#2 [in-progress] alpha");
    expect(section).not.toContain("as of this cycle's task result");
  });

  it("a transcript line that begins with a header name is not a section", () => {
    // `sectionOf` searched the whole summary for "[Header]", so a brief line
    // starting with a header name was read as that section and copied into the
    // header area on every merge -- where it then persisted forever. Sections
    // are now bare `[Title Case]` lines in the area before the first separator.
    const previousSummary = [
      "[Session Goal]", "- goal", "---", "",
      "[user]", "[Open Tasks] is not a real section here",
      "[assistant]", "ok",
    ].join("\n\n");
    const r = compile({ previousSummary, messages: [userMsg("continue")] });
    const head = r.split("\n\n---\n\n")[0] ?? "";
    expect(head).not.toContain("is not a real section here");
    expect(head).toContain("[Session Goal]");
  });

  it("keeps the hashed form when the same commit is also recorded hashless", () => {
    // Line-level dedup cannot see that "- fix the thing" and
    // "- abc1234: fix the thing" are one commit, so both survived and the
    // `slice(-CAP)` drop then removed the hashed form whenever the hashless one
    // was older.
    const previousSummary = "[Commits]\n- fix the thing\n\n---\n\n[user]\nold";
    const r = compile({
      previousSummary,
      messages: [
        { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: { command: 'git commit -m "fix the thing"' } }], timestamp: 1 },
        { role: "toolResult", toolName: "bash", content: "[main abc1234] fix the thing", timestamp: 2 },
      ] as any,
    });
    const section = r.split("[Commits]\n")[1]?.split("\n\n")[0] ?? "";
    const lines = section.split("\n").filter((l) => l.startsWith("- "));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toBe("- abc1234: fix the thing");
  });

  it("keeps the #N ref on a [user] block through the noise filter", () => {
    // filterNoise rebuilt a cleaned user block field by field and dropped
    // sourceIndex, so no [user] line in the transcript ever carried a ref while
    // the custom branch beside it already spread the block.
    const r = compile({ messages: [userMsg("please do the thing"), { role: "assistant", content: "ok", timestamp: 2 }] as any });
    expect(r).toMatch(/\[user\][\s\S]*\(#\d+\)/);
  });

  it("keeps the primary goal and recent scope change when Session Goal overflows", () => {
    const previousSummary = `[Session Goal]\n- primary goal\n${Array.from({ length: 7 }, (_, i) => `- old scope ${i}`).join("\n")}\n\n---\n\n[user]\nprevious`;
    const merged = compile({ previousSummary, messages: [userMsg("Actually, implement the new scope now") ] });
    const goal = merged.slice(merged.indexOf("[Session Goal]"), merged.indexOf("\n\n"));
    expect(goal).toContain("primary goal");
    expect(goal).toContain("new scope");
  });

  it("keeps the tail of a wrapped Session Goal item through a merge", () => {
    // The stored summary is wrapped at 120 chars, and the per-section merges
    // read only "- " lines, so every continuation line was dropped: a long goal
    // lost its tail at each merge. Measured: a 150-char goal came back cut at
    // "keep the retry".
    const goal =
      "Please migrate the billing service from the legacy cron scheduler to the new queue workers and keep the retry semantics identical for failed invoices";
    const first = compile({ messages: [userMsg(goal)] });
    expect(first).toMatch(/\[Session Goal\]\n.*\n  \S/); // really wrapped
    const r = compile({ previousSummary: first, messages: [userMsg("also update the README for the queue workers")] });
    const section = r.split("[Session Goal]\n")[1]?.split("\n\n")[0] ?? "";
    expect(section.replace(/\n\s+/g, " ")).toContain(goal);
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

  it("strips the trailing recall note without flattening prior continuation lines", () => {
    const previousSummary = `[Session Goal]\n- task\n\n---\n\n[assistant]\ncode:\n  const x = 1;\n  return x;\n\n---\n\nUse ` + "`vcc_recall`" + ` to search for prior work, decisions, and context from before this summary. Do not redo work already\ncompleted.`;
    const merged = compile({ previousSummary, messages: [assistantText("next work")] });
    expect(merged).toContain("code:\n  const x = 1;\n  return x;");
  });

  it("keeps exactly one recall note through repeated merges", () => {
    let summary = compile({ messages: [userMsg("first") ] });
    for (let i = 0; i < 4; i++) summary = compile({ messages: [userMsg(`cycle ${i}`)], previousSummary: summary });
    expect(summary.match(/Use `vcc_recall` to search/g)?.length).toBe(1);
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
  it("drops a stale carried file status but keeps the path pointer", () => {
    const previousSummary = "[Files And Changes]\n- Modified: doc/todo.md — Edited (3 edits). Status: needs fix\n\n---\n\n[user]\nold";
    const r = compile({ messages: [userMsg("continue")], previousSummary });
    const section = r.slice(r.indexOf("[Files And Changes]"), r.indexOf("\n\n---"));
    expect(section).toContain("doc/todo.md");
    expect(section).not.toContain("Status: needs fix");
  });
});

describe("compile fileOps wiring", () => {
  it("caps merged file entries, deduplicates normalized paths, and filters artifacts", () => {
    const oldFiles = Array.from({ length: 15 }, (_, i) => `- Read: src/old-${i}.ts — Read`).join("\n");
    const previousSummary = `[Files And Changes]\n${oldFiles}\n\n---\n\n[user]\nold`;
    const fileOps = {
      readFiles: ["/repo/src/old-0.ts", "tmp/agent-worktrees/wt/src/x.ts", "src/.agent-brief.md", ".pi-subagents/artifacts/result.json", "src/fresh.ts"],
    };
    const out = compile({ messages: [userMsg("check files")], previousSummary, fileOps });
    const section = out.slice(out.indexOf("[Files And Changes]"), out.indexOf("\n\n---"));
    expect(section.match(/^- (?:Modified|Created|Read):/gm)?.length).toBeLessThanOrEqual(15);
    expect(section).toContain("src/fresh.ts");
    expect(section.match(/old-0\.ts/g)?.length).toBe(1);
    expect(section).not.toMatch(/agent-worktrees|agent-brief\.md|pi-subagents\/artifacts/);
  });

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
