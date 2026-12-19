import { expect, test } from "bun:test";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, ServiceName, appliedPlanRecord } from "@lando/sdk/schema";
import { DatabaseCredentialConvergence, LandofileService, UserAppResolver } from "@lando/sdk/services";
import { Effect, Layer } from "effect";
import { loadUserLandofile, planLoadedApp } from "../../src/landofile/app-resolution.ts";
import { layer as databaseLayer } from "../../src/operations/database-credential-convergence.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { makeExistingPlanHarness, supervisedStopDocument } from "./existing-plan-purpose-support.ts";

const db = ServiceName.make("db");

test("credential convergence plans a stop-signal Landofile as existing, not as a changed target", async () => {
  // Given an applied database app whose current Landofile also supervises a service with SIGCHLD
  const document = supervisedStopDocument({
    name: "credential-existing",
    services: { [db]: { type: "postgres:16" } },
  });
  const h = await makeExistingPlanHarness({ document });
  try {
    const desired = await Effect.runPromise(
      Effect.gen(function* () {
        const landofile = yield* loadUserLandofile(yield* LandofileService);
        return yield* planLoadedApp(landofile, { capabilities: "available", purpose: "existing" });
      }).pipe(Effect.provide(h.layer)),
    );
    const dbService = desired.services[db];
    if (dbService === undefined) throw new Error("expected the fixture database service");
    const { connection: _connection, ...appliedDb } = dbService;
    const applied = appliedPlanRecord({
      ...desired,
      services: { ...desired.services, [db]: appliedDb },
    });
    h.setApplied(applied);
    const landofile = await Effect.runPromise(compileTestLandofile(document, h.root));
    const dependencies = Layer.mergeAll(
      h.layer,
      Layer.succeed(RedactionService, makeRedactionService()),
      Layer.succeed(UserAppResolver, {
        current: Effect.succeed(landofile),
        load: () => Effect.succeed(landofile),
      }),
    );
    // When
    const outcome = await Effect.runPromise(
      Effect.flatMap(DatabaseCredentialConvergence, (service) =>
        service.reconcile({ root: AbsolutePath.make(h.root), apply: false }),
      ).pipe(Effect.result, Effect.provide(databaseLayer.pipe(Layer.provide(dependencies)))),
    );
    // Then planning accepted the stop signal; the refusal is the applied service's missing connection,
    // never the create-purpose "target changed" refusal
    expect(outcome).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "SqlCredentialTargetError", reason: "not-running" },
    });
  } finally {
    await h.cleanup();
  }
});
