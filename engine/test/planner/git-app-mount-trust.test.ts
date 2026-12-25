import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { planRedactionValues } from "@lando/redaction/plan-values";
import { LandofileShape, type ServiceConfig, ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider, planWithCapabilities } from "@lando/sdk/test";
import { Effect, Layer, Schema } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import * as AppPlannerLayer from "../../src/services/planner.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { pathsServiceLayer } from "../paths-service.ts";

const plan = (web: Partial<typeof ServiceConfig.Encoded>, root: string = process.cwd()) =>
  Effect.runPromise(
    planWithCapabilities(
      literalTestLandofile(
        Schema.decodeUnknownSync(LandofileShape)({
          name: "git-trust",
          runtime: 4,
          services: {
            web: { type: "compose", image: "alpine:3.22", home: false, appMount: { target: "/srv" }, ...web },
          },
        }),
        root,
      ),
      TestRuntimeProvider.capabilities,
    ).pipe(
      Effect.provide(
        AppPlannerLayer.layer.pipe(Layer.provide(Layer.merge(pathsServiceLayer(), BunFileSystem.layer))),
      ),
      Effect.provide(PluginRegistryLayer.layer),
    ),
  );

const gitConfig = async (...input: Parameters<typeof plan>) => {
  const environment = (await plan(...input)).services[ServiceName.make("web")]?.environment ?? {};
  return Object.fromEntries(Object.entries(environment).filter(([name]) => name.startsWith("GIT_")));
};

test("trusts exactly the app mount target", async () => {
  expect(await gitConfig({})).toEqual({
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: "/srv",
  });
});

test("plans no Git settings without an app mount", async () => {
  expect(await gitConfig({ appMount: false })).toEqual({});
});

test("follows the service's own Git settings from an env file and its environment", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-git-trust-"));
  try {
    await Bun.write(
      join(root, "git.env"),
      "GIT_CONFIG_COUNT=2\nGIT_CONFIG_KEY_0=a.b\nGIT_CONFIG_VALUE_0=c\n",
    );
    const authored = { GIT_CONFIG_KEY_1: "d.e", GIT_CONFIG_VALUE_1: "f" };
    expect(await gitConfig({ env_file: "git.env", environment: authored }, root)).toEqual({
      GIT_CONFIG_COUNT: "3",
      GIT_CONFIG_KEY_0: "a.b",
      GIT_CONFIG_VALUE_0: "c",
      ...authored,
      GIT_CONFIG_KEY_2: "safe.directory",
      GIT_CONFIG_VALUE_2: "/srv",
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each(["two", "-1"])("leaves a count Git cannot append to alone (%j)", async (count) => {
  expect(await gitConfig({ environment: { GIT_CONFIG_COUNT: count } })).toEqual({ GIT_CONFIG_COUNT: count });
});

test("keeps the planned setting readable in output and an authored Git key masked", async () => {
  const key = "url.https://user:private-token@example.com/.insteadOf";
  const planned = await plan({ environment: { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: key } });
  const values = planRedactionValues(planned);
  const masked = [...values.substring, ...values.wholeToken];
  expect(masked).toContain(key);
  expect(masked).not.toContain("safe.directory");
});
