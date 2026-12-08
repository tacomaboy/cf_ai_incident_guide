/**
 * The channel layer (#14): what the IncidentAgent's core knows about Slack, Jira and any later
 * channel. A channel is an adapter plus configuration in the registry (registry.ts); the agent,
 * the Workflows and the web app don't change when one is added. See "Channels" in docs/DESIGN.md.
 */
import type {
  ActionItem,
  Incident,
  JiraAssignee,
  Role,
  Severity,
  Signal,
  Source,
  Status,
  SuspectedChange,
  TimelineEntry,
} from "../../shared/incident";

/**
 * Something that happened to the record, derived by comparing it before and after a change
 * (eventsBetween in events.ts). These are what channels are told about.
 */
export type IncidentEvent =
  | { type: "opened"; number: number; title: string; severity: Severity | null }
  | { type: "severity_changed"; from: Severity | null; to: Severity }
  | { type: "status_changed"; from: Status; to: Exclude<Status, "resolved"> }
  | { type: "resolved"; at: string }
  | { type: "role_confirmed"; role: Role; person: string }
  | { type: "jira_assignee_changed"; assignee: string | null }
  | { type: "jira_comment"; entry: TimelineEntry }
  | { type: "timeline_entry"; entry: TimelineEntry }
  | { type: "action_item_added"; item: ActionItem }
  | { type: "suspect_found"; change: SuspectedChange }
  | { type: "suspect_updated"; change: SuspectedChange }
  /** A Cloudflare metrics finding (#19) new to the record, keyed by its kind, minute and Worker. */
  | { type: "signal_found"; signal: Signal }
  | { type: "reminder"; kind: "status_update_due" | "no_commander"; since: string }
  | { type: "links_changed"; links: Incident["links"] }
  | { type: "channel_reply"; text: string; threadTs?: string }
  | { type: "postmortem_ready"; markdown: string };

export type IncidentEventType = IncidentEvent["type"];

/** Membership requests are private outbox work, separate from the public incident record. */
export type OutboxEvent = IncidentEvent | { type: "portal_join"; email: string };

/** One delivery attempt of one outbox row. `id` stays the same across retries: an idempotency key. */
export type Delivery = { id: number; attempt: number };

/** What the agent offers its adapters. */
export type ChannelServices = {
  /** Shows a line in the incident's activity feed, badged with this channel. Simulated adapters post here. */
  post(text: string): void;
  /** Remembers a created Jira task before the adapter attempts to link it. */
  recordJiraActionKey?(itemId: string, jiraKey: string): void;
};

/** What provisioning made for an incident: links for the record and keys that route webhooks back to it. */
export type Provisioned = {
  links?: Partial<Incident["links"]>;
  /** Routing keys, e.g. "slack:C0123" or "jira:INC-12" (see InboundEvent.route). */
  routes?: string[];
  /** How the step shows in the web app. */
  detail: string;
  /** True when nothing was made, as for a simulated channel. */
  skipped?: boolean;
};

/** One channel, as one incident sees it. */
export interface ChannelAdapter {
  /** Also the outbox's channel name and the Workflow step's name, so it must stay stable. */
  id: string;
  label: string;
  /** A stand-in for a channel that isn't connected: its posts show in the activity feed. */
  simulated: boolean;
  /** The events this channel wants delivered, e.g. Jira skips routine timeline entries. */
  subscribes: readonly IncidentEventType[];
  /** Provisioned adapters can keep deliveries queued until their destination is linked. */
  canDeliver?(incident: Incident): boolean;
  /** Adds a portal participant once this adapter's destination is linked. */
  addParticipant?(incident: Incident, email: string): Promise<"joined" | "account_not_found">;
  /**
   * Called by IncidentOpenWorkflow, as its own step. Idempotent: finds an existing channel or
   * ticket before creating one.
   */
  provision?: {
    label: string;
    run(incident: Incident, context?: {
      description: string;
      webUrl?: string;
      /** Make inbound events routable before workspace members are invited. */
      registerRoutes?(keys: string[]): Promise<void>;
      /** Record an external identifier before continuing a fallible provisioning step. */
      recordLinks?(links: Partial<Incident["links"]>): Promise<void>;
    }): Promise<Provisioned>;
  };
  /**
   * Delivers one event in this channel's own format. Throwing means "try again later": the outbox
   * retries with backoff, in order, and parks the channel after repeated failures. Slack returns
   * the timestamp of the message that was posted.
   */
  deliver(incident: Incident, event: IncidentEvent, delivery: Delivery): Promise<void | { postedTs?: string }>;
}

/**
 * Something a channel told the Guide, normalized. Webhooks become these (InboundAdapter), and
 * tests and the sample incident inject them through the same agent method.
 */
export type InboundEvent = {
  /** Unique within its channel and the same across the channel's retries, so repeats are dropped. */
  id: string;
  /** The adapter id it came from. */
  channel: string;
  /** The feed badge and timeline source for it. */
  source: Source;
  /** Routing key to the incident, e.g. "slack:C0123"; looked up in the TeamAgent's routing table. */
  route?: string;
  at: string;
  /** Who wrote or changed it, as the channel names them. */
  author?: string;
  /** Written by the Guide's own bot or integration user: ignored, so nothing echoes back. */
  self?: boolean;
} & (
  | { kind: "message"; text: string; slack?: { text: string; mentioned: boolean; threadTs: string; ts?: string; userId?: string } }
  | { kind: "field"; field: "status"; value: Status }
  | { kind: "field"; field: "severity"; value: Severity }
  | { kind: "field"; field: "assignee"; value: JiraAssignee | null }
);

/** A channel's webhook receiver, at /webhooks/<id>. */
export interface InboundAdapter {
  id: string;
  /**
   * Verifies the request's signature and parses it. Returns the response to send at once (Slack
   * retries a webhook that isn't answered within 3 seconds) and the events to route afterwards.
   * A bad signature gets a 401 and no events.
   */
  receive(request: Request): Promise<{
    response: Response;
    events: InboundEvent[];
    /** Optional enrichment after the acknowledgement and only for routed events. */
    prepare?: (events: InboundEvent[]) => Promise<InboundEvent[]>;
  }>;
}

/** One entry in the channel registry. */
export type ChannelDefinition = {
  id: string;
  /**
   * This incident's adapter for the channel, or null when the incident doesn't get it (the channel
   * isn't connected and isn't simulated).
   */
  outbound(env: Env, incident: Incident, services: ChannelServices): ChannelAdapter | null;
  /** The webhook receiver, or null when the channel isn't connected. */
  inbound?(env: Env): InboundAdapter | null;
};
