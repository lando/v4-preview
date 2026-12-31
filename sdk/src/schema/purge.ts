import { Schema } from "effect";
import { AbsolutePath } from "./primitives.ts";

// ==== Uninstall purge claims ====

/** A failed proof carries no request URL, raw response or exception text. The identity probe uses the provider’s info API. */
export const PurgeProofFailure = Schema.Struct({
  provider: Schema.String,
  probe: Schema.Literals(["connection", "/_ping", "identity"]),
  reason: Schema.Literals([
    "unavailable",
    "timeout",
    "request-failed",
    "http-error",
    "unreadable",
    "mismatch",
  ]),
});
export type PurgeProofFailure = typeof PurgeProofFailure.Type;

/**
 * One engine a data root recorded resources on. Purge reaches it only while it can prove that
 * engine is the connected one; otherwise the claim is reported and the user decides.
 */
export const PurgeEngineClaim = Schema.Struct({
  proofFailure: Schema.optionalKey(PurgeProofFailure).annotate({
    description: "The preflight probe that prevented verification of this recorded engine.",
  }),
  id: Schema.NonEmptyString.annotate({
    description: "Stable id accepted by `--forget-engine`: the leading hex digits of the engine fingerprint.",
  }),
  engine: Schema.NonEmptyString.annotate({
    description: "Provider-computed identity of the engine that holds the resources.",
  }),
  endpoint: Schema.NonEmptyString.annotate({
    description: "Credential-free diagnostic name of the connection that reached that engine.",
  }),
  kind: Schema.Literals(["applied-plan", "inventory"]).annotate({
    description: "Which record names the engine: its applied plan or its resource ownership inventory.",
  }),
  appRoots: Schema.Array(AbsolutePath).annotate({
    description: "App roots whose records name that engine.",
  }),
  resources: Schema.Number.annotate({
    description: "How many recorded resources that record carries.",
  }),
});
export type PurgeEngineClaim = typeof PurgeEngineClaim.Type;

/** An engine whose records purge dropped under an explicit `--forget-engine`. */
export const PurgeForgottenEngine = Schema.Struct({
  engine: Schema.NonEmptyString.annotate({
    description: "Identity of the engine whose records were dropped.",
  }),
  endpoint: Schema.NonEmptyString.annotate({ description: "Connection that reached that engine." }),
  appRoots: Schema.Array(AbsolutePath).annotate({ description: "App roots whose records were dropped." }),
  resources: Schema.Array(Schema.String).annotate({
    description: "Native names that may still exist on that engine; purge removed nothing there.",
  }),
});
export type PurgeForgottenEngine = typeof PurgeForgottenEngine.Type;
