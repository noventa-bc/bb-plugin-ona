// The connect path of the "ona" provider: starts a box, waits for SSH, opens the tunnel, then connects bb's daemon.
import type { BbPluginApi, MachineExecutor } from "@get-bb/plugin-sdk";
import {
  deleteRequested,
  isArchived,
  isRunning,
  isStarting,
  metric,
  readFailureReason,
  waitForReady,
  type OnaEnvironment,
} from "./ona.ts";
import type { OnaResource, PluginMachineProviderProgress, ProviderDeps } from "./provider.ts";
import { short, STOPPED } from "./reconcile.ts";
import { DAEMON_ENV, pollSsh, shellQuote, sshCapture, sshCheck, sshExecutor } from "./ssh.ts";
import { pollUntil } from "./time.ts";

/** A connect whose box was closed after its mark: it opened no tunnel, so it closes none. */
class TunnelRefused extends Error {}

/** Ona can be slow to wake a dev container; give each SSH check this long. */
const CHECK_TIMEOUT_MS = 5 * 60_000;

/** Who asked for a wake: a waiting thread on an active machine (the sync pass), or `bb ona resume`. */
export type WakeVia = "wake-thread" | "wake-cmd";

/**
 * A connect call's start. ensureRunning sets `started` just before it calls Ona's start, so the call still knows it
 * started the box when that start or the connect throws. create sets `created` once Ona's createEnvironment returns,
 * so a create that fails before then reads `running`.
 */
export interface StartTrace {
  via: "create" | "resume" | WakeVia;
  started: boolean;
  created: boolean;
}

