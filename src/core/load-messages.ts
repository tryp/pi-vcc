import type { Message } from "@earendil-works/pi-ai";
import { ParsedSessionCache } from "./parsed-session-cache";
import { renderMessage, type RenderedEntry } from "./render-entries";

export interface LoadedMessages {
  rendered: RenderedEntry[];
  rawMessages: Message[];
}

const parsedSessionCache = new ParsedSessionCache();

export const loadAllMessages = (
  sessionFile: string,
  full: boolean,
  allowedEntryIds?: Set<string>,
): LoadedMessages => {
  const entries = parsedSessionCache.load(sessionFile);
  const rendered: RenderedEntry[] = [];
  const rawMessages: Message[] = [];

  let messageIndex = 0;
  for (const e of entries) {
    const isMessage = e.type === "message" && e.message;
    if (!isMessage) continue;

    const allowed = !allowedEntryIds || allowedEntryIds.has(e.id);
    if (allowed) {
      rendered.push(renderMessage(e.message, messageIndex, full));
      rawMessages.push(e.message);
    }
    messageIndex++;
  }

  return { rendered, rawMessages };
};
