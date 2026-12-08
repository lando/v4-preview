import type {
  EngineHttpApi,
  EngineHttpRequest,
  ProviderErrorContext,
} from "@lando/container-runtime/engine-api";
import { listContainerArtifacts } from "@lando/container-runtime/image-list";
import { removeContainerArtifact } from "@lando/container-runtime/image-remove";
import { type PodmanApiClient, makePodmanApiClient } from "@lando/provider-lando";
import { ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { afterTestProcess } from "../../../../scripts/test-preload-teardown.ts";

const cacheRunLabel = "dev.lando.test-build-run";
const cacheRun = crypto.randomUUID();
const selector = { labels: { [cacheRunLabel]: cacheRun } };
const providerId = ProviderId.make("lando");
const context: ProviderErrorContext = {
  providerId,
  env: process.env,
  remediation: "Check that the live test Podman socket is still answering.",
};
const clients = new Map<string, PodmanApiClient>();

const markBuildLayers = (request: EngineHttpRequest): EngineHttpRequest => {
  const prefix = "/build?";
  if (request.method !== "POST" || !request.path.startsWith(prefix)) return request;
  const params = new URLSearchParams(request.path.slice(prefix.length));
  params.append("layerLabel", `${cacheRunLabel}=${cacheRun}`);
  return { ...request, path: `/build?${params}` };
};

export const liveBuildLabels = () => ({
  "dev.lando.test": crypto.randomUUID(),
  ...selector.labels,
});

class LiveBuildImageRemovalError extends Error {
  override readonly name = "LiveBuildImageRemovalError";

  constructor(
    readonly ref: string,
    reason: string,
    cause: unknown,
  ) {
    super(`Cannot remove test image ${ref}: ${reason}`, { cause });
  }
}

export const retireLiveBuildImages = async (api: EngineHttpApi): Promise<void> => {
  // A cache hit can belong to another run. Only enumerate this run's labelled
  // images, including untagged layers, and never prune someone else's parents.
  const images = await Effect.runPromise(listContainerArtifacts(api, selector, context, { all: true }));
  const failures: LiveBuildImageRemovalError[] = [];
  let pending = images.map((image) => image.id.replace(/^sha256:/u, ""));
  while (pending.length > 0) {
    const blocked: LiveBuildImageRemovalError[] = [];
    let progress = false;
    for (const ref of pending) {
      const result = await Effect.runPromise(
        Effect.result(removeContainerArtifact(api, { providerId, ref, pruneParents: false }, context)),
      );
      switch (result._tag) {
        case "Failure":
          failures.push(new LiveBuildImageRemovalError(ref, result.failure.message, result.failure));
          continue;
        case "Success":
          break;
        default:
          result satisfies never;
      }
      const removal = result.success;
      switch (removal.kind) {
        case "removed":
        case "absent":
          progress = true;
          break;
        case "in-use":
          blocked.push(new LiveBuildImageRemovalError(ref, removal.reason, removal));
          break;
        default:
          removal satisfies never;
      }
    }
    // A 409 can mean an untagged parent still has a child later in the listing.
    if (!progress) {
      failures.push(...blocked);
      break;
    }
    pending = blocked.map(({ ref }) => ref);
  }
  if (failures.length > 0) throw new AggregateError(failures, `Failed to retire image build run ${cacheRun}`);
};

export const makeLiveBuildApi = (socketPath: string): PodmanApiClient => {
  const existing = clients.get(socketPath);
  if (existing !== undefined) return existing;
  const api = makePodmanApiClient(socketPath);
  const { request, stream } = api;
  const buildApi: PodmanApiClient = {
    ...api,
    ...(request === undefined ? {} : { request: (input) => request(markBuildLayers(input)) }),
    ...(stream === undefined ? {} : { stream: (input) => stream(markBuildLayers(input)) }),
  };
  clients.set(socketPath, buildApi);
  afterTestProcess(() => retireLiveBuildImages(api));
  return buildApi;
};
