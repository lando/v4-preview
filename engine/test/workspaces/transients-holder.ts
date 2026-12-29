import { writeFile } from "node:fs/promises";
import { Effect } from "effect";
import { makeWorkspaceTransients } from "../../src/workspaces/transients.ts";

const [directory, id] = process.argv.slice(2);
if (!directory || !id) throw new TypeError("Expected a directory and workspace id");
const transients = makeWorkspaceTransients(directory);

await Effect.runPromise(
  Effect.scoped(
    Effect.gen(function* () {
      yield* transients.mark(id, "fetch");
      const bundle = yield* transients.stage;
      yield* Effect.promise(() => writeFile(bundle, "bundle in progress"));
      process.stdout.write("1");
      yield* Effect.promise(() => Bun.stdin.text());
    }),
  ),
);
