import { Agent } from "agents";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  isStepCount,
  isTextUIPart,
  safeValidateUIMessages,
  streamText,
  toUIMessageStream,
} from "ai";
import { blankIncident, type Incident, type IncidentSnapshot } from "../../shared/incident";
import { chatModel, describeChatError } from "../llm/model";
import { chatInstructions, safeTimeZone } from "../llm/prompt";
import { recordTools, type RecordAccess } from "../llm/tools";

/** Whole chat request, history included. */
const MAX_CHAT_BODY_BYTES = 256 * 1024;
/** One message typed by the user. */
const MAX_MESSAGE_CHARS = 4000;
/** Messages of history sent to the model. */
const MAX_HISTORY = 40;
/**
 * Model calls per turn. Llama 3.3 makes one tool call per step, so a message holding five facts
 * takes five steps before the reply; the last step is always the reply.
 */
const MAX_STEPS = 10;

/**
 * One per incident, and the single source of truth for it: the record, the activity feed,
 * reminders and the outbox that keeps Slack, Jira and the web view in step.
 *
 * Routes, under /agents/incident-agent/:id:
 * - GET  /       the record
 * - POST /chat   a chat turn: AI SDK UI messages in, a UI message stream (SSE) out
 */
export class IncidentAgent extends Agent<Env, Incident> {
  initialState: Incident = blankIncident("");

  private readonly record: RecordAccess = {
    read: () => this.state,
    write: (next) => this.setState(next),
  };

  onStart() {
    if (this.state.id !== this.name) this.setState({ ...this.state, id: this.name });
  }

  async onRequest(request: Request): Promise<Response> {
    const path = subPath(request);
    if (path === "") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      const snapshot: IncidentSnapshot = { agent: "IncidentAgent", id: this.name, state: this.state };
      return Response.json(snapshot);
    }
    if (path === "chat") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.chat(request);
    }
    return new Response("Not found", { status: 404 });
  }

  private async chat(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_CHAT_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { messages: rawMessages, timeZone } = (body.value ?? {}) as { messages?: unknown; timeZone?: unknown };

    const validated = await safeValidateUIMessages({ messages: rawMessages });
    if (!validated.success) return plainText("The chat request was malformed.", 400);
    const messages = validated.data.slice(-MAX_HISTORY);

    const last = messages.at(-1);
    if (last?.role !== "user") return plainText("The last message must come from the user.", 400);
    const typed = last.parts.filter(isTextUIPart).reduce((n, part) => n + part.text.length, 0);
    if (typed > MAX_MESSAGE_CHARS) {
      return plainText(
        `Your message is ${typed.toLocaleString("en-US")} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. Shorten it and send it again.`,
        413,
      );
    }

    const result = streamText({
      model: chatModel(this.env),
      instructions: chatInstructions(this.state, new Date(), safeTimeZone(timeZone)),
      messages: await convertToModelMessages(messages),
      tools: recordTools(this.record, { source: "web" }),
      stopWhen: isStepCount(MAX_STEPS),
      // However many tools it calls, the turn ends in words.
      prepareStep: ({ stepNumber }) => (stepNumber >= MAX_STEPS - 1 ? { toolChoice: "none" } : undefined),
      temperature: 0.2,
      maxOutputTokens: 1024,
      timeout: { totalMs: 90_000 },
      abortSignal: request.signal,
    });

    return createUIMessageStreamResponse({
      stream: toUIMessageStream({
        stream: result.stream,
        originalMessages: messages,
        onError: describeChatError,
      }),
    });
  }
}

/** The part of the path after /agents/incident-agent/:id, without slashes: "" or "chat". */
function subPath(request: Request): string {
  return new URL(request.url).pathname.split("/").slice(4).filter(Boolean).join("/");
}

async function readJson(
  request: Request,
  maxBytes: number,
): Promise<{ ok: true; value: unknown } | { ok: false; status: number; error: string }> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > maxBytes) return { ok: false, status: 413, error: "The conversation is too long to send." };
  const text = await request.text();
  if (text.length > maxBytes) return { ok: false, status: 413, error: "The conversation is too long to send." };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    return { ok: false, status: 400, error: "The chat request wasn't valid JSON." };
  }
}

function plainText(message: string, status: number): Response {
  return new Response(message, { status, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function methodNotAllowed(allow: string): Response {
  return new Response("Method not allowed", { status: 405, headers: { allow } });
}
