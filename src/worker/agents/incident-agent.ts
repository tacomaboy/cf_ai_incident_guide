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
import {
  OPENING_STEPS,
  POSTMORTEM_STEPS,
  blankIncident,
  pendingSteps,
  type ActionItem,
  type Incident,
  type IncidentSnapshot,
  type Job,
  type SimilarIncident,
  type StepProgress,
} from "../../shared/incident";
import { EventHub } from "../events";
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

const OPEN_WORKFLOW = "INCIDENT_OPEN_WORKFLOW";
const POSTMORTEM_WORKFLOW = "POSTMORTEM_WORKFLOW";
const JOBS = { [OPEN_WORKFLOW]: "opening", [POSTMORTEM_WORKFLOW]: "postmortem" } as const;
type JobKey = (typeof JOBS)[keyof typeof JOBS];

const MINUTE = 60;

/**
 * One per incident, and the single source of truth for it: the record, reminders, the Workflows
 * that act on it and (with #14) the outbox that keeps Slack, Jira and the web view in step.
 *
 * Routes, under /agents/incident-agent/:id:
 * - GET  /            the record
 * - GET  /events      live record updates (Server-Sent Events)
 * - POST /chat        a chat turn: AI SDK UI messages in, a UI message stream (SSE) out
 * - POST /postmortem  start the postmortem again after a failure
 */
export class IncidentAgent extends Agent<Env, Incident> {
  initialState: Incident = blankIncident("");

  private readonly events = new EventHub();

  private readonly record: RecordAccess = {
    read: () => this.state,
    write: (next) => this.commit(next),
  };

  async onStart() {
    if (this.state.id !== this.name) this.setState({ ...this.state, id: this.name });
    // After a restart or redeploy, catch up on any run whose callback this agent missed.
    await this.reconcileJobs().catch((error) => console.warn("reconciling jobs failed", error));
  }

  onStateChanged(state: Incident | undefined) {
    if (state) this.events.send("record", this.snapshot(state));
  }

