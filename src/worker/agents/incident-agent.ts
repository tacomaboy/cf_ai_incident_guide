import { Agent, getAgentByName } from "agents";
import {
  convertToModelMessages,
  createUIMessageStreamResponse,
  InvalidToolInputError,
  isStepCount,
  isTextUIPart,
  isToolUIPart,
  NoSuchToolError,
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
  type ActivityItem,
  type ChatMessage,
  type Incident,
  type IncidentSnapshot,
  type Job,
  type SimilarIncident,
  type StepProgress,
} from "../../shared/incident";
import { ActivityLog, type NewActivity } from "../activity";
import { EventHub, lastEventId, type ServerEvent } from "../events";
import { chatModel, describeChatError } from "../llm/model";
import { chatInstructions, safeTimeZone } from "../llm/prompt";
import { recordTools, userAskedToResolve, type RecordAccess } from "../llm/tools";

/** One chat request: the new message and a few settings. */
const MAX_CHAT_BODY_BYTES = 64 * 1024;
/** One message typed by the user. */
const MAX_MESSAGE_CHARS = 4000;
/** Messages of history sent to the model. */
const MAX_HISTORY = 40;
/** Activity items a new page gets on connect, and the most a reconnect replays. */
const FEED_ON_CONNECT = 200;
const MAX_REPLAY = 500;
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
 * - GET  /events      live record and activity (Server-Sent Events), replayed from Last-Event-ID
 * - POST /chat        a chat turn: the new message in, a UI message stream (SSE) out
 * - POST /postmortem  start the postmortem again after a failure
 * - GET  /jobs        how the Workflows engine sees this incident's runs
 */
export class IncidentAgent extends Agent<Env, Incident> {
  initialState: Incident = blankIncident("");

