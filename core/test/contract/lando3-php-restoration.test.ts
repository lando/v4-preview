import { expect, test } from "bun:test";
import { decodeLandofileSourceValue, isPlainRecord } from "@lando/sdk/landofile";
import { mergeRecipeLayers } from "@lando/sdk/recipes";
import { Result } from "effect";
import { convert } from "./lando3-php-extension-fixture.ts";

test("restores each stock build once in its owning layer using its PHP version", async () => {
  const canonical = "services: {web: {type: 'php:8.3'}, jobs: {type: 'php:8.6'}}\n";
  const local = "services: {debug: {type: 'php:8.4'}}\n";
  const before = await convert(canonical, local);
  const { diagnostics, outputs, extensionNotes } = await convert(canonical, local, [], true);
  const changes = diagnostics.flatMap(({ restoredPhpExtensions }) => restoredPhpExtensions ?? []);
  expect(changes).toHaveLength(3);
  for (const {
    compatibility: { service, missing },
  } of before.extensionNotes) {
    const targetLayer = service === "debug" ? "local" : "canonical";
    expect(changes).toContainEqual({ service, targetLayer, names: missing });
    expect(outputs.find((output) => output.targetLayer === targetLayer)?.fragment).toHaveProperty(
      `services.${service}.extensions`,
      missing,
    );
    expect(missing.includes("imap")).toBe(service !== "jobs");
    expect(missing).not.toContain("oauth");
  }
  expect(extensionNotes).toHaveLength(3);
  for (const { compatibility } of extensionNotes) {
    expect(compatibility.missing).toEqual([]);
    expect(compatibility.unavailable).toContain("oauth");
    expect(compatibility.appendSelector).toBeUndefined();
  }
});

test("writes to the PHP recipe owner even when a higher option selects the version", async () => {
  const { diagnostics, outputs } = await convert(
    "recipe: laravel\nconfig: {php: '8.4', cache: redis, worker: true}\n",
    "config: {php: '8.3'}\n",
    [],
    true,
  );
  const changes = diagnostics.flatMap(({ restoredPhpExtensions }) => restoredPhpExtensions ?? []);
  expect(changes).toEqual([
    { service: "appserver", targetLayer: "canonical", names: expect.arrayContaining(["soap"]) },
  ]);
  expect(changes[0]?.names).not.toContain("redis");
  const effective = Result.getOrThrow(
    mergeRecipeLayers(
      outputs.map(({ fragment }) => decodeLandofileSourceValue(fragment)).filter(isPlainRecord),
    ),
  );
  expect(effective).toHaveProperty(
    "services.appserver.extensions",
    expect.arrayContaining(["redis", "soap"]),
  );
  expect(effective).toHaveProperty("services.worker.from", "appserver");
  expect(effective).not.toHaveProperty("services.worker.extensions");
});

test.each([
  ["an include", { includes: ["runtime.yml"] }],
  [
    "a conditional list",
    {
      variants: [
        { when: '{{ eq(env.DEBUG, "yes") }}', config: { services: { web: { extensions: ["soap"] } } } },
      ],
    },
  ],
  ["a custom image", { services: { web: { image: "custom:1" } } }],
])("leaves PHP untouched with %s in an established layer", async (_, fragment) => {
  const { diagnostics, outputs } = await convert(
    "",
    "services: {web: {type: 'php:8.3'}}\n",
    [{ layerId: "canonical", fragment }],
    true,
  );
  expect(outputs[0]?.fragment).not.toHaveProperty("services.web.extensions");
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ kind: "needs-review", message: expect.stringMatching(/skip.*PHP extension/i) }),
  );
});

test("does not suggest an append after skipping an option-dependent Redis list", async () => {
  const { outputs, diagnostics, extensionNotes } = await convert("recipe: laravel\n", "", [], true);
  expect(outputs[0]?.fragment).not.toHaveProperty("services.appserver.extensions");
  expect(diagnostics).toContainEqual(
    expect.objectContaining({ message: expect.stringMatching(/skip.*variant/i) }),
  );
  expect(extensionNotes[0]?.compatibility.missing).toContain("redis");
  expect(extensionNotes[0]?.compatibility.appendSelector).toBeUndefined();
});
