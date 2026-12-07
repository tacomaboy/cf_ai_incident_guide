import { expect, it, vi } from "vitest";
import { blankIncident, type ImpactMetrics } from "../../shared/incident";
import { writeAnalysis } from "./workflow-prompts";

const impact: ImpactMetrics = {
  failedRequests: 1240, requests: 6880, percentAffected: 18, minutes: 21,
  from: "2026-12-06T14:01:00.000Z", to: "2026-12-06T14:22:00.000Z",
  worker: "acme-checkout", source: "logs", sampled: true, simulated: true,
};

it.each([impact, undefined])("passes the measured impact or its absence to the analysis model (%j)", async (impactMetrics) => {
  const run = vi.fn(async (_model: string, _input: unknown) => Response.json({
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 1_780_000_000,
    model: "fake",
    choices: [{ index: 0, message: { role: "assistant", content: "## Summary\nCheckout failed." }, finish_reason: "stop" }],
    usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
  }));
  const env = { AI: { run } } as unknown as Env;
  const incident = { ...blankIncident("inc-test"), impactMetrics };
  expect(await writeAnalysis(env, incident, {})).toBe("## Summary\nCheckout failed.");
  const { messages } = run.mock.calls[0]![1] as { messages: { role: string; content: string }[] };
  const instructions = messages.find((message) => message.role === "system")!.content;
  const prompt = messages.find((message) => message.role === "user")!.content;
  // The sentence code wrote, as the postmortem's Impact section shows it: nothing raw to add up or reword.
  expect(JSON.parse(prompt.slice("Incident record:\n".length)).impactFromMetrics).toBe(
    impactMetrics ? "1,240 of 6,880 requests failed (18.0%) over 21 min. Source: Workers Logs, sampled, simulated." : "not measured",
  );
  expect(instructions).toContain("quote these numbers exactly and never compute others");
});
