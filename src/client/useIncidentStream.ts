import { useEffect, useState } from "react";
import type { ActivityEvent, ActivityItem, ChannelHealth, RecordEvent } from "../shared/incident";
import { agentPath } from "./api";

export type StreamState = "connecting" | "live" | "reconnecting" | "paused" | "deleted";

/**
 * The incident's live record and activity feed, from one EventSource on the agent's /events.
 *
 * - EventSource reconnects by itself and sends Last-Event-ID, so the agent replays what was missed.
 * - A hidden tab closes its stream (it keeps the agent in memory) and reopens it when shown,
 *   asking for everything after the last item it has with ?after=.
 */
export function useIncidentStream(id: string) {
  const [incident, setIncident] = useState<RecordEvent["state"] | null>(null);
  const [channels, setChannels] = useState<ChannelHealth[]>([]);
  const [requestedResponders, setRequestedResponders] = useState<string[]>([]);
  const [feed, setFeed] = useState<ActivityItem[]>([]);
  const [state, setState] = useState<StreamState>("connecting");

  useEffect(() => {
    let source: EventSource | null = null;
    let deleted = false;
    let lastSeq = 0;
    const seen = new Set<number>();
    // Items arriving together (a replay on connect) are applied in one render.
    let pending: ActivityItem[] = [];
    let frame = 0;

    setIncident(null);
    setChannels([]);
    setRequestedResponders([]);
    setFeed([]);
    setState("connecting");

    const flush = () => {
      frame = 0;
      const batch = pending;
      pending = [];
      setFeed((current) => [...current, ...batch].sort((a, b) => a.seq - b.seq));
    };

    const open = () => {
      if (source || deleted) return;
      const url = `${agentPath(id)}/events${lastSeq > 0 ? `?after=${lastSeq}` : ""}`;
      const next = new EventSource(url);
      next.addEventListener("open", () => setState("live"));
      next.addEventListener("error", () => setState("reconnecting"));
      next.addEventListener("record", (event) => {
        const body = JSON.parse((event as MessageEvent<string>).data) as RecordEvent;
        setIncident(body.state);
        setChannels(body.channels ?? []);
        setRequestedResponders(body.requestedResponders ?? []);
      });
      next.addEventListener("activity", (event) => {
        const item = JSON.parse((event as MessageEvent<string>).data) as ActivityEvent;
        if (seen.has(item.seq)) return;
        seen.add(item.seq);
        lastSeq = Math.max(lastSeq, item.seq);
        pending.push(item);
        if (!frame) frame = requestAnimationFrame(flush);
      });
      // The incident was deleted, here or in another browser: stop, and don't reconnect.
      next.addEventListener("deleted", () => {
        deleted = true;
        close();
        setState("deleted");
      });
      source = next;
    };

    const close = () => {
      source?.close();
      source = null;
    };

    const onVisibilityChange = () => {
      if (deleted) return;
      if (document.visibilityState === "hidden") {
        close();
        setState("paused");
      } else {
        setState("connecting");
        open();
      }
    };

    if (document.visibilityState === "hidden") setState("paused");
    else open();
    document.addEventListener("visibilitychange", onVisibilityChange);

    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (frame) cancelAnimationFrame(frame);
      close();
    };
  }, [id]);

  return { incident, channels, requestedResponders, feed, state };
}
