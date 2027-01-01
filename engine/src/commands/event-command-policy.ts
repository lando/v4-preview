/**
 * What an event step may run, beyond whether the command exists. The run that refuses a step and the
 * lint finding that reports it first both ask here. Pure, with no package imports.
 */

export interface EventCommandRefusal {
  readonly message: string;
  readonly remediation: string;
  /** A literal Landofile command with this refusal makes the app unplannable. */
  readonly rejectDuringPlanning?: true;
}

/** What the host's built-in commands say about running from an event step. */
export interface BuiltInEventCommands {
  /** Built-ins that no event step can run, by canonical id. */
  readonly refused: ReadonlyMap<string, EventCommandRefusal>;
  /** Built-ins that ask before execution, so a step has to approve them itself. */
  readonly asks: ReadonlySet<string>;
  /** A preview neither asks for approval nor starts the command's events. */
  readonly isPreview?: (command: string, flags: Readonly<Record<string, unknown>>) => boolean;
}

/** Refused whichever plugin owns the id: it has to run while nothing else changes the app. */
const CREDENTIALS_COMMAND = "db:creds:apply";

/** Why no event step can run a command, or undefined when one can. */
export const eventCommandRefusal = (
  command: string,
  builtIns: Pick<BuiltInEventCommands, "refused">,
): EventCommandRefusal | undefined =>
  command === CREDENTIALS_COMMAND
    ? {
        message: "Database credential changes cannot run from a Landofile event step.",
        remediation: `Remove this event step. Run \`lando ${CREDENTIALS_COMMAND}\` directly from the app directory while the database is running.`,
      }
    : builtIns.refused.get(command);

export const REENTRY_REMEDIATION =
  "Remove the lifecycle command cycle or call a non-lifecycle command from this event.";

/** The Landofile events a command starts. */
export interface StartedEvents {
  readonly always: readonly string[];
  /** Started only while the app is started, because there is nothing to stop or destroy otherwise. */
  readonly whileStarted: readonly string[];
}

const INIT = ["pre-init", "post-init"];
const START = ["pre-start", "post-start"];
const STOP = ["pre-stop", "post-stop"];

const relaunch = (name: "restart" | "rebuild", selected: boolean): StartedEvents => ({
  always: [...INIT, `pre-${name}`, `post-${name}`, ...(selected ? [] : START)],
  whileStarted: selected ? [] : STOP,
});

/** What a lifecycle command starts. `selected` means it names services with `--service`. */
type LifecycleEvents = (selected: boolean) => StartedEvents;

/** The app lifecycle commands, by canonical id. */
export const LIFECYCLE_COMMAND_EVENTS: ReadonlyMap<string, LifecycleEvents> = new Map<
  string,
  LifecycleEvents
>([
  ["app:start", () => ({ always: [...INIT, ...START], whileStarted: [] })],
  // A reset recreates the services it names with a selected start.
  ["app:storage:reset", () => ({ always: [...INIT, ...START], whileStarted: [] })],
  ["app:stop", (selected) => ({ always: [], whileStarted: selected ? [] : [...INIT, ...STOP] })],
  ["app:restart", (selected) => relaunch("restart", selected)],
  ["app:rebuild", (selected) => relaunch("rebuild", selected)],
  ["app:destroy", () => ({ always: [], whileStarted: [...INIT, "pre-destroy", ...STOP, "post-destroy"] })],
]);

/**
 * Events that run only while the app is started. The others can also run before its first start or
 * after `lando destroy` removed it.
 */
const STARTED_APP_EVENTS: ReadonlySet<string> = new Set(["pre-stop", "pre-destroy"]);

export interface EventCommandCall {
  readonly command: string;
  readonly flags: Readonly<Record<string, unknown>> | undefined;
  /** The app's tooling tasks. `app:<task>` runs the task's own pre and post events around it. */
  readonly tasks: Readonly<Record<string, unknown>> | undefined;
}

const startedEvents = ({ command, flags, tasks }: EventCommandCall): StartedEvents | undefined => {
  const lifecycle = LIFECYCLE_COMMAND_EVENTS.get(command);
  if (lifecycle !== undefined) {
    // `app:destroy --root` can name another app.
    if (flags?.root !== undefined) return undefined;
    const services = flags?.service;
    return lifecycle(services !== undefined && !(Array.isArray(services) && services.length === 0));
  }
  const name = command.startsWith("app:") ? command.slice("app:".length) : undefined;
  return name !== undefined && Object.hasOwn(tasks ?? {}, name)
    ? { always: [`pre-${name}`, `post-${name}`], whileStarted: [] }
    : undefined;
};

/** The event among `active` that `call` starts again every time, so the step that makes it is refused. */
export const reenteredEvent = <Event extends string>(
  call: EventCommandCall,
  active: readonly Event[],
): Event | undefined => {
  const started = startedEvents(call);
  return started === undefined
    ? undefined
    : active.find(
        (event) =>
          started.always.includes(event) ||
          (STARTED_APP_EVENTS.has(event) && started.whileStarted.includes(event)),
      );
};

/** How a step approves a destructive task or command. */
export const approveStepAdvice = (flag = "yes"): string =>
  `Set flags.${flag} to true on this step to approve it.`;
