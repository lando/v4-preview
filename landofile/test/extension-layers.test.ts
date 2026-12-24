import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { Effect } from "effect";
import { loadLandofileLayers } from "../src/service.ts";
import { makeTestLandofilePorts, makeTestLandofileStateStore } from "./support.ts";

let root = "";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-extension-layers-"));
  await writeFile(
    join(root, ".lando.yml"),
    "name: extension-layers\nservices:\n  web:\n    type: php:8.4\n    extensions: [soap, redis]\n",
  );
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const load = () =>
  loadLandofileLayers(root, join(root, ".lando.yml"), {
    ports: makeTestLandofilePorts(root),
    templates: { modules: [] },
    stateStore: makeTestLandofileStateStore(),
  });
const local = (extensions: string) =>
  writeFile(join(root, ".lando.local.yml"), `services:\n  web:\n    extensions: ${extensions}\n`);

test.each([
  { name: "adds names", extensions: "[imagick]", expected: ["soap", "redis", "imagick"] },
  {
    name: "collapses a repeated name",
    extensions: "[redis, imagick]",
    expected: ["soap", "redis", "imagick"],
  },
  { name: "replaces with !override", extensions: "!override [imagick]", expected: ["imagick"] },
  { name: "clears with an empty list", extensions: "[]", expected: [] },
  { name: "drops the key with !reset", extensions: "!reset", expected: undefined },
])("a local layer $name", async ({ extensions, expected }) => {
  // Given
  await local(extensions);
  // When
  const loaded = await Effect.runPromise(load());
  // Then
  expect(loaded.document.services?.[ServiceName.make("web")]?.extensions).toEqual(expected);
});

test("a bad name is reported at the entry its layer wrote", async () => {
  // Given: the merged list holds the local entry at index 2.
  await local("[redis, 'imagick@3']");
  // When
  const failure = await Effect.runPromise(Effect.flip(load()));
  // Then
  expect(failure).toMatchObject({
    _tag: "LandofileValidationError",
    issues: [
      {
        path: ["services", "web", "extensions", 2],
        source: {
          file: join(root, ".lando.local.yml"),
          layer: "local",
          path: ["services", "web", "extensions", 1],
        },
      },
    ],
  });
});
