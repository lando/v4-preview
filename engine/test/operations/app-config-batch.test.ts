import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService, type StateStore } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import * as batchInput from "../../src/config-write/batch-input.ts";
import * as publication from "../../src/config-write/publish.ts";
import { appConfigSet } from "../../src/operations/app-config-write.ts";
import * as lock from "../../src/operations/app-mutation-lock.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";
import * as landofile from "../../src/services/landofile-live.ts";
import { RecipeOptionCheck } from "../../src/services/recipe-option-check.ts";

const original = "name: fixture # keep\nservices:\n  web:\n    image: alpine\n";
let root = "";
let file = "";
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), "lando-config-batch-")));
  file = join(root, ".lando.yml");
  await writeFile(file, original);
});
afterEach(() => rm(root, { recursive: true, force: true }));

const run = <A, E>(effect: Effect.Effect<A, E, StateStore | PathsService | PrivateFileAccessService>) =>
  Effect.runPromise(
    effect.pipe(
      Effect.provide(makeTestStateStore().layer),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(root, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );
const batch = (batchSource: string, dryRun = false) => appConfigSet({ cwd: root, batchSource, dryRun });

test("validates and publishes a derived service with its required command as one change", async () => {
  const incomplete = appConfigSet({ cwd: root, key: "services.worker.from", value: "web" });
  await expect(run(incomplete)).rejects.toMatchObject({ _tag: "LandofileWriteValidationError" });
  const source = "services.worker.from: web\nname: fixture\nservices.worker.command: echo canary\n";
  const mutate = spyOn(lock, "withAppMutationLock");
  const validate = spyOn(landofile, "validateLandofileReplacement");
  const publish = spyOn(publication, "publishIfUnchanged");
  try {
    const preview = await run(batch(source, true));
    expect(preview).toMatchObject({
      changed: true,
      dryRun: true,
      key: "[redacted]",
      affectedPaths: ["entry[0]", "entry[2]"],
    });
    expect(preview).not.toHaveProperty("value");
    expect(JSON.stringify(preview)).not.toMatch(/worker|canary/);
    expect(mutate).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(validate).toHaveBeenCalledTimes(1);
    expect(await Bun.file(file).text()).toBe(original);

    const written = await run(batch(source));
    expect(written).toEqual({ ...preview, dryRun: false });
    expect(mutate).toHaveBeenCalledTimes(1);
    expect(validate).toHaveBeenCalledTimes(2);
    expect(publish).toHaveBeenCalledTimes(1);
    const saved = await Bun.file(file).text();
    expect(saved).toContain("name: fixture # keep");
    expect(Bun.YAML.parse(saved)).toMatchObject({
      services: { worker: { from: "web", command: "echo canary" } },
    });

    const repeat = await run(batch(source));
    expect(repeat).toMatchObject({ changed: false, affectedPaths: [] });
    expect(repeat).not.toHaveProperty("value");
    expect(JSON.stringify(repeat)).not.toMatch(/worker|canary/);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(await Bun.file(file).text()).toBe(saved);
  } finally {
    mutate.mockRestore();
    validate.mockRestore();
    publish.mockRestore();
  }
});

test.each([true, false])("a bad second entry never publishes the first (dryRun=%s)", async (dryRun) => {
  const publish = spyOn(publication, "publishIfUnchanged");
  try {
    for (const invalid of [
      "x-canary: duplicate",
      "x-canary.child: nested",
      "x-private: !reset hidden",
      "services.web.init: [canary]",
      "services.canary.from: web",
    ]) {
      const rejected = await run(Effect.result(batch(`x-canary: private-marker\n${invalid}\n`, dryRun)));
      expect(rejected).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "LandofileWriteValidationError", file },
      });
      expect(JSON.stringify(rejected)).not.toMatch(/canary|private-marker/);
      expect(await Bun.file(file).text()).toBe(original);
    }
    expect(publish).not.toHaveBeenCalled();
  } finally {
    publish.mockRestore();
  }
});

