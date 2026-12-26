import type { Redactor } from "@lando/sdk/secrets";
import { Effect, Option, Schema } from "effect";
import { encodeEngineFilters } from "./engine-json.ts";
import type { HelperOwnerIdentity } from "./helper-owner.ts";
import {
  APP_LABEL,
  APP_ROOT_LABEL,
  DATA_HELPER_ROLE,
  HELPER_LIFECYCLE_LABEL,
  HELPER_LIFECYCLE_PROCESS,
  HELPER_LIFECYCLE_RETAIN,
  HELPER_OWNER_BOOT_LABEL,
  HELPER_OWNER_MACHINE_LABEL,
  HELPER_OWNER_PID_DOMAIN_LABEL,
  HELPER_OWNER_PID_LABEL,
  HELPER_OWNER_START_LABEL,
  PROVIDER_LABEL,
  ROLE_LABEL,
  STORE_LABEL,
} from "./labels.ts";
import { redactString, withApiReason } from "./redact.ts";
import { isProviderDataHelperLabels } from "./stale-data-helpers.ts";

export const ephemeralDataHelperLabels = (input: {
  readonly providerId: string;
  readonly app?: string;
  readonly appRoot?: string;
  readonly store?: string;
  readonly remove?: boolean;
  readonly owner?: HelperOwnerIdentity;
}): Readonly<Record<string, string>> => {
  // A process-owned helper always carries the full owner identity, including its start token.
  const lifecycle =
    input.remove === false
      ? HELPER_LIFECYCLE_RETAIN
      : input.owner === undefined
        ? undefined
        : HELPER_LIFECYCLE_PROCESS;
  return {
    [ROLE_LABEL]: DATA_HELPER_ROLE,
    [PROVIDER_LABEL]: input.providerId,
    ...(input.app === undefined ? {} : { [APP_LABEL]: input.app }),
    ...(input.appRoot === undefined ? {} : { [APP_ROOT_LABEL]: input.appRoot }),
    ...(input.store === undefined ? {} : { [STORE_LABEL]: input.store }),
    ...(lifecycle === undefined ? {} : { [HELPER_LIFECYCLE_LABEL]: lifecycle }),
    ...(input.owner === undefined
      ? {}
      : {
          [HELPER_OWNER_MACHINE_LABEL]: input.owner.machine,
          [HELPER_OWNER_PID_DOMAIN_LABEL]: input.owner.pidDomain,
          [HELPER_OWNER_PID_LABEL]: String(input.owner.pid),
          ...(input.owner.boot === undefined ? {} : { [HELPER_OWNER_BOOT_LABEL]: input.owner.boot }),
          [HELPER_OWNER_START_LABEL]: input.owner.start,
        }),
  };
};

const Holder = Schema.Struct({
  Id: Schema.String,
  Names: Schema.Array(Schema.String),
  Labels: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
  State: Schema.optionalKey(Schema.Unknown),
  Mounts: Schema.Array(Schema.Struct({ Type: Schema.String, Name: Schema.optionalKey(Schema.String) })),
});
const Holders = Schema.fromJsonString(Schema.Array(Holder));

export interface VolumeHolder {
  readonly id: string;
  readonly name: string;
  readonly helper?: true;
  /** Listed as created, exited, or dead. Any other state, or none, may still be executing. */
  readonly idle?: true;
}

/** Names holders in a sentence: "web is using the volume", "web and worker are using the volume". */
export const volumeUsers = (holders: ReadonlyArray<Pick<VolumeHolder, "id" | "name">>) => {
  const distinct = [...new Set(holders.map(({ name, id }) => name || id))].sort();
  const names = new Intl.ListFormat("en", { type: "conjunction" }).format(distinct);
  return { names, using: `${names} ${distinct.length === 1 ? "is" : "are"} using the volume` };
};

/**
 * What to do about containers that block a volume. A Lando helper is never named as one to stop: that
 * could cut a replacement off halfway.
 */
export const volumeHoldersAdvice = (
  holders: ReadonlyArray<Pick<VolumeHolder, "id" | "name" | "helper">>,
  next: string,
): { readonly reason: string; readonly remediation: string } => {
  const stoppable = holders.filter(({ helper }) => helper !== true);
  if (stoppable.length === 0)
    return {
      reason: `another Lando operation (${volumeUsers(holders).names}) is still working on the volume`,
      remediation: `Wait for that operation to finish, then ${next}.`,
    };
  const { names, using } = volumeUsers(stoppable);
  return { reason: using, remediation: `Stop ${names}, then ${next}.` };
};

