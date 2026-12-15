import assert from "node:assert/strict";
import { TunnelSession } from "@lando/sdk/schema";
import * as StateStoreLayer from "@lando/state-store/service";
import { Effect, Layer, Schema } from "effect";

import * as BunProcessRunner from "../../../src/services/process-runner.ts";
import { recordTunnelSession } from "../../../src/tunnel/registry.ts";
import { pathsServiceLayer } from "../../paths-service.ts";

const input = process.argv[2];
assert.ok(input, "Expected tunnel sessions as JSON");
const sessions = Schema.decodeUnknownSync(Schema.Array(TunnelSession))(JSON.parse(input));
const services = Layer.merge(
  StateStoreLayer.layer.pipe(Layer.provide(BunProcessRunner.layer)),
  pathsServiceLayer(),
);

await Effect.runPromise(
  Effect.forEach(sessions, recordTunnelSession, { discard: true }).pipe(Effect.provide(services)),
);
