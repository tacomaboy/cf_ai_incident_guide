import { Agent, getAgentByName, type Connection } from "agents";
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
  POSTMORTEM_STEPS,
  ROLES,
  SOURCES,
  blankIncident,
  openingSteps,
  upgradeIncident,
  pendingSteps,
  type ActionItem,
  type ActivityItem,
  type ChannelHealth,
  type ChatMessage,
  type Incident,
  type IncidentSnapshot,
  type Job,
  type PortalMembership,
  type Role,
  type SimilarIncident,
  type Source,
  type StepProgress,
  type TimelineEntry,
} from "../../shared/incident";
import { decideRole, displayName } from "../../shared/roles";
import { ActivityLog, type NewActivity } from "../activity";
import { channelSettings } from "../channels/config";
import { eventsBetween } from "../channels/events";
import { FieldChangeTimes, Outbox, SeenEvents } from "../channels/outbox";
import { channelsFor } from "../channels/registry";
import type { ChannelAdapter, InboundEvent } from "../channels/types";
import { EventHub, lastEventId, type ServerEvent } from "../events";
import { mayOpenIncident, tooManyRequests } from "../limits";
import { chatModel, describeChatError } from "../llm/model";
import { chatInstructions, safeTimeZone } from "../llm/prompt";
import { extractSlack, type SlackMessage, type SlackOperation } from "../llm/slack-extraction";
import { roleStated, severitiesStated, statedButUnrecorded } from "../llm/stated";
import { parseTime, recordTools, userAskedToResolve, type RecordAccess } from "../llm/tools";
import { acknowledgeResponder, addResponderMentions, requestedResponders } from "../responder-requests";

/** One chat request: the new message and a few settings. */
const MAX_CHAT_BODY_BYTES = 64 * 1024;
/** A role confirmation (a role, a decision and a name), or a channel to retry. */
const MAX_SMALL_BODY_BYTES = 1024;
/** One message typed by the user. */
const MAX_MESSAGE_CHARS = 4000;
/** Messages of history sent to the model. */
const MAX_HISTORY = 40;
/** Activity items a new page gets on connect, and the most a reconnect replays. */
const FEED_ON_CONNECT = 200;
const MAX_REPLAY = 500;
/**
 * Model calls per turn. Llama 3.3 usually makes one tool call per step, so a message holding five facts
 * takes five steps before the reply; the last step is always the reply.
 */
const MAX_STEPS = 10;

const OPEN_WORKFLOW = "INCIDENT_OPEN_WORKFLOW";
const POSTMORTEM_WORKFLOW = "POSTMORTEM_WORKFLOW";
const JOBS = { [OPEN_WORKFLOW]: "opening", [POSTMORTEM_WORKFLOW]: "postmortem" } as const;
type JobKey = (typeof JOBS)[keyof typeof JOBS];

const MINUTE = 60;
const SLACK_BATCH_SIZE = 10;
const SLACK_QUIET_MS = 15_000;
const SLACK_RETRY_MS = 30_000;
const SLACK_ATTEMPTS = 3;
const SLACK_TOOL_OPTIONS = { toolCallId: "slack-extraction", messages: [], context: {} };
const DASHBOARD_REQUESTS_PENDING = "dashboard-requests-pending";

type SlackInboxRow = { seq: number; message: string; received_at: number; attempts: number; retry_at: number };

/**
 * One per incident, and the single source of truth for it: the record, reminders, the Workflows
 * that act on it and (with #14) the outbox that keeps Slack, Jira and the web view in step.
 *
 * Routes, under /agents/incident-agent/:id:
 * - GET  /            the record
 * - GET  /events      live record and activity (Server-Sent Events), replayed from Last-Event-ID
 * - POST /chat        a chat turn: the new message in, a UI message stream (SSE) out
 * - POST /postmortem  start the postmortem again after a failure
 * - POST /roles       the person a role names confirms or rejects it (#37)
 * - POST /channels    Retry on a channel that is out of sync (#14)
 * - POST /opening     start the opening Workflow again after a failure
 * - POST /join        add the requesting participant to connected incident channels
 * - POST /respond     acknowledge a request to join the incident
 * - GET  /jobs        how the Workflows engine sees this incident's runs
 */
export class IncidentAgent extends Agent<Env, Incident> {
  initialState: Incident = blankIncident("");

  private readonly events = new EventHub();
  /**
   * One chat turn at a time per incident. This bounds model use exactly: the per-client rate
   * limit is approximate and lets a quick burst through.
   */
  private replying = false;
  private processingSlack = false;
  private syncingDashboard = false;
  private readonly activity = new ActivityLog((strings, ...values) => this.sql(strings, ...values));
  /** Record changes waiting to reach Slack, Jira and the other channels (#14). */
  private readonly outbox = new Outbox((strings, ...values) => this.sql(strings, ...values));
  /** Inbound event ids already handled. */
  private readonly seen = new SeenEvents((strings, ...values) => this.sql(strings, ...values));
  private readonly fieldTimes = new FieldChangeTimes((strings, ...values) => this.sql(strings, ...values));
  /** Channels with a delivery run going, so each channel's events go out one at a time. */
  private readonly delivering = new Set<string>();
  /** The channel health the browsers were last sent. */
  private healthShown = "";