  private readonly events = new EventHub();
  private readonly activity = new ActivityLog((strings, ...values) => this.sql(strings, ...values));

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
    if (state) this.events.send({ event: "record", data: this.snapshot(state) });
  }

  async onRequest(request: Request): Promise<Response> {
    const path = subPath(request);
    if (path === "") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      return Response.json(this.snapshot(this.state));
    }
    if (path === "events") {
      if (request.method !== "GET") return methodNotAllowed("GET");
      // The record first, then the activity the browser hasn't seen: everything after its last
      // event id on a reconnect, or the latest items for a page that is just opening.
      const after = lastEventId(request);
      const missed = after === null ? this.activity.latest(FEED_ON_CONNECT) : this.activity.after(after, MAX_REPLAY);
      return this.events.connect([{ event: "record", data: this.snapshot(this.state) }, ...missed.map(activityEvent)]);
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

  /**
   * A chat turn. The browser sends only its new message; the conversation comes from the
   * activity log. The user's message is saved and broadcast before the model runs, and the
   * reply is saved and broadcast when it is complete, even if the browser has gone away.
   */
  private async chat(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_CHAT_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { message: raw, timeZone, workspace, author } = (body.value ?? {}) as {
      message?: unknown;
      timeZone?: unknown;
      workspace?: unknown;
      author?: unknown;
    };

    const validated = await safeValidateUIMessages<ChatMessage>({ messages: [raw] });
    if (!validated.success) return plainText("The chat request was malformed.", 400);
    const [incoming] = validated.data;
    if (incoming?.role !== "user") return plainText("Only a message from the user can be sent.", 400);
    // Only text is accepted from the browser, and the server decides who it is from.
    const parts = incoming.parts.filter(isTextUIPart);
    const typed = parts.map((part) => part.text).join("\n").trim();
    if (!typed) return plainText("The message is empty.", 400);
    if (typed.length > MAX_MESSAGE_CHARS) {
      return plainText(
        `Your message is ${typed.length.toLocaleString("en-US")} characters; the limit is ${MAX_MESSAGE_CHARS.toLocaleString("en-US")}. Shorten it and send it again.`,
        413,
      );
    }
    if (this.activity.hasMessage(incoming.id)) return plainText("That message was already sent.", 409);
    const name = safeAuthor(author);
    const message: ChatMessage = {
      id: incoming.id,
      role: "user",
      parts,
      metadata: { source: "web", ...(name ? { author: name } : {}) },
    };

    const zone = safeTimeZone(timeZone);
    // The first message opens the incident: code, not the model, starts the provisioning.
    if (this.state.opening.status === "none") {
      await this.open(safeWorkspace(workspace), zone, typed);
    }

    const history = this.activity.messages(MAX_HISTORY - 1);
    this.addActivity({ at: new Date().toISOString(), type: "message", source: "web", ...(name ? { author: name } : {}), message });
    const conversation = [...history, message];
    const lastReply = [...history].reverse().find((past) => past.role === "assistant");
    const lastReplyText = lastReply?.parts.filter(isTextUIPart).map((part) => part.text).join(" ") ?? "";

    const result = streamText({
      model: chatModel(this.env),
      instructions: chatInstructions(this.state, new Date(), zone),
      messages: await convertToModelMessages(conversation.map(withAuthorPrefix)),
      tools: recordTools(this.record, {
        source: "web",
        ...(name ? { author: name } : {}),
        mayResolve: userAskedToResolve(typed, lastReplyText),
      }),
      stopWhen: isStepCount(MAX_STEPS),
      prepareStep: ({ stepNumber }) => ({
        // The record as it is now, before every step: the model sees its own tool calls take
        // effect, and similar past incidents found while it works (by the opening Workflow, or a
        // search set off when the service became known).
        instructions: chatInstructions(this.state, new Date(), zone),
        // However many tools it calls, the turn ends in words.
        ...(stepNumber >= MAX_STEPS - 1 ? { toolChoice: "none" as const } : {}),
      }),
      temperature: 0.2,
      maxOutputTokens: 1024,
      timeout: { totalMs: 90_000 },
      // No abortSignal: a reload or a closed tab must not cut the reply off half-way.
    });

    let failure: string | null = null;
    const replies = toUIMessageStream({
      stream: result.stream,
      originalMessages: conversation,
      // Server-side ids, so the saved reply and the one the browser streamed are the same message.
      generateMessageId: () => crypto.randomUUID(),
      onError: (error) => {
        const text = describeChatError(error);
        // The first failure is the cause; later ones are its echoes.
        if (!isToolInputError(error)) failure ??= text;
        return text;
      },
      onEnd: ({ responseMessage }) => {
        // Keep what the turn did, even if it failed part-way: finished tool calls changed the
        // record, and the next turn's history must show them or the model will make them again.
        const parts = responseMessage.parts.filter((part) =>
          isTextUIPart(part)
            ? part.text.trim() !== ""
            : isToolUIPart(part)
              ? part.state === "output-available" || part.state === "output-error"
              : part.type === "step-start",
        );
        const said = parts.some(isTextUIPart);
        if (said || parts.some(isToolUIPart)) {
          const reply: ChatMessage = { ...responseMessage, parts, metadata: { source: "guide" } };
          this.addActivity({ at: new Date().toISOString(), type: "message", source: "guide", message: reply });
        }
        if (!said) this.notice(failure ?? "The Guide didn't reply. Send your message again.", "warning");
      },
    });

    // One branch streams to this browser; the other is read here to the end, so the reply is
    // finished and saved even when the browser disconnects.
    const [toBrowser, toStore] = replies.tee();
    void this.keepAliveWhile(() => drain(toStore));
    return createUIMessageStreamResponse({ stream: toBrowser });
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
      if (key === "postmortem") this.notice("Writing the postmortem. Its steps show under Postmortem in the record.");
    } catch (error) {
      console.error(`starting ${workflow} failed`, error);
      this.setJob(key, { ...this.state[key], status: "failed", error: "The Workflow couldn't be started." });
      this.notice("The Workflow couldn't be started. Try again in a moment.", "warning");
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
    const what = key === "postmortem" ? "Writing the postmortem" : "Setting up the incident";
    this.notice(`${what} failed: ${error}`, "warning");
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

  // ---- Deletion (RPC from the Worker) ----

  /**
   * Stops everything this incident has running, so that destroy() can wipe it: Workflow runs,
   * reminders, and open browser streams, which are told the incident is gone. Returns the
   * workspace, or null if `workspace` doesn't match it: only the browser workspace that opened an
   * incident can delete it.
   */
  async prepareForDeletion(workspace: string | null): Promise<{ allowed: boolean; workspace?: string }> {
    const owner = this.state.workspace;
    if (owner && workspace !== owner) return { allowed: false };
    for (const key of Object.values(JOBS)) {
      const job = this.state[key];
      if (job.status === "running" && job.workflowId) {
        await this.terminateWorkflow(job.workflowId).catch((error) => console.warn("terminating a run failed", error));
      }
    }
    await this.cancelReminders();
    this.events.send({ event: "deleted", data: { id: this.name } });
    return { allowed: true, ...(owner ? { workspace: owner } : {}) };
  }

  // ---- Called by the Workflows (RPC) ----

  /** The record as it is now. */
  recordForWorkflow(): Incident {
    return this.state;
  }

  incidentRegistered(input: { number: number; title: string }): void {
    const first = this.state.number === 0;
    this.setState({ ...this.state, number: input.number, title: this.state.title || input.title });
    if (first) this.notice(`Opened INC-${input.number}: ${this.state.title}.`);
  }

  similarIncidentsFound(similar: SimilarIncident[]): void {
    const known = new Set(this.state.similarIncidents.map((past) => past.id));
    // Keep earlier matches and add new ones: a later search with more detail shouldn't drop them.
    const merged = [...this.state.similarIncidents, ...similar.filter((past) => !known.has(past.id))].slice(0, 5);
    this.setState({ ...this.state, similarIncidents: merged });
    const added = similar.filter((past) => !known.has(past.id));
    if (added.length === 0) return;
    const lines = added.slice(0, 3).map((match) => {
      const open = match.openActionItems.length;
      return `- **INC-${match.number}** ${match.title}${open ? ` (${open} open action item${open === 1 ? "" : "s"})` : ""}`;
    });
    this.notice(`This looks like incidents the team has had before:\n${lines.join("\n")}`);
  }

  postmortemReady(input: { markdown: string; actionItems: ActionItem[] }): void {
    this.setState({
      ...this.state,
      actionItems: input.actionItems,
      postmortem: { ...this.state.postmortem, markdown: input.markdown },
    });
    this.notice("The postmortem draft is ready, under Postmortem in the record.");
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
    const text = "A status update is due. Post one for stakeholders, then tell me it's out.";
    this.setState({
      ...current,
      nextUpdateDue: due,
      reminder: { kind: "status-update", at: new Date().toISOString(), text },
    });
    this.notice(text, "warning");
    await this.schedule(new Date(due), "statusUpdateDue", { due });
  }

  /** Scheduled once, a few minutes after opening: nudges if nobody is running the incident. */
  async commanderCheck(): Promise<void> {
    const current = this.state;
    if (current.status === "resolved" || current.roles.commander) return;
    const text = "Nobody is incident commander yet. Who is running this incident?";
    this.setState({ ...current, reminder: { kind: "no-commander", at: new Date().toISOString(), text } });
    this.notice(text, "warning");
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

    // Knowing the service (or a better description of the impact) can turn up past incidents the
    // first message didn't. Not awaited: the search shouldn't hold up the reply.
    if (updated.service !== previous.service || updated.impact !== previous.impact) {
      void this.refreshSimilar().catch((error) => console.warn("similar-incident search failed", error));
    }
  }

  /** Asks the workspace for past incidents like this one, now that the record knows more. */
  private async refreshSimilar(): Promise<void> {
    const { workspace, number } = this.state;
    // Until the opening Workflow has registered the incident, its `similar` step covers this.
    if (!workspace || number === 0) return;
    const record = this.state;
    const text = [
      record.title,
      record.impact,
      ...record.timeline.filter((entry) => entry.kind === "detection" || entry.kind === "finding").map((entry) => entry.text),
    ]
      .filter(Boolean)
      .join(". ");
    const team = await getAgentByName(this.env.TeamAgent, workspace);
    const found = await team.findSimilar({ id: this.name, text, ...(record.service ? { service: record.service } : {}) });
    const known = new Set(this.state.similarIncidents.map((past) => past.id));
    if (found.length > 0 && found.some((past) => !known.has(past.id))) this.similarIncidentsFound(found);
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

  // ---- Activity feed ----

  /** Saves an item to the feed and sends it to every open browser. */
  private addActivity(item: NewActivity): ActivityItem | null {
    const saved = this.activity.append(item);
    if (saved) this.events.send(activityEvent(saved));
    return saved;
  }

  /** A line from the Guide in the feed that isn't a chat reply: reminders, milestones, failures. */
  private notice(text: string, tone: "info" | "warning" = "info"): void {
    this.addActivity({ at: new Date().toISOString(), type: "notice", source: "guide", tone, text });
  }
}

function activityEvent(item: ActivityItem): ServerEvent {
  return { event: "activity", data: item, id: item.seq };
}

/** Shows the model who wrote each message, e.g. "[Priya] I'm IC", so roles go to the right person. */
function withAuthorPrefix(message: ChatMessage): ChatMessage {
  const author = message.metadata?.author;
  if (message.role !== "user" || !author) return message;
  const first = message.parts.findIndex(isTextUIPart);
  if (first < 0) return message;
  return {
    ...message,
    parts: message.parts.map((part, index) =>
      index === first && isTextUIPart(part) ? { ...part, text: `[${author}] ${part.text}` } : part,
    ),
  };
}

/** A display name from the browser: letters, digits, spaces and simple punctuation, at most 40 characters. */
function safeAuthor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(/[^\p{L}\p{N} .'_-]/gu, "").replace(/\s+/g, " ").trim().slice(0, 40);
  return name || undefined;
}

function isToolInputError(error: unknown): boolean {
  return InvalidToolInputError.isInstance(error) || NoSuchToolError.isInstance(error);
}

async function drain(stream: ReadableStream<unknown>): Promise<void> {
  const reader = stream.getReader();
  try {
    while (!(await reader.read()).done) {
      // Reading is the point: it lets the reply run to the end.
    }
  } catch (error) {
    console.warn("chat reply stream failed", error);
  } finally {
    reader.releaseLock();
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
