import type { ToolCall } from "@/hooks/useChatSocket";
import { formatToolName, toolCallState } from "@/lib/formatters";

/**
 * What the run strip says while a tool is in flight: a short verb phrase
 * instead of the raw tool name. Keys are `formatToolName` output (lowercase,
 * spaces). Anything unknown falls back to `FALLBACK`, never to the raw name,
 * so a new tool degrades to a neutral label rather than to noise.
 */
const ACTIVITY: Record<string, string> = {
  "get portfolio overview": "Reading portfolio",
  "get prices": "Fetching prices",
  "get market data": "Reading candles",
  "run code": "Running analysis",
  "search history": "Searching history",
  "search swaps": "Searching swaps",
  "list executors": "Checking executors",
  "get executor": "Checking executor",
  "stop executor": "Stopping executor",
  "create position executor": "Placing position",
  "create order executor": "Placing order",
  "create grid executor": "Setting up grid",
  "create dca executor": "Setting up DCA",
  "create lp executor": "Opening LP position",
  "quote swap": "Quoting swap",
  "execute swap": "Executing swap",
  "explore dex pools": "Exploring pools",
  "explore geckoterminal": "Exploring pools",
  "manage bots": "Checking bots",
  "manage controllers": "Reading controllers",
  "manage routines": "Running routine",
  "manage skill": "Reading playbook",
  "manage memory": "Checking memory",
  "manage agents": "Checking agents",
  "manage loops": "Checking loops",
  "control agent": "Controlling agent",
  delegate: "Delegating",
  "send notification": "Sending notification",
  "trading agent journal read": "Reading journal",
  "trading agent journal write": "Writing journal",
};

export const FALLBACK_ACTIVITY = "Working";

/** The label for one call, whatever its state. */
export function toolActivity(title?: unknown): string {
  return ACTIVITY[formatToolName(title)] ?? FALLBACK_ACTIVITY;
}

/** The label for the run right now: the latest call still in flight. */
export function currentActivity(toolCalls: ToolCall[], thinking: boolean): string {
  for (let i = toolCalls.length - 1; i >= 0; i--) {
    if (toolCallState(toolCalls[i].status) === "pending") {
      return toolActivity(toolCalls[i].title);
    }
  }
  return thinking ? "Thinking" : FALLBACK_ACTIVITY;
}
