import { describe, expect, test } from "bun:test";
import { join, resolve } from "node:path";
import { loadAuthoredDocuments } from "@lando/landofile/root-compile";
import {
  ConfigTranslateInput,
  LandofileAuthoringFragment,
  LandofileAuthoringFragmentNative,
  ServiceName,
} from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { BUNDLED_PLUGIN_MODULES } from "../../src/plugins/generated/bundled.ts";
import { DEFAULT_PHP_VERSION } from "../../src/recipes/builtin/source-php.ts";

const digest = (text: string): string =>
  `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;

const document = (path: string, text: string) => ({
  sourceId: path,
  layerId: "canonical" as const,
  path,
  mediaType: "application/yaml",
  contentDigest: digest(text),
  bytes: Buffer.from(text, "utf8").toString("base64"),
});

describe("bundled lando3 recipe lowering", () => {
  test("resolves the live WordPress cache option across converted layers", async () => {
    const module = BUNDLED_PLUGIN_MODULES.find((entry) => entry.name === "@lando/lando3");
    const translator = await module?.configTranslators?.get("lando3")?.();
    if (translator === undefined) throw new Error("bundled lando3 translator did not load");
    const documents = [
      document(".lando.dist.yml", "recipe: wordpress\nconfig: {redis: true}\n"),
      document(".lando.local.yml", "config: {redis: false}\n"),
    ];
    const input = Schema.decodeUnknownSync(ConfigTranslateInput)({
      _tag: "landofile-document-set",
      documents,
      mode: "full",
      selectedSourceIds: documents.map(({ sourceId }) => sourceId),
      currentLowerV4Fragments: [],
      writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
    });
    const result = await Effect.runPromise(translator.translate(input));
    const appRoot = resolve("wordpress");
    const file = join(appRoot, ".lando.yml");
    const load = async (layers: readonly ("dist" | "local")[]) =>
      (
        await Effect.runPromise(
          loadAuthoredDocuments(
            layers.map((layer) => {
              const output = result.outputs.find(({ targetLayer }) => targetLayer === layer);
              if (output === undefined) throw new Error(`Missing converted ${layer} layer`);
              return {
                file: join(appRoot, `.lando.${layer}.yml`),
                value: Schema.encodeSync(LandofileAuthoringFragmentNative)(
                  Schema.decodeUnknownSync(LandofileAuthoringFragment)(output.fragment, {
                    onExcessProperty: "error",
                  }),
                ),
              };
            }),
            { appRoot, file },
          ),
        )
      ).document;

    const dist = await load(["dist"]);
    expect(dist.services?.[ServiceName.make("cache")]?.type).toBe("redis");
    expect(dist.services?.[ServiceName.make("appserver")]?.depends_on).toEqual([
      { service: "database" },
      { service: "cache" },
    ]);

    const overlaid = await load(["dist", "local"]);
    expect(overlaid.services).not.toHaveProperty("cache");
    expect(overlaid.services?.[ServiceName.make("appserver")]?.depends_on).toEqual([{ service: "database" }]);
    expect(overlaid.services?.[ServiceName.make("database")]?.type).toBe("mysql:8.0");
    expect(overlaid.recipe).toMatchObject({ options: { redis: false, php: DEFAULT_PHP_VERSION } });
    expect(result.outputs.find(({ targetLayer }) => targetLayer === "local")?.fragment).toEqual({
      recipe: { options: { redis: false } },
    });
    expect(
      result.diagnostics.some(
        (diagnostic) => diagnostic.kind === "needs-review" && diagnostic.keyPath.includes("cache"),
      ),
    ).toBe(false);
  });
});
