import { Context, type Effect } from "effect";

import type { CommandConfirmationError } from "../errors/command.ts";

/**
 * Asks before the running command deletes or overwrites something. Lando provides it to a plugin
 * command whose manifest declares `destructive: when-needed`, bound to that one invocation: `--yes`
 * accepts at once, a terminal prompts, an MCP client gets an elicitation, and anything that cannot
 * answer fails with reason `non-interactive`.
 */
export class CommandConfirmation extends Context.Service<
  CommandConfirmation,
  {
    /**
     * Succeeds only when the change is approved. Call it after finding what to change, before changing
     * it. `message` is the question, naming what will be deleted or overwritten. `steps` lists what the
     * command will do, in order; the error carries it when nobody approves.
     */
    readonly require: (request: {
      readonly message: string;
      readonly steps?: ReadonlyArray<string>;
    }) => Effect.Effect<void, CommandConfirmationError>;
  }
>()("@lando/core/CommandConfirmation") {}
