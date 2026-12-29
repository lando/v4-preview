import { expect, test } from "bun:test";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect } from "effect";
import { fixture } from "./target-fixture.ts";

test("creates a workspace whose ID matches the legacy repository lock suffix", () =>
  Effect.runPromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* fixture();
        const workspaceId = `repo-${sha256Hex(h.repository.commonDir)}`;
        const intent = { ...h.create("collision"), workspaceId };

        const receipt = yield* h.run(intent).pipe(Effect.timeout("3 seconds"));

        expect(receipt.workspace).toMatchObject({ workspaceId, state: "running" });
      }),
    ),
  ));
