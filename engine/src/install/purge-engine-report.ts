import { Schema } from "effect";
import { PrivateEngineScope } from "./private-engine.ts";

const ScopedCounts = Schema.Struct({
  container: Schema.Number,
  network: Schema.Number,
  volume: Schema.Number,
  image: Schema.Number,
});

const PurgeEngineActionResult = Schema.Struct({
  action: Schema.Literals(["swept", "reset", "removed-with-machine", "none"]),
  removed: Schema.Array(Schema.String),
  retained: Schema.Array(Schema.String),
  failed: Schema.Array(Schema.String),
});

const PurgeEngineFailureResult = Schema.Struct({
  action: Schema.Literal("failed"),
  attempted: Schema.Literals(["sweep", "reset", "machine-removal"]),
  error: Schema.String,
});

const PurgeEngineResult = Schema.Union([PurgeEngineActionResult, PurgeEngineFailureResult]);
export type PurgeEngineResult = typeof PurgeEngineResult.Type;

const SharedEngineReport = Schema.Struct({
  provider: Schema.String,
  endpoint: Schema.String,
  scope: Schema.Literal("data-root"),
  inspection: Schema.Union([
    Schema.Struct({ status: Schema.Literal("reachable"), counts: ScopedCounts }),
    Schema.Struct({
      status: Schema.Literal("skipped"),
      reason: Schema.String,
      probeAnswered: Schema.optionalKey(Schema.Boolean),
    }),
  ]),
  outsideScope: Schema.optionalKey(Schema.Number),
  result: Schema.optionalKey(PurgeEngineResult),
});

const PrivateStorageEngineReport = Schema.Struct({
  ...PrivateEngineScope.fields,
  scope: Schema.Literal("private-storage"),
  result: Schema.optionalKey(PurgeEngineResult),
});

export const PurgeEngineReport = Schema.Union([SharedEngineReport, PrivateStorageEngineReport]);
export type PurgeEngineReport = typeof PurgeEngineReport.Type;
