import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { registerRecallTool } from "../src/tools/recall";

const userMsg = (id: string, content: string) => ({
  type: "message",
  id,
  message: { role: "user", content },
});

let dirCount = 0;
const makeSession = (contents: string[]) => {
  const dir = mkdtempSync(join(tmpdir(), `pi-vcc-recall-budget-${dirCount++}-`));
  const file = join(dir, "session.jsonl");
  const ids = contents.map((_, i) => `m${i}`);
  writeFileSync(file, contents.map((content, i) => JSON.stringify(userMsg(ids[i], content))).join("\n") + "\n", "utf8");
  return { dir, file, ids };
};

const register = () => {
  let tool: any;
  registerRecallTool({ registerTool: (t: any) => { tool = t; } } as any);
  return tool;
};

const invoke = async (file: string, ids: string[], params: Record<string, unknown>) => {
  const tool = register();
  const result = await tool.execute("tool-call", params, undefined, undefined, {
    sessionManager: {
      getSessionFile: () => file,
      getBranch: () => ids.map((id) => ({ id })),
      getEntries: () => ids.map((id) => ({ id })),
    },
  });
  return result.content[0].text as string;
};

const byteLength = (text: string) => new TextEncoder().encode(text).byteLength;

describe("vcc_recall byte budgets", () => {
  it("truncates a large search hit at a line boundary with a machine-visible refinement notice", async () => {
    const { dir, file, ids } = makeSession([`budget_marker\n${"x".repeat(25_000)}\nlast-line`]);
    try {
      const output = await invoke(file, ids, { query: "budget_marker" });
      expect(output).toContain("[truncated: withheld");
      expect(output).toContain("chars across");
      expect(output).toContain('narrower query, mode:"touched", or #N:path');
      expect(output).not.toContain("last-line");
      expect(byteLength(output)).toBeLessThanOrEqual(20 * 1024);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("leaves a small search hit untouched", async () => {
    const { dir, file, ids } = makeSession(["budget_marker small content"]);
    try {
      const output = await invoke(file, ids, { query: "budget_marker" });
      expect(output).toContain("budget_marker small content");
      expect(output).not.toContain("[truncated:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects expand requests above the index cap with the limit and requested count", async () => {
    const { dir, file, ids } = makeSession(Array.from({ length: 21 }, (_, i) => `entry ${i}`));
    try {
      const output = await invoke(file, ids, { expand: Array.from({ length: 21 }, (_, i) => i) });
      expect(output).toContain("limit is 20, requested 21");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("expands indices within the cap", async () => {
    const { dir, file, ids } = makeSession(["first entry", "second entry"]);
    try {
      const output = await invoke(file, ids, { expand: [0, 1] });
      expect(output).toContain("first entry");
      expect(output).toContain("second entry");
      expect(output).not.toContain("[truncated:");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps many expanded results under the overall response cap", async () => {
    const { dir, file, ids } = makeSession(Array.from({ length: 20 }, (_, i) => `entry ${i}\n${"x".repeat(18_000)}`));
    try {
      const output = await invoke(file, ids, { expand: Array.from({ length: 20 }, (_, i) => i) });
      expect(byteLength(output)).toBeLessThanOrEqual(48 * 1024);
      expect(output).toContain("[truncated: withheld");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
