import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { appConfigLint } from "@lando/engine/operations/app-config-lint";
import { layerWith as pluginRegistryLayer } from "@lando/engine/plugins/registry";
import * as BunFileSystem from "@lando/engine/services/file-system";
import { makeTestStateStore } from "@lando/engine/testing/state-store";
import { makeConfigTranslators } from "@lando/lando3";
import { emitLandofileYamlEither, landofileLayerRank } from "@lando/sdk/landofile";
import {
  ConfigTranslateDocumentSetInput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  LandofileLayer,
} from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Layer, ManagedRuntime, Result, Schema } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";

export const corpusRoot = join(import.meta.dir, "../../../plugins/lando3/test/fixtures/corpus");
const CorpusSet = Schema.Struct({ id: Schema.String, files: Schema.Array(Schema.String) });
const CorpusManifest = Schema.Struct({ documentSets: Schema.Array(CorpusSet) });
export const readCorpusSets = async () =>
  Schema.decodeUnknownSync(CorpusManifest)(await Bun.file(join(corpusRoot, "manifest.json")).json())
    .documentSets;

type LegacyFile = { readonly sourceId: string; readonly name: string; readonly bytes: Uint8Array };

/** Every Lando 3 file of one app, as the full conversion reads it. */
export const legacyDocumentSet = (files: readonly LegacyFile[]) => {
  const documents = files.map(({ sourceId, name, bytes }) => {
    const file = /^\.lando\.(base|dist|recipe|upstream|local|user)\.yml$/.exec(name)?.[1] ?? "canonical";
    const layer = file === "recipe" ? "dist" : file;
    return {
      sourceId,
      path: name,
      layerId: Schema.decodeUnknownSync(LandofileLayer)(layer),
      mediaType: "application/yaml",
      contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(bytes).digest("hex")}`,
      bytes: Buffer.from(bytes).toString("base64"),
    };
  });
  documents.sort((a, b) => landofileLayerRank(a.layerId) - landofileLayerRank(b.layerId));
  return Schema.decodeUnknownSync(ConfigTranslateDocumentSetInput)({
    _tag: "landofile-document-set",
    documents,
    mode: "full",
    selectedSourceIds: documents.map(({ sourceId }) => sourceId),
    writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
    currentLowerV4Fragments: [],
  });
};

export const readCorpusFiles = (set: typeof CorpusSet.Type) =>
  Promise.all(
    set.files.map(async (path) => ({
      sourceId: path,
      name: basename(path),
      bytes: await Bun.file(join(corpusRoot, path)).bytes(),
    })),
  );

export const convertedFileName = (layer: LandofileLayer) =>
  layer === "canonical" ? ".lando.yml" : `.lando.${layer}.yml`;

export const emitConverted = (fragment: unknown) => {
  const decoded = Schema.decodeUnknownSync(LandofileAuthoringFragment)(fragment, {
    onExcessProperty: "error",
  });
  const native = Schema.encodeSync(LandofileAuthoringFragmentNative)(decoded, { onExcessProperty: "error" });
  return emitLandofileYamlEither(
    Schema.decodeUnknownSync(Schema.Record(Schema.String, Schema.Unknown))(native),
  );
};

export const readCorpusInput = async (set: typeof CorpusSet.Type) =>
  legacyDocumentSet(await readCorpusFiles(set));

export const loadCorpusTranslator = async () => {
  const ports = await loadLando3TranslatorPorts(serviceTypeFacts, undefined, {});
  const loader = makeConfigTranslators(ports).get("lando3");
  if (loader === undefined) throw new Error("Missing production lando3 translator");
  return loader();
};

const DockerfileBuild = Schema.Struct({
  build: Schema.Struct({ context: Schema.String, dockerfile: Schema.optionalKey(Schema.String) }),
});

/** The Dockerfiles a converted Landofile names. The corpus keeps an app's Landofiles alone. */
const namedDockerfiles = (landofile: string) =>
  Object.values(Object(Bun.YAML.parse(landofile)).services ?? {})
    .filter(Schema.is(DockerfileBuild))
    .map(({ build }) => join(build.context, build.dockerfile ?? "Dockerfile"));

/** `lando app:config:lint` for the apps of one test run. */
export const makeLinter = () => {
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      pluginRegistryLayer({ user: false, app: false }),
      makeTestStateStore().layer,
      BunFileSystem.layer,
    ),
  );
  return {
    /** What `lando` runs with here, for a command that lints. */
    run: runtime.runPromise,
    lint: (cwd: string) => runtime.runPromise(appConfigLint({ cwd }).pipe(Effect.result)),
    dispose: () => runtime.dispose(),
  };
};

export const makeCorpusHarness = async () => {
  const translator = await loadCorpusTranslator();
  const linter = makeLinter();
  /** How far an app's Lando 3 files get: refused, or converted and linted. */
  const runFiles = async (files: readonly LegacyFile[]) => {
    const input = legacyDocumentSet(files);
    const translated = await Effect.runPromise(translator.translate(input).pipe(Effect.result));
    if (Result.isFailure(translated))
      return { stage: "translate", tag: translated.failure._tag, reason: translated.failure.message };
    const unsupported = translated.success.diagnostics.filter(({ kind }) => kind === "unsupported");
    if (unsupported.length > 0)
      return {
        stage: "unsupported",
        diagnostics: unsupported.map(({ sourceId, kind, keyPath, message }) => ({
          sourceId,
          kind,
          keyPath,
          message,
        })),
      };
    const root = await mkdtemp(join(tmpdir(), "lando3-corpus-"));
    try {
      for (const output of translated.success.outputs) {
        const emitted = emitConverted(output.fragment);
        if (Result.isFailure(emitted))
          return { stage: "encode", tag: emitted.failure._tag, reason: emitted.failure.message };
        await Bun.write(join(root, convertedFileName(output.targetLayer)), emitted.success);
        for (const file of namedDockerfiles(emitted.success))
          await Bun.write(join(root, file), "FROM scratch\n");
      }
      const lint = await linter.lint(root);
      if (Result.isFailure(lint))
        return {
          stage: "lint",
          tag: lint.failure._tag,
          reason: lint.failure.message.replaceAll(root, "<app>"),
        };
      if (lint.success.valid) return { stage: "valid" };
      return {
        stage: "lint",
        valid: false,
        violations: lint.success.violations
          .filter(({ severity }) => severity === "error")
          .map(({ rule, path, message }) => ({ rule, path, message: message.replaceAll(root, "<app>") })),
      };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  };
  const run = async (set: typeof CorpusSet.Type) => runFiles(await readCorpusFiles(set));
  return { run, runFiles, dispose: linter.dispose };
};
