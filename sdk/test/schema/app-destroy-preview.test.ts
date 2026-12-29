import { expect, test } from "bun:test";
import { DestroyPreview, getJsonSchema } from "@lando/sdk/schema";
import Ajv2020 from "ajv/dist/2020.js";
import { Result, Schema } from "effect";
import { ajvOptions } from "./landofile-parity-harness.ts";

const validate = new Ajv2020(ajvOptions).compile(getJsonSchema("DestroyPreview"));
const decode = Schema.decodeUnknownResult(DestroyPreview);

test.each([
  [{ state: "unknown" }, 0, 0, true],
  [{ state: "idle" }, 1, "unknown", true],
  [{ state: "unknown", containers: [], dataVolumes: [], appCacheVolumes: [] }, 0, 0, false],
  [{ state: "observed" }, 0, 0, false],
  [{ state: "observed", containers: [], dataVolumes: [], appCacheVolumes: [] }, "unknown", 1, true],
  [{ state: "unknown" }, "unknown", "unknown", true],
  [{ state: "unknown" }, "0", 0, false],
  [{ state: "unknown" }, 0, "unavailable", false],
] as const)(
  "the SDK and published destroy schema distinguish unobserved from empty: %j, snapshots %s, checkpoints %s",
  (runtime, snapshots, checkpoints, valid) => {
    const preview = {
      dryRun: true,
      root: "/projects/shop",
      target: { kind: "app" },
      actions: {
        containers: "remove",
        networks: "remove",
        routes: "withdraw",
        dataVolumes: "remove",
        snapshots: "keep",
        checkpoints: "keep",
        cacheVolumes: "keep",
        builtImages: "keep",
        snapshotScope: "all-providers",
      },
      inventory: {
        providers: [{ providerId: "lando", recorded: "unknown", runtime }],
        snapshots,
        checkpoints,
      },
      deferredChecks: ["ownership", "in-use", "file-sync", "lifecycle-hooks"],
    };
    expect(validate(preview)).toBe(valid);
    expect(Result.isSuccess(decode(preview, { onExcessProperty: "error" }))).toBe(valid);
  },
);
