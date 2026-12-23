import { join } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import { mountCandidateFiles } from "@lando/landofile/candidate-root";
import { LANDOFILE_NAME } from "@lando/landofile/discovery";
import {
  decodeLandofileAuthoringLayer,
  emitLandofileYamlEither,
  mergeLandofiles,
} from "@lando/sdk/landofile";
import {
  type ConfigTranslateOutput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";
import { layerOrder } from "../core/src/cli/commands/app-config-translate-document-set.ts";
import "../core/src/runtime/bundled-plugins.ts";

export function lintConverted(outputs: readonly ConfigTranslateOutput[]) {
  return Effect.scoped(
    Effect.gen(function* () {
      // Candidate lint accepts one canonical document. Replay the native
      // layer merge first so planning sees the converted effective config.
      let effective: Record<string, unknown> = {};
      for (const output of outputs.toSorted(
        (a, b) => layerOrder(a.targetLayer) - layerOrder(b.targetLayer),
      )) {
        const decoded = yield* Schema.decodeUnknownEffect(LandofileAuthoringFragment)(output.fragment);
        const native = yield* Schema.encodeEffect(LandofileAuthoringFragmentNative)(decoded);
        const layer = yield* decodeLandofileAuthoringLayer(output.targetLayer, native, effective);
        effective = mergeLandofiles([effective, layer]);
      }
      const content = yield* Effect.fromResult(emitLandofileYamlEither(effective));
      // The scoped mount has a fresh OS temp path and no disk backing. Even
      // on interruption there is no private content on disk to clean up.
      const root = yield* mountCandidateFiles(new Map([[LANDOFILE_NAME, new TextEncoder().encode(content)]]));
      return yield* appConfigLint({
        candidate: {
          landofile: { appRoot: root, targetFile: join(root, LANDOFILE_NAME), content },
          destination: root,
          dataName: typeof effective.name === "string" ? effective.name : "app",
        },
      });
    }),
  ).pipe(Effect.provide(pluginRegistryLayer({ user: false, app: false })));
}
