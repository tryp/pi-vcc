import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { DEFAULT_SETTINGS, loadSettings } from "../src/core/settings";

// The tail is the only place an operator instruction survives a compaction
// verbatim (the sections hold extracted fragments, not text), so the default
// keep must be settable rather than hardcoded to one turn.
describe("keepUserTurns setting", () => {
  let dir: string;
  const originalPath = process.env.PI_VCC_CONFIG_PATH;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "pi-vcc-keep-"));
    process.env.PI_VCC_CONFIG_PATH = join(dir, "config.json");
  });

  afterEach(() => {
    if (originalPath === undefined) delete process.env.PI_VCC_CONFIG_PATH;
    else process.env.PI_VCC_CONFIG_PATH = originalPath;
    rmSync(dir, { recursive: true, force: true });
  });

  const write = (value: unknown) =>
    writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify({ keepUserTurns: value }));

  it("defaults to one turn when unset", () => {
    expect(DEFAULT_SETTINGS.keepUserTurns).toBe(1);
    writeFileSync(process.env.PI_VCC_CONFIG_PATH!, JSON.stringify({}));
    expect(loadSettings().keepUserTurns).toBe(1);
  });

  it("honours a configured value", () => {
    write(5);
    expect(loadSettings().keepUserTurns).toBe(5);
  });

  it("accepts zero (compact the whole tail)", () => {
    write(0);
    expect(loadSettings().keepUserTurns).toBe(0);
  });

  it("rejects negative, fractional and non-numeric values with a warning", () => {
    for (const bad of [-1, 1.5, "5", null]) {
      write(bad);
      expect(loadSettings().keepUserTurns).toBe(1);
    }
  });
});
