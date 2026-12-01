import { AgentWorkflow } from "agents/workflows";
import type { AgentWorkflowStep } from "agents/workflows";
import type { StepProgress } from "../../shared/incident";
import type { IncidentAgent } from "../agents/incident-agent";

/** What a step returns: its value, plus how it should show in the web app. */
export type StepOutcome<T> = { value: T; detail?: string; skipped?: boolean };

/** Each step retries on its own, so one flaky call doesn't fail the whole run. */
const STEP_CONFIG = {
  retries: { limit: 3, delay: "5 seconds", backoff: "exponential" },
  timeout: "2 minutes",
} as const;

/**
 * A Workflow on behalf of an IncidentAgent that reports each step's progress to it.
 * Progress is best effort: a failed report never fails the step.
 */
export abstract class TrackedWorkflow<Params> extends AgentWorkflow<IncidentAgent, Params, StepProgress> {
  protected async track<T extends Rpc.Serializable<T>>(
    step: AgentWorkflowStep,
    name: string,
    run: () => Promise<StepOutcome<T>>,
  ): Promise<T> {
    await this.progress({ step: name, status: "running" });
    try {
      const outcome = await step.do(name, STEP_CONFIG, async () => {
        const { value, detail, skipped } = await run();
        return { value, detail: detail ?? null, skipped: skipped ?? false };
      });
      await this.progress({
        step: name,
        status: outcome.skipped ? "skipped" : "done",
        ...(outcome.detail ? { detail: outcome.detail } : {}),
      });
      return outcome.value as T;
    } catch (error) {
      await this.progress({ step: name, status: "failed", detail: errorMessage(error) });
      throw error;
    }
  }

  private async progress(progress: StepProgress): Promise<void> {
    try {
      await this.reportProgress(progress);
    } catch (error) {
      console.warn("progress report failed", progress, error);
    }
  }
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
