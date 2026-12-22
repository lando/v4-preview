import { realpathSync } from "node:fs";
import { join } from "node:path";
import { inspectProtectedTemplateRun } from "@lando/engine/template-run/journal";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { layerAt } from "@lando/state-store";
import { Effect, Layer } from "effect";

const parent = realpathSync(process.cwd());
const dataRoot = join(parent, "data");
if (process.env.LANDO_USER_DATA_ROOT !== dataRoot || Bun.argv.length !== 2)
  throw new Error("Invalid protected inspection fixture.");

const paths = makeLandoPaths({ userDataRoot: dataRoot });
const result = await Effect.runPromise(
  inspectProtectedTemplateRun(join(parent, "site-news")).pipe(
    Effect.provide(Layer.merge(Layer.succeed(PathsService, paths), layerAt(paths.roots))),
  ),
);
process.stdout.write(`${JSON.stringify(result)}\n`);
