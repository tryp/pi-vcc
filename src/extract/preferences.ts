import type { NormalizedBlock } from "../types";
import { stripInjectedNotices } from "../core/filter-noise";
import { clip, nonEmptyLines } from "../core/content";

// Tightened patterns: require a clear preference construction, not bare keywords.
const PREF_PATTERNS = [
  /\bprefer(?:s|red|ring)?\s+\w/i,
  /\bdon'?t want\b/i,
  /\balways (?:use|do|run|prefer|keep|make|format|write|add|set|put|prefix|start|include|append)\b/i,
  /\bnever (?:use|do|run|push|commit|write|ignore|add|set|put|remove|delete|include|deploy)\b/i,
  /\bplease (?:use|avoid|keep|make|don'?t|do not|format|write)\b/i,
  /\b(?:style|format|language|naming)\s*[:=]\s*\S/i,
];

const stripLeadingBullet = (line: string): string =>
  line.replace(/^\s*(?:[-*+]|\d+\.)\s+/, "").trim();

/**
 * A hard-wrapped prompt can put the tail of one sentence at the start of the
 * line containing the preference ("change. Prefer ..."). Drop that lowercase
 * fragment so the stored preference starts at its own sentence rather than in
 * the middle of the previous one.
 */
const preferenceText = (line: string): string => {
  const withoutBullet = stripLeadingBullet(line);
  if (!/^[a-z]/.test(withoutBullet)) return withoutBullet;
  const matchIndex = PREF_PATTERNS.reduce((min, pattern) => {
    const match = pattern.exec(withoutBullet);
    return match && match.index < min ? match.index : min;
  }, Number.POSITIVE_INFINITY);
  if (!Number.isFinite(matchIndex)) return withoutBullet;
  const before = withoutBullet.slice(0, matchIndex);
  const boundaries = [...before.matchAll(/[.!?]\s+/g)];
  const last = boundaries.at(-1);
  if (!last || last.index === undefined) return withoutBullet;
  const sentence = withoutBullet.slice(last.index + last[0].length).trim();
  return sentence || withoutBullet;
};

export const extractPreferences = (blocks: NormalizedBlock[]): string[] => {
  const prefs: string[] = [];
  const seen = new Set<string>();

  for (const b of blocks) {
    if (b.kind !== "user") continue;

    // Callback and job-progress notices are injected as user turns; a preference
    // must come from something the operator wrote, not from the agent's own
    // scheduling chatter.
    const text = stripInjectedNotices(b.text);
    if (!text) continue;

    let perBlock = 0;
    for (const line of nonEmptyLines(text)) {
      const raw = line.trim();
      if (!raw || raw.length < 5) continue;
      if (!PREF_PATTERNS.some((p) => p.test(raw))) continue;
      const candidate = preferenceText(raw);
      if (!candidate || candidate.length < 5 || candidate.length > 200) continue;
      // Reject questions.
      if (candidate.endsWith("?") || candidate.includes("?...")) continue;

      const clipped = clip(candidate, 200);
      const key = clipped.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      prefs.push(clipped);

      // Cap per user block to avoid pasting long rule lists as many prefs.
      if (++perBlock >= 1) break;
    }
  }

  return prefs.slice(0, 10);
};

/**
 * Remove preferences that duplicate goals (case-insensitive, trimmed).
 * Called by `buildSections` so that the two sections do not overlap.
 */
export const dedupPreferencesAgainstGoals = (
  prefs: string[],
  goals: string[],
): string[] => {
  const norm = (s: string) => s.trim().toLowerCase();
  const goalSet = new Set(goals.map(norm));
  return prefs.filter((p) => !goalSet.has(norm(p)));
};
