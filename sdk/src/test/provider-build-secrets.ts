import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Effect, Redacted, Result } from "effect";
import {
  AbsolutePath,
  type AppPlan,
  type BuildSecretPlan,
  ProviderId,
  type ServicePlan,
} from "../schema/index.ts";
import type { RuntimeProviderShape } from "../services/index.ts";
import { TEST_APP_ID, TEST_SERVICE_NAME, makeTestServicePlan, requireContract, utf8 } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";

const SECRET: BuildSecretPlan = {
  name: "contract",
  id: "contract",
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "value", value: { _tag: "SecretRef", reference: "CONTRACT" } },
};
type ArtifactFields = Partial<Pick<ServicePlan, "artifact" | "extensions">>;

const EXPECTED = "contract-build-secret";
/** Fails the build unless the secret holds `EXPECTED`. */
const READ = `test "$(cat /run/secrets/${SECRET.id})" = ${EXPECTED}`;

/**
 * A provider that declares `buildSecrets` gives them to Dockerfile builds and to authored build steps. Any
 * other provider refuses a request that carries one, because its build would leave the value in the image.
 */
export const checkBuildSecrets = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const base = makeTestServicePlan(ProviderId.make(provider.id));
  const build = (label: string, fields: ArtifactFields, value: string) => {
    const service: ServicePlan = { ...base, ...fields, buildSecrets: [SECRET] };
    const { id, uid, gid, mode } = SECRET;
    return Effect.scoped(
      provider.buildArtifact({
        app: TEST_APP_ID,
        service: TEST_SERVICE_NAME,
        plan: { ...plan, services: { [TEST_SERVICE_NAME]: service } },
        buildKey: `contract-build-secret-${label}`,
        ref: `lando-contract-build-secret-${label}:latest`,
        labels: {},
        secrets: [{ id, uid, gid, mode, content: Redacted.make(utf8(value)) }],
      }),
    );
  };
  const authoredStep = (command: string): ArtifactFields => ({
    extensions: {
      ...base.extensions,
      "@lando/core/service-features": {
        buildSteps: [{ id: "authored-artifact:contract", phase: "build", command }],
      },
    },
  });

  if (!provider.capabilities.buildSecrets) {
    // The step passes without the secret, so only a refusal can fail this build.
    const refused = yield* Effect.result(build("refused", authoredStep("true"), EXPECTED));
    yield* requireContract(
      Result.isFailure(refused),
      "buildArtifact refuses build secrets when buildSecrets is not declared",
    );
    return;
  }

  const context = yield* Effect.promise(() => mkdtemp(join(tmpdir(), "lando-contract-build-secret-")));
  const dockerfile: ArtifactFields = {
    artifact: {
      kind: "build",
      context: AbsolutePath.make(context),
      specInline: `FROM ${base.artifact?.kind === "ref" ? base.artifact.ref : "node:22-alpine"}\nRUN --mount=type=secret,id=${SECRET.id} ${READ}\n`,
    },
  };
  yield* Effect.gen(function* () {
    for (const [label, fields] of [
      ["dockerfile", dockerfile],
      ["step", authoredStep(READ)],
    ] as const) {
      const artifact = yield* build(label, fields, EXPECTED).pipe(
        providerContractStep(`a ${label} build reads its secret`),
      );
      // Only the value differs, so a reused layer would succeed here.
      const other = yield* Effect.result(build(label, fields, "another-build-secret"));
      yield* requireContract(
        Result.isFailure(other),
        `a ${label} build runs again with the value it was given`,
      );
      yield* provider
        .removeArtifact({ providerId: artifact.providerId, ref: artifact.ref, pruneParents: false })
        .pipe(providerContractStep("removeArtifact removes the build secret fixture"));
    }
  }).pipe(Effect.ensuring(Effect.promise(() => rm(context, { recursive: true, force: true }))));
});
