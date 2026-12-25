import { MessageInfoEvent } from "@lando/sdk/events";
import type { ServiceContainerChange } from "@lando/sdk/schema";
import type { EventService } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

const joinItems = (items: ReadonlyArray<string>): string =>
  `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;

/** Completes "Lando replaced web's container ...". */
export const replacementReason = (reason: ServiceContainerChange["reason"]): string => {
  switch (reason) {
    case "config":
      return "because its configuration changed";
    case "park":
      return "to park it";
    case "unpark":
      return "to run its own command";
    case "publish-port":
      return "because its published ports changed";
    case "bind-source":
      return "because a mounted host path changed";
    case "network":
      return "because it was missing a network";
    case "host-port":
      return "because its host port was taken";
    case "secret-file":
      return "because the value of a secret file changed";
    case "data-root":
      return "because an earlier Lando version created it";
    case "reconcile":
    case undefined:
      return "because it was recreated on request";
    default:
      return reason satisfies never;
  }
};

const anonymousVolumeNotice = (volumes: ReadonlyArray<string>): string =>
  volumes.length <= 1
    ? `The new container doesn't use the old one's volume at ${volumes[0] ?? ""}.`
    : `The new container doesn't use the old one's volumes at ${joinItems(volumes)}.`;

const replacedNotice = (name: string, change: ServiceContainerChange): string =>
  `Lando replaced ${name}'s container ${replacementReason(change.reason)}.${
    change.anonymousVolumes === undefined || change.anonymousVolumes.length === 0
      ? ""
      : ` ${anonymousVolumeNotice(change.anonymousVolumes)}`
  }`;

const createdNotice = (services: ReadonlyArray<string>): string =>
  services.length === 1
    ? `${services[0]} had no container, so Lando created one.`
    : `${joinItems(services)} had no containers, so Lando created them.`;

/**
 * Announces what apply did to containers from the provider's `ApplyResult.services`: one message per
 * replaced service, and one combined message for created services when the caller asks for them.
 * A provider that omits the report produces no notice.
 */
export const publishApplyOutcomeNotices = Effect.fnUntraced(function* (
  events: Pick<EventService["Service"], "publish">,
  services: Readonly<Record<string, ServiceContainerChange>> | undefined,
  createdAcrossWaves: Readonly<Record<string, ServiceContainerChange>> | undefined,
) {
  for (const [name, change] of Object.entries(services ?? {})) {
    if (change.action !== "replaced") continue;
    yield* events.publish(
      MessageInfoEvent.make({ body: replacedNotice(name, change), timestamp: DateTime.nowUnsafe() }),
    );
  }
  if (createdAcrossWaves === undefined) return;
  const created = Object.entries(createdAcrossWaves)
    .filter(([, change]) => change.action === "created")
    .map(([name]) => name);
  if (created.length === 0) return;
  yield* events.publish(
    MessageInfoEvent.make({ body: createdNotice(created), timestamp: DateTime.nowUnsafe() }),
  );
});
