import { Effect, Redacted, Result, Schema } from "effect";
import { AppId, type AppPlan, PortablePath, ProviderId, type SecretFilePlan } from "../schema/index.ts";
import type { ResolvedSecretFile, RuntimeProviderShape } from "../services/index.ts";
import {
  TEST_APP_ID,
  TEST_SERVICE_NAME,
  bytesEqual,
  makeTestServicePlan,
  requireContract,
  utf8,
} from "./_shared.ts";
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
  const read = provider.readSecretFiles;
  yield* requireContract(
    declared === (read !== undefined),
    "readSecretFiles is present exactly when secretFiles is declared",
  );
  if (!declared || read === undefined) return;
  const secretPlan: AppPlan = {
    ...plan,
    services: {
      [TEST_SERVICE_NAME]: { ...makeTestServicePlan(ProviderId.make(provider.id)), secretFiles: [FILE] },
    },
  };
  const bringDown = (containers: "stop" | "remove") =>
    provider
      .bringDown(
        { app: TEST_APP_ID },
        containers === "stop" ? { containers } : { containers, volumes: false },
      )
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
    const files = yield* read({ app: TEST_APP_ID }, { [TEST_SERVICE_NAME]: [TARGET] }).pipe(
      providerContractStep(step),
    );
    yield* requireContract(
      files.length === 1 &&
        files.every(
          ({ service, target, content }) =>
            service === TEST_SERVICE_NAME &&
            target === TARGET &&
            bytesEqual(Redacted.value(content), utf8(value)),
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
    app: TEST_APP_ID,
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
  const unwritten = yield* read(
    { app: TEST_APP_ID },
    { [TEST_SERVICE_NAME]: [Schema.decodeUnknownSync(PortablePath)("/run/secrets/unplanned")] },
  ).pipe(providerContractStep("readSecretFiles accepts a path no container holds"));
  yield* requireContract(
    unwritten.length === 0,
    "readSecretFiles returns nothing for a path Lando did not write",
  );
  const listed = yield* provider
    .list({ app: TEST_APP_ID })
    .pipe(providerContractStep("list finds the container that holds secret files"));
  const containerId = listed.find(({ service }) => service === TEST_SERVICE_NAME)?.containerId;
  if (containerId === undefined)
    return yield* requireContract(false, "list names the container that holds secret files");
  const byId = yield* read(
    { app: TEST_APP_ID, containerId },
    { [TEST_SERVICE_NAME]: [Schema.decodeUnknownSync(PortablePath)("/run/secrets/unplanned")] },
  ).pipe(providerContractStep("readSecretFiles reads one container by id"));
  yield* requireContract(
    byId.length === 1 &&
      byId.every(
        ({ service, target, content }) =>
          service === TEST_SERVICE_NAME &&
          target === TARGET &&
          bytesEqual(Redacted.value(content), utf8("contract-secret-two")),
      ),
    "readSecretFiles by container id returns the files that container was created with",
  );
  const foreign = yield* read({ app: AppId.make("contract-another-app"), containerId }, {}).pipe(
    providerContractStep("readSecretFiles accepts a container of another app"),
  );
  yield* requireContract(
    foreign.length === 0,
    "readSecretFiles returns nothing from a container of another app",
  );
  yield* bringDown("remove");
});