  async onRequest(request: Request): Promise<Response> {
    const path = subPath(request);
    if (path === "") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(this.snapshot(this.state));
    }
    if (path === "events") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return this.events.connect("record", this.snapshot(this.state));
    }
    if (path === "jobs") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(await this.reconcileJobs());
    }
    if (path === "chat") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.chat(request);
    }
    if (path === "postmortem") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      if (this.state.status !== "resolved") return plainText("Resolve the incident first.", 409);
      if (this.state.postmortem.status === "running") return plainText("The postmortem is already running.", 409);
      await this.startJob(POSTMORTEM_WORKFLOW, { incidentId: this.name });
      return Response.json(this.snapshot(this.state), { status: 202 });
    }
    return new Response("Not found", { status: 404 });
  }

  // ---- Chat ----

  private async chat(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_CHAT_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { messages: rawMessages, timeZone, workspace } = (body.value ?? {}) as {
      messages?: unknown;
      timeZone?: unknown;
      workspace?: unknown;
    };

    const validated = await safeValidateUIMessages({ messages: rawMessages });
    if (!validated.success) return plainText("The chat request was malformed.", 400);
    const messages = validated.data.slice(-MAX_HISTORY);

    const last = messages.at(-1);
    if (last?.role !== "user") return plainText("The last message must come from the user.", 400);
    const typed = last.parts.filter(isTextUIPart).map((part) => part.text).join("\n");
    if (typed.length > MAX_MESSAGE_CHARS) {
      return plainText(
        `Your message is ${typed.length.toLocaleString("en-US")} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. Shorten it and send it again.`,
        413,
      );
    }

    const zone = safeTimeZone(timeZone);
    // The first message opens the incident: code, not the model, starts the provisioning.
    if (this.state.opening.status === "none") {
      await this.open(safeWorkspace(workspace), zone, typed);
    }

    const result = streamText({
      model: chatModel(this.env),
      instructions: chatInstructions(this.state, new Date(), zone),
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

  // ---- Opening and Workflows ----

  private async open(workspace: string, timeZone: string, description: string): Promise<void> {
    this.setState({ ...this.state, workspace, timeZone });
    await this.startJob(OPEN_WORKFLOW, { incidentId: this.name, workspace, description });
    await this.schedule(this.demo() ? MINUTE : 5 * MINUTE, "commanderCheck");
  }

  /** Starts a Workflow for this incident and tracks it in the record, so every browser sees it. */
  private async startJob(workflow: keyof typeof JOBS, params: Record<string, unknown>): Promise<void> {
    const key = JOBS[workflow];
    const steps = workflow === OPEN_WORKFLOW ? OPENING_STEPS : POSTMORTEM_STEPS;
    // Our own id, recorded first, so progress that arrives before runWorkflow returns still matches.
    const workflowId = crypto.randomUUID();
    this.setJob(key, { status: "running", workflowId, steps: pendingSteps(steps) });
    try {
      await this.runWorkflow(workflow, params, { id: workflowId, agentBinding: "IncidentAgent" });
    } catch (error) {
      console.error(`starting ${workflow} failed`, error);
      this.setJob(key, { ...this.state[key], status: "failed", error: "The Workflow couldn't be started." });
    }
  }

  async onWorkflowProgress(workflowName: string, workflowId: string, progress: unknown): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (!key || !isStepProgress(progress)) return;
    const job = this.state[key];
    this.setJob(key, {
      ...job,
      steps: job.steps.map((step) =>
        step.name === progress.step
          ? { name: step.name, label: step.label, status: progress.status, ...(progress.detail ? { detail: progress.detail } : {}) }
          : step,
      ),
    });
  }

  async onWorkflowComplete(workflowName: string, workflowId: string): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (key) this.setJob(key, { ...this.state[key], status: "done" });
  }

  async onWorkflowError(workflowName: string, workflowId: string, error: string): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (!key) return;
    const job = this.state[key];
    this.setJob(key, {
      ...job,
      status: "failed",
      error,
      steps: job.steps.map((step) => (step.status === "running" ? { ...step, status: "failed" } : step)),
    });
  }

  /**
   * Asks the Workflows engine how each running job really stands, and settles the record when a
   * run finished or failed without its callback arriving. Returns what the engine said.
   */
  private async reconcileJobs(): Promise<Record<JobKey, InstanceStatus["status"] | null>> {
    const report: Record<JobKey, InstanceStatus["status"] | null> = { opening: null, postmortem: null };
    for (const [workflow, key] of Object.entries(JOBS) as [keyof typeof JOBS, JobKey][]) {
      const job = this.state[key];
      if (!job.workflowId) continue;
      const { status, error } = await this.getWorkflowStatus(workflow, job.workflowId);
      report[key] = status;
      if (job.status !== "running") continue;
      if (status === "complete") await this.onWorkflowComplete(workflow, job.workflowId);
      if (status === "errored" || status === "terminated") {
        await this.onWorkflowError(workflow, job.workflowId, error?.message ?? `The run was ${status}.`);
      }
    }
    return report;
  }

  private jobFor(workflowName: string, workflowId: string): JobKey | null {
    const key = JOBS[workflowName as keyof typeof JOBS];
    if (!key) return null;
    // Ignore a run this record no longer tracks, such as a postmortem that was restarted.
    return this.state[key].workflowId === workflowId ? key : null;
  }

  private setJob(key: JobKey, job: Job): void {
    this.setState({ ...this.state, [key]: { ...this.state[key], ...job } });
  }

  // ---- Called by the Workflows (RPC) ----

  /** The record as it is now. */
  recordForWorkflow(): Incident {
    return this.state;
  }

  incidentRegistered(input: { number: number; title: string }): void {
    this.setState({ ...this.state, number: input.number, title: this.state.title || input.title });
  }

  similarIncidentsFound(similar: SimilarIncident[]): void {
    this.setState({ ...this.state, similarIncidents: similar.slice(0, 5) });
  }

  postmortemReady(input: { markdown: string; actionItems: ActionItem[] }): void {
    this.setState({
      ...this.state,
      actionItems: input.actionItems,
      postmortem: { ...this.state.postmortem, markdown: input.markdown },
    });
  }

  // ---- Reminders (the agent's scheduler) ----

  /** Scheduled: a status update is due. Reschedules itself until the incident resolves. */
  async statusUpdateDue(payload: { due: string }): Promise<void> {
    const current = this.state;
    // A newer schedule replaced this one: a status update went out, or severity changed.
    if (current.status === "resolved" || current.nextUpdateDue !== payload.due) return;
    const cadence = this.updateCadence(current);
    if (!cadence) return;
    const due = this.dueIn(cadence);
    this.setState({
      ...current,
      nextUpdateDue: due,
      reminder: {
        kind: "status-update",
        at: new Date().toISOString(),
        text: "A status update is due. Post one for stakeholders, then tell me it's out.",
      },
    });
    await this.schedule(new Date(due), "statusUpdateDue", { due });
  }

  /** Scheduled once, a few minutes after opening: nudges if nobody is running the incident. */
  async commanderCheck(): Promise<void> {
    const current = this.state;
    if (current.status === "resolved" || current.roles.commander) return;
    this.setState({
      ...current,
      reminder: {
        kind: "no-commander",
        at: new Date().toISOString(),
        text: "Nobody is incident commander yet. Who is running this incident?",
      },
    });
  }

  // ---- Record changes ----

  /** Writes a change from the chat, then does what the change requires: reminders, the postmortem. */
  private async commit(next: Incident): Promise<void> {
    const previous = this.state;
    let updated: Incident = { ...next };

    if (updated.status === "resolved") {
      updated = { ...updated, nextUpdateDue: undefined, reminder: undefined };
      this.setState(updated);
      if (previous.status !== "resolved") {
        await this.cancelReminders();
        await this.startJob(POSTMORTEM_WORKFLOW, { incidentId: this.name });
      }
      return;
    }

    if (updated.roles.commander && updated.reminder?.kind === "no-commander") {
      updated = { ...updated, reminder: undefined };
    }

    const cadence = this.updateCadence(updated);
    const updatePosted = countComms(updated) > countComms(previous);
    let schedule: string | null = null;
    if (!cadence) {
      if (updated.nextUpdateDue || updated.reminder?.kind === "status-update") {
        updated = { ...updated, nextUpdateDue: undefined, reminder: updated.reminder?.kind === "status-update" ? undefined : updated.reminder };
      }
    } else if (!updated.nextUpdateDue || updatePosted || updated.severity !== previous.severity) {
      schedule = this.dueIn(cadence);
      updated = { ...updated, nextUpdateDue: schedule };
      if (updatePosted && updated.reminder?.kind === "status-update") updated = { ...updated, reminder: undefined };
    }

    this.setState(updated);
    if (schedule) await this.schedule(new Date(schedule), "statusUpdateDue", { due: schedule });
  }

  /** Seconds between status updates: 30 minutes for SEV1, 60 for SEV2, 1 in demo mode. */
  private updateCadence(incident: Incident): number | null {
    if (incident.severity !== "SEV1" && incident.severity !== "SEV2") return null;
    if (this.demo()) return MINUTE;
    return incident.severity === "SEV1" ? 30 * MINUTE : 60 * MINUTE;
  }

  private dueIn(seconds: number): string {
    return new Date(Date.now() + seconds * 1000).toISOString();
  }

  private async cancelReminders(): Promise<void> {
    for (const schedule of this.getSchedules()) {
      if (schedule.callback === "statusUpdateDue" || schedule.callback === "commanderCheck") {
        await this.cancelSchedule(schedule.id);
      }
    }
  }

  private demo(): boolean {
    return this.env.DEMO_MODE === "true";
  }

  private snapshot(state: Incident): IncidentSnapshot {
    return { agent: "IncidentAgent", id: this.name, state };
  }
}

function countComms(incident: Incident): number {
  return incident.timeline.filter((entry) => entry.kind === "comms").length;
}

function isStepProgress(value: unknown): value is StepProgress {
  if (typeof value !== "object" || value === null) return false;
  const { step, status } = value as Record<string, unknown>;
  return typeof step === "string" && ["running", "done", "skipped", "failed"].includes(status as string);
}

/** An unguessable id the browser keeps; there is no sign-in (see "Scope" in docs/DESIGN.md). */
function safeWorkspace(value: unknown): string {
  return typeof value === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : "default";
}

/** The part of the path after /agents/incident-agent/:id, without slashes: "", "chat" or "events". */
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
