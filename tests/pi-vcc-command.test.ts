import { describe, expect, test, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerPiVccCommand } from "../src/commands/pi-vcc";
import { PI_VCC_COMPACT_INSTRUCTION, registerBeforeCompactHook } from "../src/hooks/before-compact";

// The hook reads the user's pi-vcc config at call time, and these cases assert
// exact kept-turn counts. Pin the config so a developer's `keepUserTurns`
// setting cannot decide whether the suite passes.
const originalConfigPath = process.env.PI_VCC_CONFIG_PATH;
let configDir: string;

const useConfig = (cfg: Record<string, unknown>) => {
  writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify(cfg));
};

beforeAll(() => {
  configDir = mkdtempSync(join(tmpdir(), "pi-vcc-cmd-"));
  process.env.PI_VCC_CONFIG_PATH = join(configDir, "config.json");
  useConfig({ keepUserTurns: 1 });
});

afterAll(() => {
  if (originalConfigPath === undefined) delete process.env.PI_VCC_CONFIG_PATH;
  else process.env.PI_VCC_CONFIG_PATH = originalConfigPath;
  rmSync(configDir, { recursive: true, force: true });
});

type CompactOptions = {
  customInstructions?: string;
  onComplete?: () => void;
  onError?: (err: Error) => void;
};

function createHarness(sendUserMessage?: (content: string | unknown[]) => unknown) {
  let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const compactCalls: CompactOptions[] = [];
  const notifyCalls: Array<{ msg: string; level: string }> = [];
  const userMessages: Array<string | unknown[]> = [];

  const pi = {
    registerCommand: (name: string, command: { handler: typeof handler }) => {
      expect(name).toBe("pi-vcc");
      handler = command.handler;
    },
    sendUserMessage: sendUserMessage ?? ((content: string | unknown[]) => {
      userMessages.push(content);
    }),
  } as any;

  const ctx = {
    compact: (options: CompactOptions) => {
      compactCalls.push(options);
    },
    ui: {
      notify: (msg: string, level: string) => {
        notifyCalls.push({ msg, level });
      },
    },
  };

  registerPiVccCommand(pi);

  return {
    invoke: async (args = "") => handler!(args, ctx),
    compactCalls,
    notifyCalls,
    userMessages,
  };
}

