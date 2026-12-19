import { Context, type Effect } from "effect";

import type { AbsolutePath } from "../schema/primitives.ts";
import type { VolumeIdentity } from "../schema/volume-identity.ts";

/** Providers retire deleted or absent volume receipts through this port under their own lock. */
export class VolumeReceipts extends Context.Service<
  VolumeReceipts,
  {
    /** This generation was deleted, or proven gone, under the caller's exclusive
     *  physical-volume lock. Never fails. */
    readonly settleGone: (identity: VolumeIdentity) => Effect.Effect<void>;
    /** An app volume is gone and its generation is unknown. The caller holds its lock. */
    readonly settleAbsent: (volume: {
      readonly coordinationKey: string;
      readonly nativeName: string;
      readonly ownerRoot: AbsolutePath;
    }) => Effect.Effect<void>;
  }
>()("@lando/core/VolumeReceipts") {}