/** The connect path bound to one registration; provider.ts calls the functions it returns. */
export function connectHelpers(bb: BbPluginApi, deps: ProviderDeps) {
  const { ona, tunnels, executorFor = sshExecutor } = deps;
  // When the provider registered, which is when the plugin loaded: the start lines' `up` counts seconds from it.
  const loadedAt = Date.now();

  /**
   * Starts a stopped box, after Ona's own starts and stops finish. Resolves true when it called `ona.start`, and false
   * when no start was called (the box was running, or Ona started it during the waits). The waits share one 25-minute
   * deadline: a 15-minute start wait plus a 10-minute stop wait. A failed read is asked again. A wait that runs out
   * judges the box as the read that began the wait showed it, or fails with its last read's error when that read failed.
   * A caller that aborted before Ona's start is called is not started.
   */
  async function ensureRunning(
    env: OnaEnvironment,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
    trace: StartTrace,
  ) {
    // Ona's own starts and stops finish first, one wait at a time, each judged on the read it settles on: a box that
    // starts or stops again while it is waited for is waited for again, until the shared deadline.
    const deadline = Date.now() + 25 * 60_000;
    while (!isRunning(env) && (isStarting(env) || env.status?.phase === "ENVIRONMENT_PHASE_STOPPING")) {
      const verb = isStarting(env) ? "starting" : "stopping";
      const left = deadline - Date.now();
      if (left <= 0) break;
      const waitLine = `Waiting for Ona to finish ${verb} ${env.metadata.name ?? env.id}`;
      let shown = waitLine;
      const show = (line: string) => {
        if (line !== shown) report.step((shown = line));
      };
      report.step(waitLine);
      bb.log.info(`${trace.via}: waiting for Ona to finish ${verb} ${env.metadata.name ?? env.id}`);
      // The last read's error, while it failed: a failed read is unknown, so the wait asks again (decision 0005).
      let failed: Error | undefined;
      const settled = await pollUntil(
        async () => {
          let current;
          try {
            current = await ona.getEnvironmentIfExists(env.id, signal);
            failed = undefined;
          } catch (error) {
            // An abort cuts pollUntil's sleep short, and pollUntil throws it at its next check.
            failed = error as Error;
            if (!signal.aborted) show(`Waiting for Ona: ${readFailureReason(error)}`);
            return undefined;
          }
          if (!current) throw new Error(`Ona environment ${env.metadata.name ?? env.id} disappeared while ${verb}.`);
          const stillWaiting =
            verb === "starting" ? isStarting(current) : current.status?.phase === "ENVIRONMENT_PHASE_STOPPING";
          if (stillWaiting) show(waitLine);
          return stillWaiting ? undefined : current;
        },
        { deadlineMs: Math.min((verb === "starting" ? 15 : 10) * 60_000, left), intervalMs: 5_000, signal },
      );
      // A wait that runs out on a failed read fails with it; after a good read, it keeps the box as the read that
      // began the wait showed it: judged below.
      if (!settled && failed) throw failed;
      if (!settled) break;
      env = settled;
    }
    if (isRunning(env)) return false;
    // Only a box the last read shows stopped or stopping is started (a stop wait that runs out still reaches the start,
    // which Ona refuses). A deleting, deleted or failed box is refused, and so is an archived box or one Ona was asked
    // to delete (docs/sync.md rule 1).
    const phase = env.status?.phase ?? "";
    if (!STOPPED.has(phase)) {
      throw new Error(`Ona shows ${env.metadata.name ?? env.id} ${short(phase)}, so it was not started.`);
    }
    if (deleteRequested(env)) {
      throw new Error(`Ona shows ${env.metadata.name ?? env.id} deleting, so it was not started.`);
    }
    if (isArchived(env)) {
      throw new Error(
        `Ona shows ${env.metadata.name ?? env.id} archived, so it was not started. Unarchive it in Ona, then try again.`,
      );
    }
    signal.throwIfAborted();
    report.step(`Starting Ona environment ${env.metadata.name ?? env.id}`);
    // Logged before the call on purpose: a start that fails may still have started the box, so the line records
    // the attempt.
    bb.log.info(metric("start", { env: env.id, via: trace.via, up: Math.round((Date.now() - loadedAt) / 1000) }));
    trace.started = true;
    await ona.start(env.id, signal);
    return true;
  }

  async function waitForTunnel(executor: MachineExecutor, signal: AbortSignal) {
    const url = `http://127.0.0.1:${deps.port()}/health`;
    const probe = sshCheck(executor, `curl -sf -o /dev/null --max-time 5 ${shellQuote(url)}`, signal, CHECK_TIMEOUT_MS);
    const what = "The devbox could not reach the bb server through the SSH tunnel";
    await pollSsh(probe, what, { minutes: 10, intervalMs: 3_000, signal, hint: ". Check `bb plugin logs ona`." });
  }

  async function preflight(executor: MachineExecutor, report: PluginMachineProviderProgress, signal: AbortSignal) {
    report.step("Checking devbox prerequisites (node, npm, curl)");
    const { exitCode, output } = await sshCapture(
      executor,
      [
        "missing=''",
        'for c in node npm curl git; do command -v $c >/dev/null || missing="$missing $c"; done',
        '[ -z "$missing" ] || { echo "missing:$missing"; exit 3; }',
        'node -e \'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=19)?0:4)\' || { echo "node $(node -v) is older than 22.19"; exit 4; }',
      ].join("\n"),
      signal,
      CHECK_TIMEOUT_MS,
    );
    if (exitCode !== 0) {
      throw new Error(`Devbox is missing bb prerequisites: ${output.trim().slice(-300)}`);
    }
  }

  async function connect(
    resource: OnaResource,
    key: string,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
    /** The box wasn't running when this began, so a start is under way (see `readiness`). */
    started = false,
    /** The tunnels' mark taken before the caller read the machine: a close after it refuses the tunnel. */
    since: number,
  ) {
    await waitForReady(ona, resource.envId, resource.envName, report, signal, started);
    // Safety rule 1 for every SSH command below: Ona is asked first, and the command runs only on a ready answer.
    const ssh = executorFor(deps.sshBinary, resource.envId, DAEMON_ENV);
    const executor: MachineExecutor = {
      exec: async (request) => {
        await waitForReady(ona, resource.envId, resource.envName, report, request.signal);
        return ssh.exec(request);
      },
    };
    report.step("Waiting for the dev container to accept SSH");
    const sshUp = sshCheck(executor, "true", signal, CHECK_TIMEOUT_MS);
    await pollSsh(sshUp, "Could not SSH into the devbox", { minutes: 10, intervalMs: 5_000, signal });
    if (!tunnels.ensure(resource.envId, since)) {
      throw new TunnelRefused(
        `bb suspended or removed the machine on ${resource.envName} while it connected, so its tunnel stays closed.`,
      );
    }
    report.step("Opening SSH reverse tunnel to bb server");
    await waitForTunnel(executor, signal);
    await preflight(executor, report, signal);
    report.step("Installing and enrolling the bb daemon");
    return bb.experimental_machines.bootstrap({ key, executor, report, signal });
  }

  /**
   * connect() for a machine bb doesn't show active yet (create, resume). A wake that starts its box is the one
   * exception: bb shows the machine active, and a failed connect still closes the tunnel it opened.
   */
  async function connectOrClose(
    resource: OnaResource,
    report: PluginMachineProviderProgress,
    signal: AbortSignal,
    started: boolean,
    since: number,
  ) {
    try {
      return await connect(resource, resource.key, report, signal, started, since);
    } catch (error) {
      // A refused open left a newer flow's tunnel as it was; closing it would end that flow's tunnel.
      if (!(error instanceof TunnelRefused)) await disconnect(resource.envId);
      throw error;
    }
  }

  async function disconnect(envId: string) {
    tunnels.stop(envId);
  }

  return { ensureRunning, connect, connectOrClose, disconnect };
}
