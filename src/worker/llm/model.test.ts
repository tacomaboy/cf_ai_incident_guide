import { describe, expect, it } from "vitest";
import { oneToolCallPerMessage } from "./model";

type Prompt = Parameters<typeof oneToolCallPerMessage>[0];

const call = (id: string, toolName: string) => ({ type: "tool-call" as const, toolCallId: id, toolName, input: {} });
const result = (id: string, toolName: string) => ({
  type: "tool-result" as const,
  toolCallId: id,
  toolName,
  output: { type: "json" as const, value: { ok: true } },
});

/** Each message as its role and the ids (or part types) it holds. */
function shape(prompt: Prompt): string[] {
  return prompt.map((message) =>
    typeof message.content === "string"
      ? message.role
      : `${message.role}[${message.content.map((part) => ("toolCallId" in part ? part.toolCallId : part.type)).join(",")}]`,
  );
}

describe("oneToolCallPerMessage", () => {
  it("splits a message holding two tool calls into one call and its result at a time", () => {
    const prompt: Prompt = [
      { role: "system", content: "instructions" },
      { role: "user", content: [{ type: "text", text: "Search is timing out." }] },
      { role: "assistant", content: [{ type: "text", text: "" }, call("a", "set_severity"), call("b", "assign_role")] },
      { role: "tool", content: [result("a", "set_severity"), result("b", "assign_role")] },
      { role: "assistant", content: [call("c", "set_service")] },
      { role: "tool", content: [result("c", "set_service")] },
      { role: "user", content: [{ type: "text", text: "Priya is" }] },
    ];
    expect(shape(oneToolCallPerMessage(prompt))).toEqual([
      "system",
      "user[text]",
      "assistant[text,a]",
      "tool[a]",
      "assistant[b]",
      "tool[b]",
      "assistant[c]",
      "tool[c]",
      "user[text]",
    ]);
  });

  it("leaves a history of single calls unchanged", () => {
    const prompt: Prompt = [
      { role: "user", content: [{ type: "text", text: "Checkout is down." }] },
      { role: "assistant", content: [call("a", "set_service")] },
      { role: "tool", content: [result("a", "set_service")] },
      { role: "assistant", content: [{ type: "text", text: "Who is running the incident?" }] },
    ];
    expect(oneToolCallPerMessage(prompt)).toEqual(prompt);
  });

  it("keeps a call whose result is missing, without inventing one", () => {
    const prompt: Prompt = [
      { role: "assistant", content: [call("a", "set_severity"), call("b", "assign_role")] },
      { role: "tool", content: [result("a", "set_severity")] },
    ];
    expect(shape(oneToolCallPerMessage(prompt))).toEqual(["assistant[a]", "tool[a]", "assistant[b]"]);
  });
});