const isIdleListState = (state: unknown): boolean =>
  state === "created" || state === "exited" || state === "dead";

type HolderRequest<E> = (input: {
  readonly method: "GET";
  readonly path: `/${string}`;
}) => Effect.Effect<{ readonly status: number; readonly body: string }, E>;

export const readVolumeHolders = Effect.fnUntraced(function* <E>(
  request: HolderRequest<E>,
  volumeName: string,
  providerId: string,
) {
  const response = yield* request({
    method: "GET",
    path: `/containers/json?all=true&filters=${encodeEngineFilters({ volume: [volumeName] })}`,
  });
  if (response.status !== 200) return { kind: "unavailable", detail: `HTTP ${response.status}` } as const;
  const decoded = Schema.decodeUnknownOption(Holders)(response.body);
  if (Option.isNone(decoded)) return { kind: "unavailable", detail: "invalid container list" } as const;
  const holders: VolumeHolder[] = [];
  let complete = true;
  for (const { Id, Names, Mounts, Labels, State } of decoded.value) {
    if (
      Mounts.some(({ Type, Name }) =>
        Type === "volume"
          ? !Name
          : Type !== "bind" && Type !== "tmpfs" && Type !== "image" && Type !== "npipe",
      )
    )
      complete = false;
    if (!Mounts.some(({ Type, Name }) => Type === "volume" && Name === volumeName)) continue;
    if (Id === "") complete = false;
    else
      holders.push({
        id: Id,
        name: Names[0]?.replace(/^\//u, "") || Id,
        ...(isProviderDataHelperLabels(Labels ?? {}, providerId) ? { helper: true } : {}),
        ...(isIdleListState(State) ? { idle: true } : {}),
      });
  }
  return { kind: complete ? "complete" : "incomplete", holders } as const;
});

// Cleanup diagnostics are best effort; admission requires the complete listing instead.
export const listVolumeHolders = (
  request: HolderRequest<unknown>,
  volumeName: string,
  providerId: string,
): Effect.Effect<ReadonlyArray<VolumeHolder>> =>
  readVolumeHolders(request, volumeName, providerId).pipe(
    Effect.map((inventory) => (inventory.kind === "unavailable" ? [] : inventory.holders)),
    Effect.catch(() => Effect.succeed([])),
    Effect.timeoutOption("1 second"),
    Effect.map(Option.getOrElse(() => [])),
  );

/** The volume DELETE endpoint documents HTTP 409 as a volume still in use. */
export const isVolumeDeleteConflict = (details: unknown): boolean =>
  typeof details === "object" && details !== null && "status" in details && details.status === 409;

export const isVolumeInUse = (details: unknown): boolean => {
  if (typeof details !== "object" || details === null) return false;
  if (!("body" in details) || typeof details.body !== "string") return false;
  return isVolumeDeleteConflict(details) || /\b(?:in use|being used by)\b/i.test(details.body);
};

export const volumeInUseRemediation = (redactor: Redactor): string =>
  redactString(
    "A container still uses this volume. Wait for any running data operation to finish, then retry. Lando removes a leftover data helper that holds the volume once it confirms the Lando process that started the helper has exited. Run `lando doctor` to check the runtime.",
    redactor,
  );

export const volumeInUseMessage = (
  base: string,
  holders: ReadonlyArray<VolumeHolder>,
  details: unknown,
  redactor: Redactor,
): string => {
  const named =
    holders.length === 0
      ? base
      : `${base} Held by ${holders.map((holder) => `${holder.name} (${holder.id})`).join(", ")}.`;
  const withReason = withApiReason(named, details, redactor);
  const body =
    typeof details === "object" && details !== null && "body" in details && typeof details.body === "string"
      ? details.body.trim()
      : "";
  return redactString(withReason === named && body.length > 0 ? `${named} ${body}` : withReason, redactor);
};

/** `commandFinished` is true when the helper's command ran to completion and only its container is left. */
export const leftoverHelperRemediation = (redactor: Redactor, commandFinished: boolean): string =>
  redactString(
    `${commandFinished ? "The command already finished. " : ""}Lando removes the leftover helper container automatically once it confirms the Lando process that started it has exited, during a later database or snapshot command or when it blocks removing a volume. Run \`lando doctor\` to check the runtime.`,
    redactor,
  );
