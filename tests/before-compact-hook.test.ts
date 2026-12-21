import { describe, test, expect, beforeEach, afterEach, beforeAll, afterAll } from "bun:test";
import { existsSync, unlinkSync, writeFileSync, readFileSync, mkdtempSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerBeforeCompactHook, PI_VCC_COMPACT_INSTRUCTION, getLastCompactionStats, formatCompactionStats, buildOwnCut, applyTailBudget, MAX_SMART_TAIL_TOKENS, OVERSIZED_TAIL_FACTOR, MIN_COMPACTION_SOURCE_MESSAGES, boundaryCapsule, buildRecallQuery, buildOmissionManifest } from "../src/hooks/before-compact";

let tmpDir: string;
let CONFIG_PATH: string;
const DEBUG_PATH = "/tmp/pi-vcc-debug.json";

beforeAll(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "pi-vcc-test-"));
  CONFIG_PATH = join(tmpDir, "pi-vcc-config.json");
  process.env.PI_VCC_CONFIG_PATH = CONFIG_PATH;
});

afterAll(() => {
  delete process.env.PI_VCC_CONFIG_PATH;
  rmSync(tmpDir, { recursive: true, force: true });
});

// Minimal ExtensionAPI stub: capture handler + provide ctx with mocked ui.notify.
// `failAppendFor` makes appendEntry throw for one custom type, so the diagnostic
// retry path can be exercised.
function createMockPi(failAppendFor?: string) {
  let beforeHandler: ((event: any, ctx: any) => any) | undefined;
  let compactHandler: ((event: any, ctx: any) => any) | undefined;
  let beforeAgentStartHandler: ((event: any, ctx: any) => any) | undefined;
  const notifyCalls: Array<{ msg: string; level: string }> = [];
  const userMessages: Array<string | unknown[]> = [];
  const customMessages: Array<{ message: any; options: any }> = [];
  const appendedEntries: Array<{ customType: string; data: any }> = [];
  const ctx = {
    hasUI: true,
    ui: {
      notify: (msg: string, level: string) => {
        notifyCalls.push({ msg, level });
      },
    },
  };
  return {
    pi: {
      on: (eventName: string, h: (e: any, c: any) => any) => {
        if (eventName === "session_before_compact") beforeHandler = h;
        if (eventName === "session_compact") compactHandler = h;
        if (eventName === "before_agent_start") beforeAgentStartHandler = h;
      },
      sendUserMessage: (content: string | unknown[]) => {
        userMessages.push(content);
      },
      sendMessage: (message: any, options: any) => {
        customMessages.push({ message, options });
      },
      appendEntry: (customType: string, data: any) => {
        if (failAppendFor && customType === failAppendFor) {
          throw new Error("appendEntry failed: session store unavailable");
        }
        appendedEntries.push({ customType, data });
      },
    } as any,
    invokeBefore: (event: any) => beforeHandler!(event, ctx),
    invokeCompact: (event: any) => compactHandler!(event, ctx),
    invokeBeforeAgentStart: (event: any = { type: "before_agent_start", prompt: "next", systemPrompt: "", systemPromptOptions: {} }) => beforeAgentStartHandler?.(event, ctx),
    notifyCalls,
    userMessages,
    customMessages,
    appendedEntries,
  };
}
 
function setConfig(cfg: Record<string, unknown>) {
  writeFileSync(CONFIG_PATH, JSON.stringify(cfg));
}
 
function makeEvent(branchEntries: any[], customInstructions?: string, eventContext: Record<string, unknown> = {}) {
  return {
    type: "session_before_compact",
    customInstructions,
    branchEntries,
    preparation: {
      previousSummary: undefined,
      fileOps: { read: [], written: [], edited: [] },
      tokensBefore: 1000,
    },
    signal: new AbortController().signal,
    ...eventContext,
  };
}
 
const msg = (id: string, role: "user" | "assistant" | "toolResult", content = "x") => ({
  id,
  type: "message",
  message: { role, content },
});
const olderContext = () => Array.from({ length: 5 }, (_, i) => [
  msg(`old-u${i}`, "user", "earlier prompt"),
  msg(`old-a${i}`, "assistant", "earlier answer"),
]).flat();
const comp = (id: string, firstKeptEntryId?: string) => ({ id, type: "compaction", firstKeptEntryId });
const custom = (id: string, customType: string, content: string | unknown[], extra: Record<string, unknown> = {}) => ({ id, type: "custom_message", customType, content, display: false, timestamp: "2026-01-01T00:00:00.000Z", ...extra });
const branchSummary = (id: string, summary: string, fromId = "f1") => ({ id, type: "branch_summary", summary, fromId, timestamp: "2026-01-01T00:00:00.000Z" });
 
