import { ProviderInternalError } from "@lando/sdk/errors";
import type { RuntimeProviderShape } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import { plan } from "../operations/start-progress-topology-support.ts";

export const execUnavailable = new ProviderInternalError({
  providerId: plan.provider,
  operation: "exec",
  message: "Temporary exec transport failure",
  remediation: "Retry after startup.",
});

/** A SQL Server whose `sa` login is `FixturePassword1!` and whose catalog may lack `appdb`. */
export const mssqlExec =
  (state: {
    databaseExists: boolean;
    managed?: { ready: boolean; catalogReads: number };
    loseWriteResponse?: boolean;
    writeResponse?: ReturnType<RuntimeProviderShape["execStream"]>;
    verificationResponse?: ReturnType<RuntimeProviderShape["execStream"]>;
  }): RuntimeProviderShape["execStream"] =>
  (_target, options) =>
    Stream.unwrap(
      Effect.promise(async () => {
        const input = new TextDecoder().decode(
          await Bun.readableStreamToArrayBuffer(
            new ReadableStream({
              async start(controller) {
                for await (const chunk of options.stdinStream ?? []) controller.enqueue(chunk);
                controller.close();
              },
            }),
          ),
        );
        const sa = options.command.includes("sa") && options.env?.SQLCMDPASSWORD === "FixturePassword1!";
        const managedProof = options.command.includes("lando_admin") && input.includes("IS_SRVROLEMEMBER");
        const managedWorks = managedProof && state.managed?.ready === true;
        if (state.managed && sa && input.includes("IS_SRVROLEMEMBER")) state.managed.ready = true;
        if (state.managed && input.includes("sys.server_principals") && input.includes("COUNT(*)")) {
          state.managed.catalogReads++;
          return Stream.make(
            { kind: "stdout" as const, chunk: new TextEncoder().encode("1\n") },
            { exitCode: 0 },
          );
        }
        const admin = sa || (options.command.includes("lando_admin") && state.managed?.ready === true);
        if (
          state.databaseExists &&
          sa &&
          input.includes("IS_SRVROLEMEMBER") &&
          state.verificationResponse !== undefined
        )
          return state.verificationResponse;
        if (sa && input.includes("CREATE DATABASE [appdb]")) {
          state.databaseExists = true;
          if (state.writeResponse !== undefined) return state.writeResponse;
          if (state.loseWriteResponse) return Stream.fail(execUnavailable);
        }
        const stdout = managedProof
          ? managedWorks
            ? "1\n"
            : ""
          : !admin
            ? ""
            : input.includes("IS_SRVROLEMEMBER")
              ? "1\n0\n"
              : input.includes("state_desc")
                ? state.databaseExists
                  ? "appdb\tONLINE\n"
                  : ""
                : input.includes("ORIGINAL_LOGIN()")
                  ? "sa\n"
                  : "";
        return Stream.make(
          { kind: "stdout" as const, chunk: new TextEncoder().encode(stdout) },
          { exitCode: (managedProof ? managedWorks : admin) ? 0 : 1 },
        );
      }),
    );
