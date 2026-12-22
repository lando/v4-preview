// Linux standard signals; realtime signals are sent to the engine as numbers.
// Kernel numbering: 1..31 are standard signals and 32..64 are the kernel's
// realtime range. libc (and Go's runtime, which the helper is written in)
// reserves 32 and 33 for its own use, so `signal.Notify` never delivers them.
const STOP_SIGNAL_NAMES: Readonly<Record<number, string>> = {
  1: "HUP",
  2: "INT",
  3: "QUIT",
  4: "ILL",
  5: "TRAP",
  6: "ABRT",
  7: "BUS",
  8: "FPE",
  9: "KILL",
  10: "USR1",
  11: "SEGV",
  12: "USR2",
  13: "PIPE",
  14: "ALRM",
  15: "TERM",
  16: "STKFLT",
  17: "CHLD",
  18: "CONT",
  19: "STOP",
  20: "TSTP",
  21: "TTIN",
  22: "TTOU",
  23: "URG",
  24: "XCPU",
  25: "XFSZ",
  26: "VTALRM",
  27: "PROF",
  28: "WINCH",
  29: "IO",
  30: "PWR",
  31: "SYS",
};

const STOP_SIGNAL_ALIASES: Readonly<Record<string, string>> = {
  IOT: "ABRT",
  CLD: "CHLD",
  POLL: "IO",
};

const STOP_SIGNAL_BY_NAME: Readonly<Record<string, number>> = Object.fromEntries(
  Object.entries(STOP_SIGNAL_NAMES).map(([number, name]) => [name, Number(number)]),
);

const STOP_SIGNAL_MIN = 1;
const STOP_SIGNAL_MAX = 64;
/**
 * 32 and 33 are the kernel's first two realtime signals, but libc and the Go
 * runtime reserve them internally, so the helper can never receive one as a
 * stop signal. The authored `RTMIN+n` spelling follows the engine and libc
 * convention: realtime signal 0 is kernel number 34 and `RTMAX` is 64.
 */
const STOP_SIGNAL_RESERVED: ReadonlySet<number> = new Set([32, 33]);
/**
 * The helper's reaper consumes SIGCHLD, and Go's runtime sends itself SIGURG to
 * preempt goroutines, so neither can also request a stop.
 */
const STOP_SIGNAL_HELPER_OWNED: ReadonlySet<number> = new Set([17, 23]);
const STOP_SIGNAL_RTMIN = 34;

/** A number the helper and an engine can both act on. */
const deliverable = (number: number): boolean =>
  number >= STOP_SIGNAL_MIN &&
  number <= STOP_SIGNAL_MAX &&
  !STOP_SIGNAL_RESERVED.has(number) &&
  !STOP_SIGNAL_HELPER_OWNED.has(number);

export interface CanonicalStopSignal {
  /** What `service-run --stop-signal` receives. */
  readonly number: number;
  /** What a create request sends as `StopSignal`. */
  readonly name: string;
}

const canonical = (number: number): CanonicalStopSignal => {
  const name = STOP_SIGNAL_NAMES[number];
  return { number, name: name === undefined ? String(number) : `SIG${name}` };
};

/** The kernel number a signal spelling names, if it names one in 1..64. */
const signalNumber = (text: string): number | undefined => {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const inRange = (number: number) =>
    number >= STOP_SIGNAL_MIN && number <= STOP_SIGNAL_MAX ? number : undefined;
  if (/^[0-9]+$/u.test(trimmed)) return inRange(Number(trimmed));
  const upper = trimmed.toUpperCase();
  const named = upper.startsWith("SIG") ? upper.slice(3) : upper;
  const numeric = STOP_SIGNAL_BY_NAME[STOP_SIGNAL_ALIASES[named] ?? named];
  if (numeric !== undefined) return numeric;
  // A bare RTMIN/RTMAX is the same signal as offset zero, and both engines
  // accept it; the helper receives the kernel number either way.
  if (named === "RTMIN" || named === "RTMAX") return named === "RTMIN" ? STOP_SIGNAL_RTMIN : STOP_SIGNAL_MAX;
  const realtime = /^RT(MIN\+|MAX-)([0-9]{1,2})$/u.exec(named);
  if (realtime === null) return undefined;
  const offset = Number(realtime[2]);
  return inRange(realtime[1] === "MIN+" ? STOP_SIGNAL_RTMIN + offset : STOP_SIGNAL_MAX - offset);
};

/**
 * Canonicalize an authored `stop_signal`: an optional `SIG` prefix, a signal
 * name, a decimal, `RTMIN` / `RTMAX` (also `SIGRTMIN` / `SIGRTMAX`), or
 * `RTMIN+n` / `RTMAX-n`. Returns undefined for anything a container engine
 * would not accept or the helper cannot treat as a stop request, so the
 * caller can fail before mutation.
 */
export const parseStopSignal = (text: string): CanonicalStopSignal | undefined => {
  const number = signalNumber(text);
  return number !== undefined && deliverable(number) ? canonical(number) : undefined;
};

/**
 * Unlike {@link parseStopSignal}, observation accepts signals reserved by the helper:
 * this reports what the container has, not what Lando may request.
 */
export const observedStopSignalName = (text: string): string | undefined => {
  const number = signalNumber(text);
  return number === undefined ? undefined : canonical(number).name;
};

/**
 * Whether an exited command failed rather than finished or was stopped. A stop sends the container's
 * own stop signal (SIGTERM when it configures none, and from a host shutting down), then SIGKILL
 * once the grace period ends; a command one of those ends exits with 128 plus its number. An
 * out-of-memory kill is a SIGKILL nobody asked for, so the engine's flag decides that code. It decides
 * no other: the engine also sets it when a child process ran out of memory and the command lived on.
 */
export const exitedByFailure = (run: {
  readonly exitCode?: number | undefined;
  readonly oomKilled?: boolean | undefined;
  readonly stopSignal?: string | undefined;
}): boolean => {
  if (run.exitCode === undefined || run.exitCode === 0) return false;
  const signal = run.exitCode - 128;
  if (signal === signalNumber("SIGKILL")) return run.oomKilled === true;
  return signal !== signalNumber("SIGTERM") && signal !== signalNumber(run.stopSignal ?? "");
};
