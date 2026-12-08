import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";

/** Why the source editor refused an edit, as a stable code; the message says it for people. */
export type UnsupportedEditReason =
  | "tabs-or-document-marker"
  | "uncertain-indentation"
  | "uncertain-syntax"
  | "duplicate-key"
  | "tag-or-merge-key"
  | "anchor-or-alias"
  | "flow-collection"
  | "scalar-parent"
  | "block-scalar-parent"
  | "bare-item-marker"
  | "sparse-index"
  | "anchor-in-subtree"
  | "unrepresentable-value"
  | "round-trip-mismatch";

export interface UnsupportedEdit {
  readonly reason: UnsupportedEditReason;
  readonly message: string;
  /** The path prefix where the editor stopped; empty for the document root or the whole document. */
  readonly path: ValidationIssuePath;
}

export const unsupported = (
  reason: UnsupportedEditReason,
  message: string,
  path: ValidationIssuePath,
): Result.Result<never, UnsupportedEdit> => Result.fail({ reason, message, path });
