import { describe, it, expect } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, utimesSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { loadAllMessages } from "../src/core/load-messages";
import { ParsedSessionCache } from "../src/core/parsed-session-cache";

describe("loadAllMessages", () => {
  it("loads all message entries when no lineage filter is provided", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-load-all-"));
    const file = join(dir, "session.jsonl");
    try {
      const lines = [
        JSON.stringify({ type: "session", id: "s1" }),
        JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "u1" } }),
        JSON.stringify({ type: "custom", id: "c1", customType: "x", data: {} }),
        JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: [{ type: "text", text: "a1" }] } }),
        JSON.stringify({ type: "message", id: "m3", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "ok" }] } }),
      ];
      writeFileSync(file, lines.join("\n") + "\n", "utf8");

      const loaded = loadAllMessages(file, false);
      expect(loaded.rendered).toHaveLength(3);
      expect(loaded.rawMessages).toHaveLength(3);
      expect(loaded.rendered.map((e) => e.index)).toEqual([0, 1, 2]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reuses parsed entries for an unchanged stat key", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-cache-hit-"));
    const file = join(dir, "session.jsonl");
    try {
      writeFileSync(file, JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "u1" } }), "utf8");
      const cache = new ParsedSessionCache();
      const first = cache.load(file);
      const second = cache.load(file);
      expect(second).toBe(first);
      const firstLoaded = loadAllMessages(file, false);
      const secondLoaded = loadAllMessages(file, false);
      expect(secondLoaded).toEqual(firstLoaded);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates when file size changes", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-cache-size-"));
    const file = join(dir, "session.jsonl");
    try {
      writeFileSync(file, JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "u1" } }), "utf8");
      const cache = new ParsedSessionCache();
      const first = cache.load(file);
      writeFileSync(file, JSON.stringify({ type: "message", id: "m2", message: { role: "user", content: "longer" } }), "utf8");
      const second = cache.load(file);
      expect(second).not.toBe(first);
      expect(second[0].id).toBe("m2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("invalidates when mtime changes without a size change", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-cache-mtime-"));
    const file = join(dir, "session.jsonl");
    try {
      const firstContent = JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "u1" } });
      const secondContent = JSON.stringify({ type: "message", id: "m2", message: { role: "user", content: "u2" } });
      expect(secondContent.length).toBe(firstContent.length);
      writeFileSync(file, firstContent, "utf8");
      const cache = new ParsedSessionCache();
      const first = cache.load(file);
      writeFileSync(file, secondContent, "utf8");
      utimesSync(file, new Date(1_000_000), new Date(1_000_000));
      const second = cache.load(file);
      expect(second).not.toBe(first);
      expect(second[0].id).toBe("m2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("evicts least-recently-used entries at the configured bound", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-cache-lru-"));
    try {
      const cache = new ParsedSessionCache(2);
      const files = ["a", "b", "c"].map((name) => join(dir, `${name}.jsonl`));
      for (const [index, file] of files.entries()) writeFileSync(file, JSON.stringify({ id: index }), "utf8");
      const first = cache.load(files[0]);
      cache.load(files[1]);
      cache.load(files[0]);
      cache.load(files[2]);
      expect(cache.size).toBe(2);
      expect(cache.load(files[0])).toBe(first);
      expect(cache.size).toBe(2);
      expect(cache.load(files[1])).not.toBe(first);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("filters messages by allowed lineage entry IDs and preserves original message index", () => {
    const dir = mkdtempSync(join(tmpdir(), "pi-vcc-load-filter-"));
    const file = join(dir, "session.jsonl");
    try {
      const lines = [
        JSON.stringify({ type: "message", id: "m1", message: { role: "user", content: "u1" } }),
        JSON.stringify({ type: "message", id: "m2", message: { role: "assistant", content: [{ type: "text", text: "a1" }] } }),
        JSON.stringify({ type: "message", id: "m3", message: { role: "user", content: "u2" } }),
      ];
      writeFileSync(file, lines.join("\n") + "\n", "utf8");

      const loaded = loadAllMessages(file, false, new Set(["m2"]));
      expect(loaded.rendered).toHaveLength(1);
      expect(loaded.rawMessages).toHaveLength(1);
      expect(loaded.rendered[0].index).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
