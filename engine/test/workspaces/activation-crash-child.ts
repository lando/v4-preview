import { Effect } from "effect";
import { openLocalWorkspaces, whereAmI } from "../../src/workspaces/local.ts";
import { withLocalFixture } from "./local-adapters-fixture.ts";
import { claim, workspace } from "./removal-fixture.ts";

export const services = "  web:\n    type: nginx\n";

if (import.meta.main) {
  const [parent, method] = process.argv.slice(2);
  if (parent === undefined || (method !== "create" && method !== "start"))
    throw new TypeError("Expected a fixture root and a workspace command.");

  await withLocalFixture(
    {
      parent,
      services,
      routes: false,
      onEvent: (event) => {
        if (event._tag === "post-start") process.kill(process.pid, "SIGKILL");
      },
    },
    (fixture) =>
      Effect.runPromise(
        fixture.provide(
          Effect.gen(function* () {
            const local = yield* openLocalWorkspaces(yield* whereAmI(fixture.projectRoot));
            if (method === "create") yield* local.create({ name: workspace, ...claim });
            else yield* local.start({ workspace, ttlMs: 60_000, waitMs: 5_000 });
          }),
        ),
      ),
  );
}
