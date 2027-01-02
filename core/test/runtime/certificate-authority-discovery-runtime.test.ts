import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { CertificateAuthorityResolver } from "@lando/engine/plugins/certificate-authority-resolver";
import type { LandoRuntimeOptions } from "@lando/engine/runtime/runtime-options";
import { NoCertificateAuthorityError, PluginLoadError } from "@lando/sdk/errors";
import { AbsolutePath } from "@lando/sdk/schema";
import { Cause, Context, Effect, Exit, Layer, Option } from "effect";
import { makeLandoRuntime } from "../../src/runtime/layer.ts";

const tempRoots: string[] = [];

afterEach(async () => {
  await Promise.all(tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

const resolveAuthority = (
  plugins: NonNullable<LandoRuntimeOptions["plugins"]>,
  config?: LandoRuntimeOptions["config"],
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const context = yield* Layer.build(
        makeLandoRuntime({ bootstrap: "provider", plugins, ...(config === undefined ? {} : { config }) }),
      );
      return yield* Context.get(context, CertificateAuthorityResolver).resolve;
    }),
  );

const authorityFactory = (setup = "Effect.succeed({ trustStores: [] })") =>
  [
    "export const certificateAuthority = { make(ctx) {",
    "  return Layer.succeed(CertificateAuthority, CertificateAuthority.of({",
    '    id: "custom-ca",',
    `    setup: () => ${setup},`,
    "    root: Effect.succeed({ certificate: ctx.managedFiles.pluginId, trusted: true }),",
    "    trustStores: Effect.succeed([]),",
    '    issueCert: () => Effect.die("not exercised"),',
    "  }));",
    "} };",
  ].join("\n");

const writeDiscoveredAuthority = async (root: string, exports = authorityFactory()): Promise<string> => {
  const userDataRoot = join(root, "data");
  const registryRoot = join(userDataRoot, "plugins");
  const packageRoot = join(root, "custom-ca");
  await mkdir(registryRoot, { recursive: true });
  await mkdir(packageRoot, { recursive: true });

  const effectUrl = import.meta.resolve("effect");
  const servicesUrl = pathToFileURL(resolve(import.meta.dirname, "../../../sdk/src/services/index.ts"));
  await writeFile(
    join(packageRoot, "ca.mjs"),
    [
      `import { Effect, Layer, Schema } from ${JSON.stringify(effectUrl)};`,
      `import { CertificateAuthority } from ${JSON.stringify(servicesUrl.href)};`,
      exports,
      "",
    ].join("\n"),
  );
  await writeFile(
    join(packageRoot, "package.json"),
    `${JSON.stringify(
      {
        name: "@example/custom-ca",
        version: "1.0.0",
        landoPlugin: {
          name: "@example/custom-ca",
          version: "1.0.0",
          api: 4,
          contributes: {
            certificateAuthorities: [
              { id: "custom-ca", module: "./ca.mjs", defaultFor: { platform: [process.platform] } },
            ],
          },
        },
      },
      null,
      2,
    )}\n`,
  );
  await writeFile(
    join(registryRoot, "registry.json"),
    `${JSON.stringify(
      {
        "@example/custom-ca": {
          name: "@example/custom-ca",
          version: "1.0.0",
          path: packageRoot,
        },
      },
      null,
      2,
    )}\n`,
  );
  return userDataRoot;
};

describe("runtime certificate authority discovery", () => {
  test("selects bundled mkcert for the default CLI discovery source", async () => {
    const authority = await Effect.runPromise(
      resolveAuthority({
        policy: "discovery",
        discovery: { bundled: true, system: false, user: false, app: false },
      }),
    );

    expect(authority.id).toBe("mkcert");
  });

  test("does not use bundled mkcert when the plugin is explicitly disabled", async () => {
    const exit = await Effect.runPromiseExit(
      resolveAuthority({
        policy: "discovery",
        discovery: { bundled: true, system: false, user: false, app: false },
        disable: ["@lando/ca-mkcert"],
      }),
    );

    expect(Exit.isFailure(exit)).toBe(true);
    if (Exit.isFailure(exit)) {
      const failure = Cause.findErrorOption(exit.cause);
      expect(Option.isSome(failure) && failure.value instanceof NoCertificateAuthorityError).toBe(true);
    }
  });

  test("selects a discovered user authority after bundled mkcert is disabled", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-ca-discovery-"));
    tempRoots.push(root);
    const userDataRoot = await writeDiscoveredAuthority(root);

    const authority = await Effect.runPromise(
      resolveAuthority(
        {
          policy: "discovery",
          discovery: { bundled: true, system: false, user: true, app: false },
          disable: ["@lando/ca-mkcert"],
        },
        { userDataRoot: AbsolutePath.make(userDataRoot) },
      ),
    );

    expect(authority.id).toBe("custom-ca");
    expect(await Effect.runPromise(authority.root)).toMatchObject({ certificate: "@example/custom-ca" });
  });

  test("reads the authority root before accessing its state and can use the store after repair", async () => {
    const root = await mkdtemp(join(tmpdir(), "lando-ca-discovery-"));
    tempRoots.push(root);
    const userDataRoot = await writeDiscoveredAuthority(
      root,
      authorityFactory(
        'ctx.stateStore.open({ key: "receipt.json", version: 1, schema: Schema.String }).pipe(Effect.flatMap((bucket) => bucket.set("configured")), Effect.as({ trustStores: [] }))',
      ),
    );
    const stateScope = join(userDataRoot, "plugin-state", "@example");
    await mkdir(stateScope, { recursive: true });
    const stateRoot = join(stateScope, "custom-ca");
    await writeFile(stateRoot, "not a directory");

    const authority = await Effect.runPromise(
      resolveAuthority(
        { policy: "discovery", discovery: { bundled: false, system: false, user: true, app: false } },
        { userDataRoot: AbsolutePath.make(userDataRoot) },
      ),
    );

    expect(await Effect.runPromise(authority.root)).toEqual({
      certificate: "@example/custom-ca",
      trusted: true,
    });
    await rm(stateRoot);
    await Effect.runPromise(authority.setup({ force: false }));
    expect(JSON.parse(await readFile(join(stateRoot, "receipt.json"), "utf8"))).toMatchObject({
      data: "configured",
    });
  });

  test.each([
    ["legacy layer export", "export const ca = Layer.empty;"],
    [
      "throwing factory",
      'export const certificateAuthority = { make() { throw new Error("broken factory"); } };',
    ],
    ["non-layer result", "export const certificateAuthority = { make: () => ({}) };"],
    ["layer without the service", "export const certificateAuthority = { make: () => Layer.empty };"],
    [
      "failed layer",
      'export const certificateAuthority = { make: () => Layer.effect(CertificateAuthority, Effect.fail("broken")) };',
    ],
    [
      "defective layer",
      'export const certificateAuthority = { make: () => Layer.effect(CertificateAuthority, Effect.die("broken")) };',
    ],
  ])("reports a typed plugin load failure for a %s", async (_case, exports) => {
    const root = await mkdtemp(join(tmpdir(), "lando-ca-discovery-"));
    tempRoots.push(root);
    const userDataRoot = await writeDiscoveredAuthority(root, exports);

    const result = await Effect.runPromise(
      Effect.result(
        resolveAuthority(
          { policy: "discovery", discovery: { bundled: false, system: false, user: true, app: false } },
          { userDataRoot: AbsolutePath.make(userDataRoot) },
        ),
      ),
    );

    expect(result).toMatchObject({ _tag: "Failure", failure: { pluginName: "@example/custom-ca" } });
    if (result._tag === "Failure") expect(result.failure).toBeInstanceOf(PluginLoadError);
  });
});
