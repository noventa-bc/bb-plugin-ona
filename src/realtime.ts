// The bb events that schedule a sync pass ahead of the timer; watchRealtime lists them.
import type { BbPluginApi, PluginLogger } from "@get-bb/plugin-sdk";
import { errorText } from "./ona.ts";
import { ALL, GRACE_MS, type PassScheduler } from "./reconcile.ts";

/** The parts of bb's plugin API the realtime events use; the real `bb` satisfies it. */
export interface RealtimeBb {
  sdk: Pick<BbPluginApi["sdk"], "subscribe"> & {
    threads: { get(args: { threadId: string }): Promise<{ environmentId: string | null }> };
    environments: { get(args: { environmentId: string }): Promise<{ hostId: string }> };
  };
  log: Pick<PluginLogger, "warn">;
}

interface RealtimeDeps {
  bb: RealtimeBb;
  scheduler: Pick<PassScheduler, "schedule">;
  /** Ona env id -> bb host id, the same map the sync pass refreshes. */
  hostByEnv: ReadonlyMap<string, string>;
}

/**
 * React when it matters instead of waiting for the poll: a thread waiting
 * for an Ona machine, an Ona machine dropping off, or a realtime reconnect
 * (events may have been missed). Every other event is dropped at the first
 * check; thread events fire constantly while a turn streams.
 */
export function watchRealtime({ bb, scheduler, hostByEnv }: RealtimeDeps): () => void {
  /** The bb host a thread runs on, if it has one yet. */
  async function hostOfThread(threadId: string): Promise<string | null> {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread.environmentId) return null;
    return (await bb.sdk.environments.get({ environmentId: thread.environmentId })).hostId;
  }

  const unsubscribers: Array<() => void> = [];
  const onaHost = (hostId: string | undefined): hostId is string =>
    hostId !== undefined && [...hostByEnv.values()].includes(hostId);
  try {
    unsubscribers.push(
      bb.sdk.subscribe({
        event: "thread:changed",
        callback: (event) => {
          if (event.metadata?.statusChange?.runtime.displayStatus !== "waiting-for-host" || !event.id) return;
          void hostOfThread(event.id)
            .then((hostId) => {
              if (hostId && onaHost(hostId)) scheduler.schedule(hostId, 500);
            })
            .catch(() => {});
        },
      }),
      bb.sdk.subscribe({
        event: "host:changed",
        callback: (event) => {
          if (!onaHost(event.id)) return;
          // Give a dropped daemon the grace period to come back on its own first.
          if (event.changes.includes("host-disconnected")) scheduler.schedule(event.id, GRACE_MS + 1_000);
          else if (event.changes.includes("host-connected")) scheduler.schedule(event.id, 2_000);
        },
      }),
      bb.sdk.subscribe({
        event: "realtime:connection",
        callback: (event) => {
          if (event.reconnected) scheduler.schedule(ALL, 2_000);
        },
      }),
    );
  } catch (error) {
    bb.log.warn(`realtime events unavailable, relying on the 2-minute check: ${errorText(error)}`);
  }
  return () => unsubscribers.forEach((unsubscribe) => unsubscribe());
}
