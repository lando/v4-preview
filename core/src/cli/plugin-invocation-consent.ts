import { RedactionService, createStandaloneRedactor } from "@lando/redaction/service";
import type { CommandConfirmationError } from "@lando/sdk/errors";
import { escapeDiagnosticText } from "@lando/sdk/renderer";
import { CommandConfirmation } from "@lando/sdk/services";
import { Effect, Option } from "effect";
import { CliInvocation } from "../runtime/invocation-context";
import { type DestructivePolicy, confirmationFacts } from "./destructive-policy";
import { confirmationRefusal, requireConfirmation } from "./require-confirmation";

/** One plugin command call and the authority its own caller gave it. */
export interface PluginInvocation {
  readonly command: {
    readonly id: string;
    readonly summary?: string;
    /** The manifest's policy; absent for a command that declared none. */
    readonly destructive?: DestructivePolicy;
  };
  /** The flags exactly as this caller sent them; only they can answer without a question. */
  readonly flags: Readonly<Record<string, unknown>>;
  /** Whether this surface may ask at all, through `ConfirmationPrompt` or `InteractionService`. */
  readonly canAsk: boolean;
  /** Stdin was granted to the command as data. */
  readonly stdinIsData?: boolean;
  /**
   * Ask before `run` even when the policy leaves the question to the command. An `acknowledgeWith`
   * command is never asked about: its flag is the explicit input, and a run without it must work.
   */
  readonly askFirst?: boolean;
  /** Secrets in this invocation's input that the runtime has not registered yet. */
  readonly redactionTokens?: ReadonlyArray<string>;
}

/**
 * Bind one invocation's consent around a plugin command's `run`, in the same fiber. It asks for
 * `always` (or `askFirst`) before `run` and provides `CommandConfirmation` to it. An approval given
 * before `run` covers the whole invocation; one given through `require` covers only that question.
 * `run` is called only after that first answer, and nothing it keeps can approve anything once it ends.
 */
export const withPluginInvocationConsent = <A, E, R>(
  run: () => Effect.Effect<A, E, R>,
  invocation: PluginInvocation,
): Effect.Effect<A, E | CommandConfirmationError, Exclude<R, CommandConfirmation>> => {
  const { id, summary, destructive: policy } = invocation.command;
  if (policy === undefined)
    return Effect.suspend(run).pipe(
      Effect.provideService(CommandConfirmation, {
        require: () =>
          Effect.die(
            new Error(
              `Command ${id} asked for confirmation without a policy. Add \`"destructive": "when-needed"\` to its entry under landoPlugin.contributes.commands in package.json.`,
            ),
          ),
      }),
    );
  return Effect.gen(function* () {
    const { asks, flag } = confirmationFacts(policy);
    const answered = invocation.flags[flag] === true;
    const redaction = yield* Effect.serviceOption(RedactionService);
    const options = {
      sourceEnv: (yield* CliInvocation).env,
      redactionTokens: invocation.redactionTokens ?? [],
    };
    const redactor = Option.isSome(redaction)
      ? yield* redaction.value.forProfile("secrets", options)
      : createStandaloneRedactor("secrets", options);
    const ask = (
      request: { readonly message: string; readonly steps?: ReadonlyArray<string> },
      canAsk: boolean,
    ) =>
      requireConfirmation({
        commandId: id,
        flag,
        yes: answered,
        noInteractive: !canAsk,
        ...(invocation.stdinIsData === true ? { stdinIsData: true } : {}),
        message: redactor.redactString(request.message).split("\n").map(escapeDiagnosticText).join("\n"),
        ...(request.steps === undefined
          ? {}
          : {
              steps: request.steps.map((step) => escapeDiagnosticText(redactor.redactString(step))),
            }),
      });
    const first = asks === "always" || (asks !== "never" && invocation.askFirst === true);
    if (first)
      yield* ask({ message: `${summary === undefined ? "" : `${summary} `}Run ${id}?` }, invocation.canAsk);
    let running = true;
    const stillRunning = Effect.suspend(() =>
      running
        ? Effect.void
        : confirmationRefusal(
            "non-interactive",
            { commandId: id, flag },
            {
              message: `Command ${id} asked for confirmation after it ended.`,
              remediation: "Ask through CommandConfirmation before the command's run effect completes.",
            },
          ),
    );
    return yield* Effect.suspend(run).pipe(
      Effect.provideService(CommandConfirmation, {
        // An acknowledgement is typed in advance, so its flag is the only thing that satisfies it.
        require: Effect.fnUntraced(function* (request) {
          yield* stillRunning;
          if (!first) yield* ask(request, invocation.canAsk && asks !== "never");
          // The command can end while a question it left behind is still open.
          yield* stillRunning;
        }),
      }),
      Effect.ensuring(
        Effect.sync(() => {
          running = false;
        }),
      ),
    );
  });
};
