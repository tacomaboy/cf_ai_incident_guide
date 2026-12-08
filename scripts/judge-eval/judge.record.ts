import { randomUUID } from "node:crypto";
import { renameSync, rmSync, writeFileSync } from "node:fs";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { test } from "vitest";
import { getPlatformProxy } from "wrangler";
import { askJudge, judgePrompt, JUDGE_MODELS, type JudgeAnswer, type JudgeModelName, type JudgeRequest } from "../../src/worker/llm/judge";
import {
  fingerprintFor, outcomeTable, promptHash, readCases, readRecording, recordingPath, stalePromptIds, type RecordedAnswer, type Recording,
} from "../../src/worker/llm/judge-eval/recording";

const CONCURRENCY = 4;
const TIMEOUT_MS = 20_000;

async function recordCase(env: Pick<Env, "AI">, request: JudgeRequest, model: JudgeModelName): Promise<RecordedAnswer> {
  const prompt = judgePrompt(request);
  const hash = promptHash(prompt);
  const started = performance.now();
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<JudgeAnswer>((_, reject) => {
    timer = setTimeout(() => {
      const error = new Error(`Judge timed out after ${TIMEOUT_MS} ms`);
      reject(error);
      abort.abort(error);
    }, TIMEOUT_MS);
  });
  const elapsed = () => Math.round(performance.now() - started);
  try {
    const answer = await Promise.race([
      deadline, askJudge(env, request, { model, abortSignal: abort.signal, timeoutMs: TIMEOUT_MS }, prompt),
    ]);
    return { answer, prompt: hash, ms: elapsed() };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error), prompt: hash, ms: elapsed() };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The AI binding as getPlatformProxy hands it over, which can only carry plain data: the AI SDK
 * passes an AbortSignal in run()'s options, so it is dropped here (the recorder's own deadline
 * still stops a slow call) and the rest is copied as JSON.
 */
function plainAI(ai: Ai): Ai {
  return new Proxy(ai, {
    get(target, key, receiver) {
      if (key !== "run") return Reflect.get(target, key, receiver);
      return (model: string, input: unknown, options?: Record<string, unknown>) => {
        const { signal: _signal, ...rest } = options ?? {};
        return (target.run as (...args: unknown[]) => Promise<unknown>)(
          model,
          JSON.parse(JSON.stringify(input)),
          options ? JSON.parse(JSON.stringify(rest)) : undefined,
        );
      };
    },
  });
}

function saveRecording(model: JudgeModelName, recording: Recording): void {
  const path = recordingPath(model);
  const temporary = new URL(`./.${model}.${randomUUID()}.tmp`, path);
  try {
    writeFileSync(temporary, `${JSON.stringify(recording, null, 2)}\n`.replace(/\n/g, "\r\n"));
    renameSync(temporary, path);
  } finally {
    rmSync(temporary, { force: true });
  }
}

test("record raw judge answers with Workers AI", async () => {
  const options = process.env.JUDGE_EVAL_OPTIONS;
  if (!options) throw new Error("Run npm run record:judge -- --model gemma|gpt-oss.");
  const { model, all, limit } = JSON.parse(options) as { model: JudgeModelName; all?: boolean; limit?: number };
  if (!Object.hasOwn(JUDGE_MODELS, model)) throw new Error(`Unknown judge model: ${model}`);

  const fingerprint = fingerprintFor(model);
  const existing = readRecording(model, { allowStale: true });
  const cached = existing?.fingerprint === fingerprint ? existing.cases : {};
  const rows = readCases();
  const stale = new Set(stalePromptIds(rows, cached));
  const answers = Object.fromEntries(rows.filter(({ id }) => cached[id] && !stale.has(id)).map(({ id }) => [id, cached[id]!]));
  const scope = rows.filter((row) => all || row.sample);
  if (scope.length === 0) throw new Error("No judge cases found. Run npm run judge:cases.");
  const missing = scope.filter(({ id }) => !answers[id]);
  const failed = scope.filter(({ id }) => answers[id] && "error" in answers[id]);
  const queue = [...missing, ...failed].slice(0, limit);

  if (queue.length > 0) {
    console.log(`Recording ${queue.length} of ${scope.length} cases with ${model} (${JUDGE_MODELS[model]}).`);
    const proxy = await getPlatformProxy<Pick<Env, "AI">>({
      configPath: fileURLToPath(new URL("../../wrangler.jsonc", import.meta.url)),
      persist: false,
    });
    try {
      if (!proxy.env.AI) throw new Error("No AI binding was provided by wrangler.jsonc.");
      const pending = queue.values();
      await Promise.all(Array.from({ length: CONCURRENCY }, async () => {
        for (const row of pending) answers[row.id] = await recordCase({ AI: plainAI(proxy.env.AI) }, row, model);
      }));

      const sorted = Object.fromEntries(Object.keys(answers).sort().map((id) => [id, answers[id]!]));
      saveRecording(model, { model, modelId: JUDGE_MODELS[model], fingerprint, recordedAt: new Date().toISOString(), cases: sorted });
    } finally {
      await proxy.dispose();
    }
  }

  const recorded = scope.filter(({ id }) => answers[id]);
  console.log(`${model}: ${recorded.length}/${scope.length} cases recorded.`);
  console.table(outcomeTable(recorded, answers));
  const latencies = recorded.map(({ id }) => answers[id]!.ms).sort((a, b) => a - b);
  const percentile = (fraction: number) => latencies[Math.ceil(fraction * latencies.length) - 1];
  console.log(`Latency across recorded cases: p50 ${percentile(0.50)} ms, p95 ${percentile(0.95)} ms.`);
});
