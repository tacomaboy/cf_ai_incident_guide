import { createAI, CloudflareAIError } from "agents/models/ai-sdk";
import { InvalidToolInputError, NoSuchToolError } from "ai";

/** The one place the chat model is chosen. */
export const CHAT_MODEL = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";

export function chatModel(env: Env) {
  return createAI({ binding: env.AI })(CHAT_MODEL);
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