  private readonly record: RecordAccess = {
    read: () => this.state,
    write: (next) => this.commit(next),
  };

  async onStart() {
    // Records saved before a field was added (or removed) are brought up to the current shape.
    const stored = this.state as Incident & { reminder?: unknown };
    if (stored.id !== this.name || !stored.alerts || !stored.proposedRoles || !stored.declinedRoles || "reminder" in stored) {
      // Not news for the channels, so it doesn't go through the outbox.
      super.setState(upgradeIncident({ ...stored, id: this.name }));
    }
    this.sql`CREATE TABLE IF NOT EXISTS slack_inbox (
      seq INTEGER PRIMARY KEY, message_id TEXT NOT NULL UNIQUE, message TEXT NOT NULL, received_at INTEGER NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0
    )`;
    this.sql`CREATE TABLE IF NOT EXISTS portal_memberships (delivery_key TEXT PRIMARY KEY, status TEXT NOT NULL)`;
    await this.scheduleSlackBatch();
    // After a restart or redeploy, catch up on any run whose callback this agent missed.
    await this.reconcileJobs().catch((error) => console.warn("reconciling jobs failed", error));
    // And send the channels anything still waiting from before.
    void this.keepAliveWhile(() => this.deliverOutbox());
    this.startDashboardSync();
  }

  /** Only the agent's own code changes the record: never a client (see the WebSocket note in index.ts). */
  validateStateChange(_next: Incident, source: Connection | "server"): void {
    if (source !== "server") throw new Error("The incident record can't be changed by a client.");
  }

  onStateChanged(state: Incident | undefined) {
    if (state) this.events.send({ event: "record", data: this.snapshot(state) });
  }