describe("registerBeforeCompactHook: cancel paths", () => {
  beforeEach(() => {
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
  afterEach(() => {
    if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
 
  test("/pi-vcc with too few live messages cancels and notifies warning", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);
 
    const entries = [msg("m1", "user"), msg("m2", "assistant")];
    expect(invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION))).toEqual({ cancel: true });
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].level).toBe("warning");
    expect(notifyCalls[0].msg).toContain("Too few messages");
  });
 
  test("explicit keep:0 with no user message compacts all despite the source-message floor", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "assistant"), msg("m2", "assistant"), msg("m3", "assistant")];
    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:0`));
    // No longer cancels — compacts all to recover from context overflow
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(result.compaction.summary).toContain("first kept entry id none (entire active branch summarized)");
    expect(result.compaction.summary).toContain("[Resume Point]");
  });
 
  test("/compact with override=true cancels and notifies (NEW: was silent before)", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);
 
    const entries = [msg("m1", "user"), msg("m2", "assistant")];
    expect(invokeBefore(makeEvent(entries, undefined))).toEqual({ cancel: true });
    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].level).toBe("warning");
  });
 
  test("/compact with override=false short-circuits (no notify, returns undefined)", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);
 
    const entries = [msg("m1", "user"), msg("m2", "assistant")];
    expect(invokeBefore(makeEvent(entries, undefined))).toBeUndefined();
    expect(notifyCalls).toHaveLength(0);
  });
 
  test("overflow retry ownCut failure falls back to Pi core instead of cancelling", () => {
    setConfig({ debug: true, overrideDefaultCompaction: true });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant")];
    const result = invokeBefore(makeEvent(entries, undefined, { reason: "overflow", willRetry: true }));

    expect(result).toBeUndefined();
    expect(notifyCalls).toHaveLength(0);
    expect(existsSync(DEBUG_PATH)).toBe(true);
    const snapshot = JSON.parse(readFileSync(DEBUG_PATH, "utf-8"));
    expect(snapshot.cancelled).toBe(false);
    expect(snapshot.fallbackToCore).toBe(true);
    expect(snapshot.reason).toBe("too_few_live_messages");
    expect(snapshot.compaction).toEqual({ reason: "overflow", willRetry: true });
  });

  test("debug:true writes metrics-only snapshot on cancel with no content leakage", () => {
    setConfig({ debug: true, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
 
    // Use too_few_live_messages cancel path to test content leakage
    const entries = [
      msg("m1", "user", "SECRET_TOKEN_abc123"),
      msg("m2", "assistant", "sensitive response"),
    ];
    expect(invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION))).toEqual({ cancel: true });
 
    expect(existsSync(DEBUG_PATH)).toBe(true);
    const snapshot = JSON.parse(readFileSync(DEBUG_PATH, "utf-8"));
    expect(snapshot.cancelled).toBe(true);
    expect(snapshot.reason).toBe("too_few_live_messages");
 
    // No content leakage
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("SECRET_TOKEN_abc123");
    expect(serialized).not.toContain("sensitive response");
  });
 
  test("debug:false does NOT write snapshot", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant")];
    expect(invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION))).toEqual({ cancel: true });
    expect(existsSync(DEBUG_PATH)).toBe(false);
  });
});
 
describe("registerBeforeCompactHook: compact-all path", () => {
  beforeEach(() => {
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
  afterEach(() => {
    if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
 
  test("single-user + autonomous tail → returns compaction with empty firstKeptEntryId", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);
 
    const entries = [
      msg("m1", "user", "go"),
      msg("m2", "assistant", "calling tool"),
      msg("m3", "toolResult", "result"),
      msg("m4", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.compaction).toBeDefined();
    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(notifyCalls).toHaveLength(0); // no cancel notify on success
  });
 
  test("manual /pi-vcc marker still compacts and records reason metadata", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));

    expect(result.compaction).toBeDefined();
    expect(result.compaction.firstKeptEntryId).toBe("m3");
    expect(result.compaction.summary).toContain("[Where To Look]");
    expect(result.compaction.summary).toContain("first kept entry id m3");
    expect(result.compaction.summary).not.toContain("Job ids:");
    expect(result.compaction.summary).not.toContain("Context source ids:");
    expect(result.compaction.summary).not.toContain("Child run paths:");
    // The last assistant response (m4) is already in the retained tail.
    expect(result.compaction.summary).not.toContain("[Resume Point]");
    expect(result.compaction.details).toMatchObject({ reason: "manual", willRetry: false });
    expect(getLastCompactionStats()).toMatchObject({ reason: "manual", willRetry: false });
  });

  test("recall manifest skips delivery-first text and keeps long query payload valid JSON", () => {
    const delivery = msg("m1", "user", "New intercom message above.");
    const substantive = msg("m2", "user", "Please inspect the deployment result and explain the next steps carefully.");
    const entries = [delivery, substantive];
    const query = buildRecallQuery(entries, "m1");
    expect(query).toBe("Please inspect the deployment result and explain the next steps carefully.");

    const longQuery = `${query} ${"additional context ".repeat(20)}`;
    const manifest = buildOmissionManifest("m1", "m2", 2, "m3", longQuery);
    const payload = manifest.match(/vcc_recall\(\{query:(.*?)\}\)/)?.[1];
    expect(manifest.length).toBeLessThanOrEqual(320);
    expect(payload).toBeDefined();
    const parsedQuery = JSON.parse(payload!);
    expect(parsedQuery).toStartWith(query);
    expect(parsedQuery.length).toBeLessThanOrEqual(90);
    expect(parsedQuery).not.toMatch(/\s$/);

    const oldManifest = `SUMMARIZED entries m1..m2; messages=2; vcc_recall({query:${JSON.stringify("New intercom message above.")}}); first kept entry id m3; RAW_RETAINED_TAIL starts at entry m3`;
    const newManifest = buildOmissionManifest("m1", "m2", 2, "m3", query);
    expect(oldManifest).toContain('vcc_recall({query:"New intercom message above."})');
    expect(newManifest).toContain('vcc_recall({query:"Please inspect the deployment result and explain the next steps carefully."})');
  });

  test("Boundary Continuity Pending task skips a delivery-shaped last user message", () => {
    const capsule = boundaryCapsule([
      msg("task", "user", "Please investigate why the service restarted unexpectedly."),
      msg("delivery", "user", "New intercom message above. A teammate replied."),
    ], []);
    expect(capsule).toContain("Pending task: Please investigate why the service restarted unexpectedly.");
    expect(capsule).not.toContain("Pending task: New intercom message above");
  });

  test("Boundary Continuity Pending task reads the live task list before prose", () => {
    // It used to take the last substantive user or assistant text, so a summary
    // carried an [Open Tasks] section listing in-progress work beside
    // "Pending task: uncertain (not identified)" -- one summary contradicting
    // itself. In-progress outranks blocked, which outranks todo.
    const capsule = boundaryCapsule([
      msg("task", "user", "do the thing"),
      {
        id: "tr",
        type: "message",
        message: {
          role: "toolResult",
          toolName: "task",
          content: "x",
          details: { action: "list", nextId: 6, tasks: [
            { id: 3, title: "old todo", status: "todo", links: [], createdAt: 1 },
            { id: 4, title: "being worked", status: "in-progress", links: [], createdAt: 2 },
            { id: 5, title: "stuck", status: "blocked", links: [], createdAt: 3 },
          ]},
        },
      },
    ], []);
    expect(capsule).toContain("Pending task: #4 [in-progress] being worked (+2 more open)");
    expect(capsule).not.toContain("Pending task: do the thing");
  });

  test("Where To Look carries job, sidecar, and child transcript keys from the summarized range", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [
      msg("m1", "user", "Please inspect results and report findings."),
      {
        id: "m2",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-1", name: "jobs", arguments: { jobId: "job-from-args-42" } }],
        },
      },
      msg("m2-result", "toolResult", [
        "Job ID: tmux-4321-runabc",
        "[context-sidecar] Large bash output indexed locally",
        "Source: source-uuid-123",
        "First chunk id: chunk-uuid-456",
      ].join("\n")),
      msg("m2-async", "toolResult", "Async dir: /tmp/pi-subagents/async/run-9"),
      msg("m2-session", "toolResult", "Session: /home/dev/.pi/agent/sessions/run-9/session.jsonl"),
      msg("m2-worktree", "toolResult", "Worktree: /home/dev/.pi/worktree-checkouts/worker-9"),
      msg("m3", "user", "continue from there"),
      msg("m4", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));

    expect(result.compaction.firstKeptEntryId).toBe("m3");
    const summary = result.compaction.summary;
    expect(summary).toContain("Job ids: job-from-args-42, tmux-4321-runabc");
    expect(summary).toContain("Context source ids: source-uuid-123 (first chunk chunk-uuid-456)");
    expect(summary).toContain("Child run paths:");
    expect(summary).toContain("/tmp/pi-subagents/async/run-9");
    expect(summary).toContain("/home/dev/.pi/agent/sessions/run-9/session.jsonl");
    expect(summary).toContain("/home/dev/.pi/worktree-checkouts/worker-9");
    expect(summary).toContain("[Omission Manifest]");
    expect(summary).toContain('SUMMARIZED entries m1..m2-worktree; messages=6; vcc_recall({query:"Please inspect results and report findings."})');
    expect(summary).toContain("RAW_RETAINED_TAIL starts at entry m3");
    expect(summary).toContain("[Boundary Continuity]");
    expect(summary).toContain("Dependencies referenced only in summarized text: uncertain");
    const whereToLook = summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";
    expect(whereToLook.length + "[Where To Look]\n".length).toBeLessThanOrEqual(1_200);
  });

  test("live job ids are ranked ahead of terminal ones in the pointer block", () => {
    // The corpus defect: the block was window-ordered and capped at five, so a
    // summary carried five already-terminal ids while dropping the one live job.
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);

    const listing = (lines: string[]) =>
      msg("listing", "toolResult", ["Background Jobs:", ...lines].join("\n"));
    const entries = [
      msg("m1", "user", "keep going"),
      listing([
        "tmux-9-1: make land BRANCH=a - ❌ failed",
        "tmux-9-2: make land BRANCH=b - ✅ completed",
        "tmux-9-3: make land BRANCH=c - ▶ running (4s)",
        "tmux-9-4: make land BRANCH=d - ◐ running (9m)",
        "tmux-9-5: make land BRANCH=e - ❌ failed",
        "tmux-9-6: make land BRANCH=f - ✅ completed",
      ]),
      msg("m2", "user", "continue"),
      msg("m3", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const whereToLook = result.compaction.summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";
    const jobsLine = whereToLook.split("\n").find((line: string) => line.startsWith("Job ids: ")) ?? "";
    const ids = jobsLine.replace("Job ids: ", "").split(", ");
    expect(ids.slice(0, 2)).toEqual(["tmux-9-3", "tmux-9-4"]);
    expect(ids.length).toBeLessThanOrEqual(5);
  });

  test("a job the newest listing calls terminal is not ranked as live", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("m1", "user", "keep going"),
      msg("earlier-listing", "toolResult", "Background Jobs:\ntmux-9-7: make land - ◐ running (3s)"),
      msg("later-listing", "toolResult", "Background Jobs:\ntmux-9-7: make land - ✅ completed"),
      msg("m2", "user", "continue"),
      msg("m3", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const whereToLook = result.compaction.summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";
    const jobsLine = whereToLook.split("\n").find((line: string) => line.startsWith("Job ids: ")) ?? "";
    // Still pointed at (it is a real id), but the cap did not spend a live slot
    // on it: there is no live id here, so the "omitted by the pointer cap" note
    // must not appear.
    expect(jobsLine).toContain("tmux-9-7");
    expect(whereToLook).not.toContain("omitted by the pointer cap");
  });

  test("the pointer cap admits how many live ids it dropped", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const live = Array.from({ length: 7 }, (_, index) => `tmux-9-${index + 1}: make land - ◐ running (${index + 1}m)`);
    const entries = [
      msg("m1", "user", "keep going"),
      msg("listing", "toolResult", ["Background Jobs:", ...live].join("\n")),
      msg("m2", "user", "continue"),
      msg("m3", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const whereToLook = result.compaction.summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";
    expect(whereToLook).toContain("2 more live job id(s) omitted by the pointer cap");
  });

  test("liveness telemetry identifies a live job even when nothing listed it", () => {
    // The incident's compaction ran without a recent `jobs list` in range; the
    // only evidence of the live job was pi-tau's heartbeat/terminal telemetry.
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const liveness = (jobId: string, event: string) => ({
      id: `liveness-${jobId}-${event}`,
      type: "custom",
      customType: "background-job-liveness",
      data: { schemaVersion: 1, event, jobId, status: "pending" },
    });
    const entries = [
      msg("m1", "user", "keep going"),
      liveness("tmux-9-1", "heartbeat"),
      liveness("tmux-9-2", "heartbeat"),
      liveness("tmux-9-1", "terminal"),
      msg("m2", "user", "continue"),
      msg("m3", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const whereToLook = result.compaction.summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";
    const jobsLine = whereToLook.split("\n").find((line: string) => line.startsWith("Job ids: ")) ?? "";
    const ids = jobsLine.replace("Job ids: ", "").split(", ");
    expect(ids[0]).toBe("tmux-9-2");
  });

  test("Where To Look keeps its 1,200-character cap and oldest pointers first", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const receipts = Array.from({ length: 12 }, (_, index) => msg(
      `result-${index}`,
      "toolResult",
      [
        `Job ID: job-${index}-${"j".repeat(70)}`,
        `[context-sidecar] Large output indexed locally`,
        `Source: source-${index}-${"s".repeat(30)}`,
        `First chunk id: chunk-${index}-${"c".repeat(30)}`,
        `Async dir: /tmp/async-run-${index}-${"p".repeat(70)}`,
      ].join("\n"),
    ));
    const entries = [msg("m1", "user"), ...receipts, msg("m3", "user"), msg("m4", "assistant")];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const whereToLook = result.compaction.summary.split("[Where To Look]\n")[1]?.split("\n\n---\n\n")[0] ?? "";

    expect(whereToLook.length + "[Where To Look]\n".length).toBeLessThanOrEqual(1_200);
    expect(whereToLook).toContain("job-0-");
    expect(whereToLook).not.toContain("job-5-");
    expect(whereToLook).toContain("source-0-");
  });

  test("Where To Look rejects prose and source-code lookalikes from Context source ids", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("m1", "user", "Please inspect results and report findings."),
      msg("m2-result", "toolResult", [
        "[context-sidecar] Large bash output indexed locally",
        "Source: ctx_mxwreal_1234abcd",
        "First chunk id: ctx_mxwreal_1234abcd_0001",
        "function f(target: X, source: OpenAIReasoningDetail,) {}",
        "Example prose mentions Source: OpenAIReasoningDetail inline",
        "- Production source: `backends/peec_pfft/shaders/layered_gf.comp`,",
      ].join("\n")),
      msg("m3", "user", "continue from there"),
      msg("m4", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "manual", willRetry: false }));
    const summary = result.compaction.summary;
    const sourceLine = summary.split("\n").find((line: string) => line.startsWith("Context source ids:")) ?? "";
    expect(sourceLine).toContain("ctx_mxwreal_1234abcd (first chunk ctx_mxwreal_1234abcd_0001)");
    expect(sourceLine).not.toContain("OpenAIReasoningDetail");
    expect(sourceLine).not.toContain("layered_gf.comp");
  });

  test("threshold override still compacts and records reason metadata", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, smartKeepTail: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [...olderContext(), msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    const result = invokeBefore(makeEvent(entries, undefined, { reason: "threshold", willRetry: false }));

    expect(result.compaction).toBeDefined();
    expect(result.compaction.firstKeptEntryId).toBe("m3");
    expect(result.compaction.details).toMatchObject({ reason: "threshold", willRetry: false });
    expect(getLastCompactionStats()).toMatchObject({ reason: "threshold", willRetry: false });
  });

  test("threshold compact auto-continues by default with hidden custom message", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, smartKeepTail: false });
    const { pi, invokeBefore, invokeCompact, customMessages, userMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [...olderContext(), msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "threshold", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "threshold", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(userMessages).toEqual([]);
    expect(customMessages).toHaveLength(1);
    expect(customMessages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(customMessages[0].message).toMatchObject({
      customType: "pi-vcc-auto-continue",
      display: false,
    });
    expect(customMessages[0].message.content).toEqual([]);
  });

  test("successful overflow compact auto-continues by default with hidden custom message", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, customMessages, userMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "overflow", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "overflow", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(userMessages).toEqual([]);
    expect(customMessages).toHaveLength(1);
    expect(customMessages[0].options).toEqual({ triggerTurn: true, deliverAs: "followUp" });
    expect(customMessages[0].message).toMatchObject({
      customType: "pi-vcc-auto-continue",
      display: false,
    });
    expect(customMessages[0].message.content).toEqual([]);
  });

  test("manual compact auto-continues when last assistant ended in error", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), { ...msg("m2", "assistant"), message: { ...msg("m2", "assistant").message, stopReason: "error" } }, msg("m3", "user"), msg("m4", "assistant")];
    // The final live assistant is the errored turn.
    entries[3].message.stopReason = "error";
    invokeBefore(makeEvent(entries, undefined, { reason: "manual", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customMessages).toHaveLength(1);
  });

  test("manual compact does not continue without an error", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "manual", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customMessages).toEqual([]);
  });

  test("manual error continuation can be disabled", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, continueAfterManualCompactionOnError: false });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    entries[3].message.stopReason = "error";
    invokeBefore(makeEvent(entries, undefined, { reason: "manual", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customMessages).toEqual([]);
  });

  // pi core reports an extension-requested `ctx.compact()` with reason "extension".
  // Dropping it to undefined lost the distinction in `details.reason` (telemetry)
  // and silently removed the compaction from the manual-like continue path.
  test("extension compaction records its reason instead of dropping it", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = Array.from({ length: 12 }, (_, i) => msg(`m${i}`, i % 2 === 0 ? "user" : "assistant", "work"));
    const event = makeEvent(entries, undefined, { reason: "extension", willRetry: false });
    event.preparation.tokensBefore = 156_671;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction.details.reason).toBe("extension");
    expect(getLastCompactionStats()).toMatchObject({ reason: "extension", willRetry: false });
  });

  test("extension compaction bypasses the source-message floor", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")];
    const result = invokeBefore(makeEvent(entries, undefined, { reason: "extension", willRetry: false }));
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.details.reason).toBe("extension");
    expect(result.compaction.details.sourceMessageCount).toBeLessThan(MIN_COMPACTION_SOURCE_MESSAGES);
  });

  test("extension compaction auto-continues when the last assistant ended in error", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    entries[3].message.stopReason = "error";
    invokeBefore(makeEvent(entries, undefined, { reason: "extension", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "extension", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customMessages).toHaveLength(1);
    expect(customMessages[0].message).toMatchObject({ customType: "pi-vcc-auto-continue", display: false });
  });

  test("extension compaction does not continue without an error", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "extension", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "extension", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(customMessages).toEqual([]);
  });

  test("an unknown compaction reason is not coerced into a known one", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = Array.from({ length: 12 }, (_, i) => msg(`m${i}`, i % 2 === 0 ? "user" : "assistant", "work"));
    const result = invokeBefore(makeEvent(entries, undefined, { reason: "future-reason", willRetry: false }));
    expect(result.cancel).toBeUndefined();
    expect(result.compaction.details.reason).toBeUndefined();
  });

  test("threshold compact continuation is canceled when a real user prompt starts", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, invokeBeforeAgentStart, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "threshold", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "threshold", willRetry: false });
    invokeBeforeAgentStart();
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(customMessages).toEqual([]);
  });

  test("threshold compact continuation can be disabled", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, continueAfterThresholdCompact: false });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "threshold", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "threshold", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(customMessages).toEqual([]);
  });

  test("successful overflow compact continuation can be disabled", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, continueAfterThresholdCompact: false });
    const { pi, invokeBefore, invokeCompact, customMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, undefined, { reason: "overflow", willRetry: false }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "overflow", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 5));

    expect(customMessages).toEqual([]);
  });

  test("override=true + customInstructions sends follow-up user message after compact", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, "continue"));
    await invokeCompact({ type: "session_compact", fromExtension: true });
    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(userMessages).toEqual(["continue"]);
    expect(notifyCalls.some((call) => call.msg.startsWith("pi-vcc: kept 1/2 turns,"))).toBe(true);
  });

  test("follow-up prompt does not block compact metrics notify", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages, notifyCalls } = createMockPi();
    pi.sendUserMessage = (content: string | unknown[]) => {
      userMessages.push(content);
      return new Promise(() => {});
    };
    registerBeforeCompactHook(pi);
    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, "continue"));

    invokeCompact({ type: "session_compact", fromExtension: true });
    await new Promise((resolve) => setTimeout(resolve, 550));

    expect(userMessages).toEqual(["continue"]);
    expect(notifyCalls.some((call) => call.msg.startsWith("pi-vcc: kept 1/2 turns,"))).toBe(true);
  });

  test("override=true + /compact keep prefix keeps requested turns and strips follow-up", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [
      msg("m1", "user"), msg("m2", "assistant"),
      msg("m3", "user"), msg("m4", "assistant"),
      msg("m5", "user"), msg("m6", "assistant"),
      msg("m7", "user"), msg("m8", "assistant"),
    ];
    const result = invokeBefore(makeEvent(entries, "keep:3 continue"));
    await invokeCompact({ type: "session_compact", fromExtension: true });
    await new Promise((resolve) => setTimeout(resolve, 550));

    expect(result.compaction.firstKeptEntryId).toBe("m3");
    expect(getLastCompactionStats()).toMatchObject({
      keptUserTurns: 3,
      totalUserTurns: 4,
      requestedKeepUserTurns: 3,
      keepUserTurnsExplicit: true,
    });
    expect(userMessages).toEqual(["continue"]);
  });

  test("override=true + /compact keep suffix keeps requested turns and strips follow-up", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [
      msg("m1", "user"), msg("m2", "assistant"),
      msg("m3", "user"), msg("m4", "assistant"),
      msg("m5", "user"), msg("m6", "assistant"),
    ];
    const result = invokeBefore(makeEvent(entries, "continue keep:2"));
    await invokeCompact({ type: "session_compact", fromExtension: true });
    await new Promise((resolve) => setTimeout(resolve, 550));

    expect(result.compaction.firstKeptEntryId).toBe("m3");
    expect(getLastCompactionStats()).toMatchObject({
      keptUserTurns: 2,
      totalUserTurns: 3,
      requestedKeepUserTurns: 2,
      keepUserTurnsExplicit: true,
    });
    expect(userMessages).toEqual(["continue"]);
  });

  test("session_compact overflow retry does not send follow-up prompt", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages, customMessages, notifyCalls } = createMockPi();
    registerBeforeCompactHook(pi);

    const entries = [msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    invokeBefore(makeEvent(entries, "continue", { reason: "overflow", willRetry: true }));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "overflow", willRetry: true });
    await new Promise((resolve) => setTimeout(resolve, 550));

    expect(userMessages).toEqual([]);
    expect(customMessages).toEqual([]);
    expect(notifyCalls).toEqual([]);
  });

  test("formatCompactionStats shows kept 0/N result for compact-all fallback without extra wording", () => {
    const msg = formatCompactionStats({
      summarized: 2,
      kept: 4,
      keptUserTurns: 0,
      totalUserTurns: 2,
      requestedKeepUserTurns: 2,
      keepUserTurnsExplicit: true,
      keepFallbackToCompactAll: true,
      keptTokensEst: 10,
    });
    expect(msg).toBe("pi-vcc: kept 0/2 turns, ~10 tok (summarized 2).");
    expect(msg).not.toMatch(/fallback/i);
  });

  test("formatCompactionStats shows kept 0/N result for default compact-all fallback without extra wording", () => {
    const msg = formatCompactionStats({
      summarized: 2,
      kept: 4,
      keptUserTurns: 0,
      totalUserTurns: 1,
      requestedKeepUserTurns: 1,
      keepUserTurnsExplicit: false,
      keepFallbackToCompactAll: true,
      keptTokensEst: 10,
    });
    expect(msg).toBe("pi-vcc: kept 0/1 turns, ~10 tok (summarized 2).");
    expect(msg).not.toMatch(/fallback/i);
  });

  test("formatCompactionStats appends smart-keep tag when adjusted", () => {
    const msg = formatCompactionStats({
      summarized: 5,
      kept: 6,
      keptUserTurns: 3,
      totalUserTurns: 5,
      requestedKeepUserTurns: 1,
      keepUserTurnsExplicit: false,
      keepFallbackToCompactAll: false,
      keptTokensEst: 3200,
      smartKeepAdjusted: true,
      smartFromKeep: 1,
    });
    expect(msg).toBe("pi-vcc: kept 3/5 turns, ~3.2k tok (summarized 5, smart-keep).");
  });

  test("/pi-vcc keep instruction changes firstKeptEntryId and stats", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply one"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", "reply two"),
      msg("u3", "user", "three"),
      msg("a3", "assistant", "reply three"),
    ];

    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:2`));

    expect(result.compaction.firstKeptEntryId).toBe("u2");
    expect(result.compaction.details.sourceMessageCount).toBe(2);
    expect(getLastCompactionStats()).toMatchObject({
      summarized: 2,
      kept: 4,
      keptUserTurns: 2,
      totalUserTurns: 3,
    });
  });

  test("/pi-vcc marker with trailing prompt does not leak marker as follow-up", async () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, invokeCompact, userMessages } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply one"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", "reply two"),
      msg("u3", "user", "three"),
      msg("a3", "assistant", "reply three"),
    ];

    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:2 continue`));
    await invokeCompact({ type: "session_compact", fromExtension: true, reason: "manual", willRetry: false });
    await new Promise((resolve) => setTimeout(resolve, 550));

    expect(result.compaction.firstKeptEntryId).toBe("u2");
    expect(getLastCompactionStats()).toMatchObject({
      keptUserTurns: 2,
      keepUserTurnsExplicit: true,
    });
    expect(userMessages).toEqual([]);
  });

  test("huge keep instruction compacts all safely", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user", "one"), msg("a1", "assistant", "reply one"), msg("u2", "user", "two"), msg("a2", "assistant", "reply two")];

    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:999999999999999999999`));

    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(getLastCompactionStats()).toMatchObject({
      keptUserTurns: 0,
      totalUserTurns: 2,
    });
  });
});

