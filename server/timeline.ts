/**
 * Keeps agent timelines light for the browser: long reasoning and long tool output are clipped in
 * the list (the full tool call can be fetched when it is opened). Some agents write half a megabyte
 * of thinking or command output into 150 entries, which made every chat slow to open.
 */
type Any = Record<string, any>;

/** Characters kept from one long text in the list. */
export const CLIP_AT = 6000;
const TOOL_FIELDS = ["output", "content", "unifiedDiff", "oldString", "newString", "result", "log", "text"];

/** Full tool calls by `${hostId}:${agentId}:${callId}`, most recent last, for the "전체 보기" button. */
const full = new Map<string, Any>();
const FULL_MAX = 400;

function remember(key: string, item: Any): void {
  full.delete(key);
  full.set(key, item);
  while (full.size > FULL_MAX) full.delete(full.keys().next().value as string);
}

/** Keeps the start and the end, which is where commands and their results usually say the most. */
export function clipText(text: string, at = CLIP_AT): string {
  if (text.length <= at) return text;
  const head = Math.floor(at * 0.4);
  const tail = at - head;
  return `${text.slice(0, head)}\n\n… (${(text.length - at).toLocaleString("en-US")}자 생략) …\n\n${text.slice(-tail)}`;
}

/** Returns a slimmed copy of one timeline item; `clipped` holds the original lengths. */
export function slimItem(hostId: string, agentId: string, item: Any): Any {
  if (!item || typeof item !== "object") return item;
  if (item.type === "reasoning" && typeof item.text === "string" && item.text.length > CLIP_AT) {
    return { ...item, text: clipText(item.text), clipped: { text: item.text.length } };
  }
  if (item.type === "tool_call" && item.detail && typeof item.detail === "object") {
    const clipped: Record<string, number> = {};
    const detail: Any = { ...item.detail };
    for (const f of TOOL_FIELDS)
      if (typeof detail[f] === "string" && detail[f].length > CLIP_AT) {
        clipped[f] = detail[f].length;
        detail[f] = clipText(detail[f]);
      }
    if (!Object.keys(clipped).length) return item;
    if (item.callId) remember(`${hostId}:${agentId}:${item.callId}`, item);
    return { ...item, detail, clipped };
  }
  return item;
}

export function slimEntries(hostId: string, agentId: string, entries: Any[]): Any[] {
  return (entries ?? []).map((e) => (e?.item ? { ...e, item: slimItem(hostId, agentId, e.item) } : e));
}

export function fullToolCall(hostId: string, agentId: string, callId: string): Any | undefined {
  return full.get(`${hostId}:${agentId}:${callId}`);
}