  /**
   * Every record change comes through here. What changed becomes channel events (eventsBetween),
   * written to the outbox in the same transaction as the record, so a change and its deliveries
   * are saved together or not at all (#14). `origin` is the channel a change came from: it isn't
   * told about its own change again.
   */
  override setState(next: Incident, origin?: string): void {
    const previous = this.state;
    const pending = next.number > 0 ? JSON.stringify(requestedResponders(next)) : "[]";
    const prior = previous.number > 0 ? JSON.stringify(requestedResponders(previous)) : "[]";
    const dashboardChanged = Boolean(next.workspace) && pending !== prior;
    const events = previous.id ? eventsBetween(previous, next) : [];
    const deliveries =
      events.length === 0
        ? []
        : this.channels(next)
            .filter((channel) => channel.id !== origin)
            .flatMap((channel) =>
              events.filter((event) => channel.subscribes.includes(event.type)).map((event) => ({ channel: channel.id, event })),
            );
    if (deliveries.length === 0 && !dashboardChanged) {
      super.setState(next);
      return;
    }
    this.ctx.storage.transactionSync(() => {
      super.setState(next);
      const now = Date.now();
      for (const { channel, event } of deliveries) this.outbox.add(channel, event, now);
      if (dashboardChanged) this.ctx.storage.kv.put(DASHBOARD_REQUESTS_PENDING, pending);
    });
    if (deliveries.length > 0) void this.keepAliveWhile(() => this.deliverOutbox());
    if (dashboardChanged) this.startDashboardSync();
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
    if (path === "roles") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.settleRole(request);
    }
    if (path === "channels") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.retryChannel(request);
    }
    if (path === "opening") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.retryOpening(request);
    }
    if (path === "join") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.joinPortal(request);
    }
    if (path === "respond") {
      if (request.method !== "POST") return methodNotAllowed("POST");
      return this.respond(request);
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
    if (this.replying) {
      return plainText("The Guide is still answering the last message. Wait for its reply, then send yours.", 409);
    }
    // Claimed before the first await, so a second request can't slip in while this one opens the
    // incident. Released when the reply has been read to the end, or below if the turn stops early.
    this.replying = true;
    const name = displayName(author);
    const message: ChatMessage = {
      id: incoming.id,
      role: "user",
      parts,
      metadata: { source: "web", ...(name ? { author: name } : {}) },
    };

    const zone = safeTimeZone(timeZone);
    // The first message opens the incident: code, not the model, starts the provisioning.
    if (this.state.opening.status === "none") {
      try {
        if (!(await mayOpenIncident(request, this.env))) {
          this.replying = false;
          return tooManyRequests("This demo allows a few new incidents a minute per person. Wait a minute, then try again.");
        }
        await this.open(safeWorkspace(workspace), zone, typed, new URL(request.url).origin);
      } catch (error) {
        this.replying = false;
        throw error;
      }
    }

    const history = this.activity.messages(MAX_HISTORY - 1);
    this.addActivity({ at: new Date().toISOString(), type: "message", source: "web", ...(name ? { author: name } : {}), message });
    const withMentions = addResponderMentions(this.state, typed);
    if (withMentions !== this.state) this.setState(withMentions);
    const conversation = [...history, message];
    const lastReply = [...history].reverse().find((past) => past.role === "assistant");
    const lastReplyText = lastReply?.parts.filter(isTextUIPart).map((part) => part.text).join(" ") ?? "";
    const modelMessages = await convertToModelMessages(conversation.map(withAuthorPrefix)).catch((error: unknown) => {
      this.replying = false;
      throw error;
    });

    const result = streamText({
      model: chatModel(this.env),
      instructions: chatInstructions(this.state, new Date(), zone),
      messages: modelMessages,
      tools: recordTools(this.record, {
        source: "web",
        ...(name ? { author: name } : {}),
        mayResolve: userAskedToResolve(typed, lastReplyText),
        severitiesStated: severitiesStated(typed, lastReplyText),
        mayAssignRole: (role, person) => roleStated(role, person, typed, lastReplyText, name),
      }),
      stopWhen: isStepCount(MAX_STEPS),
      prepareStep: ({ stepNumber }) => {
        // The record as it is now, before every step: the model sees its own tool calls take
        // effect, and similar past incidents found while it works (by the opening Workflow, or a
        // search set off when the service became known).
        const instructions = chatInstructions(this.state, new Date(), zone);
        // However many tools it calls, the turn ends in words.
        if (stepNumber >= MAX_STEPS - 1) return { instructions, toolChoice: "none" as const };
        const missing = statedButUnrecorded(this.state, typed, lastReplyText, name);
        return {
          instructions:
            missing.length === 0
              ? instructions
              : `${instructions}\n\nThe latest message states this, and the record doesn't hold it yet: ${missing.join("; ")}. Record it with your tools before you reply.`,
        };
      },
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
    void this.keepAliveWhile(() => drain(toStore)).finally(() => {
      this.replying = false;
    });
    return createUIMessageStreamResponse({ stream: toBrowser });
  }

  // ---- Role confirmation ----

  /**
   * Confirm or Reject on a role the Guide proposed (#37). Only the person it names may settle it:
   * their page sends its "Posting as" name, which is taken as given since there is no sign-in.
   */
  private async settleRole(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { role, decision, author } = (body.value ?? {}) as { role?: unknown; decision?: unknown; author?: unknown };
    if (!ROLES.includes(role as Role) || (decision !== "confirm" && decision !== "reject")) {
      return plainText("Send a role (commander, comms or ops) and a decision (confirm or reject).", 400);
    }
    const change = decideRole(this.state, role as Role, decision === "confirm", displayName(author));
    if (!change.ok) return plainText(change.error, change.status);
    await this.commit(change.incident);
    this.notice(change.message);
    return Response.json(this.snapshot(this.state));
  }

  // ---- Dashboard join requests ----

  private async respond(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { name: raw } = (body.value ?? {}) as { name?: unknown };
    const name = displayName(raw);
    if (!name) return plainText("Enter a display name.", 400);
    if (this.state.number === 0) return plainText("This incident hasn't opened yet.", 409);
    const next = acknowledgeResponder(this.state, name);
    if (next !== this.state) this.setState(next);
    return new Response(null, { status: 204 });
  }

  /** Backfills requests from incidents saved before the dashboard began indexing them. */
  dashboardRequestsFor(workspace: string): string[] {
    return this.state.workspace === workspace ? requestedResponders(this.state) : [];
  }

  private startDashboardSync(): void {
    if (!this.ctx.storage.kv.get(DASHBOARD_REQUESTS_PENDING)) return;
    this.ctx.waitUntil(this.syncDashboardRequests().catch((error) => console.warn("syncing dashboard requests failed", error)));
  }

  /** A durable pending value survives a restart. One sender drains it in incident update order. */
  async syncDashboardRequests(): Promise<void> {
    if (this.syncingDashboard || !this.state.workspace) return;
    const storage = this.ctx.storage.kv;
    let pending = storage.get<string>(DASHBOARD_REQUESTS_PENDING);
    if (!pending) return;
    this.syncingDashboard = true;
    try {
      const team = await getAgentByName(this.env.TeamAgent, this.state.workspace);
      while (pending) {
        await team.setDashboardRequests(this.name, pending);
        const latest = storage.get<string>(DASHBOARD_REQUESTS_PENDING);
        if (latest === pending) {
          storage.delete(DASHBOARD_REQUESTS_PENDING);
          return;
        }
        pending = latest;
      }
    } catch (error) {
      console.warn("syncing dashboard requests failed, retrying", error);
      const now = Date.now() / 1000;
      if (!this.getSchedules().some((schedule) => schedule.callback === "syncDashboardRequests" && schedule.time > now)) {
        await this.schedule(5, "syncDashboardRequests");
      }
    } finally {
      this.syncingDashboard = false;
    }
  }

  // ---- Channels (#14) ----

  /** This incident's channels. A simulated one posts what it would have sent into the feed. */
  private channels(incident: Incident = this.state): ChannelAdapter[] {
    return channelsFor(this.env, incident, (channel) => ({
      post: (text) =>
        this.addActivity({ at: new Date().toISOString(), type: "notice", source: asSource(channel), tone: "info", text, simulated: true }),
      recordJiraActionKey: (itemId, jiraKey) => {
        const actionItems = this.state.actionItems.map((item) => item.id === itemId ? { ...item, jiraKey } : item);
        this.setState({ ...this.state, actionItems });
      },
    }));
  }

  /** A saved work email links a participant without adding it to the shared record or feed. */
  private async joinPortal(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { email: raw, retry } = (body.value ?? {}) as { email?: unknown; retry?: unknown };
    const email = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    if (email.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
      return plainText("Enter a valid work email address.", 400);
    }

    const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(email));
    const member = Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
    const adapters = this.channels().filter((adapter) => !adapter.simulated && adapter.addParticipant);
    const now = Date.now();
    let queued = false;
    const channels = this.ctx.storage.transactionSync(() => adapters.map(({ id, label }): PortalMembership => {
      // Each participant and destination has an independent outbox lane. A failed invite can't
      // block another participant or the incident's status messages.
      const lane = `portal:${id}:${member}`;
      const [previous] = this.sql<{ status: PortalMembership["status"] }>`SELECT status FROM portal_memberships WHERE delivery_key = ${lane}`;
      let status = previous?.status;
      if (!status || (retry === true && (status === "account_not_found" || status === "failed"))) {
        this.sql`INSERT OR REPLACE INTO portal_memberships (delivery_key, status) VALUES (${lane}, 'pending')`;
        this.outbox.add(lane, { type: "portal_join", email }, now);
        status = "pending";
        queued = true;
      }
      if (status === "pending" && this.outbox.head(lane)?.parked) {
        if (retry === true) queued = this.outbox.retry(lane, now) || queued;
        else status = "failed";
      }
      return { id, label, status };
    }));
    if (queued) void this.keepAliveWhile(() => this.deliverOutbox());
    return Response.json({ channels });
  }

  private finishPortalMembership(lane: string, rowId: number, status: Exclude<PortalMembership["status"], "pending">): void {
    this.ctx.storage.transactionSync(() => {
      this.sql`UPDATE portal_memberships SET status = ${status} WHERE delivery_key = ${lane}`;
      this.outbox.delivered(rowId);
    });
  }

  /**
   * Sends each channel its waiting events, oldest first and one at a time. A failure is retried
   * with backoff through the scheduler; after five failures the channel is parked, and the page
   * shows it as out of sync with a Retry button. Runs after every change, on start, and when a
   * retry falls due.
   */
  async deliverOutbox(): Promise<void> {
    const adapters = new Map(this.channels().map((channel) => [channel.id, channel]));
    await Promise.all(
      this.outbox.channels().map(async (channel) => {
        if (this.delivering.has(channel)) return;
        this.delivering.add(channel);
        try {
          const id = channel.startsWith("portal:") ? channel.split(":")[1] : channel;
          await this.deliverChannel(channel, id ? adapters.get(id) : undefined);
        } finally {
          this.delivering.delete(channel);
        }
      }),
    );
    this.showHealth();
  }

  private async deliverChannel(channel: string, adapter: ChannelAdapter | undefined): Promise<void> {
    for (;;) {
      const row = this.outbox.head(channel);
      if (!row || row.parked) return;
      if (row.nextAt > Date.now()) return this.retryAt(row.nextAt);
      if (!adapter) {
        // The channel was turned off since: its waiting events have nowhere to go.
        if (row.event.type === "portal_join") this.finishPortalMembership(channel, row.id, "failed");
        else this.outbox.delivered(row.id);
        continue;
      }
      // The opening Workflow will wake delivery as soon as it records the real channel's id.
      if (adapter.canDeliver?.(this.state) === false) return;
      try {
        if (row.event.type === "portal_join") {
          const status = adapter.addParticipant ? await adapter.addParticipant(this.state, row.event.email) : "failed";
          this.finishPortalMembership(channel, row.id, status);
        } else {
          await adapter.deliver(this.state, row.event, { id: row.id, attempt: row.attempts + 1 });
          this.outbox.delivered(row.id);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (row.event.type === "portal_join") console.warn(`adding a participant to ${adapter.id} failed`, message);
        else console.warn(`delivering to ${channel} failed`, message);
        const retryAt = this.outbox.failed(row.id, message, Date.now());
        if (retryAt !== null) await this.retryAt(retryAt);
        return;
      }
    }
  }

  /**
   * Books a delivery run for `at` (ms), unless a later one is already booked by then. A run due
   * this second doesn't count: it may be the one running now, which the scheduler still lists
   * until it returns, and a retry it needs would otherwise never be booked.
   */
  private async retryAt(at: number): Promise<void> {
    const due = Math.ceil(at / 1000);
    const now = Math.floor(Date.now() / 1000);
    const booked = this.getSchedules().some(
      (schedule) => schedule.callback === "deliverOutbox" && schedule.time > now && schedule.time <= due,
    );
    if (!booked) await this.schedule(new Date(due * 1000), "deliverOutbox");
  }

  /** Retry on a channel that is out of sync: its parked events are tried again, in order. */
  private async retryChannel(request: Request): Promise<Response> {
    const body = await readJson(request, MAX_SMALL_BODY_BYTES);
    if (!body.ok) return plainText(body.error, body.status);
    const { channel } = (body.value ?? {}) as { channel?: unknown };
    if (typeof channel !== "string" || !this.channels().some((adapter) => adapter.id === channel)) {
      return plainText("Send one of this incident's channels, e.g. jira.", 400);
    }
    if (!this.outbox.retry(channel, Date.now())) return plainText("That channel isn't out of sync.", 409);
    await this.deliverOutbox();
    return Response.json(this.snapshot(this.state));
  }

  private channelHealth(incident: Incident = this.state): ChannelHealth[] {
    return this.channels(incident).map((channel) => ({
      id: channel.id,
      label: channel.label,
      simulated: channel.simulated,
      ...this.outbox.health(channel.id),
    }));
  }

  /** Sends the record again when a channel goes out of sync or back, so every page shows it. */
  private showHealth(): void {
    const shown = JSON.stringify(this.channelHealth().map(({ id, parked, lastError }) => [id, parked, parked ? lastError : null]));
    if (shown === this.healthShown) return;
    this.healthShown = shown;
    this.events.send({ event: "record", data: this.snapshot(this.state) });
  }

  /**
   * Events a channel sent about this incident (RPC from the Worker's webhooks, or a test). Each is
   * handled once: a repeated event id is dropped, and so is anything the Guide's own bot or
   * integration user wrote, so nothing echoes. Messages join the activity feed. Field changes are
   * applied when they are newer than the record's, noted on the timeline, and passed on to the
   * other channels but not back to the one they came from.
   */
  async receiveInbound(events: InboundEvent[]): Promise<{ applied: number }> {
    let applied = 0;
    for (const event of events) {
      if (event.self) continue;
      if (event.kind === "message") {
        const text = event.text.trim().slice(0, MAX_MESSAGE_CHARS);
        if (!text) continue;
        const author = displayName(event.author);
        const message: ChatMessage = {
          id: `${event.channel}-${event.id}`,
          role: "user",
          parts: [{ type: "text", text }],
          metadata: { source: event.source, ...(author ? { author } : {}) },
        };
        const activity: NewActivity = { at: event.at, type: "message", source: event.source, ...(author ? { author } : {}), message };
        const workspace = channelSettings(this.env).CHANNELS_WORKSPACE;
        if (event.slack && event.channel === "slack" && workspace && this.state.workspace === workspace) {
          const { text: cleanText, mentioned, threadTs } = event.slack;
          const slack: SlackMessage = { text: cleanText.trim().slice(0, MAX_MESSAGE_CHARS), mentioned, threadTs, at: event.at, ...(author ? { author } : {}) };
          // The feed and pending extraction share a transaction, and the feed's unique message id
          // deduplicates Slack retries and the second event it sends for a mention.
          const saved = this.ctx.storage.transactionSync(() => {
            const item = this.activity.append(activity);
            if (item) {
              this.sql`INSERT INTO slack_inbox (seq, message_id, message, received_at)
                       VALUES (${item.seq}, ${message.id}, ${JSON.stringify(slack)}, ${Date.now()})`;
            } else if (mentioned) {
              // If Slack's plain callback didn't identify the bot, the mention callback can still
              // enrich the pending message without adding a second feed entry or resetting quiet time.
              this.sql`UPDATE slack_inbox SET message = ${JSON.stringify(slack)}
                       WHERE message_id = ${message.id} AND json_extract(message, '$.mentioned') = 0`;
            }
            return item;
          });
          if (saved) {
            this.events.send(activityEvent(saved));
            applied += 1;
          }
        } else if (this.addActivity(activity)) {
          if (event.channel === "jira") {
            const entry: TimelineEntry = { at: event.at, kind: "comment", source: event.source, text, ...(author ? { author } : {}) };
            this.setState(withTimelineEntry(this.state, entry), event.channel);
          }
          applied += 1;
        }
      } else if (this.seen.firstTime(event.channel, event.id, Date.now()) && (await this.applyField(event))) {
        applied += 1;
      }
    }
    await this.scheduleSlackBatch();
    return { applied };
  }

  private slackInbox(): SlackInboxRow[] {
    return this.sql`SELECT * FROM slack_inbox ORDER BY seq LIMIT ${SLACK_BATCH_SIZE}` as SlackInboxRow[];
  }

  private slackBatchDue(rows: SlackInboxRow[]): number {
    const immediate = rows.length === SLACK_BATCH_SIZE || rows.some((row) => isSlackResolve(JSON.parse(row.message) as SlackMessage));
    return Math.max(rows[0]!.retry_at, immediate ? 0 : rows.at(-1)!.received_at + SLACK_QUIET_MS);
  }

  private async scheduleSlackBatch(): Promise<void> {
    const rows = this.slackInbox();
    if (rows.length === 0 || this.processingSlack) return;
    const now = Math.floor(Date.now() / 1000);
    const due = Math.max(now + 1, Math.ceil(this.slackBatchDue(rows) / 1000));
    // A previously booked alarm can wake early and see the newer quiet deadline.
    const booked = this.getSchedules().some(({ callback, time }) => callback === "processSlackBatch" && time > now && time <= due);
    if (!booked) await this.schedule(new Date(due * 1000), "processSlackBatch");
  }

  /** A durable alarm handles ten messages at a time, or a smaller batch after a quiet period. */
  async processSlackBatch(): Promise<void> {
    if (this.processingSlack) return;
    const rows = this.slackInbox();
    if (rows.length === 0) return;
    if (this.slackBatchDue(rows) > Date.now()) return this.scheduleSlackBatch();

    this.processingSlack = true;
    try {
      const messages = rows.map((row) => ({ seq: row.seq, message: JSON.parse(row.message) as SlackMessage }));
      const batch = messages.filter(({ message }) => !isSlackResolve(message));
      try {
        await this.recordSlackBatch(batch);
      } finally {
        // Resolve is deterministic, even when extraction fails. A successful extraction is
        // applied first so the postmortem can include the facts leading up to resolution.
        for (const { seq, message } of messages.filter(({ message }) => isSlackResolve(message))) {
          const result = await this.slackTools(message, true).resolve_incident.execute({ at: null }, SLACK_TOOL_OPTIONS);
          if ("ok" in result) this.queueSlackReply(seq, message.threadTs, result.ok ? result.message : result.error);
        }
      }
      this.sql`DELETE FROM slack_inbox WHERE seq <= ${rows.at(-1)!.seq}`;
    } catch (error) {
      const head = rows[0]!;
      const attempts = head.attempts + 1;
      console.warn("Slack batch extraction failed", error instanceof Error ? error.name : "Unknown error");
      if (attempts < SLACK_ATTEMPTS) {
        this.sql`UPDATE slack_inbox SET attempts = ${attempts}, retry_at = ${Date.now() + SLACK_RETRY_MS} WHERE seq = ${head.seq}`;
      } else {
        this.notice("The Guide couldn't extract updates from the latest Slack messages. The messages are saved in the activity feed.", "warning");
        this.sql`DELETE FROM slack_inbox WHERE seq <= ${rows.at(-1)!.seq}`;
      }
    } finally {
      this.processingSlack = false;
      await this.scheduleSlackBatch();
    }
  }

  private async recordSlackBatch(batch: { seq: number; message: SlackMessage }[]): Promise<void> {
    if (batch.length === 0) return;
    const { changes, replies } = await extractSlack(this.env, this.state, batch.map(({ message }) => message));
    for (const { message, operation } of changes.sort((a, b) => a.message - b.message)) {
      const evidence = batch[message];
      if (evidence) await this.applySlackOperation(evidence.message, operation);
    }
    for (const reply of replies) {
      const entry = batch[reply.message];
      if (entry?.message.mentioned && reply.text.trim()) {
        this.queueSlackReply(entry.seq, entry.message.threadTs, reply.text.trim().slice(0, 1200));
      }
    }
  }

  private slackTools(message: SlackMessage, mayResolve = false) {
    const at = new Date(message.at);
    return recordTools(this.record, {
      source: "slack",
      ...(message.author ? { author: message.author } : {}),
      now: () => (Number.isFinite(at.getTime()) ? at : new Date()),
      mayResolve,
      severitiesStated: severitiesStated(message.text, ""),
      mayAssignRole: (role, person) => roleStated(role, person, message.text, "", message.author),
    });
  }

  private async applySlackOperation(message: SlackMessage, operation: SlackOperation): Promise<void> {
    const tools = this.slackTools(message);
    switch (operation.type) {
      case "timeline":
        await tools.add_timeline_event.execute({ ...operation, at: operation.at ?? message.at }, SLACK_TOOL_OPTIONS);
        break;
      case "status": {
        // A later web, Jira or Slack change wins over a delayed extraction.
        const time = parseTime(operation.at, new Date(message.at));
        if (!time.ok || this.state.status === "resolved" || time.value < this.state.startedAt) break;
        const at = Date.parse(operation.at?.trim() || message.at);
        if (!this.noteCurrentFieldChange("status", at)) break;
        await tools.set_status.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      }
      case "severity":
        if (severitiesStated(message.text, "").includes(operation.severity) && this.noteCurrentFieldChange("severity", Date.parse(message.at))) {
          await tools.set_severity.execute(operation, SLACK_TOOL_OPTIONS);
        }
        break;
      case "role":
        await tools.assign_role.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "action_item":
        await tools.add_action_item.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "impact":
        await tools.set_impact.execute(operation, SLACK_TOOL_OPTIONS);
        break;
      case "service":
        await tools.set_service.execute(operation, SLACK_TOOL_OPTIONS);
        break;
    }
  }

  private queueSlackReply(seq: number, threadTs: string, text: string): void {
    const at = Date.now();
    const message: ChatMessage = {
      id: `slack-guide-${seq}`,
      role: "assistant",
      parts: [{ type: "text", text }],
      metadata: { source: "guide" },
    };
    const saved = this.ctx.storage.transactionSync(() => {
      const item = this.activity.append({ at: new Date(at).toISOString(), type: "message", source: "guide", message });
      if (item) this.outbox.add("slack", { type: "channel_reply", text, threadTs }, at);
      return item;
    });
    if (saved) {
      this.events.send(activityEvent(saved));
      void this.keepAliveWhile(() => this.deliverOutbox());
    }
  }

  private async applyField(event: Extract<InboundEvent, { kind: "field" }>): Promise<boolean> {
    const current = this.state;
    // The record wins: a resolved incident stays resolved, and an older change doesn't undo a newer one.
    if (current.status === "resolved" && event.field !== "assignee") return false;
    if (!this.noteCurrentFieldChange(event.field, Date.parse(event.at))) return false;
    const label = this.channels().find((channel) => channel.id === event.channel)?.label ?? event.channel;
    const author = displayName(event.author);
    const where = `in ${label}${author ? ` by ${author}` : ""}`;
    const entry = (text: string): TimelineEntry => ({
      at: event.at,
      kind: "status",
      text,
      source: event.source,
      ...(author ? { author } : {}),
    });
    const withEntry = (incident: Incident, text: string) => withTimelineEntry(incident, entry(text));

    let next: Incident;
    if (event.field === "status") {
      if (event.value === current.status) return false;
      next =
        event.value === "resolved"
          ? withEntry({ ...current, status: "resolved", resolvedAt: event.at }, `Incident resolved ${where}.`)
          : withEntry(
              {
                ...current,
                status: event.value,
                ...(event.value === "monitoring" && !current.mitigatedAt ? { mitigatedAt: event.at } : {}),
              },
              `Status changed from ${current.status} to ${event.value} ${where}.`,
            );
    } else if (event.field === "severity") {
      if (event.value === current.severity) return false;
      const text = current.severity
        ? `Severity changed from ${current.severity} to ${event.value} ${where}.`
        : `Severity set to ${event.value} ${where}.`;
      next = withEntry({ ...current, severity: event.value }, text);
    } else {
      const previous = current.jiraAssignee;
      const assignee = event.value;
      if (previous !== undefined && previous?.accountId === assignee?.accountId && previous?.name === assignee?.name) return false;
      const text = assignee ? `Jira assignee set to ${assignee.name} ${where}.` : `Jira assignee cleared ${where}.`;
      next = withEntry({ ...current, jiraAssignee: assignee }, text);
    }
    await this.commit(next, event.channel);
    return true;
  }

  /** Both channels report when a field was observed, even when its value already matched. */
  private noteCurrentFieldChange(field: InboundField, at: number): boolean {
    if (!Number.isFinite(at)) return false;
    const reported = this.fieldTimes.note(field, at);
    return at >= Math.max(lastChangeAt(this.state, field) ?? -Infinity, reported ?? -Infinity);
  }

  /** The link step: what provisioning made goes into the record, and each channel hears about the others. */
  channelsLinked(links: Partial<Incident["links"]>): void {
    this.setState({ ...this.state, links: { ...this.state.links, ...links } });
    void this.keepAliveWhile(() => this.deliverOutbox());
  }

  // ---- Opening and Workflows ----

  private async open(workspace: string, timeZone: string, description: string, origin: string): Promise<void> {
    // Opening is when a person reported the problem: that is when it was detected. Its start
    // (startedAt) begins at the same moment and moves earlier when a detection says "since 7:40".
    const now = new Date().toISOString();
    this.setState({ ...this.state, workspace, timeZone, startedAt: now, detectedAt: now });
    await this.startOpening(workspace, description, origin);
    await this.schedule(this.demo() ? MINUTE : 5 * MINUTE, "commanderCheck");
  }

  private async retryOpening(request: Request): Promise<Response> {
    const { opening, workspace, title } = this.state;
    if (opening.status !== "failed") return plainText("Only a failed setup can be retried.", 409);
    const first = this.activity.firstWebMessage();
    const description = first?.parts.filter(isTextUIPart).map((part) => part.text).join("\n").trim() || title;
    if (!workspace || !description) return plainText("The original incident report is unavailable.", 409);

    await this.startOpening(workspace, description, new URL(request.url).origin);
    return Response.json(this.snapshot(this.state), { status: 202 });
  }

  private startOpening(workspace: string, description: string, origin: string): Promise<void> {
    const webUrl = new URL(`/incidents/${encodeURIComponent(this.name)}`, origin).href;
    return this.startJob(OPEN_WORKFLOW, { incidentId: this.name, workspace, description, webUrl });
  }

  /** Starts a Workflow for this incident and tracks it in the record, so every browser sees it. */
  private async startJob(workflow: keyof typeof JOBS, params: Record<string, unknown>): Promise<void> {
    const key = JOBS[workflow];
    const steps =
      workflow === OPEN_WORKFLOW
        ? openingSteps(this.channels().flatMap((channel) => (channel.provision ? [{ name: channel.id, label: channel.provision.label }] : [])))
        : POSTMORTEM_STEPS;
    // Our own id, recorded first, so progress that arrives before runWorkflow returns still matches.
    const workflowId = crypto.randomUUID();
    this.setJob(key, { status: "running", workflowId, steps: pendingSteps(steps), error: undefined });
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

  async onWorkflowError(workflowName: string, workflowId: string, rawError: string): Promise<void> {
    const key = this.jobFor(workflowName, workflowId);
    if (!key) return;
    const error = describeWorkflowError(rawError);
    const job = this.state[key];
    this.setJob(key, {
      ...job,
      status: "failed",
      error,
      steps: job.steps.map((step) =>
        step.status === "running" || (step.status === "failed" && step.detail === rawError)
          ? { ...step, status: "failed", detail: error }
          : step,
      ),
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
    // Keep action items and their Jira keys recorded while the Workflow drafted from its snapshot.
    const actionItems = new Map([...input.actionItems, ...this.state.actionItems].map((item) => [item.id, item]));
    this.setState({
      ...this.state,
      actionItems: [...actionItems.values()],
      postmortem: { ...this.state.postmortem, markdown: input.markdown },
    });
    this.notice("The postmortem draft is ready, under Postmortem in the record.");
  }

  // ---- Reminders (the agent's scheduler) ----

  /**
   * Scheduled for the moment the next status update falls due. Raises the alert, which stays up
   * (one bar at the top of the page, no feed notices) until an update is posted, severity drops
   * or the incident resolves; commit() books the next due time when one of those happens.
   */
  async statusUpdateDue(payload: { due: string }): Promise<void> {
    const current = this.state;
    // A newer schedule replaced this one: an update went out, or severity changed.
    if (current.status === "resolved" || current.nextUpdateDue !== payload.due) return;
    if (!this.updateCadence(current) || current.alerts.statusUpdateDueSince) return;
    this.setState({ ...current, alerts: { ...current.alerts, statusUpdateDueSince: payload.due } });
  }

  /** Scheduled once, a few minutes after opening: raises an alert if nobody is running the incident. */
  async commanderCheck(): Promise<void> {
    const current = this.state;
    if (current.status === "resolved" || current.roles.commander || current.alerts.noCommanderSince) return;
    this.setState({ ...current, alerts: { ...current.alerts, noCommanderSince: new Date().toISOString() } });
  }

  // ---- Record changes ----

  /**
   * Writes a change from the chat or a channel, then does what the change requires: reminders, the
   * postmortem. `origin` is the channel it came from, if any (see setState).
   */
  private async commit(next: Incident, origin?: string): Promise<void> {
    const previous = this.state;
    let updated: Incident = { ...next };

    if (updated.status === "resolved") {
      updated = { ...updated, nextUpdateDue: undefined, alerts: {} };
      this.setState(updated, origin);
      if (previous.status !== "resolved") {
        await this.cancelReminders();
        await this.startJob(POSTMORTEM_WORKFLOW, { incidentId: this.name });
      }
      return;
    }

    let alerts = { ...updated.alerts };
    if (updated.roles.commander) delete alerts.noCommanderSince;

    // Status updates: SEV1 and SEV2 only. A posted update (a `comms` timeline entry) clears an
    // overdue one and books the next; going up a severity can bring the due time forward.
    const cadence = this.updateCadence(updated);
    const updatePosted = countComms(updated) > countComms(previous);
    let nextUpdateDue = updated.nextUpdateDue;
    if (!cadence) {
      nextUpdateDue = undefined;
      delete alerts.statusUpdateDueSince;
    } else if (updatePosted || !nextUpdateDue) {
      nextUpdateDue = this.dueIn(cadence);
      delete alerts.statusUpdateDueSince;
    } else if (updated.severity !== previous.severity && !alerts.statusUpdateDueSince) {
      const sooner = this.dueIn(cadence);
      if (sooner < nextUpdateDue) nextUpdateDue = sooner;
    }
    const schedule = nextUpdateDue && nextUpdateDue !== previous.nextUpdateDue ? nextUpdateDue : null;
    updated = { ...updated, nextUpdateDue, alerts };

    this.setState(updated, origin);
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
    const { workspace: _workspace, responderRequests: _mentions, acknowledgedRoleRequests: _acknowledged, ...record } = state;
    const responders = requestedResponders(state);
    return {
      agent: "IncidentAgent",
      id: this.name,
      state: record,
      channels: this.channelHealth(state),
      ...(responders.length > 0 ? { requestedResponders: responders } : {}),
    };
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

/** A Workflow's failure in words for the page; the raw error stays in the logs. */
function describeWorkflowError(error: string): string {
  if (/daily free allocation|neurons/i.test(error)) {
    return "this Cloudflare account has used up its free daily Workers AI allowance. It resets at midnight UTC.";
  }
  if (/Failed after \d+ attempts/i.test(error)) return "Workers AI kept failing, even after retries.";
  return error.length > 200 ? `${error.slice(0, 199)}…` : error;
}

/** A channel's feed badge: its own name when the feed knows it. */
function asSource(channel: string): Source {
  return (SOURCES as readonly string[]).includes(channel) ? (channel as Source) : "guide";
}

function isSlackResolve(message: SlackMessage): boolean {
  return message.mentioned && /^resolve(?: (?:this|the) incident)?[.!]?$/i.test(message.text);
}

/** When the record last changed a field, from its timeline (ms), so an older change from a channel loses. */
type InboundField = Extract<InboundEvent, { kind: "field" }>["field"];

const FIELD_CHANGE_TEXT: Record<InboundField, RegExp> = {
  status: /^(Status changed|Incident resolved)/,
  severity: /^Severity/,
  assignee: /^Jira assignee/,
};

function lastChangeAt(incident: Incident, field: InboundField): number | undefined {
  const pattern = FIELD_CHANGE_TEXT[field];
  const times = incident.timeline
    .filter((entry) => entry.kind === "status" && pattern.test(entry.text))
    .map((entry) => Date.parse(entry.at))
    .filter((time) => Number.isFinite(time));
  return times.length > 0 ? Math.max(...times) : undefined;
}

function withTimelineEntry(incident: Incident, entry: TimelineEntry): Incident {
  const timeline = [...incident.timeline, entry].sort((a, b) => a.at.localeCompare(b.at));
  return { ...incident, timeline };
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