describe("registerPiVccCommand", () => {
  test("uses the pi-vcc compaction marker", async () => {
    const { invoke, compactCalls } = createHarness();

    await invoke();

    expect(compactCalls).toHaveLength(1);
    expect(compactCalls[0].customInstructions).toBe(PI_VCC_COMPACT_INSTRUCTION);
  });

  test("parses keep token at the start of args and strips it from the prompt", async () => {
    const { invoke, compactCalls, userMessages } = createHarness();

    await invoke("keep:3   continue  ");

    expect(compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:3`);
    compactCalls[0].onComplete?.();
    expect(userMessages).toEqual(["continue"]);
  });

  test("parses keep token at the end of args and strips it from the prompt", async () => {
    const { invoke, compactCalls, userMessages } = createHarness();

    await invoke("  continue   keep:2");

    expect(compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:2`);
    compactCalls[0].onComplete?.();
    expect(userMessages).toEqual(["continue"]);
  });

  test("parses a lone keep token without sending a follow-up prompt", async () => {
    const { invoke, compactCalls, userMessages } = createHarness();

    await invoke("keep:4");

    expect(compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:4`);
    compactCalls[0].onComplete?.();
    expect(userMessages).toHaveLength(0);
  });

  test("sends trailing prompt as a user message after successful compaction", async () => {
    const { invoke, compactCalls, userMessages } = createHarness();

    await invoke("  continue  ");

    expect(userMessages).toHaveLength(0);
    compactCalls[0].onComplete?.();

    expect(userMessages).toEqual(["continue"]);
  });

  test("schedules metric notify even when /pi-vcc follow-up starts immediately", async () => {
    let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
    let beforeHandler: ((event: any, ctx: any) => any) | undefined;
    const compactCalls: CompactOptions[] = [];
    const notifyCalls: Array<{ msg: string; level: string }> = [];
    const userMessages: Array<string | unknown[]> = [];

    const pi = {
      registerCommand: (name: string, command: { handler: typeof commandHandler }) => {
        expect(name).toBe("pi-vcc");
        commandHandler = command.handler;
      },
      on: (eventName: string, h: (event: any, ctx: any) => any) => {
        if (eventName === "session_before_compact") beforeHandler = h;
      },
      sendUserMessage: (content: string | unknown[]) => {
        userMessages.push(content);
        return new Promise(() => {});
      },
    } as any;

    const ctx = {
      compact: (options: CompactOptions) => {
        compactCalls.push(options);
      },
      ui: {
        notify: (msg: string, level: string) => {
          notifyCalls.push({ msg, level });
        },
      },
    };

    registerBeforeCompactHook(pi);
    registerPiVccCommand(pi);
    await commandHandler!("continue", ctx);
    beforeHandler!({
      type: "session_before_compact",
      customInstructions: compactCalls[0].customInstructions,
      branchEntries: [
        { id: "m1", type: "message", message: { role: "user", content: "one" } },
        { id: "m2", type: "message", message: { role: "assistant", content: "reply one" } },
        { id: "m3", type: "message", message: { role: "user", content: "two" } },
        { id: "m4", type: "message", message: { role: "assistant", content: "reply two" } },
      ],
      preparation: {
        previousSummary: undefined,
        fileOps: { read: [], written: [], edited: [] },
        tokensBefore: 1000,
      },
      signal: new AbortController().signal,
    }, ctx);

    compactCalls[0].onComplete?.();
    expect(userMessages).toEqual(["continue"]);
    expect(notifyCalls).toEqual([]);

    await new Promise((resolve) => setTimeout(resolve, 550));
    expect(notifyCalls.some((call) => call.msg.startsWith("pi-vcc: kept 1/2 turns,"))).toBe(true);
  });

  // A configured default keep larger than the available turns must degrade to
  // what exists rather than cancelling the compaction; the setting has to reach
  // the cut, not only the parser.
  test("uses the configured keepUserTurns when the caller passes no keep token", async () => {
    useConfig({ keepUserTurns: 5 });
    try {
      let commandHandler: ((args: string, ctx: any) => Promise<void>) | undefined;
      let beforeHandler: ((event: any, ctx: any) => any) | undefined;
      const compactCalls: CompactOptions[] = [];
      const notifyCalls: Array<{ msg: string; level: string }> = [];

      const pi = {
        registerCommand: (name: string, command: { handler: typeof commandHandler }) => {
          expect(name).toBe("pi-vcc");
          commandHandler = command.handler;
        },
        on: (eventName: string, h: (event: any, ctx: any) => any) => {
          if (eventName === "session_before_compact") beforeHandler = h;
        },
        sendUserMessage: () => new Promise(() => {}),
      } as any;

      const ctx = {
        compact: (options: CompactOptions) => {
          compactCalls.push(options);
        },
        ui: {
          notify: (msg: string, level: string) => {
            notifyCalls.push({ msg, level });
          },
        },
      };

      registerBeforeCompactHook(pi);
      registerPiVccCommand(pi);
      await commandHandler!("", ctx);
      beforeHandler!({
        type: "session_before_compact",
        customInstructions: compactCalls[0].customInstructions,
        branchEntries: [
          { id: "m1", type: "message", message: { role: "user", content: "one" } },
          { id: "m2", type: "message", message: { role: "assistant", content: "reply one" } },
          { id: "m3", type: "message", message: { role: "user", content: "two" } },
          { id: "m4", type: "message", message: { role: "assistant", content: "reply two" } },
        ],
        preparation: {
          previousSummary: undefined,
          fileOps: { read: [], written: [], edited: [] },
          tokensBefore: 1000,
        },
        signal: new AbortController().signal,
      }, ctx);

      compactCalls[0].onComplete?.();
      await new Promise((resolve) => setTimeout(resolve, 550));
      const kept = notifyCalls.find((call) => call.msg.startsWith("pi-vcc: kept "));
      // keep=5 over a two-turn window cannot form a boundary, so the cut
      // falls back to compact-all (documented in buildOwnCut). The point of
      // this case is that the configured default reaches the cut: keep:1
      // reports "kept 1/2".
      expect(kept?.msg).toContain("kept 0/2 turns");
    } finally {
      useConfig({ keepUserTurns: 1 });
    }
  });

  test("handles rejected follow-up send without throwing", async () => {
    const { invoke, compactCalls } = createHarness(() => Promise.reject(new Error("send failed")));

    await invoke("continue");

    expect(() => compactCalls[0].onComplete?.()).not.toThrow();
    await Promise.resolve();
  });

  test("skips follow-up when trailing prompt is empty", async () => {
    const { invoke, compactCalls, userMessages } = createHarness();

    await invoke("   ");
    compactCalls[0].onComplete?.();

    expect(userMessages).toHaveLength(0);
  });

  test("does not send trailing prompt on compaction error", async () => {
    const { invoke, compactCalls, userMessages, notifyCalls } = createHarness();

    await invoke("continue");
    compactCalls[0].onError?.(new Error("Already compacted"));

    expect(userMessages).toHaveLength(0);
    expect(notifyCalls).toEqual([{ msg: "Nothing to compact", level: "warning" }]);
  });

  test("explains Pi's 'session too small' instead of reporting a failure", async () => {
    const { invoke, compactCalls, notifyCalls } = createHarness();

    await invoke("keep:0");
    compactCalls[0].onError?.(new Error("Nothing to compact (session too small)"));

    expect(notifyCalls).toHaveLength(1);
    expect(notifyCalls[0].level).toBe("warning");
    expect(notifyCalls[0].msg).toContain("compaction.keepRecentTokens");
    expect(notifyCalls[0].msg).not.toContain("failed");
  });

  test("normalizes huge keep tokens to a safe integer instruction", async () => {
    const { invoke, compactCalls } = createHarness();

    await invoke("keep:999999999999999999999 continue");

    expect(compactCalls[0].customInstructions).toBe(`${PI_VCC_COMPACT_INSTRUCTION} keep:${Number.MAX_SAFE_INTEGER}`);
  });
});
