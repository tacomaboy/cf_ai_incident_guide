import { createAI, CloudflareAIError } from "agents/models/ai-sdk";
import { InvalidToolInputError, NoSuchToolError, RetryError, wrapLanguageModel } from "ai";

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
 * Retries a model call that failed before it produced anything because the binding returned no
 * response at all (seen locally as "Cannot read properties of undefined (reading 'get')" inside
 * the Agents SDK, about one call in fifteen). The AI SDK already retries Workers AI's own
 * retryable errors, such as rate limits, so retrying those here too would multiply the calls.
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
  return error instanceof CloudflareAIError && error.code === "unknown" && error.status === undefined;
}

/** The error underneath the AI SDK's retry wrapper, if there is one. */
function rootError(error: unknown): unknown {
  return RetryError.isInstance(error) ? (error.lastError ?? error) : error;
}

/** Workers AI's answer when the account's free daily allocation (10,000 neurons) is used up. */
function isDailyQuotaExhausted(error: CloudflareAIError): boolean {
  return /daily free allocation|neurons/i.test(`${error.message} ${error.responseBody ?? ""}`);
}

/**
 * Turns a failure during a chat reply into the sentence the user sees in the chat.
 * Tool-input errors go back to the model verbatim, so it can correct its own call.
 */
export function describeChatError(thrown: unknown): string {
  if (InvalidToolInputError.isInstance(thrown) || NoSuchToolError.isInstance(thrown)) {
    return thrown.message;
  }
  console.error("chat error", thrown);
  const error = rootError(thrown);
  if (error instanceof CloudflareAIError) {
    switch (error.code) {
      case "rate-limit":
        if (isDailyQuotaExhausted(error)) {
          return "This Cloudflare account has used up its free daily Workers AI allowance, so the Guide can't reply until it resets at midnight UTC (or the account moves to the Workers Paid plan).";
        }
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
