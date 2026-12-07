/**
 * The `#N` index space, in one place.
 *
 * `vcc_recall` numbers every `type: "message"` entry in the session file,
 * counting all of them, with `#0` the first. A compaction summary that numbered
 * its own selected window from zero therefore emitted refs that, once read back
 * through recall, pointed at unrelated operations -- from the second compaction
 * on, and on any session holding abandoned branches.
 *
 * The rule lives here so the writer and the reader cannot drift: both call
 * `isCountedMessageEntry`, and the summary path maps entry id -> index with
 * `buildGlobalIndexById`.
 */

/**
 * Whether an entry occupies a `#N` slot. Kept deliberately identical to the
 * loop in `loadAllMessages`: an entry counts when it is a message entry and
 * carries a message. Branch summaries, custom entries, compactions and labels
 * take no slot.
 */
export const isCountedMessageEntry = (entry: unknown): boolean => {
  const e = entry as { type?: unknown; message?: unknown } | null | undefined;
  return Boolean(e && e.type === "message" && e.message);
};

/** Map entry id -> `#N`, for every counted entry in session order. */
export const buildGlobalIndexById = (entries: readonly unknown[]): Map<string, number> => {
  const byId = new Map<string, number>();
  let index = 0;
  for (const entry of entries) {
    if (!isCountedMessageEntry(entry)) continue;
    const id = (entry as { id?: unknown }).id;
    if (typeof id === "string") byId.set(id, index);
    index++;
  }
  return byId;
};

/**
 * The `#N` for each supplied message position, given the entry each message
 * came from. A message whose entry is not in the map gets `undefined`, which
 * renders as no ref rather than a window-relative number.
 */
export const sourceIndicesFor = (
  messageEntryIds: readonly (string | undefined)[],
  byId: Map<string, number>,
): Array<number | undefined> =>
  messageEntryIds.map((id) => (id === undefined ? undefined : byId.get(id)));
