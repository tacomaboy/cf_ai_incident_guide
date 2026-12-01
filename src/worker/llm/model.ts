import { createAI, CloudflareAIError } from "agents/models/ai-sdk";
import { InvalidToolInputError, NoSuchToolError, wrapLanguageModel } from "ai";

/** The one place the chat model is chosen. */
export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

const RETRIES = 2;
const RETRY_DELAY_MS = 500;

export function chatModel(env: Env) {
  return wrapLanguageModel({
    model: createAI({ binding: env.AI })(CHAT_MODEL),
    middleware: {
      specificationVersion: "v4",
      // Retried here because these fail before any output, so a retry can't repeat anything.
      wrapGenerate: ({ doGenerate }) => withRetry(doGenerate),
      wrapStream: ({ doStream }) => withRetry(doStream),
    },
  });
}

/**
 * Retries a model call that failed before it produced anything, when the failure looks
 * transient: Workers AI's own retryable errors, and calls where the binding returned no
 * response at all (seen locally as "Cannot read properties of undefined (reading 'get')"
 * inside the Agents SDK, about one call in fifteen).
 */
async function withRetry<T>(call: () => PromiseLike<T>): Promise<T> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= RETRIES || !isTransient(error)) throw error;
      console.warn(`model call failed, retrying (${attempt + 1}/${RETRIES})`, error instanceof Error ? error.message : error);
      await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
    }
  }
}

function isTransient(error: unknown): boolean {
  if (!(error instanceof CloudflareAIError)) return false;
  if (error.code === "rate-limit" || error.code === "provider-error" || error.code === "gateway-error") return true;
  return error.code === "unknown" && error.status === undefined;
}

/**
 * Turns a failure during a chat reply into the sentence the user sees in the chat.
 * Tool-input errors go back to the model verbatim, so it can correct its own call.
 */
export function describeChatError(error: unknown): string {
  if (InvalidToolInputError.isInstance(error) || NoSuchToolError.isInstance(error)) {
    return error.message;
  }
  console.error("chat error", error);
  if (error instanceof CloudflareAIError) {
    switch (error.code) {
      case "rate-limit":
        return "Workers AI is rate limiting requests right now. Wait a few seconds, then send your message again.";
      case "auth":
        return "The Guide couldn't reach Workers AI: the AI binding isn't authorized. Check that Wrangler is signed in (npx wrangler login).";
      case "not-found":
        return `The model ${CHAT_MODEL} isn't available on Workers AI.`;
      default:
        return "Workers AI couldn't produce a reply just now. Send your message again.";
    }
  }
  if (error instanceof Error && error.name === "TimeoutError") {
    return "The reply took too long and was stopped. Send your message again.";
  }
  return "Something went wrong while writing the reply. Send your message again.";
}
