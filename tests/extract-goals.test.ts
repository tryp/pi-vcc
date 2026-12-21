import { describe, it, expect } from "bun:test";
import { extractGoals } from "../src/extract/goals";
import type { NormalizedBlock } from "../src/types";

describe("extractGoals", () => {
  it("filters continuation boilerplate when substantive goal content exists", () => {
    const goals = extractGoals([{ kind: "user", text: "Please continue\nImplement the primary feature\nContinue this repository's work" }]);
    expect(goals).toContain("Implement the primary feature");
    expect(goals).not.toContain("Please continue");
    expect(goals).not.toContain("Continue this repository's work");
  });

  it("returns empty for no blocks", () => {
    expect(extractGoals([])).toEqual([]);
  });

  it("returns empty when no user blocks", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "assistant", text: "hello" },
    ];
    expect(extractGoals(blocks)).toEqual([]);
  });

  it("extracts first user message lines as goals", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug\nCheck auth flow" },
    ];
    const goals = extractGoals(blocks);
    expect(goals).toEqual(["Fix login bug", "Check auth flow"]);
  });

  it("takes up to 6 lines from first user block", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "fix the login bug\ncheck auth flow\nupdate the tests\nrefactor utils\nclean up" },
    ];
    expect(extractGoals(blocks)).toHaveLength(5);
  });

  it("ignores subsequent user blocks", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "first goal" },
      { kind: "assistant", text: "ok" },
      { kind: "user", text: "second request" },
    ];
    expect(extractGoals(blocks)).toEqual(["first goal"]);
  });

  it("detects scope change with explicit pivot keywords", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      { kind: "assistant", text: "ok" },
      { kind: "user", text: "Actually, instead let's refactor the auth module" },
    ];
    const goals = extractGoals(blocks);
    expect(goals).toContain("Fix login bug");
    expect(goals).toContain("[Scope change]");
    expect(goals.some((g) => g.includes("refactor"))).toBe(true);
  });

  it("detects scope change from new task statements", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      { kind: "assistant", text: "done" },
      { kind: "user", text: "Now implement the user registration flow" },
    ];
    const goals = extractGoals(blocks);
    expect(goals).toContain("[Scope change]");
  });

  it("keeps latest scope change only", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      { kind: "assistant", text: "done" },
      { kind: "user", text: "Actually, fix the signup page instead" },
      { kind: "assistant", text: "ok" },
      { kind: "user", text: "Change of plan, implement password reset" },
    ];
    const goals = extractGoals(blocks);
    const scopeIdx = goals.indexOf("[Scope change]");
    expect(goals[scopeIdx + 1]).toContain("password reset");
  });

  it("skips noise short user messages as goals", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "ok" },
      { kind: "assistant", text: "hello" },
      { kind: "user", text: "Fix the authentication module" },
    ];
    const goals = extractGoals(blocks);
    expect(goals[0]).toContain("Fix the authentication");
    expect(goals.some((g) => g === "ok")).toBe(false);
  });

  // A callback wake or the pending-callback list arrives as a user turn. Its
  // body is agent bookkeeping; letting it through filled 59.8% of measured
  // [Session Goal] sections with "Job progress: running 24m" lines, and the
  // section keeps only its last 8 lines, so the real goal was evicted.
  it("ignores a callback notice that arrives as a user turn", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      { kind: "assistant", text: "done" },
      {
        kind: "user",
        text: '<callback id="cb-3" source="agent" elapsed="13m">\nJob progress: running 13m; 0 lines\ncheck land of lane11\n</callback>',
      },
    ];
    expect(extractGoals(blocks)).toEqual(["Fix login bug"]);
  });

  it("ignores the pending-callback list", () => {
    const blocks: NormalizedBlock[] = [
      {
        kind: "user",
        text: '<other_callbacks_pending count="1">\ncallback cb-34 fires in 4m\n</other_callbacks_pending>',
      },
      { kind: "user", text: "Fix login bug" },
    ];
    expect(extractGoals(blocks)).toEqual(["Fix login bug"]);
  });

  it("does not treat job-progress lines as goals", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      { kind: "user", text: "Job progress: running 30m; 1 lines (0 err, 0 warn); no output growth for 12m" },
    ];
    expect(extractGoals(blocks)).toEqual(["Fix login bug"]);
  });

  it("keeps a real instruction that shares a turn with a callback notice", () => {
    const blocks: NormalizedBlock[] = [
      { kind: "user", text: "Fix login bug" },
      {
        kind: "user",
        text: '<callback id="cb-9">\nJob progress: running 2m\n</callback>\nActually, instead fix the signup page',
      },
    ];
    const goals = extractGoals(blocks);
    expect(goals).toContain("[Scope change]");
    expect(goals.some((g) => g.includes("signup page"))).toBe(true);
  });

  it("rejoins a hard-wrapped prompt paragraph instead of filling the goal cap with fragments", () => {
    const prompt = [
      "**Standing brief.** Read `.pi/prompts/sippi.md` and apply its standing operating",
      "brief verbatim. That file is the authority for how to judge, dispatch, and",
      "report, and it is not copied here — one copy, no drift. Repository rules it",
      "cannot override are in `AGENTS.md`, `.pi/AGENTS.md`, and",
      "`doc/reference/agent-workflow.md`.",
      "",
      "Rank executable candidates by what a number against a named reference can",
      "change. Prefer the step that retires a lane over one that adds a diagnostic;",
    ].join("\n");
    const goals = extractGoals([{ kind: "user", text: prompt }]);
    expect(goals).toHaveLength(2);
    expect(goals[0]).toStartWith("**Standing brief.** Read");
    expect(goals[0]?.length).toBeLessThanOrEqual(200);
    expect(goals[1]).toContain("Prefer the step that retires a lane");
  });

  it("keeps a long single-line request as a clipped goal instead of dropping it", () => {
    const prompt = "Please research existing tools that we should leverage for coverage- or AST-based selection of what tests are valuable to run on a change and preserve the exact reasoning behind any recommendation while keeping each item concise enough for the session summary budget";
    const goals = extractGoals([
      { kind: "user", text: `${prompt}\n\n---\n\nStanding brief for this request.\n\n**Don't get bogged down in minutiae.** You are here to provide expert` },
    ]);
    expect(goals[0]).toStartWith("Please research existing tools");
    expect(goals[0]?.length).toBeLessThanOrEqual(200);
    expect(goals.some((g) => g.includes("Standing brief"))).toBe(true);
  });
});
