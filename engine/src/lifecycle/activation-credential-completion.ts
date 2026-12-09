import type { LandoCommandWarning } from "@lando/sdk/schema";
import { Effect } from "effect";
import { publishCommandWarnings } from "../services/command-warnings.ts";
import {
  type CredentialAttempt,
  type DatabaseTarget,
  credentialFailureDetail,
  credentialRecovery,
} from "./activation-credential-policy.ts";

type ConvergenceContext = Extract<
  LandoCommandWarning,
  { code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED" }
>["context"];

export const completeActivationCredentials = <E, R>(
  targets: Iterable<DatabaseTarget>,
  attempt: (target: DatabaseTarget) => Effect.Effect<CredentialAttempt | undefined, E, R>,
) =>
  Effect.forEach(
    targets,
    (target) =>
      Effect.gen(function* () {
        const result = yield* attempt(target);
        if (result?.kind === "failed") {
          const { reason, kind, mutation, completed } = result.failure;
          yield* publishCommandWarnings([
            {
              code: "LANDO_DATABASE_CREDENTIAL_CONVERGENCE_FAILED",
              message: `Could not verify or apply database credentials for ${target.service.name}. ${credentialFailureDetail(result.failure)}`,
              remediation: credentialRecovery(result.failure),
              context: {
                service: target.service.name,
                family: target.connection.family,
                reason,
                ...(kind === undefined ? {} : ({ kind } satisfies Partial<ConvergenceContext>)),
                ...(mutation === undefined ? {} : ({ mutation } satisfies Partial<ConvergenceContext>)),
                ...(completed === undefined || completed.length === 0
                  ? {}
                  : ({ completed: completed.join(",") } satisfies Partial<ConvergenceContext>)),
              },
            },
          ]);
        }
        return { target, result };
      }),
    { concurrency: "unbounded" },
  ).pipe(
    Effect.map((results) => ({
      credentialChanges: results.flatMap(({ result }) =>
        result?.kind === "verified" && result.change !== undefined ? [result.change] : [],
      ),
      credentialUnready: new Set(
        results.flatMap(({ target, result }) =>
          target.connection.family === "mssql" && result?.kind === "failed" ? [target.service.name] : [],
        ),
      ),
    })),
  );
