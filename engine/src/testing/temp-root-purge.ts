import { CommandResultEnvelope, PurgeProofFailure } from "@lando/sdk/schema";
import type { ProcessResult } from "@lando/sdk/services";
import { Option, Schema } from "effect";
import { UninstallResultSchema } from "../operations/uninstall.ts";
import { retirementError } from "./temp-root-failure.ts";

const Envelope = Schema.fromJsonString(CommandResultEnvelope);
const Claims = Schema.Array(Schema.Struct({ proofFailure: Schema.optionalKey(PurgeProofFailure) }));
export const PURGE = "uninstall --purge";

export const purgeFailure = ({ exitCode, stdout }: ProcessResult) => {
  const line = stdout.trim().split("\n").at(-1);
  const envelope = Option.getOrUndefined(Schema.decodeUnknownOption(Envelope)(line));
  if (!envelope) return retirementError(PURGE, `Exit ${exitCode}. Missing or invalid uninstall JSON result.`);
  if (envelope.command !== "meta:uninstall")
    return retirementError(PURGE, "Unexpected command in uninstall result.");
  const result = Schema.is(UninstallResultSchema)(envelope.result) ? envelope.result : undefined;
  const claims =
    envelope.error?._tag === "UninstallUnverifiedEnginesError" && Schema.is(Claims)(envelope.error.claims)
      ? envelope.error.claims
      : [];
  const failures = [
    ...claims.flatMap(({ proofFailure }) =>
      proofFailure ? [{ ...proofFailure, phase: "preflight" as const }] : [],
    ),
    ...(result?.engines ?? []).flatMap(({ result }) =>
      result && "proofFailure" in result && result.proofFailure
        ? [{ ...result.proofFailure, phase: "sweep" as const }]
        : [],
    ),
  ];
  if (
    exitCode === 0 &&
    envelope.ok &&
    !envelope.error &&
    result?.mode === "purge" &&
    !result.failed &&
    !result.refused &&
    !result.dryRun &&
    !result.unverifiedEngines?.length &&
    !result.unattributableRecords?.length &&
    !result.forgottenEngines?.length &&
    !result.steps.some((step) => "outcome" in step && step.outcome === "failed") &&
    !result.engines?.some(
      ({ result: row }) => row && (row.action === "failed" || row.retained.length || row.failed.length),
    ) &&
    failures.length === 0
  )
    return;
  // Preserve only bounded probe facts. Raw errors, claims and endpoint strings can carry private data.
  const unique = new Map<string, (typeof failures)[number]>();
  for (const { provider, probe, reason, phase } of failures) {
    const name = provider === "podman" || provider === "docker" || provider === "lando" ? provider : "other";
    unique.set(`${phase} ${name} ${probe} ${reason}`, { provider: name, probe, reason, phase });
  }
  const context = new Set<string>();
  for (const step of result?.steps ?? []) {
    if (step.outcome === "failed") context.add(`failed ${step.status} step`);
  }
  for (const { result: row } of result?.engines ?? []) {
    if (row?.action === "failed") context.add(`failed engine ${row.attempted}`);
    else if (row?.failed.length || row?.retained.length) context.add("engine resources remain");
  }
  const label =
    envelope.error?._tag === "UninstallUnverifiedEnginesError"
      ? "UninstallUnverifiedEnginesError"
      : result
        ? "Incomplete purge"
        : "Uninstall failed";
  return retirementError(PURGE, [`Exit ${exitCode}. ${label}.`, ...unique.keys(), ...context].join(" "), [
    ...unique.values(),
  ]);
};
