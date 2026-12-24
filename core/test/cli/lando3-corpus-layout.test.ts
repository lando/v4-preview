import { expect, test } from "bun:test";
import { basename } from "node:path";
import { configTranslators } from "@lando/lando4";
import {
  isLandofileOverride,
  isMergeDirective,
  isPlainRecord,
  legacyLandofileLayout,
  parseLandofile,
  parseLegacyLandofile,
} from "@lando/sdk/landofile";
import type { ConfigTranslateOutput } from "@lando/sdk/schema";
import { ConfigTranslateDocumentSetInput } from "@lando/sdk/schema";
import { Effect, Result, Schema } from "effect";
import { loadCorpusTranslator, readCorpusInput, readCorpusSets } from "./lando3-corpus-fixture.ts";

const sets = await readCorpusSets();
const lando3 = await loadCorpusTranslator();
const lando4 = await configTranslators.get("lando4")?.();
const encodeOutput = lando4?.encode;
if (lando4 === undefined || encodeOutput === undefined) throw new Error("Missing the lando4 encoder.");

const encode = ({ fragment, layout }: Pick<ConfigTranslateOutput, "fragment" | "layout">) =>
  Effect.runSync(
    encodeOutput({ context: { name: "corpus" }, fragment, ...(layout === undefined ? {} : { layout }) }),
  ).text;

/** Every map as a sorted object, except the ones whose key order has meaning, which become entry lists. */
const comparable = (value: unknown, path: readonly string[] = []): unknown => {
  if (isLandofileOverride(value)) return { override: comparable(value.value, path) };
  if (isMergeDirective(value)) return "reset";
  if (Array.isArray(value)) return value.map((item) => comparable(item));
  if (!isPlainRecord(value)) return value;
  const entries = Object.entries(value).map(([key, child]) => [key, comparable(child, [...path, key])]);
  const [section, , field] = path;
  const isOrdered =
    path.length === 3 &&
    ((section === "services" && field === "depends_on") ||
      (section === "tooling" && (field === "flags" || field === "args")));
  return isOrdered ? entries : Object.fromEntries(entries);
};
const read = (content: string) =>
  comparable(Effect.runSync(parseLandofile({ file: ".lando.yml", content, cwd: "/app" })));

const converted = await Promise.all(
  sets.map(async (set) => {
    const input = await readCorpusInput(set);
    const result = Effect.runSync(lando3.translate(input).pipe(Effect.result));
    const { outputs, diagnostics } = Result.getOrElse(result, () => ({ outputs: [], diagnostics: [] }));
    return { set, input, diagnostics, outputs: outputs.map((output) => ({ output, text: encode(output) })) };
  }),
);

test("the layout never changes a converted value or a meaningful order", () => {
  for (const { set, outputs } of converted)
    for (const { output, text } of outputs)
      expect(read(text), set.id).toEqual(read(encode({ fragment: output.fragment })));
});

test("converting a converted app again changes nothing", () => {
  for (const { set, outputs } of converted) {
    const documents = outputs.map(({ output, text }) => ({
      sourceId: output.targetLayer,
      layerId: output.targetLayer,
      mediaType: "application/yaml",
      contentDigest: `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`,
      bytes: Buffer.from(text).toString("base64"),
    }));
    if (documents.length === 0) continue;
    const again = Effect.runSync(
      lando4.translate(
        Schema.decodeUnknownSync(ConfigTranslateDocumentSetInput)({
          _tag: "landofile-document-set",
          documents,
          mode: "full",
          selectedSourceIds: documents.map(({ sourceId }) => sourceId),
          writableLayerIds: documents.map(({ layerId }) => layerId),
          currentLowerV4Fragments: [],
        }),
      ),
    );
    expect(again.outputs.map(encode), set.id).toEqual(outputs.map(({ text }) => text));
  }
});

test("every comment is in the output, left with a dropped setting, or in a file that produced no output", () => {
  let kept = 0;
  for (const { set, input, diagnostics, outputs } of converted)
    for (const document of input.documents) {
      const layer = basename(document.path ?? "") === ".lando.recipe.yml" ? "dist" : document.layerId;
      const text = outputs.find(({ output }) => output.targetLayer === layer)?.text;
      if (text === undefined) continue;
      const content = new TextDecoder().decode(document.bytes);
      const source = Effect.runSync(
        parseLegacyLandofile({ mode: "legacy", file: document.sourceId, content }),
      );
      for (const { path, above = [], inline, below = [] } of legacyLandofileLayout(content, source)) {
        const isDropped = diagnostics.some(
          ({ kind, sourceId, keyPath }) =>
            kind === "dropped" &&
            sourceId === document.sourceId &&
            keyPath.length > 0 &&
            keyPath.every((key, index) => key === path[index]),
        );
        if (isDropped) continue;
        for (const comment of [...above, ...(inline === undefined ? [] : [inline]), ...below]) {
          expect(text, set.id).toContain(comment);
          if (comment !== "") kept++;
        }
      }
    }
  expect(kept).toBeGreaterThan(100);
});
