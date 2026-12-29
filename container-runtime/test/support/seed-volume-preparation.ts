import type { AppPlanBase, VolumeCreationFact, VolumeSnapshotRef } from "@lando/sdk/schema";
import type { StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { volumeInitialization } from "@lando/state-store/volume-initialization";
import { Effect } from "effect";
import type { EngineHttpApi } from "../../src/engine-api.ts";
import { ownedNetworkInspection } from "../network-inspection-fixture.ts";
import { FakeEngine, fakeEngineIdentity } from "./fake-engine.ts";

const namespace = "seed-engine";

export const seedSnapshot = (engine: FakeEngine, provider: string): VolumeSnapshotRef => {
  const tag = "localhost/lando-volume-snapshot:saved";
  const image = { Id: `sha256:${"a".repeat(64)}`, Size: 1, RepoTags: [tag] };
  engine.assets.images.set(tag, image);
  return {
    provider,
    engine: fakeEngineIdentity,
    id: "saved",
    format: "native",
    digest: image.Id,
    sizeBytes: image.Size,
  };
};

export const seedReceipt = (stateStore: typeof StateStore.Service, fact: VolumeCreationFact) =>
  volumeInitialization(stateStore, {
    coordinationKey: JSON.stringify([`endpoint:${namespace}`, fact.nativeName]),
    ownerRoot: fact.ownerRoot,
    nativeName: fact.nativeName,
    origin: "created",
    generation: fact.generation,
  });

export const seedFixture = (plan: AppPlanBase) => {
  const fake = new FakeEngine();
  const api: EngineHttpApi = {
    request: (request) =>
      request.path.startsWith("/networks/")
        ? Effect.succeed({
            status: 200,
            body: JSON.stringify(
              ownedNetworkInspection(plan, decodeURIComponent(request.path.slice("/networks/".length))),
            ),
          })
        : fake.request(request).pipe(Effect.orDie),
  };
  const state = makeTestStateStore();
  const options = {
    api,
    ctx: { providerId: plan.provider, remediation: "Check the runtime.", env: {} },
    endpointNamespace: namespace,
    onVolumeCreated: (fact: VolumeCreationFact) =>
      seedReceipt(state.service, fact).pipe(
        Effect.flatMap(({ recordCreation }) => recordCreation),
        Effect.asVoid,
        Effect.orDie,
      ),
  };
  return { fake, state, options };
};