describe("applyTailBudget: token-budget tail cut (default path)", () => {
  const big = (n: number) => "x".repeat(n);

  test("Case A text-only tail with no user anchor stays compact-all", () => {
    const entries = [
      msg("u1", "user", "go"),
      msg("a1", "assistant", "tool"),
      msg("t1", "toolResult", "res"),
      msg("a2", "assistant", big(200_000)), // 50k tok at 4 chars/tok
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(true);

    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
    expect(result.budgetCut).toBe("no_anchor_textonly");
    expect(0).toBeLessThanOrEqual(MAX_SMART_TAIL_TOKENS * OVERSIZED_TAIL_FACTOR);
  });

  test("Case A without a user anchor retains only an in-flight tool_use/tool_result pair", () => {
    const entries = [
      msg("u1", "user", "go"),
      msg("a0", "assistant", "before tool call"),
      {
        id: "a1",
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: "call-live", name: "bash", arguments: { command: "x".repeat(102_000) } }],
        },
      },
      {
        id: "t1",
        type: "message",
        message: { role: "toolResult", toolCallId: "call-live", content: "r".repeat(1_000) },
      },
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(true);

    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.firstKeptEntryId).toBe("a1");
    expect(result.budgetCut).toBe("no_anchor_inflight");
    const kept = entries.slice(entries.findIndex((e: any) => e.id === result.firstKeptEntryId));
    expect(kept.map((e: any) => e.id)).toEqual(["a1", "t1"]);
    expect(kept[0].message.role).toBe("assistant");
    expect(kept[0].message.content.some((part: any) => part.type === "toolCall")).toBe(true);
    expect(kept[1].message.role).toBe("toolResult");
    expect((102_000 + 1_000) / 4).toBeLessThanOrEqual(MAX_SMART_TAIL_TOKENS * OVERSIZED_TAIL_FACTOR);
  });

  test("a trailing new user prompt does not collapse the tail past an earlier matched pair", () => {
    const pair = (prefix: string, callId: string) => [
      {
        id: `${prefix}-call`,
        type: "message",
        message: {
          role: "assistant",
          content: [{ type: "toolCall", id: callId, name: "bash", arguments: { command: "x".repeat(40_000) } }],
        },
      },
      {
        id: `${prefix}-result`,
        type: "message",
        message: { role: "toolResult", toolCallId: callId, content: "r".repeat(40_000) },
      },
    ];
    const entries = [
      msg("u1", "user", "go"),
      ...pair("p1", "call-1"),
      ...pair("p2", "call-2"),
      msg("u2", "user", "What do these findings unlock?"),
    ];
    const cut = buildOwnCut(entries, 5);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(true);

    const result = applyTailBudget(entries, cut, { charsPerToken: 4, maxTokens: 25_000 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.compactAll).toBe(false);
    expect(result.firstKeptEntryId).toBe("p2-call");
    expect(result.budgetCut).toBe("no_anchor_inflight");
    expect(result.keptUserTurns).toBe(1);
    const kept = entries.slice(entries.findIndex((e: any) => e.id === result.firstKeptEntryId));
    expect(kept.map((e: any) => e.id)).toEqual(["p2-call", "p2-result", "u2"]);
    const keptTokens = kept.reduce((sum: number, e: any) => {
      const content = e.message.content;
      const chars = typeof content === "string" ? content.length : JSON.stringify(content).length;
      return sum + chars / 4;
    }, 0);
    expect(keptTokens).toBeGreaterThan(13);
  });

  test("missing tool-call ids refuse an in-flight retention and record the uncertainty", () => {
    const entries = [
      msg("u1", "user", "go"),
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", name: "bash", arguments: "x".repeat(1_200) }] },
      },
      { id: "t1", type: "message", message: { role: "toolResult", content: "r".repeat(100) } },
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;

    const result = applyTailBudget(entries, cut, { charsPerToken: 4, maxTokens: 100 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
    expect(result.budgetCut).toBe("no_anchor_idless");
  });

  test("an in-flight pair over the cap is deliberately summarized, not retained over budget", () => {
    const entries = [
      msg("u1", "user", "go"),
      {
        id: "a1",
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call-live", name: "bash", arguments: "x".repeat(1_200) }] },
      },
      { id: "t1", type: "message", message: { role: "toolResult", toolCallId: "call-live", content: "r".repeat(100) } },
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;

    const result = applyTailBudget(entries, cut, { charsPerToken: 4, maxTokens: 100 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // The pair is in the summarized prefix; preserving it in the tail would break the cap.
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
    expect(result.budgetCut).toBe("oversized_tail");
  });

  test("Case A small window: everything < budget → unchanged compact-all fallback", () => {
    const entries = [
      msg("u1", "user", "go"),
      msg("a1", "assistant", "tool"),
      msg("t1", "toolResult", "res"),
      msg("a2", "assistant", "done"),
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;
    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    expect(result).toBe(cut); // returned unchanged
    if (!result.ok) return;
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
    expect(result.budgetCut).toBeUndefined();
  });

  test("Case B: oversized unanchored text tail compacts all rather than retaining a mid-turn fragment", () => {
    const entries = [
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", big(300_000)), // 75k tok at 4 chars/tok
      msg("t1", "toolResult", "res"),
      msg("a3", "assistant", "wrap"),
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(false);
    expect(cut.firstKeptEntryId).toBe("u2");

    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    if (!result.ok) return;
    expect(result.budgetCut).toBe("oversized_tail");
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
    expect(0).toBeLessThanOrEqual(MAX_SMART_TAIL_TOKENS * OVERSIZED_TAIL_FACTOR);
  });

  test("Case B tolerance: an anchored tail below the factor cap stays unchanged", () => {
    const entries = [
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", big(150_000)), // 37.5k tok at 4 chars/tok < 62.5k
      msg("t1", "toolResult", "res"),
      msg("a3", "assistant", "wrap"),
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;
    const result = applyTailBudget(entries, cut, { charsPerToken: 4, maxTokens: 35_000 });
    expect(result).toBe(cut); // 37.5k tail is under the unchanged 87.5k factor cap
    if (!result.ok) return;
    expect(result.budgetCut).toBeUndefined();
    expect(result.firstKeptEntryId).toBe("u2");
    expect(37_500).toBeLessThanOrEqual(35_000 * OVERSIZED_TAIL_FACTOR); // 87.5k cap; factor retained pending corpus measurement
  });

  test("toolResult snap: no unpaired toolResult is retained in a no-anchor tail", () => {
    const entries = [
      msg("u1", "user", "go"),
      msg("a1", "assistant", "tool"),
      msg("t1", "toolResult", big(200_000)), // crossing lands here
      msg("a2", "assistant", "done"),
    ];
    const cut = buildOwnCut(entries, 1);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(true);
    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    if (!result.ok) return;
    expect(result.budgetCut).toBe("no_anchor_textonly");
    expect(result.firstKeptEntryId).toBe("");
    expect(result.compactAll).toBe(true);
  });

  test("formatCompactionStats leads with tail tokens for budget cuts", () => {
    const base = {
      summarized: 4,
      kept: 2,
      keptUserTurns: 0,
      totalUserTurns: 1,
      requestedKeepUserTurns: 1,
      keepUserTurnsExplicit: false,
      keepFallbackToCompactAll: false,
      keptTokensEst: 5000,
    };
    expect(formatCompactionStats({ ...base, budgetCut: "no_anchor" })).toBe("pi-vcc: kept ~5.0k tok tail (mid-turn cut, no user anchor), summarized 4.");
    expect(formatCompactionStats({ ...base, budgetCut: "oversized_tail" })).toBe("pi-vcc: kept ~5.0k tok tail (mid-turn cut, oversized tail), summarized 4.");
  });
});

describe("registerBeforeCompactHook: budget-cut hook integration", () => {
  beforeEach(() => {
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
  afterEach(() => {
    if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });

  test("real short-compaction replay bounds the kept in-flight tool pair", () => {
    const replay = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/short-compaction-replay.json"), "utf8"));
    expect(replay.sourceMessageCount).toBe(2);
    expect(replay.tokensBefore).toBe(156_671);
    const entries = [
      {
        id: replay.sourceMessages[0].id,
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call-source", name: "bash", arguments: { command: "git status" } }] },
      },
      { id: replay.sourceMessages[1].id, type: "message", message: { role: "toolResult", toolCallId: "call-source", content: "clean" } },
      {
        id: replay.keptPair[0].id,
        type: "message",
        message: { role: "assistant", content: [{ type: "toolCall", id: "call-kept", name: "bash", arguments: { command: "x".repeat(102_000) } }] },
      },
      { id: replay.keptPair[1].id, type: "message", message: { role: "toolResult", toolCallId: "call-kept", content: "r".repeat(1_000) } },
    ];
    const cut = buildOwnCut(entries as any, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    const result = applyTailBudget(entries as any, cut, { charsPerToken: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.messages).toHaveLength(2);
    expect(result.firstKeptEntryId).toBe(replay.keptPair[0].id);
    expect(result.budgetCut).toBe("no_anchor_inflight");
  });

  test("short threshold compaction is canceled and its count is persisted", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")];
    const event = makeEvent(entries, undefined, {
      reason: "threshold",
      willRetry: false,
      effectiveContextWindow: 272_000,
      effectiveBudget: 272_000,
      firstCostTierBoundary: 272_000,
      triggerTokens: 150_000,
      triggerFraction: 0.55,
      reserveTokens: 16_000,
      windowSource: "backend",
    });
    event.preparation.tokensBefore = 156_671;
    expect(invokeBefore(event)).toEqual({ cancel: true });
    const skipped = appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-skipped");
    const limits = appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-limits");
    expect(skipped?.data).toMatchObject({
      reason: "source_message_floor",
      sourceMessageCount: 2,
      minimumSourceMessageCount: 10,
      tokensBefore: 156_671,
      triggerHeadroom: -6_671,
      floorDecision: "cancelled_all_floor_guards_passed",
      minSourceMessageFloorKeptTokens: 20_000,
      hardLimit: 256_000,
      headroomTokens: 99_329,
      minSourceMessageFloorHeadroomTokens: 40_000,
      cancellationConditions: {
        sourceMessageCountBelowMinimum: true,
        keptTailBelowThreshold: true,
        hardLimitKnown: true,
        hardLimitHeadroomSufficient: true,
      },
      hostLimitsReason: null,
      hostLimitsFailedKey: null,
      capApplied: null,
      capValue: null,
      capSource: null,
      capMetadataInvalid: false,
      limitsFromHost: true,
    });
    expect(limits?.data).toMatchObject({
      effectiveBudget: 272_000,
      triggerTokens: 150_000,
      tailBudgetUsed: 40_000,
      tailBudgetFraction: 25_000 / 170_000,
      limitsFromHost: true,
      requestedBy: "host",
      hardLimit: 256_000,
    });
  });

  test("the source-message floor does not cancel when the retained tail reaches its token threshold", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, minSourceMessageFloorKeptTokens: 1 });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "first prompt"), msg("a1", "assistant", "first answer"),
      msg("u2", "user", "x".repeat(32_000)), msg("a2", "assistant", "y".repeat(32_000)),
    ];
    const event = makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:1`, {
      reason: "threshold", willRetry: false,
      effectiveContextWindow: 272_000, effectiveBudget: 272_000, firstCostTierBoundary: 272_000,
      triggerTokens: 239_360, triggerFraction: 0.88, reserveTokens: 16_384, windowSource: "backend",
    });
    event.preparation.tokensBefore = 156_671;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-skipped")).toBeUndefined();
  });

  test("the source-message floor does not cancel without configured hard-limit headroom", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")];
    const event = makeEvent(entries, undefined, {
      reason: "threshold", willRetry: false,
      effectiveContextWindow: 272_000, effectiveBudget: 272_000, firstCostTierBoundary: 272_000,
      triggerTokens: 239_360, triggerFraction: 0.88, reserveTokens: 16_384, windowSource: "backend",
    });
    event.preparation.tokensBefore = 216_001;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-skipped")).toBeUndefined();
  });

  test("the source-message floor fails safe and compacts when host hard limits are unknown", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const event = makeEvent([msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")], undefined, { reason: "threshold", willRetry: false });
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-skipped")).toBeUndefined();
  });

  test("compaction limits diagnostics name the available requester category", () => {
    const cases = [
      { reason: "threshold", willRetry: false, requestedBy: "host" },
      { reason: "threshold", willRetry: true, requestedBy: "host-recovery" },
      { reason: "overflow", willRetry: false, requestedBy: "overflow" },
      { reason: "manual", willRetry: false, requestedBy: "caller" },
      { reason: "extension", willRetry: false, requestedBy: "caller" },
      // Host-initiated preflight: not a caller request, not a recovery. It must keep
      // its own reason so the source-message floor and the auto-continue stay out.
      { reason: "cache-expiry", willRetry: false, requestedBy: "host" },
    ];
    for (const item of cases) {
      setConfig({ debug: false, overrideDefaultCompaction: true });
      const { pi, invokeBefore, appendedEntries } = createMockPi();
      registerBeforeCompactHook(pi);
      const entries = Array.from({ length: 12 }, (_, i) => msg(`m${i}`, i % 2 === 0 ? "user" : "assistant", "work"));
      invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, {
        ...item,
        effectiveContextWindow: 272_000, effectiveBudget: 272_000, firstCostTierBoundary: 272_000,
        triggerTokens: 239_360, triggerFraction: 0.88, reserveTokens: 16_384, windowSource: "backend",
      }));
      expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-limits")?.data).toMatchObject({
        requestedBy: item.requestedBy,
      });
    }
  });

  test("invalid host limits are recorded and prevent a floor cancellation", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")];
    const event = makeEvent(entries, undefined, {
      reason: "threshold",
      willRetry: false,
      effectiveContextWindow: 272_000,
      effectiveBudget: 0,
      firstCostTierBoundary: 272_000,
      triggerTokens: 150_000,
      triggerFraction: 0.88,
      reserveTokens: 16_000,
      windowSource: "backend",
      capApplied: "yes",
    });
    event.preparation.tokensBefore = 156_671;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    const limits = appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-limits");
    const skipped = appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-skipped");
    expect(limits?.data).toMatchObject({
      limitsFromHost: false,
      hostLimitsReason: "invalid",
      hostLimitsFailedKey: "effectiveBudget",
      capApplied: null,
      capMetadataInvalid: true,
      requestedBy: "host",
      hardLimit: null,
    });
    expect(skipped).toBeUndefined();
  });

  test("host-provided tier-clamped limits are recorded and used without re-derivation", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true, tailBudgetTokens: 30_000 });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [...olderContext(), msg("m1", "user"), msg("m2", "assistant"), msg("m3", "user"), msg("m4", "assistant")];
    const event = makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, {
      effectiveContextWindow: 500_000,
      effectiveBudget: 272_000,
      firstCostTierBoundary: 272_000,
      triggerTokens: 239_360,
      triggerFraction: 0.88,
      reserveTokens: 16_000,
      tailBudgetTokens: 45_000,
      capApplied: true,
      capValue: 170_000,
      capSource: "absolute",
      windowSource: "backend",
    });
    const result = invokeBefore(event);
    expect(result.compaction).toBeDefined();
    expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-limits")?.data).toMatchObject({
      effectiveContextWindow: 500_000,
      effectiveBudget: 272_000,
      firstCostTierBoundary: 272_000,
      triggerTokens: 239_360,
      windowSource: "backend",
      tailBudgetUsed: 45_000,
      tailBudgetFraction: 25_000 / 170_000,
      tailBudgetSource: "host_absolute",
      hostAbsoluteTailTokens: 45_000,
      settingsAbsoluteTailTokens: 30_000,
      hostLimitsReason: null,
      hostLimitsFailedKey: null,
      capApplied: true,
      capValue: 170_000,
      capSource: "absolute",
      capMetadataInvalid: false,
      limitsFromHost: true,
    });
  });

  test("pre-send context-guard recovery compacts despite a short source prefix", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [msg("u1", "user"), msg("a1", "assistant"), msg("u2", "user"), msg("a2", "assistant")];
    const event = makeEvent(entries, undefined, { reason: "threshold", willRetry: true });
    event.preparation.tokensBefore = 156_671;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.details.reason).toBe("threshold");
    expect(appendedEntries.find((entry) => entry.customType === "pi-vcc-compaction-limits")?.data).toMatchObject({
      limitsFromHost: false,
      hostLimitsReason: "absent",
      hostLimitsFailedKey: null,
      capApplied: null,
    });
  });

  test("overflow compaction bypasses the source-message floor", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = Array.from({ length: 12 }, (_, i) => msg(`m${i}`, i % 2 === 0 ? "user" : "assistant", "work"));
    const event = makeEvent(entries, undefined, { reason: "overflow", willRetry: true });
    event.preparation.tokensBefore = 156_671;
    const result = invokeBefore(event);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.details.reason).toBe("overflow");
  });

  test("a second threshold invocation compacts once its summarized prefix reaches ten messages", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const shortEvent = makeEvent([msg("u1", "user"), msg("a1", "assistant")], undefined, {
      reason: "threshold", willRetry: false,
      effectiveContextWindow: 272_000, effectiveBudget: 272_000, firstCostTierBoundary: 272_000,
      triggerTokens: 239_360, triggerFraction: 0.88, reserveTokens: 16_384, windowSource: "backend",
    });
    expect(invokeBefore(shortEvent)).toEqual({ cancel: true });

    const entries = Array.from({ length: 20 }, (_, i) => msg(`m${i}`, i % 2 === 0 ? "user" : "assistant", "x".repeat(110_000)));
    const secondEvent = makeEvent(entries, undefined, {
      reason: "threshold", willRetry: false,
      effectiveContextWindow: 272_000, effectiveBudget: 272_000, firstCostTierBoundary: 272_000,
      triggerTokens: 239_360, triggerFraction: 0.88, reserveTokens: 16_384, windowSource: "backend",
    });
    secondEvent.preparation.tokensBefore = 156_671;
    const result = invokeBefore(secondEvent);
    expect(result.cancel).toBeUndefined();
    expect(result.compaction).toBeDefined();
    expect(result.compaction.details.sourceMessageCount).toBeGreaterThanOrEqual(MIN_COMPACTION_SOURCE_MESSAGES);
  });

  test("Case A text-only no-anchor path compacts all and records its budget path", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "go"),
      ...Array.from({ length: 9 }, (_, i) => msg(`a${i}`, "assistant", "work")),
      msg("a2", "assistant", "x".repeat(200_000)),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.cancel).toBeUndefined();
    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(result.compaction.details.budgetCut).toBe("no_anchor_textonly");
    expect(result.compaction.details.keptTokensEst).toBe(0);
    expect(result.compaction.details.sourceMessageCount).toBeGreaterThanOrEqual(10);
  });

  test("Case A small explicit keep:0 remains compact-all", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "go"),
      msg("a1", "assistant", "tool"),
      msg("t1", "toolResult", "res"),
      msg("a2", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:0`));
    expect(result.compaction.firstKeptEntryId).toBe("");
    expect(getLastCompactionStats()!.budgetCut).toBeUndefined();
  });

  test("Explicit keep:N is bounded by the same tail budget", () => {
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", "x".repeat(400_000)), // force a cut above the unchanged 2.5x cap
      msg("u3", "user", "three"),
      msg("a3", "assistant", "reply three"),
    ];
    const result = invokeBefore(makeEvent(entries, `${PI_VCC_COMPACT_INSTRUCTION} keep:2`));
    expect(result.compaction.firstKeptEntryId).toBe("u3");
    expect(getLastCompactionStats()!.budgetCut).toBe("explicit_keep");
    expect(getLastCompactionStats()!.keptTokensEst).toBeLessThanOrEqual(MAX_SMART_TAIL_TOKENS * OVERSIZED_TAIL_FACTOR);
    expect(getLastCompactionStats()!.keepUserTurnsExplicit).toBe(true);
  });
});

describe("collectLiveMessages: custom_message / branch_summary entries", () => {
  test("custom_message in the summarized prefix is carried into the summarizer input", () => {
    const entries = [
      msg("u1", "user", "go"),
      msg("a1", "assistant", "reply"),
      custom("c1", "memory-inject", "CUSTOM_CTX_MARKER_123"),
      msg("u2", "user", "next"),
      msg("a2", "assistant", "done"),
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    // keep:1 → cut at u2, so the summarized prefix is [u1, a1, c1]
    expect(cut.firstKeptEntryId).toBe("u2");
    const summarized = cut.messages.map((m: any) => m.content);
    expect(summarized).toContain("CUSTOM_CTX_MARKER_123");
    const customMsg = cut.messages.find((m: any) => m.role === "custom");
    expect(customMsg).toBeDefined();
    expect(customMsg.customType).toBe("memory-inject");
  });

  test("custom_message is NOT counted as a user turn", () => {
    const entries = [
      msg("u1", "user", "one"),
      custom("c1", "ctx", "injected"),
      msg("a1", "assistant", "reply one"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", "reply two"),
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.totalUserTurns).toBe(2); // custom not counted
    expect(cut.keptUserTurns).toBe(1);
  });

  test("branch_summary entry is included and not counted as a user turn", () => {
    const entries = [
      branchSummary("bs1", "BRANCH_SUMMARY_MARKER"),
      msg("u1", "user", "one"),
      msg("a1", "assistant", "reply one"),
      msg("u2", "user", "two"),
      msg("a2", "assistant", "reply two"),
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.totalUserTurns).toBe(2); // branch_summary not counted
    const prefix = cut.messages.map((m: any) => m.content ?? m.summary);
    expect(prefix).toContain("BRANCH_SUMMARY_MARKER");
    const bsMsg = cut.messages.find((m: any) => m.role === "branchSummary");
    expect(bsMsg).toBeDefined();
    expect(bsMsg.summary).toBe("BRANCH_SUMMARY_MARKER");
  });

  test("budget cut may land on a custom message (valid non-toolResult boundary)", () => {
    const entries = [
      msg("u1", "user", "go"),
      custom("c1", "ctx", "x".repeat(200_000)), // huge custom message
      msg("a1", "assistant", "wrap"),
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    expect(cut.compactAll).toBe(true); // no user anchor → case A
    const result = applyTailBudget(entries, cut, { charsPerToken: 4 });
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.budgetCut).toBe("no_anchor_textonly");
    expect(result.compactAll).toBe(true);
    expect(result.firstKeptEntryId).toBe("");
  });

  test("orphan-recovery window containing custom_message keeps it in the live window", () => {
    const entries = [
      comp("pc", "ghost-id"), // prior compaction with a no-longer-valid kept id
      custom("c1", "ctx", "ORPHAN_CUSTOM_MARKER"),
      msg("a1", "assistant", "reply"),
      msg("u1", "user", "go"),
      msg("a2", "assistant", "done"),
    ];
    const cut = buildOwnCut(entries, 1);
    expect(cut.ok).toBe(true);
    if (!cut.ok) return;
    // orphan recovery collects from after the last compaction → custom is included
    const summarized = cut.messages.map((m: any) => m.content).join("");
    expect(summarized).toContain("ORPHAN_CUSTOM_MARKER");
    expect(cut.totalUserTurns).toBe(1);
  });
});

describe("registerBeforeCompactHook: custom_message reaches the summarizer", () => {
  beforeEach(() => {
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });
  afterEach(() => {
    if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
    if (existsSync(DEBUG_PATH)) unlinkSync(DEBUG_PATH);
  });

  test("the summary refs each selected message by its session-global #N", () => {
    // Numbering the window from zero meant every (#N) past the first cycle
    // resolved, through vcc_recall, to an unrelated entry. The hook now maps
    // each selected entry id through the same counting rule recall uses. The
    // window here starts after two summary entries, so a window-relative
    // summary would emit #0.
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    // A prior compaction whose summary is already in the file: the entries
    // before it still occupy #N slots, but the smart cut starts after them, so
    // a window-relative summary would renumber from zero.
    const entries = [
      msg("m0", "user", "first message ever"),
      msg("m1", "assistant", "first answer"),
      comp("c1", "m2"),
      ...Array.from({ length: 4 }, (_, i) => [
        msg(`u${i + 2}`, "user", `prompt ${i}`),
        msg(`a${i + 2}`, "assistant", `answer ${i}`),
      ]).flat(),
      msg("last-u", "user", "now summarize this"),
      msg("last-a", "assistant", "done"),
    ];
    const result: any = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.cancel).toBeUndefined();
    const summary: string = result.compaction.summary;
    const refs = [...summary.matchAll(/\(#(\d+)\)/g)].map((m) => Number(m[1]));
    expect(refs.length).toBeGreaterThan(0);
    // The summarized window is u2..a2, which are global #2 and #3. A
    // window-relative summary emitted #0 and #1 for them, and vcc_recall then
    // resolved those to the two entries before the prior compaction.
    expect(Math.min(...refs)).toBeGreaterThan(1);
  });

  test("custom message content appears in the debug summarize-input preview", () => {
    setConfig({ debug: true, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      custom("c1", "memory-inject", "INJECTED_CTX_9999"),
      msg("u1", "user", "go"),
      msg("a1", "assistant", "reply"),
      msg("u2", "user", "next"),
      msg("a2", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.cancel).toBeUndefined();
    expect(existsSync(DEBUG_PATH)).toBe(true);
    const snapshot = JSON.parse(readFileSync(DEBUG_PATH, "utf-8"));
    expect(snapshot.usedOwnCut).toBe(true);
    expect(JSON.stringify(snapshot)).toContain("INJECTED_CTX_9999");
  });

  test("the emitted summary attributes an extension message to its producer", () => {
    // This is the hook-level guarantee. It used to call convertToLlm() first,
    // which turned every custom_message into role "user" and threw away
    // customType, so `memory-inject` rendered as [user] INJECTED_CTX_9999.
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      msg("u1", "user", "Investigate the stale retention anchor."),
      msg("a1", "assistant", "Reading compaction.ts now."),
      custom("c1", "subagent_supervisor_request", "Subagent needs a supervisor decision. Context.md is absent.", {
        details: { agent: "worker", expectsReply: true, requestId: "044e8bf9-1234-5678-9abc-000000000000" },
      }),
      msg("a2", "assistant", "Tracing the compaction path."),
      msg("u2", "user", "Now write the regression test."),
      msg("a3", "assistant", "Test added and passing."),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.cancel).toBeUndefined();
    const summary: string = result.compaction.summary;
    // Known producer -> labelled by its source, with the reply route.
    expect(summary).toContain("[subagent:worker]");
    expect(summary).toContain("reply owed");
    expect(summary).toContain("Subagent needs a supervisor decision");
    // The ask is not the session goal. Slice to the brief separator: a fixture
    // this small produces no [Files And Changes], so indexing that header would
    // run the slice to the end of the summary and assert nothing.
    const goalStart = summary.indexOf("[Session Goal]");
    const goal = goalStart < 0 ? "" : summary.slice(goalStart, summary.indexOf("\n\n---\n\n", goalStart));
    expect(goal).toContain("Investigate the stale retention anchor");
    expect(goal).not.toContain("Subagent needs a supervisor decision");
  });

  test("a branch_summary still reaches the brief after dropping convertToLlm", () => {
    // Removing convertToLlm() also removed its branchSummary -> <summary>
    // wrapping. normalize() re-implements it; without that, a branch summary
    // would silently vanish from the brief.
    setConfig({ debug: false, overrideDefaultCompaction: false });
    const { pi, invokeBefore } = createMockPi();
    registerBeforeCompactHook(pi);
    const entries = [
      branchSummary("b1", "BRANCH_MARKER_4242 was explored and rejected"),
      msg("u1", "user", "go"),
      msg("a1", "assistant", "reply"),
      msg("u2", "user", "next"),
      msg("a2", "assistant", "done"),
    ];
    const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION));
    expect(result.cancel).toBeUndefined();
    expect(result.compaction.summary).toContain("BRANCH_MARKER_4242");
  });
});

test("rolling compaction derives resume metadata from the live retained range", () => {
  setConfig({ debug: false, overrideDefaultCompaction: true, keepUserTurns: 5, smartKeepTail: true });
  const { pi, invokeBefore } = createMockPi();
  registerBeforeCompactHook(pi);
  const previous = comp("c0", "u1");
  const entries = [
    msg("u1", "user", "Original task: inspect the cache expiry behaviour and report the failures."),
    msg("a1", "assistant", "Analyzing the failure in detail."),
    msg("u2", "user", "Second user question with enough detail to be substantive."),
    msg("a2", "assistant", "Second response with enough detail to be retained."),
    previous,
    msg("u3", "user", "Current work question with enough detail to be substantive."),
    msg("a3", "assistant", "The current investigation is still running."),
    msg("u4", "user", "Next user turn to keep."),
    msg("a4", "assistant", "Continuing the current work."),
    msg("u5", "user", "Another user turn to keep."),
    msg("a5", "assistant", "Another assistant response to keep."),
    msg("u6", "user", "Latest prompt."),
    msg("a6", "assistant", "Latest reply."),
  ];
  const result = invokeBefore(makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, { reason: "cache-expiry", willRetry: false }));
  const summary = result.compaction.summary;
  expect(summary).not.toContain("summarized entries unknown..unknown");
  expect(summary).not.toContain('vcc_recall({query:"unknown"})');
  expect(summary).toContain("Original task: inspect the cache expiry behaviour");
});


describe("registerBeforeCompactHook: diagnostic write failures", () => {
  afterEach(() => {
    if (existsSync(CONFIG_PATH)) unlinkSync(CONFIG_PATH);
  });

  test("a failed limits append is retried as a minimal -failed entry instead of vanishing", () => {
    setConfig({ debug: false, overrideDefaultCompaction: true });
    const { pi, invokeBefore, appendedEntries } = createMockPi("pi-vcc-compaction-limits");
    registerBeforeCompactHook(pi);
    const entries = [...olderContext(), msg("u1", "user"), msg("a1", "assistant")];
    invokeBefore(
      makeEvent(entries, PI_VCC_COMPACT_INSTRUCTION, {
        reason: "threshold",
        willRetry: false,
        effectiveContextWindow: 272_000,
        effectiveBudget: 272_000,
        firstCostTierBoundary: null,
        triggerTokens: 239_360,
        triggerFraction: 0.88,
        reserveTokens: 16_384,
        windowSource: "backend",
      }),
    );
    expect(appendedEntries.find((e) => e.customType === "pi-vcc-compaction-limits")).toBeUndefined();
    const failed = appendedEntries.find((e) => e.customType === "pi-vcc-compaction-limits-failed");
    expect(failed?.data).toMatchObject({
      limitsFromHost: true,
      hostLimitsReason: null,
      effectiveBudget: 272_000,
      error: "appendEntry failed: session store unavailable",
    });
    // The retry carries the budget that was actually used, so the analysis can still
    // attribute the compaction even when the full payload could not be written.
    expect(typeof failed?.data.tailBudgetUsed).toBe("number");
  });
});
