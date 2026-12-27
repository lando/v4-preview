import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeStateStore } from "@lando/state-store/service";
import { Effect } from "effect";
import { type AppConfigSetOptions, appConfigSet } from "../../src/operations/app-config-write.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-app-config-ini-"));
  await writeFile(join(root, ".lando.yml"), "name: settings\nservices:\n  appserver:\n    type: php:8.3\n");
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const set = (key: string, value: string, type?: AppConfigSetOptions["type"]) =>
  Effect.runPromise(
    appConfigSet({ cwd: root, key, value, ...(type === undefined ? {} : { type }) }).pipe(
      Effect.provideService(
        StateStore,
        makeStateStore({
          privateFileAccess: { enforce: async () => undefined, verify: async () => undefined },
          roots: {
            userConfRoot: join(root, ".state"),
            userCacheRoot: join(root, ".state"),
            userDataRoot: join(root, ".state"),
            systemPluginRoot: join(root, ".state"),
          },
        }),
      ),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
      Effect.result,
    ),
  );

const saved = async () => Bun.YAML.parse(await readFile(join(root, ".lando.yml"), "utf8"));

describe("app:config:set on ini", () => {
  test("writes a dotted directive through the bracket selector", async () => {
    // Given / When
    const result = await set('services.appserver.ini["date.timezone"]', "UTC");
    // Then
    expect(result).toMatchObject({ _tag: "Success" });
    expect(await saved()).toEqual({
      name: "settings",
      services: { appserver: { type: "php:8.3", ini: { "date.timezone": "UTC" } } },
    });
  });

  test("writes an undotted directive through a plain selector", async () => {
    // Given / When
    const result = await set("services.appserver.ini.upload_max_filesize", "256M");
    // Then
    expect(result).toMatchObject({ _tag: "Success" });
    expect(await saved()).toEqual({
      name: "settings",
      services: { appserver: { type: "php:8.3", ini: { upload_max_filesize: "256M" } } },
    });
  });

  test("refuses a dotted selector that would nest the directive, naming the bracket form", async () => {
    // Given
    const before = await readFile(join(root, ".lando.yml"), "utf8");
    // When
    const result = await set("services.appserver.ini.date.timezone", "UTC");
    // Then
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: {
        _tag: "LandofileWriteValidationError",
        issues: [
          expect.objectContaining({
            path: ["services", "appserver", "ini", "date"],
            message: expect.stringMatching(/'services\.<service>\.ini\["date\.timezone"\]'.*--local/),
          }),
        ],
      },
    });
    expect(await readFile(join(root, ".lando.yml"), "utf8")).toBe(before);
  });
});

test.each([
  { field: "ini", name: "9bad", raw: "5" },
  { field: "ini", name: "9bad", raw: "5", type: "number" },
  { field: "cnf", name: "9bad", raw: '{"9bad":5}', type: "json", wholeMap: true },
  { field: "conf", name: "9bad", raw: '{"9bad":5}', wholeMap: true },
  { field: "environment", name: "A=B", raw: "5", fix: "Rename the key without =" },
] as const)("set explains the invalid $field name at its child path", async (entry) => {
  const { field, name, raw } = entry;
  const before = await readFile(join(root, ".lando.yml"), "utf8");
  const map = `services.appserver.${field}`;
  const key = "wholeMap" in entry ? map : `${map}[${JSON.stringify(name)}]`;

  const result = await set(key, raw, "type" in entry ? entry.type : undefined);

  expect(result).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "LandofileWriteValidationError",
      issues: [{ kind: "key-name", path: ["services", "appserver", field, name] }],
    },
  });
  if (result._tag === "Failure" && result.failure._tag === "LandofileWriteValidationError") {
    const [issue] = result.failure.issues;
    expect(issue?.message).toBeDefined();
    expect(
      result.failure.remediation.startsWith(`\`${map}[${JSON.stringify(name)}]\`: ${issue?.message} `),
    ).toBe(true);
    if ("fix" in entry) expect(result.failure.remediation).toContain(entry.fix);
    expect(result.failure.remediation).not.toContain(" takes ");
    expect(result.failure.remediation).not.toContain("--type");
  }
  expect(await readFile(join(root, ".lando.yml"), "utf8")).toBe(before);
});
