import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import type { TemplateScopes } from "@lando/scaffold/template";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { planPluginFiles, publishPluginFiles } from "../../../src/cli/templates/plugin";
import { createSourceKit } from "../../plugins/fixtures/authoring-kit-fixture";

const [root, encoded] = process.argv.slice(2);
if (root === undefined || encoded === undefined)
  throw new Error("Expected fixture root and template scopes.");
const scopes = JSON.parse(encoded) as TemplateScopes;
const paths = makeLandoPaths({ userDataRoot: join(root, "data") });
await Effect.runPromise(
  Effect.gen(function* () {
    const access = yield* PrivateFileAccessService;
    const planned = yield* planPluginFiles(
      scopes,
      [{ path: ".gitignore", action: "copy", content: new TextEncoder().encode("node_modules/\n") }],
      createSourceKit().source,
    );
    yield* publishPluginFiles(scopes.destination.path, planned, (point, index) =>
      // Deliberately bypass Effect finalizers and release kernel-held locks on
      // process exit. The kit is inert test data; no plugin code is executed.
      point === "after-mutation" && index === planned.outputs.length
        ? Effect.sync(() => process.exit(73))
        : Effect.void,
    ).pipe(
      Effect.provideService(PathsService, paths),
      Effect.provideService(StateStore, makeStateStore({ privateFileAccess: access, roots: paths.roots })),
    );
  }).pipe(Effect.provide(PrivateFileAccessService.layer)),
);
throw new Error("The interruption checkpoint did not fire.");
