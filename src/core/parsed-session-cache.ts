import { readFileSync, statSync } from "fs";
import { resolve } from "path";

export type ParsedSessionEntry = any;

type CacheRecord = {
  mtimeMs: number;
  size: number;
  entries: ParsedSessionEntry[];
};

export class ParsedSessionCache {
  private readonly records = new Map<string, CacheRecord>();

  constructor(private readonly maxEntries = 4) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("maxEntries must be a positive integer");
    }
  }

  get size(): number {
    return this.records.size;
  }

  load(sessionFile: string): ParsedSessionEntry[] {
    const absolutePath = resolve(sessionFile);
    const { mtimeMs, size } = statSync(absolutePath);
    const cached = this.records.get(absolutePath);
    if (cached && cached.mtimeMs === mtimeMs && cached.size === size) {
      // Refresh insertion order so this file is the most recently used entry.
      this.records.delete(absolutePath);
      this.records.set(absolutePath, cached);
      return cached.entries;
    }

    const entries: ParsedSessionEntry[] = [];
    const content = readFileSync(absolutePath, "utf-8");
    for (const line of content.split("\n")) {
      if (!line.trim()) continue;
      try { entries.push(JSON.parse(line)); } catch {}
    }

    this.records.delete(absolutePath);
    this.records.set(absolutePath, { mtimeMs, size, entries });
    // Parsed sessions can be very large. Bound retained memory rather than
    // repeating the unbounded per-file cache that previously reached 16 GB RSS.
    while (this.records.size > this.maxEntries) {
      const leastRecentlyUsed = this.records.keys().next().value;
      if (leastRecentlyUsed === undefined) break;
      this.records.delete(leastRecentlyUsed);
    }
    return entries;
  }
}
