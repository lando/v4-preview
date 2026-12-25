import type { DataTransferError } from "@lando/sdk/errors";
import type { DataTransferSpec } from "@lando/sdk/schema";
import { Context, type Effect } from "effect";

export type HostTreeCopyEntry = {
  /** Path under the source root, with POSIX separators. */
  readonly relativePath: string;
  /** Canonical path for a link to an existing target inside the source root. */
  readonly physicalRelativePath: string | undefined;
  readonly kind: "directory" | "file" | "directory-link" | "link" | "special";
};

export type HostTreeCopyFilter = {
  /** Return true only when the relative name alone is enough to skip an entry. */
  readonly excludeByName?: ((relativePath: string) => boolean) | undefined;
  readonly filter?: ((entry: HostTreeCopyEntry) => boolean) | undefined;
};

export type HostTreeProjectionEntry = { readonly destination: string } & (
  | ({ readonly kind: "tree"; readonly source: string } & HostTreeCopyFilter)
  | { readonly kind: "file"; readonly source: string }
  | { readonly kind: "link"; readonly target: string; readonly directory: boolean }
  | { readonly kind: "directory" }
);

/**
 * Destinations and link targets use portable paths relative to the copy root.
 * File/tree sources are canonical absolute paths. A tree's filters are relative to
 * that tree, not to the app. Projected leaves must be absent from the ordinary copy;
 * only a directory copied from the same physical app location may be supplemented.
 */
export type HostTreeProjection = {
  readonly entries: readonly HostTreeProjectionEntry[];
  readonly verify: Effect.Effect<void, DataTransferError>;
  readonly limits: { readonly entries: number; readonly bytes: number; readonly depth: number };
};

/** Applies only to the exact transfer that owns the source admission. */
export const HostTreeCopyGuard = Context.Reference<
  | (HostTreeCopyFilter & {
      readonly transfer: DataTransferSpec;
      readonly verify: Effect.Effect<void, DataTransferError>;
      readonly prepareProjection?: Effect.Effect<HostTreeProjection, DataTransferError>;
    })
  | undefined
>("@lando/data-mover/HostTreeCopyGuard", { defaultValue: () => undefined });
