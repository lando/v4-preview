import { realpathSync } from "node:fs";
import { ProcessExecError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Layer, Stream } from "effect";
import {
  AuthorizeProjectTypeScript,
  prepareTypeScriptApprovalContent,
} from "../src/typescript-approval-content.ts";
import { typeScriptApprovalRequired } from "../src/typescript-evaluation.ts";

export const fixtureAuthorRunner: typeof ProcessRunner.Service = {
  run: (options) =>
    Effect.tryPromise({
      try: async (signal) => {
        if (options.cmd !== process.execPath || !options.args.includes("--no-install"))
          throw new Error("Unexpected author discovery fixture process");
        const child = Bun.spawn([options.cmd, ...options.args], {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.env === undefined ? {} : { env: options.env }),
          stdin:
            typeof options.stdin === "string"
              ? new TextEncoder().encode(options.stdin)
              : (options.stdin ?? "ignore"),
          stdout: "pipe",
          stderr: "pipe",
          signal,
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          child.stdout.text(),
          child.stderr.text(),
        ]);
        return { exitCode, stdout, stderr };
      },
      catch: () =>
        new ProcessExecError({
          cmd: options.cmd,
          message: "Could not run the test child",
          remediation: "Check the Bun executable",
        }),
    }),
  stream: () => Stream.empty,
  streamWithExit: () => Stream.empty,
};

/** Approve only fixtures in this test's temporary root, using the production snapshot compiler. */
export const approvedTypeScriptFixture = (root: string) => {
  const canonical = realpathSync(root);
  return Layer.succeed(AuthorizeProjectTypeScript, (appRoot, source) => {
    const refusal = typeScriptApprovalRequired({ appRoot, filePath: source.filePath });
    if (appRoot !== canonical && appRoot !== root) return Effect.fail(refusal);
    return prepareTypeScriptApprovalContent(canonical, [source], fixtureAuthorRunner).pipe(
      Effect.flatMap(({ snapshot }) => snapshot),
      Effect.mapError(() => refusal),
    );
  });
};
