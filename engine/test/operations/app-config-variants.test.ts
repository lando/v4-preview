import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { PathsService } from "@lando/sdk/services";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect } from "effect";
import { appConfigSet, appConfigUnset } from "../../src/operations/app-config-write.ts";
import { captureCommandWarnings } from "../../src/services/command-warnings.ts";
import * as Events from "../../src/services/event-service.ts";

let cwd = "";
beforeEach(async () => {
  cwd = await mkdtemp(join(tmpdir(), "lando-variant-edit-"));
});
afterEach(() => rm(cwd, { recursive: true, force: true }));

const edit = (verb: "set" | "unset", key: string) => {
  const operation = Effect.gen(function* () {
    if (verb === "set") return yield* appConfigSet({ cwd, key, value: "edited" });
    return yield* appConfigUnset({ cwd, key });
  });
  return Effect.runPromise(
    captureCommandWarnings(operation).pipe(
      Effect.provide(Events.layerRuntime),
      Effect.provide(makeTestStateStore().layer),
      Effect.provideService(PathsService, makeLandoPaths({ userDataRoot: join(cwd, ".state") })),
      Effect.provide(PrivateFileAccessService.layer),
    ),
  );
};

const key = "services.web.environment.MODE";
const definer = `  - config:
      services:
        web:
          image: alpine
          environment:
            MODE: variant
`;

for (const verb of ["set", "unset"] as const) {
  test.each([1, 2])(`${verb} keeps an existing top-level field with %d variant definers`, async (count) => {
    const file = Bun.file(join(cwd, ".lando.yml"));
    const variants = definer.repeat(count);
    await Bun.write(
      file,
      `name: app\nservices:\n  web:\n    environment:\n      MODE: old\nvariants:\n${variants}`,
    );
    const { value, warnings } = await edit(verb, key);
    expect(value).toMatchObject({ key, changed: true });
    expect(value).not.toHaveProperty("effective");
    expect(warnings).toMatchObject(
      Array.from({ length: count }, (_, index) => ({
        code: "LANDO_CONFIG_VARIANT_OVERRIDE",
        context: { selector: `variants[${index}].config.${key}` },
      })),
    );
    const saved = await file.text();
    expect(saved.endsWith(variants)).toBe(true);
    if (verb === "set") expect(Bun.YAML.parse(saved)).toHaveProperty(key, "edited");
    else expect(Bun.YAML.parse(saved)).not.toHaveProperty(key);
  });

  test.each([1, 2])(
    `${verb} refuses a name held in a top-level list with %d variant definers`,
    async (count) => {
      const file = Bun.file(join(cwd, ".lando.yml"));
      const source = `name: app\nservices:\n  web:\n    environment: [KEEP=1, MODE=old]\nvariants:\n${definer.repeat(count)}`;
      await Bun.write(file, source);
      await expect(edit(verb, key)).rejects.toMatchObject({
        _tag: "LandofileWriteValidationError",
        path: key,
        remediation: expect.stringContaining("services.web.environment[0]"),
      });
      expect(await file.text()).toBe(source);
    },
  );

  test(`${verb} warns about the variant list that assigns the same name`, async () => {
    const file = Bun.file(join(cwd, ".lando.yml"));
    const source = `name: app
services:
  web:
    image: alpine
variants:
  - config:
      services:
        web:
          environment: [MODE_ALT=x]
  - config:
      services:
        web:
          environment: [OTHER=x, MODE=x=y]
`;
    await Bun.write(file, source);
    const { value, warnings } = await edit(verb, key);
    expect(value.changed).toBe(verb === "set");
    expect(warnings).toMatchObject([
      {
        code: "LANDO_CONFIG_VARIANT_OVERRIDE",
        context: { path: key, selector: "variants[1].config.services.web.environment" },
      },
    ]);
    if (verb === "unset") expect(await file.text()).toBe(source);
  });
}

test.each(["services.web.labels", "services.web.build.args", "tooling.check.env"])(
  "unset identifies a matching assignment in a variant's %s list",
  async (site) => {
    await Bun.write(
      join(cwd, ".lando.yml"),
      `name: app
services:
  web:
    image: alpine
variants:
  - config:
      services:
        web:
          labels: [MODE]
          build:
            args: [MODE=x]
      tooling:
        check:
          cmd: echo
          env: [MODE=x]
`,
    );
    const { warnings } = await edit("unset", `${site}.MODE`);
    expect(warnings).toMatchObject([
      { code: "LANDO_CONFIG_VARIANT_OVERRIDE", context: { selector: `variants[0].config.${site}` } },
    ]);
  },
);

const build = `name: app
variants:
  - config:
      services:
        web:
          build:
            context: ./web
`;

test("unset refuses to empty the only build defining a variant service", async () => {
  const file = Bun.file(join(cwd, ".lando.yml"));
  await Bun.write(file, build);
  await expect(edit("unset", "services.web.build.context")).rejects.toMatchObject({
    _tag: "LandofileWriteValidationError",
    issues: [
      expect.objectContaining({
        reason: "build.empty",
        path: ["variants", 0, "config", "services", "web", "build"],
      }),
    ],
  });
  expect(await file.text()).toBe(build);
});

test("unset removes only context when the variant build also has a target", async () => {
  const file = Bun.file(join(cwd, ".lando.yml"));
  await Bun.write(file, `${build}            target: dev\n`);
  const { value } = await edit("unset", "services.web.build.context");
  expect(value.affectedPaths).toEqual(["variants[0].config.services.web.build.context"]);
  expect(Bun.YAML.parse(await file.text())).toHaveProperty("variants[0].config.services.web.build", {
    target: "dev",
  });
});
