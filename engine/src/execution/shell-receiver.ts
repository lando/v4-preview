import { ExecutionPolicyError } from "@lando/sdk/errors";
import type { ShellCommandOptions, ShellRunner } from "@lando/sdk/services";
import { Effect } from "effect";
import { ExecutionAdmission, authorizeHost } from "./admission.ts";

type Shell = ShellRunner["Service"];

// The built-in service and a selected override meet at the same receivers.
// Recognize only our own wrappers. Never cache an invocation or a permission.
const guarded = new WeakSet<Pick<Shell, "run">>();

const command = (dispatch: Shell["exec"]): Shell["exec"] =>
  Effect.fnUntraced(function* (source: string, options?: ShellCommandOptions) {
    if ((yield* ExecutionAdmission) === undefined) return yield* dispatch(source, options);
    // A session must supply a resolved directory. Never inherit the process cwd.
    const cwd = yield* authorizeHost("host-shell", options?.cwd ?? "");
    return yield* dispatch(source, { ...options, cwd });
  });

/** Observers and process preparation can outlive the original decision. */
export const recheckShellDirectory = Effect.fnUntraced(function* (
  pinned: string | undefined,
  actual: string | undefined,
) {
  if ((yield* ExecutionAdmission) === undefined) return;
  const current = yield* authorizeHost("host-shell", pinned ?? "");
  if (current !== pinned || current !== actual)
    return yield* new ExecutionPolicyError({
      message: "The authorized shell directory changed before dispatch.",
      remediation: "Retry with a stable, authorized working directory.",
    });
});

// Interactive input and staged files require authority beyond the working
// directory. The private decision currently covers explicit shell text only.
export const requireUnmanagedShell = Effect.fnUntraced(function* (cwd?: string) {
  if ((yield* ExecutionAdmission) === undefined) return;
  yield* authorizeHost("host-shell", cwd ?? "");
  return yield* new ExecutionPolicyError({
    message: "This execution context cannot authorize an interactive shell or script file.",
    remediation: "Use an authorized explicit host shell command.",
  });
});

export const admittedShellRun = (shell: Pick<Shell, "run">): Shell["run"] =>
  guarded.has(shell) ? shell.run : command((source, options) => shell.run(source, options));

export const admittedShell = (shell: Shell): Shell => {
  if (guarded.has(shell)) return shell;
  const receiver: Shell = Object.freeze({
    exec: command((source, options) => shell.exec(source, options)),
    run: admittedShellRun(shell),
    runScript: Effect.fnUntraced(function* (path, options) {
      yield* requireUnmanagedShell(options?.cwd);
      return yield* shell.runScript(path, options);
    }),
    interactive: Effect.fnUntraced(function* (spec) {
      yield* requireUnmanagedShell(spec.cwd);
      return yield* shell.interactive(spec);
    }),
  } satisfies Shell);
  guarded.add(receiver);
  return receiver;
};