test.each(["moved", "removed"])(
  "a stale retry re-resolves a %s list entry under one lock",
  async (change) => {
    const list = `${original}x-jobs:\n`;
    const nightly = "  - name: nightly\n    enabled: false\n";
    await writeFile(file, list + nightly);
    const manual = "  - name: manual # keep\n    enabled: false\n";
    const external = `${list}${manual}${change === "moved" ? nightly : ""}`;
    const mutate = spyOn(lock, "withAppMutationLock");
    const publish = spyOn(publication, "publishIfUnchanged");
    const parse = spyOn(batchInput, "parseBatchInput");
    const actual = landofile.validateLandofileReplacement;
    const validate = spyOn(landofile, "validateLandofileReplacement").mockImplementationOnce((...args) =>
      actual(...args).pipe(Effect.tap(() => Effect.promise(() => writeFile(file, external)))),
    );
    try {
      const result = await run(Effect.result(batch("x-two: second\nx-jobs[name=nightly].enabled: true\n")));
      expect(mutate).toHaveBeenCalledTimes(1);
      expect(parse).toHaveBeenCalledTimes(1);
      // The first conditional publication loses the byte comparison.
      if (change === "removed") {
        expect(result).toMatchObject({
          _tag: "Failure",
          failure: { _tag: "LandofileWriteValidationError", issues: [{ path: ["entry", 1] }] },
        });
        expect(JSON.stringify(result)).not.toMatch(/nightly|x-jobs|x-two/);
        expect(publish).toHaveBeenCalledTimes(1);
        expect(await Bun.file(file).text()).toBe(external);
      } else {
        expect(result).toMatchObject({
          _tag: "Success",
          success: { affectedPaths: ["entry[0]", "entry[1]"] },
        });
        expect(validate).toHaveBeenCalledTimes(2);
        expect(publish).toHaveBeenCalledTimes(2);
        expect(await Bun.file(file).text()).toBe(
          `${list}${manual}${nightly.replace("false", "true")}x-two: second\n`,
        );
      }
    } finally {
      mutate.mockRestore();
      validate.mockRestore();
      publish.mockRestore();
      parse.mockRestore();
    }
  },
);

test("local JSON entries keep literal types including null and leave the canonical file alone", async () => {
  const batchSource = JSON.stringify({ "x-empty": null, "x-text": "true", "x-flag": true, "x-count": 5 });
  const local = join(root, ".lando.local.yml");
  const result = await run(appConfigSet({ cwd: root, local: true, batchSource }));
  expect(result.filePath).toBe(local);
  expect(Bun.YAML.parse(await Bun.file(local).text())).toEqual(JSON.parse(batchSource));
  expect(await Bun.file(file).text()).toBe(original);
});

test.each([true, false])(
  "the combined producer checks the authored option even when shadowed (local override=%s)",
  async (shadowed) => {
    if (shadowed) {
      await writeFile(
        join(root, ".lando.local.yml"),
        "recipe:\n  options:\n    unrelated: false\n    canary-option: false\n",
      );
    }
    const source = `recipe.options.canary-option: true
recipe.id: lamp
recipe.version: 0.1.0
recipe.producer:
  sourceKind: bundled
  packageName: "@lando/recipe-lamp"
  recipeId: lamp
  manifestVersion: 0.1.0
  contentDigest: sha256:${"0".repeat(64)}
`;
    const checked: unknown[] = [];
    const result = await run(
      batch(source).pipe(
        Effect.provideService(RecipeOptionCheck, {
          check: (producer, name, value, mode, redactValue) => {
            checked.push({ recipe: producer.recipeId, name, value, mode, redactValue });
            if (value === false) return Effect.succeed({ accepted: true, value });
            return Effect.succeed({
              accepted: false,
              message: `Rejected ${name}`,
              suggestion: "canary-suggestion",
            });
          },
        }),
        Effect.result,
      ),
    );
    expect(checked).toEqual([
      { recipe: "lamp", name: "canary-option", value: true, mode: "authored", redactValue: true },
    ]);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "LandofileWriteValidationError", file },
    });
    expect(JSON.stringify(result)).not.toContain("canary");
    expect(await Bun.file(file).text()).toBe(original);
  },
);

test("a merge override conflicts with propagation and a disjoint receipt hides the propagated path", async () => {
  const source = `${original}x-base: &base\n  keep: one\nx-copy:\n  <<: *base\n  extra: two\n`;
  await writeFile(file, source);
  const replace = "x-base: {keep: one, canary-key: canary-value}\n";
  const conflict = await run(Effect.result(batch(`${replace}x-copy.canary-key: other\n`)));
  expect(conflict).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "LandofileWriteValidationError", issues: [{ path: ["entry", 1] }] },
  });
  expect(JSON.stringify(conflict)).not.toMatch(/x-copy|canary/);
  expect(await Bun.file(file).text()).toBe(source);

  const result = await run(batch(`${replace}x-copy.extra: three\n`));
  expect(result.affectedPaths).toEqual(["entry[0]", "entry[1]"]);
  expect(JSON.stringify(result)).not.toMatch(/x-base|x-copy|canary/);
  const text = await Bun.file(file).text();
  expect(text).toContain("canary-key: canary-value");
  expect(text).toContain("<<: *base");
  expect(text).toContain("extra: three");
});

test.each([true, false])("unrelated existing issues get one private warning (dryRun=%s)", async (dryRun) => {
  await writeFile(file, `${original}    init: [invalid]\n`);
  const result = await run(
    captureCommandWarnings(batch("x-canary: private-value", dryRun)).pipe(
      Effect.provide(Events.layerRuntime),
    ),
  );
  expect(result.warnings).toMatchObject([{ code: "LANDO_CONFIG_PREEXISTING_ISSUES" }]);
  expect(JSON.stringify(result)).not.toMatch(/canary|private-value/);
});
