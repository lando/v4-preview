import { expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeDiskBackend, makeManagedFileService } from "@lando/managed-file/service";
import { AppWorktreeError } from "@lando/sdk/errors";
import { override, reset } from "@lando/sdk/landofile";
import { AbsolutePath, BindAddress, PortNumber, RouteHostname } from "@lando/sdk/schema";
import { ManagedFileService } from "@lando/sdk/services";
import { Effect } from "effect";
import {
  copyWorktreeLocal,
  prepareWorktreeLocal,
  proveWorktreeLocal,
  withWorktreeDatabases,
} from "../../src/operations/worktree-local.ts";
import type { WorktreeIsolation } from "../../src/planner/worktree-isolation.ts";
import { layer as fileSystemLayer } from "../../src/services/file-system.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";

const withFixture = async (
  run: (root: AbsolutePath, service: ManagedFileService["Service"]) => Promise<void>,
) => {
  const root = AbsolutePath.make(await realpath(await mkdtemp(join(tmpdir(), "lando-worktree-local-"))));
  try {
    const service = await Effect.runPromise(
      makeDiskBackend({ defaultBase: () => root, privateFileAccess: ownerOnlyFileAccess }).pipe(
        Effect.flatMap((backend) => makeManagedFileService(backend)),
      ),
    );
    await run(root, service);
  } finally {
    await rm(root, { force: true, recursive: true });
  }
};

const claims: WorktreeIsolation = {
  slug: "preview",
  hostnames: [RouteHostname.make("api.lndo.site"), RouteHostname.make("base.lndo.site")],
  ports: [
    { hostPort: PortNumber.make(8080), bindAddress: BindAddress.make("127.0.0.1"), transport: "tcp" },
    { hostPort: PortNumber.make(8081), bindAddress: BindAddress.make("127.0.0.1"), transport: "tcp" },
  ],
};
const identity = { name: "base-preview", "x-lando-worktree": claims };

test("only unchanged generated YAML qualifies to be exempted from untracked or ignored file checks", () =>
  withFixture(async (root, managed) => {
    const local = join(root, ".lando.local.yml");
    const proof = () => Effect.runPromise(proveWorktreeLocal(root));
    await writeFile(local, "name: base-preview\n");
    expect(await proof()).toBeUndefined();
    await rm(local);

    await Effect.runPromise(
      prepareWorktreeLocal(root, identity, { seeding: false }).pipe(
        Effect.provide(fileSystemLayer),
        Effect.provideService(ManagedFileService, managed),
      ),
    );
    expect(await proof()).toBeDefined();

    await appendFile(local, "config:\n  webroot: my-site\n");
    expect(await proof()).toBeUndefined();
  }));

test("re-adoption leaves an edited generated override byte for byte unchanged", () =>
  withFixture(async (root, managed) => {
    const run = (data: typeof identity & Record<string, unknown>) =>
      Effect.runPromise(
        prepareWorktreeLocal(root, data, { seeding: false }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provideService(ManagedFileService, managed),
          Effect.result,
        ),
      );
    const local = join(root, ".lando.local.yml");
    expect((await run(identity))._tag).toBe("Success");
    await appendFile(local, "config:\n  webroot: my-site\n");
    const edited = await readFile(local);

    // Even if the requested content matches their edits, it does not establish Lando's ownership.
    const adopted = await run({ ...identity, config: { webroot: "my-site" } });

    expect(adopted._tag === "Failure" ? adopted.failure._tag : adopted._tag).toBe("AppWorktreeError");
    expect(await readFile(local)).toEqual(edited);
  }));

test("a seed attempt retains the existing managed override byte for byte", () =>
  withFixture(async (root, managed) => {
    const run = (seeding: boolean, local: Record<string, unknown>) =>
      Effect.runPromise(
        prepareWorktreeLocal(root, { ...local, ...identity }, { seeding }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provideService(ManagedFileService, managed),
          Effect.result,
        ),
      );
    const local = join(root, ".lando.local.yml");
    const prior = { services: { db: { creds: { database: "kept" } } } };
    expect((await run(false, prior))._tag).toBe("Success");
    const before = await readFile(local);

    const seed = await run(true, {});

    expect(seed).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AppWorktreeError", reason: "target-worktree-configured" },
    });
    expect(await readFile(local)).toEqual(before);
  }));

test("re-adoption without copy or seed keeps earlier settings and the checkpoint database name", () =>
  withFixture(async (root, managed) => {
    const prepare = (data: typeof identity & Record<string, unknown>, seeding: boolean) =>
      Effect.runPromise(
        prepareWorktreeLocal(root, data, { seeding }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provideService(ManagedFileService, managed),
        ),
      );
    const local = join(root, ".lando.local.yml");
    await prepare(
      { ...identity, services: { db: { creds: { database: "source" } } }, config: { webroot: "site" } },
      true,
    );
    const before = await readFile(local, "utf8");

    await prepare(
      {
        ...identity,
        "x-lando-worktree": {
          ...claims,
          hostnames: claims.hostnames.toReversed(),
          ports: [...claims.ports.toReversed(), ...claims.ports],
        },
      },
      false,
    );

    expect(await readFile(local, "utf8")).toBe(before);
  }));

