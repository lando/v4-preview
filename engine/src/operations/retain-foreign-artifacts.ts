import type { AbsolutePath, AppId, ProviderId } from "@lando/sdk/schema";
import { Effect } from "effect";
import { retainPrivateMounts } from "../lifecycle/app-records.ts";
import { retainAppWorkers } from "./retained-app-workers.ts";

/** Once the claims are gone a retry cannot distinguish these artifacts from failed-start leftovers. */
export const retainForeignArtifacts = Effect.fnUntraced(function* (
  root: AbsolutePath,
  providerId: ProviderId,
  appIds: readonly AppId[],
) {
  yield* retainPrivateMounts(root, providerId);
  yield* retainAppWorkers(root, appIds);
});
