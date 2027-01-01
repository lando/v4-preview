import type { ValidationIssuePath } from "@lando/sdk/schema";
import { Result } from "effect";
import type { ConfigWriteAdvice } from "./write-advice.ts";

/** Why the source editor refused an edit, as a stable code; the message says it for people. */
export type UnsupportedEditReason =
  | "uncertain-syntax"
  | "tag-or-merge-key"
  | "merged-key"
  | "anchor-or-alias"
  | "flow-collection"
  | "scalar-parent"
  | "block-scalar-parent"
  | "sparse-index"
  | "anchor-in-subtree"
  | "unrepresentable-value"
  | "document-too-large"
  | "round-trip-mismatch";

export interface UnsupportedEdit {
  readonly reason: UnsupportedEditReason;
  readonly message: string;
  /** The path prefix where the editor stopped; empty for the document root or the whole document. */
  readonly path: ValidationIssuePath;
  readonly suggestion?: (advice: ConfigWriteAdvice) => string;
  readonly definitionPath?: ValidationIssuePath;
}

export const documentTooLarge = (limit: number): UnsupportedEdit => ({
  reason: "document-too-large",
  path: [],
  message: `The YAML used for this edit exceeds the ${limit}-byte document limit.`,
});

export const unsupported = (
  reason: UnsupportedEditReason,
  message: string,
  path: ValidationIssuePath,
): Result.Result<never, UnsupportedEdit> => Result.fail({ reason, message, path });
