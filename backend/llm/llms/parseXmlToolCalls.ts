import { v4 as uuidv4 } from "uuid";

import { parseMistralToolCalls } from "@continuedev/shared/tools/systemMessageTools/mistralToolCalls";

import { AssistantChatMessage } from "../../index.js";

// Some local models emit tool calls as XML text instead of native
// tool_calls, e.g.
// <tool_call><function=read><parameter=path>package.json</parameter>
// </function></tool_call>
// Parse those into real tool calls so the agent loop can execute them.
export function parseXmlToolCalls(content: string): {
  text: string;
  toolCalls: NonNullable<AssistantChatMessage["toolCalls"]>;
} {
  const toolCalls: NonNullable<AssistantChatMessage["toolCalls"]> = [];
  const xmlText = content.replace(
    /<tool_call>([\s\S]*?)<\/tool_call>/g,
    (match, inner: string) => {
      const fn = inner.match(
        /<function=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/function>/,
      );
      if (fn) {
        const args: Record<string, string> = {};
        for (const m of fn[2].matchAll(
          /<parameter=([A-Za-z0-9_.-]+)>([\s\S]*?)<\/parameter>/g,
        )) {
          args[m[1]] = m[2].trim();
        }
        toolCalls.push({
          type: "function",
          id: `tc_${uuidv4()}`,
          function: { name: fn[1], arguments: JSON.stringify(args) },
        });
        return "";
      }
      try {
        const parsed = JSON.parse(inner.trim());
        if (parsed?.name) {
          toolCalls.push({
            type: "function",
            id: `tc_${uuidv4()}`,
            function: {
              name: parsed.name,
              arguments: JSON.stringify(
                parsed.arguments ?? parsed.parameters ?? {},
              ),
            },
          });
          return "";
        }
      } catch {
        // Not JSON either; leave the text untouched.
      }
      return match;
    },
  );
  // Mistral text calls ([TOOL_CALLS]name[ARGS]{...}) get the same
  // treatment: parse into real calls, never leak the marker as content.
  const mistral = parseMistralToolCalls(xmlText);
  for (const call of mistral.toolCalls) {
    toolCalls.push({
      type: "function",
      id: `tc_${uuidv4()}`,
      function: { name: call.name, arguments: call.arguments },
    });
  }
  return { text: mistral.text.trim(), toolCalls };
}
