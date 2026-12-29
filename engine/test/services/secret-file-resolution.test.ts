import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs/promises";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { SecretNotFoundError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  type Environment,
  PortablePath,
  type SecretFilePlan,
  type SecretFileSource,
} from "@lando/sdk/schema";
import { EnvironmentValueResolver, SecretStore } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Redacted, type Scope } from "effect";
import { layer } from "../../src/services/environment-value-resolver.ts";

const VARIABLE = "LANDO_SECRET_FILE_RESOLUTION_TEST";
const canary = "resolved-secret-canary";
let temp = "";
let root = "";
const inProject = (name: string) => join(root, name);
const outside = (name: string) => join(temp, "outside", name);

beforeAll(async () => {
  temp = await realpath(await mkdtemp(join(tmpdir(), "lando-secret-resolution-")));
  root = join(temp, "project");
  await mkdir(join(temp, "outside"), { recursive: true });
  await mkdir(root);
});
afterAll(() => rm(temp, { recursive: true, force: true }));

const planned = (source: SecretFileSource): SecretFilePlan => ({
  name: "token",
  target: PortablePath.make("/run/secrets/token"),
  uid: 33,
  gid: 34,
  mode: 0o440,
  source,
});
const hostFile = (path: string): SecretFileSource => ({ kind: "file", path: AbsolutePath.make(path) });

const setup = (source: SecretFileSource, environment: Environment = {}) => {
  const service = makeServicePlanFixture({
    environment,
    secretFiles: [planned(source)],
    buildSecrets: [{ name: "token", id: "npm", uid: 1000, gid: 0, mode: 0o400, source }],
  });
  const plan = makeAppPlanFixture({
    root: AbsolutePath.make(root),
    services: { [service.name]: service },
  });
  const lookups: string[] = [];
  const redaction = makeRedactionService();
  const run = <A, E>(effect: Effect.Effect<A, E, EnvironmentValueResolver | Scope.Scope>) =>
    effect.pipe(
      Effect.provide(layer),
      Effect.provideService(RedactionService, redaction),
      Effect.provideService(SecretStore, {
        id: "test",
        get: (secret) =>
          Effect.suspend(() => {
            lookups.push(secret);
            return secret === "TOKEN"
              ? Effect.succeed(canary)
              : Effect.fail(new SecretNotFoundError({ secret, message: "Missing.", remediation: "Set it." }));
          }),
        has: () => Effect.succeed(true),
        list: Effect.die("Never lists the store"),
      }),
      Effect.scoped,
    );
  const resolve = run(
    Effect.gen(function* () {
      const session = yield* (yield* EnvironmentValueResolver).openSession();
      yield* session.resolveEnvironment(environment);
      const files = yield* session.resolveSecretFiles(plan, service);
      return files.map(({ content, ...file }) => ({
        ...file,
        text: new TextDecoder().decode(Redacted.value(content)),
      }));
    }),
  );
  const resolveTwice = (between: () => Promise<void>) =>
    run(
      Effect.gen(function* () {
        const session = yield* (yield* EnvironmentValueResolver).openSession();
        const first = yield* session.resolveSecretFiles(plan, service);
        yield* Effect.promise(between);
        const second = yield* session.resolveSecretFiles(plan, service);
        return [...first, ...second].map(({ content }) => new TextDecoder().decode(Redacted.value(content)));
      }),
    );
  const resolveForBuild = run(
    Effect.gen(function* () {
      const session = yield* (yield* EnvironmentValueResolver).openSession();
      const [secret] = yield* session.resolveBuildSecrets(plan, service);
      if (secret === undefined) return yield* Effect.die("no build secret");
      const { content, ...rest } = secret;
      return { ...rest, text: new TextDecoder().decode(Redacted.value(content)) };
    }),
  );
  const masked = (text: string) =>
    Effect.runPromise(redaction.forProfile("secrets")).then((redactor) => redactor.redactString(text));
  return { resolve, resolveTwice, resolveForBuild, lookups, masked };
};

const delivered = (text: string) => [
  { target: PortablePath.make("/run/secrets/token"), uid: 33, gid: 34, mode: 0o440, text },
];

const withVariable = async <A>(value: string | undefined, run: () => Promise<A>): Promise<A> => {
  if (value === undefined) delete process.env[VARIABLE];
  else process.env[VARIABLE] = value;
  try {
    return await run();
  } finally {
    delete process.env[VARIABLE];
  }
};

