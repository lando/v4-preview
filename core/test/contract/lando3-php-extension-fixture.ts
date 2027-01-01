import { makeConfigTranslators } from "@lando/lando3";
import { ConfigTranslateInput, LANDOFILE_EDITOR_SCHEMA_URL, type LandofileLayer } from "@lando/sdk/schema";
import { serviceTypeFacts } from "@lando/service-lando";
import { Effect, Result, Schema } from "effect";
import { loadLando3TranslatorPorts } from "../../src/recipes/lando3-ports.ts";
import { convertedFileName, emitConverted } from "../cli/lando3-corpus-fixture.ts";

const document = (layerId: LandofileLayer, path: string, text: string) => ({
  sourceId: `app:${path}`,
  layerId,
  path,
  mediaType: "application/yaml",
  contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`,
  bytes: Buffer.from(text).toString("base64"),
});

export const convert = async (
  canonical: string,
  local = "",
  established: readonly { readonly layerId: LandofileLayer; readonly fragment: unknown }[] = [],
  restorePhpExtensions = false,
) => {
  const load = makeConfigTranslators(await loadLando3TranslatorPorts(serviceTypeFacts)).get("lando3");
  if (load === undefined) throw new Error("Expected the bundled Lando 3 translator.");
  const translator = await load();
  const documents = [
    ...(established.length === 0
      ? [document("canonical", ".lando.yml", `name: extension-migration\n${canonical}`)]
      : established.map(({ layerId, fragment }) =>
          document(
            layerId,
            convertedFileName(layerId),
            `# yaml-language-server: $schema=${LANDOFILE_EDITOR_SCHEMA_URL}\n${Result.getOrThrow(emitConverted(fragment))}`,
          ),
        )),
    ...(local === "" ? [] : [document("local", ".lando.local.yml", local)]),
  ];
  const output = await Effect.runPromise(
    translator.translate(
      Schema.decodeUnknownSync(ConfigTranslateInput)({
        _tag: "landofile-document-set",
        documents,
        ...(restorePhpExtensions ? { restorePhpExtensions } : {}),
        mode: established.length === 0 ? "full" : "single-layer",
        selectedSourceIds: documents
          .filter(({ layerId }) => established.length === 0 || layerId === "local")
          .map(({ sourceId }) => sourceId),
        currentLowerV4Fragments: established,
        writableLayerIds: established.length === 0 ? ["canonical", "local"] : ["local"],
      }),
    ),
  );
  return {
    ...output,
    extensionNotes: output.diagnostics.flatMap((diagnostic) =>
      diagnostic.kind === "needs-review" && diagnostic.compatibility?._tag === "PhpExtensions"
        ? [{ ...diagnostic, compatibility: diagnostic.compatibility }]
        : [],
    ),
  };
};
