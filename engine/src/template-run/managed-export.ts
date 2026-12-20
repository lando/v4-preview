import type { AbsolutePath } from "@lando/sdk/schema";
import { Context, type Effect } from "effect";
import type { TemplateRunStateError } from "./journal-state.ts";

type ManagedCheckpointEntry =
  | { readonly kind: "directory"; readonly path: string; readonly mode: number }
  | { readonly kind: "file"; readonly path: string; readonly mode: number; readonly bytes: Uint8Array };

type ExportRequest = {
  readonly folder: string;
  readonly runId: string;
  readonly revision: number;
  readonly tree: string;
  readonly source: AbsolutePath;
  readonly journal: AbsolutePath;
};

type ManagedExportReceipt =
  | {
      readonly kind: "published";
      readonly location: AbsolutePath;
      readonly runId: string;
      readonly revision: number;
      readonly tree: string;
    }
  | { readonly kind: "refused" }
  | { readonly kind: "occupied" }
  | { readonly kind: "unconfirmed" };

export type ManagedExportWriter = {
  // Trusted runtime composition only. Admission is read-only and binds the
  // canonical managed parent and exact request into the returned capability.
  readonly admit: (request: ExportRequest) => Effect.Effect<
    {
      readonly location: AbsolutePath;
      readonly release?: Effect.Effect<void>;
      // Report a retained outcome for the exact admission, without modifying storage.
      readonly outcome?: ManagedExportReceipt;
      // The writer owns both staging and the output parent. It validates the
      // tree and modes before an atomic no-replacement publication. Success
      // requires a durable receipt. Uncertain effects must remain unconfirmed.
      readonly publish: (
        entries: readonly ManagedCheckpointEntry[],
      ) => Effect.Effect<ManagedExportReceipt, TemplateRunStateError>;
    },
    TemplateRunStateError
  >;
};

export const ManagedCheckpointWriter = Context.Reference<ManagedExportWriter | undefined>(
  "@lando/engine/ManagedCheckpointWriter",
  { defaultValue: () => undefined },
);