describe("resolving secret files", () => {
  test("shares one lookup between the environment and composed content, and masks the secret part", async () => {
    const reference = { reference: "TOKEN", encoding: "raw" } as const;
    const { resolve, lookups, masked } = setup(
      { kind: "value", value: { _tag: "BoundText", parts: ["user:", reference, "@db"] } },
      { TOKEN: { _tag: "SecretRef", reference: "TOKEN" } },
    );

    expect(await Effect.runPromise(resolve)).toEqual(delivered(`user:${canary}@db`));
    expect(lookups).toEqual(["TOKEN"]);
    expect(await masked(canary)).toBe("[redacted]");
  });

  test("reads a project file's exact bytes and masks its text", async () => {
    await writeFile(inProject("token.txt"), `${canary}\n`);
    const { resolve, masked } = setup(hostFile(inProject("token.txt")));

    expect(await Effect.runPromise(resolve)).toEqual(delivered(`${canary}\n`));
    expect(await masked(`value: ${canary}`)).toBe("value: [redacted]");
  });

  test("reads a host source on every call, so a file an event step writes in between is delivered", async () => {
    const path = inProject("once.txt");
    await writeFile(path, "checked");
    const { resolveTwice } = setup(hostFile(path));

    expect(await Effect.runPromise(resolveTwice(() => writeFile(path, "changed")))).toEqual([
      "checked",
      "changed",
    ]);
    expect(await Effect.runPromise(setup(hostFile(path)).resolve)).toEqual(delivered("changed"));
  });

  test.each([canary, ""])("delivers a set host variable as it is: %p", (value) =>
    withVariable(value, async () => {
      const { resolve } = setup({ kind: "environment", variable: VARIABLE });
      expect(await Effect.runPromise(resolve)).toEqual(delivered(value));
    }),
  );

  test("names a host variable that is not set", () =>
    withVariable(undefined, async () => {
      const error = await Effect.runPromise(
        Effect.flip(setup({ kind: "environment", variable: VARIABLE }).resolve),
      );
      expect(error).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
      expect(error.message).toContain(VARIABLE);
    }));

  test("names a file that does not exist", async () => {
    const path = inProject("missing.txt");
    const error = await Effect.runPromise(Effect.flip(setup(hostFile(path)).resolve));
    expect(error).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
    expect(error.message).toContain(path);
  });

  test("delivers 64 KiB and refuses one byte more", async () => {
    await writeFile(inProject("limit.txt"), "a".repeat(65_536));
    await writeFile(inProject("over.txt"), "a".repeat(65_537));

    expect((await Effect.runPromise(setup(hostFile(inProject("limit.txt"))).resolve))[0]?.text).toHaveLength(
      65_536,
    );
    expect(
      await Effect.runPromise(Effect.flip(setup(hostFile(inProject("over.txt"))).resolve)),
    ).toMatchObject({ _tag: "EnvironmentValueResolutionError", reason: "budget-exceeded" });
  });

  test("refuses a directory", async () => {
    await mkdir(inProject("directory"));
    expect(
      await Effect.runPromise(Effect.flip(setup(hostFile(inProject("directory"))).resolve)),
    ).toMatchObject({ _tag: "EnvironmentValueResolutionError", reason: "invalid-value" });
  });

  test("refuses a file outside the project that no review admitted", async () => {
    await writeFile(outside("other"), "never delivered");
    await symlink(outside("other"), inProject("link"));
    const { resolve } = setup(hostFile(inProject("link")));

    const error = await Effect.runPromise(Effect.flip(resolve));
    expect(error).toMatchObject({ reason: "invalid-value" });
    expect(JSON.stringify(error)).not.toContain("never delivered");
  });

  test("refuses a project file replaced by a link that leaves the project", async () => {
    await writeFile(outside("target"), "never delivered");
    await writeFile(inProject("swapped"), canary);
    const { resolve } = setup(hostFile(inProject("swapped")));
    expect(await Effect.runPromise(resolve)).toEqual(delivered(canary));

    await rename(inProject("swapped"), inProject("moved"));
    await symlink(outside("target"), inProject("swapped"));
    const error = await Effect.runPromise(Effect.flip(resolve));
    expect(error).toMatchObject({ reason: "invalid-value" });
    expect(JSON.stringify(error)).not.toContain("never delivered");
  });

  test("refuses a file outside the project opened through a folder that was a link only for that moment", async () => {
    await mkdir(inProject("keys"));
    await writeFile(inProject("keys/id"), canary);
    await mkdir(outside("ssh"));
    await writeFile(outside("ssh/id"), "never delivered");
    const { resolve } = setup(hostFile(inProject("keys/id")));
    const { open, realpath } = fs;
    let opened = false;
    let swapped = false;
    // Replacing the built-in module would reload every module that imports it, for every later test file.
    const opens = spyOn(fs, "open").mockImplementation(async (...input) => {
      if (input[0] === inProject("keys/id")) {
        await rename(inProject("keys"), inProject("keys-aside"));
        await symlink(outside("ssh"), inProject("keys"));
        opened = swapped = true;
      }
      return open(...input);
    });
    const resolutions = spyOn(fs, "realpath").mockImplementation((async (path: string) => {
      if (swapped && path === inProject("keys/id")) {
        await rm(inProject("keys"));
        await rename(inProject("keys-aside"), inProject("keys"));
        swapped = false;
      }
      return realpath(path);
    }) as typeof fs.realpath);
    try {
      const error = await Effect.runPromise(Effect.flip(resolve));
      expect(opened).toBe(true);
      expect(error).toMatchObject({ reason: "invalid-value" });
      expect(JSON.stringify(error)).not.toContain("never delivered");
    } finally {
      opens.mockRestore();
      resolutions.mockRestore();
    }
  });

  test("reads a build secret by the same rules and masks it", async () => {
    await writeFile(inProject("npm"), `${canary}\n`);
    const { resolveForBuild, masked } = setup(hostFile(inProject("npm")));
    expect(await Effect.runPromise(resolveForBuild)).toEqual({
      id: "npm",
      uid: 1000,
      gid: 0,
      mode: 0o400,
      text: `${canary}\n`,
    });
    expect(await masked(canary)).toBe("[redacted]");

    const missing = await Effect.runPromise(Effect.flip(setup(hostFile(inProject("none"))).resolveForBuild));
    expect(missing).toMatchObject({ _tag: "SecretNotFoundError", secret: "token" });
  });
});
