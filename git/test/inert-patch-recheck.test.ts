import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { Effect } from "effect";
import { createGitPatch } from "../src/worktree-patch.ts";
import { pinGitWorktree } from "../src/worktree-pin.ts";
import { withGitFixture } from "./inert-fixture.ts";

setDefaultTimeout(30_000);

describe.skipIf(Bun.which("git") === null)("inert patch recheck", () => {
  test.each(["representable", "unrepresentable"])(
    "rechecks the checkout after streaming a patch when it has a new %s change",
    (change) =>
      withGitFixture(async (f) => {
        const source = await f.init("source");
        await f.file(source, "file", "base\n");
        const base = f.commit(source);
        await f.file(source, "file", "first edit\n");
        const pin = await Effect.runPromise(pinGitWorktree(f.host, source));

        const checked = Effect.scoped(
          Effect.gen(function* () {
            const patch = yield* createGitPatch(f.host, pin, { baseCommit: base, maxBytes: 4096 });
            yield* Effect.promise(async () => {
              const payload = await new Response(Bun.file(patch.path).stream()).text();
              expect(payload).toContain("+first edit\n");
            });
            yield* patch.recheck;
            yield* Effect.promise(async () => {
              if (change === "unrepresentable") f.git(source, "add", "file");
              await f.file(source, "file", "later edit\n");
            });
            return yield* Effect.flip(patch.recheck);
          }),
        );
        const error = await Effect.runPromise(checked);
        expect(error).toMatchObject(
          change === "unrepresentable" ? { reason: "unstable", paths: ["file"] } : { reason: "unstable" },
        );
      }),
  );
});
