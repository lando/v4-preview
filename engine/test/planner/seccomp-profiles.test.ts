import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Layer, Result } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import * as BunFileSystem from "../../src/services/file-system.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";

let root = "";
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "lando-seccomp-"));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const plan = (option: string) =>
  Effect.runPromise(
    compileTestLandofile(
      { name: "seccomp", services: { web: { type: "compose", image: "alpine", security_opt: [option] } } },
      root,
    ).pipe(
      Effect.flatMap((landofile) =>
        planApp(
          {
            purpose: "create",
            landofile,
            appRoot: root,
            providerCapabilities: {
              ...TestRuntimeProvider.capabilities,
              composeKnobs: { supported: ["security_opt"] },
            },
          },
          Layer.merge(PluginRegistryLayer.layer, BunFileSystem.layer),
        ),
      ),
      Effect.map(({ services }) => services[ServiceName.make("web")]?.extensions.compose),
      Effect.result,
    ),
  );

const PROFILE = `{
  "defaultAction": "SCMP_ACT_ERRNO",
  "syscalls": [
    { "names": ["a \\" b"], "action": "SCMP_ACT_ALLOW", "args": [{ "value": 18446744073709551615 }] }
  ]
}
`;
const COMPACT =
  '{"defaultAction":"SCMP_ACT_ERRNO","syscalls":[{"names":["a \\" b"],"action":"SCMP_ACT_ALLOW","args":[{"value":18446744073709551615}]}]}';

test.each([
  ["a path in the project", (): string => "seccomp:./profiles/web.json", `seccomp=${COMPACT}`],
  ["a full path", (): string => `seccomp=${join(root, "profiles/web.json")}`, `seccomp=${COMPACT}`],
  ["its own text", (): string => `seccomp=${PROFILE}`, `seccomp=${COMPACT}`],
  ["no profile", (): string => "seccomp:unconfined", "seccomp:unconfined"],
  ["the engine's profile", (): string => "seccomp=builtin", "seccomp=builtin"],
  ["another kind of profile", (): string => "apparmor=./profiles/web.json", "apparmor=./profiles/web.json"],
] as const)("a service that names %s is planned with the profile itself", async (_label, option, planned) => {
  await Bun.write(join(root, "profiles/web.json"), PROFILE);
  expect(await plan(option())).toEqual(Result.succeed({ security_opt: [planned] }));
});

test.each([
  ["is missing", undefined, "Lando can't find the seccomp profile ./web.json of service web."],
  [
    "is a folder",
    "folder",
    "Lando can't use the seccomp profile ./web.json of service web, because it isn't a file.",
  ],
  [
    "is not JSON",
    "hunter2",
    "Lando can't use the seccomp profile ./web.json of service web, because it isn't a profile.",
  ],
  [
    "is other JSON",
    '{"password":"hunter2"}',
    "Lando can't use the seccomp profile ./web.json of service web, because it isn't a profile.",
  ],
  [
    "is too large",
    `{"defaultAction":"hunter2"}${" ".repeat(256 * 1024)}`,
    "Lando can't use the seccomp profile ./web.json of service web, because it is larger than 256 KiB.",
  ],
] as const)("a seccomp profile that %s is refused without showing it", async (_label, content, message) => {
  const file = join(root, "web.json");
  if (content === "folder") await mkdir(file);
  else if (content !== undefined) await Bun.write(file, content);

  const failure = Result.getFailure(await plan("seccomp:./web.json"));

  expect(failure).toMatchObject({
    value: {
      _tag: "LandofileValidationError",
      issues: [{ path: ["services", "web", "security_opt", 0], message }],
    },
  });
  expect(JSON.stringify(failure)).not.toContain("hunter2");
});

test("an inline seccomp profile that is not one is refused without showing it", async () => {
  const failure = Result.getFailure(await plan('seccomp={"password":"hunter2"}'));

  expect(failure).toMatchObject({
    value: {
      _tag: "LandofileValidationError",
      issues: [
        {
          path: ["services", "web", "security_opt", 0],
          message: "Service web has a seccomp profile that Lando can't read.",
        },
      ],
    },
  });
  expect(JSON.stringify(failure)).not.toContain("hunter2");
});
