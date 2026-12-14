import type { SnapshotBoundary } from "@lando/managed-file/snapshot-boundary";
import type { LandoPluginModule } from "@lando/sdk/plugins";
import { PluginManifest } from "@lando/sdk/schema";
import type { TemplateEngine } from "@lando/sdk/template";
import { Effect, Schema } from "effect";

export const snapshotBoundaryWithReadiness = ({
  assertReadable = () => Effect.void,
  ensureConsistent = () => Effect.void,
}: Partial<Pick<SnapshotBoundary, "assertReadable" | "ensureConsistent">>): SnapshotBoundary => {
  const beginRead: SnapshotBoundary["beginRead"] = (root, mode = "read-only") =>
    (mode === "read-only" ? assertReadable(root) : ensureConsistent(root)).pipe(
      Effect.map(() => ({ root, stateDir: null, generation: null })),
    );

  return {
    assertReadable,
    ensureConsistent,
    beginRead,
    endRead: () => Effect.succeed({ consistent: true }),
    pending: () => Effect.die("Journal inspection belongs to the snapshot boundary"),
    withConsistentRead: (root, mode, read) => beginRead(root, mode).pipe(Effect.andThen(read)),
  };
};

export const interleavedTemplatePlugin = (onRender: () => Promise<void>): LandoPluginModule => {
  const name = "@lando/snapshot-interleave-test";
  const engine: TemplateEngine = {
    id: "interleave",
    extensions: [],
    capabilities: { wholeFile: true, stringInterpolation: false, partials: false, unsafe: false },
    compile: ({ id, source }) => Effect.succeed({ engineId: "interleave", sourceId: id, run: () => source }),
    render: (template, context) =>
      Effect.promise(async () => {
        await onRender();
        return template.run(context);
      }),
  };
  return {
    name,
    manifest: Schema.decodeSync(PluginManifest)({
      name,
      version: "1.0.0",
      api: 4,
      contributes: { templateEngines: [engine.id] },
    }),
    templateEngines: new Map([[engine.id, engine]]),
  };
};
