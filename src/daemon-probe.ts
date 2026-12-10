// The remote script that tells whether bb's daemon runs on a box (docs/sync.md rule 3), and the call that runs it
// over an open command channel and reads its exit code.
import type { sshExecutor } from "./ssh.ts";

/** Boxes connected by plugin versions up to 0.23 can run their daemon from this folder (the daemon probe's $1). */
const OLD_MACHINES_ROOT = "/workspaces/.bb-machines";

/**
 * Remote script for rule 3: exit 0 if a process's command line names a path
 * under ~/.bb-machines (as given and resolved through symlinks: on some boxes
 * it is a link to a folder elsewhere), under $1 (as given and resolved; boxes
 * connected by plugin versions up to 0.23 can run their daemon from it); 1 if
 * none does; and 2 if the process listing fails or can't be trusted, or a
 * folder path has a newline.
 * The caller treats any other exit, an SSH failure and a timeout as unknown, and
 * restarts nothing.
 */
export const DAEMON_PROBE = [
  "me=$$; pp=$PPID",
  // A ps that exits non-zero, even after printing part of its list, is unknown.
  "out=$(ps -e -o pid= -o ppid= -o args=) || exit 2",
  'root="$HOME/.bb-machines"',
  // Each folder is matched as given and resolved: a daemon's command line carries the resolved path.
  'for dir in "$root" "$(readlink -f "$root" 2>/dev/null)" "$1" "$(readlink -f "$1" 2>/dev/null)"; do',
  '  [ -n "$dir" ] || continue',
  // A newline in a folder path can't be matched within one listing line: the answer is unknown.
  '  case $dir in *"',
  '"*) exit 2 ;; esac',
  // This shell is skipped by pid; its $(...) subshell, which carries this shell's argv, by ppid. awk starts after the listing, so it is never in it.
  // A listing without this shell under its parent is untrusted (ps ignores -o, or no awk): the answer is 2.
  `  export d="$dir/"; printf '%s\\n' "$out" | awk -v me="$me" -v pp="$pp" '$1==me && $2==pp {ok=1} $1!=me && $1!=pp && $2!=me && index($0, ENVIRON["d"]) {f=1} END {exit ok ? !f : 2}'`,
  "  case $? in 0) exit 0 ;; 1) ;; *) exit 2 ;; esac",
  "done",
  "exit 1",
].join("\n");

/**
 * Runs DAEMON_PROBE: true, false, or null when SSH or the process check on the box couldn't tell. Only call it for a
 * box Ona reports RUNNING (SSH starts stopped boxes).
 */
export async function daemonAlive(
  executor: ReturnType<typeof sshExecutor>,
  signal: AbortSignal,
): Promise<boolean | null> {
  const { exitCode } = await executor
    .exec({
      command: ["bash", "-c", DAEMON_PROBE, "bb-ona-probe", OLD_MACHINES_ROOT],
      stdin: "",
      timeoutMs: 15_000,
      signal,
      onOutput: () => {},
    })
    .catch(() => ({ exitCode: -1 }));
  return exitCode === 0 ? true : exitCode === 1 ? false : null;
}
