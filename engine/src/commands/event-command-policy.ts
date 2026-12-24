/**
 * What an event step may run, beyond whether the command exists. The run that refuses a step and the
 * lint finding that reports it first both ask here. Pure, with no package imports.
 */

export interface EventCommandRefusal {
  readonly message: string;
  readonly remediation: string;
}

/** What the host's built-in commands say about running from an event step. */
export interface BuiltInEventCommands {
  /** Built-ins that no event step can run, by canonical id. */
  readonly refused: ReadonlyMap<string, EventCommandRefusal>;
  /** Built-ins that ask before every run, so a step has to approve them itself. */
  readonly asks: ReadonlySet<string>;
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

/**
 * Whether `command` starts the very event whose step runs it, such as `app:start` in `post-start`.
 * After `post-destroy` nothing is left to destroy, so `app:destroy` there runs no event again.
 */
export const reentersOwnEvent = (command: string, event: string): boolean =>
  event !== "post-destroy" && command === `app:${event.replace(/^(?:pre|post)-/u, "")}`;

/** How a step approves a destructive task or command. A block mapping, because Landofiles allow no other. */
export const approveStepAdvice = (flag = "yes"): string =>
  `Set flags.${flag} to true on this step to approve it.`;
