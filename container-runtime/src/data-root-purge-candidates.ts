import { mapFailures } from "@lando/sdk/command-result";
import {
  LANDO_DATA_ROOT_LABEL,
  LANDO_NETWORK_ROLE_LABEL,
  LANDO_SHARED_CROSS_APP_NETWORK,
  landoSharedCrossAppNetworkName,
} from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import {
  type DataRootOwnershipContext,
  type DataRootResource,
  decideDataRootOwnership,
} from "./data-root-ownership.ts";
import type { EngineHttpApi } from "./engine-api.ts";
import type { missingRequest } from "./engine-errors.ts";
import { APP_LABEL, PROVIDER_LABEL, VOLUME_INSTANCE_LABEL } from "./labels.ts";
import {
  coherentContainerOwnership,
  coherentPrivateNetworkOwnership,
  decodeNativeObservation,
  ownsSharedCrossAppNetwork,
} from "./native-ownership.ts";
import { stopGraceFromInspectBody } from "./podman/inspect-stop.ts";
import { PODMAN_STORAGE_IDENTITY_VOLUME } from "./podman/storage-identity.ts";
import { VOLUME_OWNER_LABEL, VOLUME_SELECTOR_LABEL, coherentVolumeOwnership } from "./volume-ownership.ts";
import { isWindowsMachineNetworkName } from "./windows-machine-network-name.ts";

export const purgeKinds = ["container", "network", "volume"] as const;
type Kind = (typeof purgeKinds)[number];
const lists = {
  container: "/containers/json?all=true&",
  network: "/networks?",
  volume: "/volumes?",
} as const;
export const landoLabels = {
  container: [LANDO_DATA_ROOT_LABEL, APP_LABEL, "com.lando.app"],
  network: [LANDO_DATA_ROOT_LABEL, APP_LABEL, "com.lando.app", "dev.lando.network", "dev.lando.owner"],
  volume: [
    LANDO_DATA_ROOT_LABEL,
    APP_LABEL,
    "com.lando.app",
    VOLUME_OWNER_LABEL,
    VOLUME_SELECTOR_LABEL,
    "dev.lando.volume",
  ],
} as const;
const Ids = Schema.fromJsonString(Schema.Array(Schema.Struct({ Id: Schema.NonEmptyString })));
const Volumes = Schema.fromJsonString(
  Schema.Struct({ Volumes: Schema.NullOr(Schema.Array(Schema.Struct({ Name: Schema.NonEmptyString }))) }),
);

type CandidateRead = (
  input: Parameters<NonNullable<EngineHttpApi["request"]>>[0],
  absentOk?: boolean,
) => ReturnType<NonNullable<EngineHttpApi["request"]>>;

/**
 * Whether an engine network name realizes a planned one. Any provider can meet a network the Lando machine
 * renamed: on Windows, Podman also answers on Docker's named pipe when Docker is not running.
 */
const isPhysicalNetworkName = (physical: string, logical: string): boolean =>
  physical === logical || isWindowsMachineNetworkName(physical, logical);

