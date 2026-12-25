import { describe, expect, test } from "bun:test";
import { parseLegacyLandofile } from "@lando/sdk/landofile";
import { ConfigTranslateInput, ConfigTranslateSourceId } from "@lando/sdk/schema";
import { Effect, Schema } from "effect";

import { slugifyAppName } from "../src/naming.ts";
import { testTranslator as lando3ConfigTranslator } from "./fixtures/test-ports.ts";

const digest = (text: string): string =>
  `sha256:${new Bun.CryptoHasher("sha256").update(text).digest("hex")}`;

const document = (path: string, text: string, mediaType = "application/yaml") => ({
  sourceId: ConfigTranslateSourceId.make(path),
  layerId: "canonical" as const,
  path,
  mediaType,
  contentDigest: digest(text),
  bytes: Buffer.from(text, "utf8").toString("base64"),
});

const translate = (documents: ReadonlyArray<ReturnType<typeof document>>) => {
  const input = Schema.decodeUnknownSync(ConfigTranslateInput)({
    _tag: "landofile-document-set",
    documents,
    mode: "full",
    selectedSourceIds: documents.map((entry) => entry.sourceId),
    currentLowerV4Fragments: [],
    writableLayerIds: ["base", "dist", "upstream", "canonical", "local", "user"],
  });
  return Effect.runPromise(Effect.result(lando3ConfigTranslator.translate(input)));
};

describe("lando3 document set", () => {
  test("locates an invalid service name without emitting an invalid fragment", async () => {
    const result = await translate([
      document(".lando.yml", "name: demo\nservices:\n  bad/name:\n    type: nginx\n"),
    ]);
    if (result._tag !== "Success") throw result.failure;
    expect(result.success.diagnostics).toContainEqual(
      expect.objectContaining({
        kind: "unsupported",
        sourceId: ".lando.yml",
        keyPath: ["services", "bad/name"],
        span: expect.objectContaining({ start: expect.objectContaining({ line: 3 }) }),
        message: expect.stringContaining("63 characters per label"),
      }),
    );
    expect(result.success.outputs.map(({ fragment }) => fragment)).toEqual([{ name: "demo" }]);
  });
  test("merges only the seven app-root yml layers", async () => {
    const result = await translate([
      document(".lando.yml", "name: Kitchen Sink\n"),
      document("docker-compose.yml", "services: {web: {image: evil}}\n"),
      document("apps/.lando.yml", "name: nested\n"),
      document(".lando.recipe.yaml", "name: from-yaml\nservices: {web: {image: evil}}\n"),
      document("package.json", '{"name":"pkg"}', "application/json"),
    ]);
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success.outputs).toEqual([
      {
        targetLayer: "canonical",
        fragment: { name: "kitchen-sink" },
        sourceIds: [ConfigTranslateSourceId.make(".lando.yml")],
        layout: [{ path: [] }, { path: ["name"] }],
      },
    ]);
    expect(result.success.diagnostics).toEqual([]);
  });

  test("does not fail conversion when an unrelated file is malformed", async () => {
    const result = await translate([
      document(".lando.yml", "name: Kitchen Sink\n"),
      document("docker-compose.yml", "services: [\n"),
    ]);
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success.outputs[0]?.fragment).toEqual({ name: "kitchen-sink" });
  });

  test("names configured custom basenames without reading them", async () => {
    const result = await translate([
      document(
        ".lando.yml",
        [
          "name: app",
          "landoFile: custom.yml",
          "preLandoFiles:",
          "  - before.yml",
          "postLandoFiles: after.yml",
          "",
        ].join("\n"),
      ),
    ]);
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    const custom = result.success.diagnostics.filter((diagnostic) => diagnostic.kind === "needs-review");
    expect(custom.map((diagnostic) => diagnostic.keyPath)).toEqual([
      ["landoFile"],
      ["preLandoFiles"],
      ["postLandoFiles"],
    ]);
    expect(custom.map((diagnostic) => diagnostic.message).join("\n")).toContain("custom.yml");
    expect(custom.map((diagnostic) => diagnostic.message).join("\n")).toContain("before.yml");
    expect(custom.map((diagnostic) => diagnostic.message).join("\n")).toContain("after.yml");
    expect(result.success.diagnostics.map(({ kind, keyPath }) => ({ kind, keyPath }))).toEqual([
      { kind: "needs-review", keyPath: ["landoFile"] },
      { kind: "needs-review", keyPath: ["preLandoFiles"] },
      { kind: "needs-review", keyPath: ["postLandoFiles"] },
    ]);
  });

  test("passes through parse remediation without revealing source text", async () => {
    const secret = "canary-secret-value";
    const file = ".lando.yml";
    const content = `name: app\n${secret}: 1\n${secret}: 2\n`;
    const parserError = Effect.runSync(Effect.flip(parseLegacyLandofile({ mode: "legacy", file, content })));
    const result = await translate([document(file, content)]);
    expect(result._tag).toBe("Failure");
    if (result._tag !== "Failure") return;
    expect(result.failure.message).not.toContain(secret);
    expect(result.failure.message).toContain(file);
    expect(result.failure.remediation).not.toContain(secret);
    expect(result.failure.remediation).toContain(parserError.remediation);
    expect(result.failure.remediation).not.toBe(parserError.remediation);
  });
});

describe("slugifyAppName", () => {
  test("matches slugify strict lower for the corpus name and folded letters", () => {
    expect(slugifyAppName("ландоьслуггы | Lando-Sluggy")).toBe("landosluggy-or-lando-sluggy");
    expect(slugifyAppName("Straße")).toBe("strasse");
    expect(slugifyAppName("smør")).toBe("smor");
    expect(slugifyAppName("café")).toBe("cafe");
    expect(slugifyAppName("My App!")).toBe("my-app");
    expect(slugifyAppName("lando-restart")).toBe("lando-restart");
  });
});
