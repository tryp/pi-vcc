import { loadAllMessages } from "../src/core/load-messages";

const sessionFile = process.argv[2];
if (!sessionFile) {
  console.error("usage: bun benchmarks/recall-load-messages.ts <session.jsonl> [calls]");
  process.exit(2);
}
const calls = Number(process.argv[3] ?? 5);
if (!Number.isInteger(calls) || calls < 1) throw new Error("calls must be a positive integer");

const durations: number[] = [];
let peakRss = process.memoryUsage().rss;
for (let i = 0; i < calls; i++) {
  const start = performance.now();
  loadAllMessages(sessionFile, false);
  durations.push(performance.now() - start);
  peakRss = Math.max(peakRss, process.memoryUsage().rss);
}
durations.sort((a, b) => a - b);
const percentile = (p: number) => durations[Math.min(durations.length - 1, Math.ceil(p * durations.length) - 1)];
console.log(JSON.stringify({ sessionFile, calls, p50Ms: percentile(0.5), p95Ms: percentile(0.95), peakRssMb: Math.round(peakRss / 1024 / 1024) }, null, 2));