export const makePurgeCandidates = (
  ownership: DataRootOwnershipContext,
  providerId: string,
  engine: {
    readonly read: CandidateRead;
    readonly invalid: (message: string) => ReturnType<typeof missingRequest>;
    readonly reserveMarker: boolean;
  },
) => {
  const { read, invalid } = engine;
  const { dataRoot, receipts } = ownership;
  const receiptRefs = { container: new Set<string>(), network: new Set<string>(), volume: new Set<string>() };
  for (const receipt of receipts)
    receiptRefs[receipt.kind].add(receipt.kind === "volume" ? receipt.nativeName : receipt.nativeId);
  const owns = (resource: DataRootResource) => decideDataRootOwnership(resource, ownership) === "owned";
  type Filters = Readonly<Record<string, readonly string[]>>;
  const eligible = (kind: Kind, ref: string) =>
    kind !== "volume" || !engine.reserveMarker || ref !== PODMAN_STORAGE_IDENTITY_VOLUME;
  const readRefs = Effect.fnUntraced(function* (kind: Kind, filter: Filters) {
    const filters = encodeURIComponent(JSON.stringify(filter));
    const response = yield* read({ method: "GET", path: `${lists[kind]}filters=${filters}` });
    if (kind === "volume") {
      const body = yield* Schema.decodeUnknownEffect(Volumes)(response.body).pipe(
        mapFailures(() => invalid("Invalid volume list.")),
      );
      return [...new Set((body.Volumes ?? []).map(({ Name }) => Name))];
    }
    const body = yield* Schema.decodeUnknownEffect(Ids)(response.body).pipe(
      mapFailures(() => invalid(`Invalid ${kind} list.`)),
    );
    return [...new Set(body.map(({ Id }) => Id))];
  });
  const list = (kind: Kind, filter: Filters) =>
    readRefs(kind, filter).pipe(Effect.map((refs) => refs.filter((ref) => eligible(kind, ref))));
  const listScoped = (kind: Kind) => readRefs(kind, { label: [`${LANDO_DATA_ROOT_LABEL}=${dataRoot}`] });
  // An unverified engine can report an in-scope name that is ineligible for deletion.
  const hasScopeEvidence = (kind: Kind) =>
    receiptRefs[kind].size > 0
      ? Effect.succeed(true)
      : listScoped(kind).pipe(Effect.map((refs) => refs.length > 0));
  const listCandidates = (kind: Kind) =>
    listScoped(kind).pipe(
      Effect.map(
        (selected) => new Set([...selected, ...receiptRefs[kind]].filter((ref) => eligible(kind, ref))),
      ),
    );
  const countOutsideScope = Effect.fnUntraced(function* (kind: Kind, candidates: ReadonlySet<string>) {
    const others = new Set<string>();
    for (const label of landoLabels[kind]) {
      const listed = yield* list(kind, { label: [label] }).pipe(Effect.result);
      if (Result.isSuccess(listed)) for (const id of listed.success) if (!candidates.has(id)) others.add(id);
    }
    return others.size;
  });
  const inspect = Effect.fnUntraced(function* (kind: Kind, ref: string) {
    const path = `/${kind}s/${encodeURIComponent(ref)}${kind === "container" ? "/json" : ""}` as const;
    const response = yield* read({ method: "GET", path }, true);
    if (response.status === 404) return undefined;
    const observed = decodeNativeObservation(response.body);
    const name = observed?.Name ?? observed?.name;
    const id = kind === "volume" ? name : (observed?.Id ?? observed?.ID ?? observed?.id);
    if (!observed || id !== ref) return yield* invalid(`Cannot verify exact ${kind} identity ${ref}.`);
    const labels =
      (kind === "container" ? observed.Config?.Labels : undefined) ??
      observed.Labels ??
      observed.labels ??
      {};
    return {
      kind,
      nativeName: (kind === "container" ? name?.replace(/^\//u, "") : name) ?? "",
      nativeId: id,
      volumeInstance: labels[VOLUME_INSTANCE_LABEL],
      labels,
      attached: Object.keys(observed.Containers ?? {}).length > 0,
      stopGrace: stopGraceFromInspectBody(response.body),
    };
  });
  type Resource = NonNullable<Effect.Success<ReturnType<typeof inspect>>>;
  const shared = (resource: Resource) =>
    isPhysicalNetworkName(resource.nativeName, landoSharedCrossAppNetworkName(dataRoot));
  const coherent = (resource: Resource) => {
    const { labels } = resource;
    // A Docker-compatible endpoint can expose objects realized through either host provider.
    const provider = labels[PROVIDER_LABEL] ?? providerId;
    if (provider !== providerId && provider !== "docker" && provider !== "podman" && provider !== "lando")
      return false;
    switch (resource.kind) {
      case "container":
        return coherentContainerOwnership(labels, provider);
      case "network":
        if (shared(resource)) return ownsSharedCrossAppNetwork(dataRoot, labels);
        return (
          !isPhysicalNetworkName(resource.nativeName, LANDO_SHARED_CROSS_APP_NETWORK) &&
          labels[LANDO_NETWORK_ROLE_LABEL] === undefined &&
          coherentPrivateNetworkOwnership(labels, provider)
        );
      case "volume":
        return coherentVolumeOwnership(labels, provider);
      default:
        return resource.kind satisfies never;
    }
  };
  return { list, listCandidates, hasScopeEvidence, countOutsideScope, inspect, owns, shared, coherent };
};