const copied = { services: { db: { creds: override({ database: "kept", user: "local" }) } } };

test.each([
  {
    label: "changed database",
    request: { services: { db: { creds: override({ database: "new", user: "local" }) } } },
  },
  { label: "removed source settings", request: {} },
  {
    label: "changed merge semantics",
    request: { services: { db: { creds: { database: "kept", user: "local" } } } },
  },
  { label: "identical settings", request: copied, unchanged: true },
])("re-copy leaves the file intact: $label", ({ request, unchanged }) =>
  withFixture(async (root, managed) => {
    const prepare = (local: Record<string, unknown>) =>
      Effect.runPromise(
        prepareWorktreeLocal(root, { ...local, ...identity }, { seeding: false, copyLocal: true }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provideService(ManagedFileService, managed),
          Effect.result,
        ),
      );
    expect((await prepare(copied))._tag).toBe("Success");
    const path = join(root, ".lando.local.yml");
    const before = await readFile(path, "utf8");

    const result = await prepare(request);

    expect(result).toMatchObject(
      unchanged
        ? { _tag: "Success" }
        : { _tag: "Failure", failure: { _tag: "AppWorktreeError", reason: "worktree-recopy-conflict" } },
    );
    expect(await readFile(path, "utf8")).toBe(before);
  }),
);

test.each([
  { ...claims, hostnames: [...claims.hostnames, RouteHostname.make("new.lndo.site")] },
  { ...claims, ports: [] },
])("changed source claims refuse adoption without rewriting seeded settings", (next) =>
  withFixture(async (root, managed) => {
    const prepare = (data: typeof identity & Record<string, unknown>, seeding: boolean) =>
      Effect.runPromise(
        prepareWorktreeLocal(root, data, { seeding }).pipe(
          Effect.provide(fileSystemLayer),
          Effect.provideService(ManagedFileService, managed),
          Effect.result,
        ),
      );
    expect((await prepare({ ...copied, ...identity }, true))._tag).toBe("Success");
    const path = join(root, ".lando.local.yml");
    const before = await readFile(path, "utf8");

    const result = await prepare({ ...identity, "x-lando-worktree": next }, false);

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AppWorktreeError", reason: "worktree-isolation-changed" },
    });
    expect(await readFile(path, "utf8")).toBe(before);
  }),
);

test("checkpoint database settings round-trip through copied YAML override directives", () =>
  withFixture(async (root, managed) => {
    const target = AbsolutePath.make(join(root, "target"));
    await writeFile(
      join(root, ".lando.local.yml"),
      [
        "services: !override",
        "  db: !override",
        "    type: postgres",
        "    creds: !override",
        "      user: local-user",
        "  cache: !reset",
        "",
      ].join("\n"),
    );
    const copy = (path: AbsolutePath) =>
      Effect.runPromise(copyWorktreeLocal(path).pipe(Effect.provide(fileSystemLayer)));
    const data = withWorktreeDatabases(await copy(root), new Map([["db", "source"]]));
    if (data instanceof AppWorktreeError) throw data;
    await Effect.runPromise(
      prepareWorktreeLocal(target, { ...data, ...identity }, { seeding: true }).pipe(
        Effect.provide(fileSystemLayer),
        Effect.provideService(ManagedFileService, managed),
      ),
    );

    expect((await copy(target)).services).toEqual(
      override({
        db: override({ type: "postgres", creds: override({ user: "local-user", database: "source" }) }),
        cache: reset(),
      }),
    );
  }));

test.each([
  "services: !reset\n",
  "services:\n  db: !reset\n",
  "services:\n  db:\n    creds: !reset\n",
  "services:\n  db:\n    creds: !override null\n",
])("checkpoint database injection refuses a non-mapping at a required path: %j", (yaml) =>
  withFixture(async (root) => {
    await writeFile(join(root, ".lando.local.yml"), yaml);
    const local = await Effect.runPromise(copyWorktreeLocal(root).pipe(Effect.provide(fileSystemLayer)));

    expect(withWorktreeDatabases(local, new Map([["db", "source"]]))).toMatchObject({
      _tag: "AppWorktreeError",
      reason: "seed-local-settings-conflict",
    });
  }),
);

test("--copy-local refuses a TypeScript-only local layer instead of treating it as absent", () =>
  withFixture(async (root) => {
    const path = join(root, ".lando.local.ts");
    await writeFile(path, "throw new Error('must not evaluate');\n");

    const result = await Effect.runPromise(
      copyWorktreeLocal(root).pipe(Effect.provide(fileSystemLayer), Effect.result),
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AppWorktreeError", reason: "unsupported-local-form", path },
    });
  }));
