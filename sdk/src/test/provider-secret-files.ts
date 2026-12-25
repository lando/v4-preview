import { Effect, Redacted, Result, Schema } from "effect";
import { AppId, type AppPlan, PortablePath, ProviderId, type SecretFilePlan } from "../schema/index.ts";
import type { ResolvedSecretFile, RuntimeProviderShape } from "../services/index.ts";
import { TEST_SERVICE_NAME, bytesEqual, makeTestServicePlan, requireContract, utf8 } from "./_shared.ts";
import { providerContractStep } from "./provider-contract-step.ts";
import { waitForProviderFixture } from "./provider-fixture-logs.ts";

const TARGET = Schema.decodeUnknownSync(PortablePath)("/run/secrets/contract");
const FILE: SecretFilePlan = {
  name: "contract",
  target: TARGET,
  uid: 0,
  gid: 0,
  mode: 0o444,
  source: { kind: "value", value: { _tag: "SecretRef", reference: "CONTRACT" } },
};

/**
 * A provider that declares `secretFiles` gives a new container the current value and never changes it:
 * a later start keeps a container that holds that value and replaces one that holds another.
 */
export const checkSecretFiles = Effect.fnUntraced(function* (provider: RuntimeProviderShape, plan: AppPlan) {
  const declared = (provider.capabilities.secretFiles ?? "none") !== "none";
  if (!declared) return;
  // The container's own label names the file, so no service has to be requested.
  const read = (app: AppId) => provider.readContainerSecrets({ app }, { services: [] });
  const secretPlan: AppPlan = {
    ...plan,
    services: {
      [TEST_SERVICE_NAME]: { ...makeTestServicePlan(ProviderId.make(provider.id)), secretFiles: [FILE] },
    },
  };
  const bringDown = (containers: "stop" | "remove") =>
    provider
      .bringDown({ app: plan.id }, containers === "stop" ? { containers } : { containers, volumes: false })
      .pipe(providerContractStep(`bringDown ${containers} around secret files`));
  const start = (value: string, reconcile = false) => {
    const file: ResolvedSecretFile = {
      target: FILE.target,
      uid: FILE.uid,
      gid: FILE.gid,
      mode: FILE.mode,
      content: Redacted.make(utf8(value)),
    };
    return Effect.scoped(
      provider.apply(secretPlan, { reconcile, resolveSecretFiles: () => Effect.succeed([file]) }),
    ).pipe(providerContractStep("apply succeeds with a secret file"));
  };
  const expectContent = Effect.fnUntraced(function* (value: string, step: string) {
    const held = yield* read(plan.id).pipe(providerContractStep(step));
    yield* requireContract(
      held.length === 1 &&
        held.every(
          ({ service, files: [file, ...others] }) =>
            service === TEST_SERVICE_NAME &&
            others.length === 0 &&
            file?.target === TARGET &&
            bytesEqual(Redacted.value(file.content), utf8(value)),
        ),
      step,
    );
  });

  yield* bringDown("remove");
  const unresolved = yield* Effect.scoped(provider.apply(secretPlan, { reconcile: true })).pipe(
    Effect.result,
  );
  yield* requireContract(
    Result.isFailure(unresolved),
    "apply refuses a service whose secret files were not resolved",
  );
  yield* start("contract-secret-one", true);
  yield* waitForProviderFixture(provider, {
    app: plan.id,
    service: TEST_SERVICE_NAME,
    plan: secretPlan,
  });
  yield* expectContent("contract-secret-one", "a started service holds its secret file");
  yield* bringDown("stop");
  const kept = yield* start("contract-secret-one");
  yield* requireContract(
    kept.services === undefined || kept.services[TEST_SERVICE_NAME]?.action === "started",
    "starting a stopped service keeps a container that holds the current value",
  );
  yield* expectContent("contract-secret-one", "a container that starts again keeps its secret file");
  yield* bringDown("stop");
  const rotated = yield* start("contract-secret-two");
  const change = rotated.services?.[TEST_SERVICE_NAME];
  yield* requireContract(
    rotated.services === undefined || (change?.action === "replaced" && change.reason === "secret-file"),
    "starting a stopped service replaces a container that holds an earlier value",
  );
  yield* expectContent("contract-secret-two", "the replacement holds the current value");
  const foreign = yield* read(AppId.make("contract-another-app")).pipe(
    providerContractStep("readContainerSecrets accepts an app without containers"),
  );
  yield* requireContract(
    foreign.length === 0,
    "readContainerSecrets returns nothing from a container of another app",
  );
  yield* bringDown("remove");
});
