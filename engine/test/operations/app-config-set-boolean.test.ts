import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import type { ValueType } from "../../src/config-write/write-core.ts";
import { appConfigSet } from "../../src/operations/app-config-write.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-set-boolean-"));
  await Bun.write(
    join(root, ".lando.yml"),
    `name: booleans
services:
  app:
    type: php:8.3
    composer: "false"
tooling:
  t:
    cmd: echo hi
    flags:
      word: {}
      switch:
        boolean: true
    args:
      target: {}
`,
  );
});
afterEach(() => rm(root, { recursive: true, force: true }));

const set = (key: string, value: string, type?: ValueType) =>
  Effect.runPromise(
    appConfigSet({ cwd: root, key, value, ...(type === undefined ? {} : { type }) }).pipe(
      Effect.provide(makeTestStateStore().layer),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );

test.each<{ key: string; raw: string; saved: string | boolean; type?: ValueType }>([
  { key: "services.app.composer", raw: "false", saved: false },
  { key: "services.app.dbClient", raw: "false", saved: false },
  { key: "services.app.xdebug", raw: "false", saved: false },
  { key: "services.app.ini.display_errors", raw: "true", saved: true },
  { key: "services.app.environment.DEBUG", raw: "true", saved: true },
  { key: "services.app.labels.enabled", raw: "true", saved: true },
  { key: "services.app.dotenv.values.DEBUG", raw: "false", saved: false },
  { key: "tooling.t.flags.switch.default", raw: "true", saved: true },
  // The schema at the key has no `true`, only text or `false`.
  { key: "services.app.composer", raw: "true", saved: "true" },
  { key: "services.app.build.args.DEBUG", raw: "true", saved: "true" },
  // A default on a string input is text.
  { key: "tooling.t.flags.word.default", raw: "true", saved: "true" },
  { key: "tooling.t.args.target.default", raw: "false", saved: "false" },
  // Only the exact spellings, and only without a type.
  { key: "services.app.environment.DEBUG", raw: "True", saved: "True" },
  { key: "services.app.environment.DEBUG", raw: " true", saved: " true" },
  { key: "services.app.environment.DEBUG", raw: "true", type: "string", saved: "true" },
])("set $key $raw saves $saved", async ({ key, raw, saved, type }) => {
  const result = await set(key, raw, type);
  expect(result).toMatchObject({ key, changed: true });
  expect(result).not.toHaveProperty("value");
  expect(Bun.YAML.parse(await Bun.file(join(root, ".lando.yml")).text())).toHaveProperty(key, saved);
});
