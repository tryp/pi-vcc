import { readFileSync, statSync } from "fs";
import { resolve } from "path";

export type ParsedSessionEntry = any;

type CacheRecord = {
  mtimeMs: number;
  size: number;
  entries: ParsedSessionEntry[];
};

/**
 * Parse a JSONL session file, one line at a time.
 *
 * `content.split("\n")` would keep every line alive at once, which on the
 * largest observed session (565 MB) means a second copy of the whole file as
 * short-lived strings before any of it is parsed. Walking the string with
 * `indexOf` keeps only one slice live at a time, so the peak stays close to the
 * file plus the parsed entries rather than a multiple of the file.
 */
const parseLines = (content: string): ParsedSessionEntry[] => {
  const entries: ParsedSessionEntry[] = [];
  let start = 0;
  while (start < content.length) {
    let end = content.indexOf("\n", start);
    if (end < 0) end = content.length;
    const line = content.slice(start, end);
    start = end + 1;
    if (!line.trim()) continue;
    try {
      entries.push(JSON.parse(line));
    } catch {
      // A torn or malformed line is skipped, matching the previous behaviour.
    }
  }
  return entries;
};

/**
 * LRU cache of parsed session files, bounded by BOTH entry count and retained
 * source bytes.
 *
 * The byte bound is the one that matters: an entry-count bound alone lets four
 * 565 MB sessions retain multiple gigabytes, and this project has already paid
 * for an unbounded per-file cache (16 GB RSS over 1,513 files). The budget is
 * expressed in source bytes because that is what the file's stat gives us
 * cheaply; parsed entries cost more than their source, so the real ceiling is a
 * multiple of it, and the constant is deliberately conservative.
 */
export class ParsedSessionCache {
  private readonly records = new Map<string, CacheRecord>();
  private readonly maxEntries: number;
  private readonly maxTotalSourceBytes: number;

  constructor(maxEntries = 4, maxTotalSourceBytes = 256 * 1024 * 1024) {
    if (!Number.isInteger(maxEntries) || maxEntries < 1) {
      throw new Error("maxEntries must be a positive integer");
    }
    if (!Number.isFinite(maxTotalSourceBytes) || maxTotalSourceBytes <= 0) {
      throw new Error("maxTotalSourceBytes must be a positive number");
    }
    this.maxEntries = maxEntries;
    this.maxTotalSourceBytes = maxTotalSourceBytes;
  }

  get size(): number {
    return this.records.size;
  }

  /** Total source bytes currently retained, for tests and diagnostics. */
  get retainedSourceBytes(): number {
    let total = 0;
    for (const record of this.records.values()) total += record.size;
    return total;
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

    const entries = parseLines(readFileSync(absolutePath, "utf-8"));

    this.records.delete(absolutePath);
    this.records.set(absolutePath, { mtimeMs, size, entries });
    while (this.records.size > this.maxEntries) {
      const leastRecentlyUsed = this.records.keys().next().value;
      if (leastRecentlyUsed === undefined) break;
      this.records.delete(leastRecentlyUsed);
    }
    // Evict by bytes after evicting by count: a single session over the whole
    // budget still needs to be cached for the current call, so eviction stops at
    // the newest record rather than emptying the cache under the caller.
    while (this.retainedSourceBytes > this.maxTotalSourceBytes && this.records.size > 1) {
      const leastRecentlyUsed = this.records.keys().next().value;
      if (leastRecentlyUsed === undefined) break;
      this.records.delete(leastRecentlyUsed);
    }
    return entries;
  }
}
