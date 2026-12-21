import { Schema } from "effect";

import { EngineIdentity } from "./engine-identity.ts";

// ==== Reclaimable private runtime storage
// Dangling anonymous volumes and untagged image chains in a provider's private managed runtime.

export const ReclaimableStorageItem = Schema.Struct({
  kind: Schema.Literals(["anonymous-volume", "untagged-image"]).annotate({
    description: "Native object kind, removed by its own engine request.",
  }),
  id: Schema.String.annotate({
    description: "Volume name, or bare image id without a sha256: prefix.",
  }),
  name: Schema.String.annotate({
    description: "Name displayed for this item.",
  }),
  parent: Schema.optionalKey(Schema.String).annotate({
    description: "Parent untagged image id when that parent is also in this inventory.",
  }),
  sizeBytes: Schema.optionalKey(Schema.Number).annotate({
    description: "Bytes the engine reported for this item; absent when unreported.",
  }),
}).annotate({
  description: "One dangling anonymous volume or untagged image the engine reports.",
});
export type ReclaimableStorageItem = typeof ReclaimableStorageItem.Type;

const UnverifiedPlacement = Schema.Struct({
  placement: Schema.Literal("unverified").annotate({
    description: "The provider could not prove it may touch this private runtime.",
  }),
  reason: Schema.Literals([
    "storage-not-contained",
    "graph-root-mismatch",
    "identity-unreadable",
    "engine-changed",
  ]).annotate({
    description: "Why placement or identity could not be verified.",
  }),
  detail: Schema.String.annotate({
    description: "Human explanation of what was not verified.",
  }),
}).annotate({
  description: "Private runtime storage was not verified, so nothing was listed or removed.",
});

export const ReclaimableStorageInventory = Schema.Union([
  Schema.Struct({
    placement: Schema.Literal("verified").annotate({
      description:
        "The runtime and its storage are real directories and the engine reports that storage as its graph root.",
    }),
    engine: EngineIdentity.annotate({
      description: "Engine identity read from the same probe that verified placement.",
    }),
    counts: Schema.Struct({
      anonymousVolume: Schema.Number.annotate({
        description: "Dangling anonymous volumes the engine reports.",
      }),
      danglingImage: Schema.Number.annotate({
        description: "Untagged images the engine reports as dangling.",
      }),
    }).annotate({
      description: "Counts available without listing full item detail.",
    }),
    reportOnlyVolumes: Schema.Array(Schema.String).annotate({
      description: "Dangling named volumes without a Lando owner label; reported, never approved or removed.",
    }),
    items: Schema.optionalKey(Schema.Array(ReclaimableStorageItem)).annotate({
      description: "Full item list, supplied only for full detail.",
    }),
    sizesPartial: Schema.optionalKey(Schema.Boolean).annotate({
      description: "True when at least one item has no engine-reported size.",
    }),
  }).annotate({
    description: "Verified private runtime storage inventory.",
  }),
  UnverifiedPlacement,
]).annotate({
  description: "What a provider found in its private managed runtime storage, or why it did not inspect it.",
});
export type ReclaimableStorageInventory = typeof ReclaimableStorageInventory.Type;

export const ReclaimableStorageItemOutcome = Schema.Struct({
  kind: ReclaimableStorageItem.fields.kind,
  id: Schema.String.annotate({
    description: "Volume name, or bare image id.",
  }),
  outcome: Schema.Literals(["removed", "absent", "changed", "in-use", "failed"]).annotate({
    description: "What the engine request did to this exact item.",
  }),
  reason: Schema.optionalKey(Schema.String).annotate({
    description: "Redacted engine explanation when the item was retained or failed.",
  }),
}).annotate({
  description: "One outcome for a requested reclaimable storage item.",
});
export type ReclaimableStorageItemOutcome = typeof ReclaimableStorageItemOutcome.Type;

export const ReclaimableStorageRemoval = Schema.Union([
  Schema.Struct({
    placement: Schema.Literal("verified").annotate({
      description: "The private runtime was verified again before removal.",
    }),
    outcomes: Schema.Array(ReclaimableStorageItemOutcome).annotate({
      description: "One outcome for each requested item.",
    }),
  }).annotate({
    description: "Verified private runtime removal outcomes.",
  }),
  UnverifiedPlacement,
]).annotate({
  description: "Outcomes of removing approved items, or why private runtime storage was not verified.",
});
export type ReclaimableStorageRemoval = typeof ReclaimableStorageRemoval.Type;
