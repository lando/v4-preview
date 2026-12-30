import { loadEvaluatedConfigUpgrades } from "@lando/engine/operations/app-config-upgrade";
import * as LandofileServiceLayer from "@lando/engine/services/landofile-live";
import { LandofileService } from "@lando/sdk/services";
import { Effect, Option, Result } from "effect";
import type { DoctorFinding, DoctorSectionResult } from "./doctor-contract";

const failureReason = (error: unknown): string =>
  typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
    ? error.message
    : "Lando could not evaluate recommended Landofile upgrades.";

export const configUpgradeFindings = Effect.fnUntraced(function* () {
  const existing = yield* Effect.serviceOption(LandofileService);
  const load = loadEvaluatedConfigUpgrades();
  const outcome = yield* Effect.result(
    Option.isSome(existing)
      ? load.pipe(Effect.provideService(LandofileService, existing.value))
      : load.pipe(Effect.provide(LandofileServiceLayer.layerDefault)),
  );
  if (Result.isFailure(outcome)) {
    return {
      checks: [],
      skipped: [{ check: "config-upgrades", reason: failureReason(outcome.failure) }],
    };
  }
  const loaded = outcome.success;
  if (loaded.evaluated.length === 0) {
    const empty: DoctorSectionResult = {
      checks: [
        {
          name: "config-upgrade",
          status: "pass",
          severity: "info",
          context: {},
          solutions: [],
        },
      ],
    };
    return empty;
  }
  const checks: DoctorFinding[] = loaded.evaluated.map(({ listing }) => ({
    name: "config-upgrade",
    subject: listing.id,
    status: listing.status === "pending" || listing.status === "conflicting" ? "warn" : "pass",
    severity: listing.status === "pending" || listing.status === "conflicting" ? "warn" : "info",
    context: {
      id: listing.id,
      status: listing.status,
      services: listing.services.join(","),
      ...(listing.docsUrl === undefined ? {} : { docsUrl: listing.docsUrl }),
    },
    solutions: [
      {
        kind: "manual",
        description: listing.reason,
        command: listing.command,
      },
    ],
  }));
  return { checks };
});
