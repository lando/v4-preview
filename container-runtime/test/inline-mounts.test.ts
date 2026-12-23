import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ServiceStartError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlanBase,
  type InlineMountPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeExecutableAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import { containerMountIntent } from "../src/container-mounts.ts";
import { createConfigFingerprint } from "../src/create-fingerprint.ts";
import { commonContainerLabels, containerHostConfigFragment } from "../src/plan.ts";
import { bringUpRecreateReasons } from "../src/podman/bring-up-recreate.ts";
import { preparePrivateFileMounts } from "../src/private-file-mounts.ts";

const ctx = { providerId: "podman", remediation: "Retry.", env: {} };
const TARGET = PortablePath.make("/usr/local/etc/php/conf.d/zzz-landofile.ini");
const CONTENT = "memory_limit = 1G\n";

const inline = (content = CONTENT, mode = 0o444): InlineMountPlan => ({
  type: "inline",
  target: TARGET,
  content,
  mode,
  readOnly: true,
  origin: "service",
});

const servicePlan = (name: string, mount: InlineMountPlan): ServicePlan =>
  makeServicePlanFixture({
    name: ServiceName.make(name),
    type: "php",
    provider: ProviderId.make("podman"),
    artifact: { kind: "ref", ref: "php:8.3-fpm" },
    mounts: [mount],
  });

const appPlan = (root: string, ...services: ReadonlyArray<ServicePlan>): AppPlanBase =>
  makeExecutableAppPlanFixture({
    id: AppId.make("inline"),
    name: "inline",
    slug: "inline",
    root: AbsolutePath.make(root),
    provider: ProviderId.make("podman"),
    services: Object.fromEntries(services.map((service) => [service.name, service])),
  });

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-inline-mount-"));
  const data = join(root, "data");
  const plan = (mount = inline()) => appPlan(root, servicePlan("web", mount));
  const prepare = (input: AppPlanBase) =>
    Effect.runPromise(
      preparePrivateFileMounts(input, ctx, data).pipe(Effect.map((prepared) => prepared.plan)),
    );
  const service = (prepared: AppPlanBase, name = "web"): ServicePlan => {
    const value = prepared.services[ServiceName.make(name)];
    if (value === undefined) throw new TypeError(`Missing fixture service ${name}`);
    return value;
  };
  const copy = (prepared: AppPlanBase, name = "web"): string => {
    const mount = Result.getOrThrow(containerMountIntent(prepared, service(prepared, name))).mounts.find(
      (entry) => entry.Target === TARGET,
    );
    if (mount === undefined) throw new TypeError("Missing rendered inline mount");
    return mount.Source;
  };
  const fingerprint = (input: AppPlanBase) =>
    Result.getOrThrow(createConfigFingerprint(input, service(input), {}));
  return {
    root,
    data,
    plan,
    prepare,
    service,
    copy,
    fingerprint,
    async [Symbol.asyncDispose]() {
      await chmod(root, 0o700).catch(() => undefined);
      await rm(root, { recursive: true, force: true });
    },
  };
};

describe("inline mount realization", () => {
  test("publishes the content as a read-only private copy with the planned mode", async () => {
    // Given
    await using f = await fixture();
    // When
    const prepared = await f.prepare(f.plan(inline(CONTENT, 0o440)));
    // Then
    const source = f.copy(prepared);
    expect(source.startsWith(join(f.data, "private-mounts"))).toBe(true);
    expect(await Bun.file(source).text()).toBe(CONTENT);
    expect((await stat(source)).mode & 0o7777).toBe(0o440);
  });

  test("renders a strict read-only bind in the create request", async () => {
    // Given
    await using f = await fixture();
    const prepared = await f.prepare(f.plan());
    // When
    const host = Result.getOrThrow(containerHostConfigFragment(prepared, f.service(prepared)));
    // Then
    expect(host.Mounts).toEqual([
      {
        Type: "bind",
        Source: f.copy(prepared),
        Target: TARGET,
        ReadOnly: true,
        BindOptions: { CreateMountpoint: false },
      },
    ]);
    expect(host).not.toHaveProperty("Binds");
  });

  test("refuses to render an inline mount before provider preparation", async () => {
    // Given
    await using f = await fixture();
    const plan = f.plan();
    // When / Then
    expect(() => containerHostConfigFragment(plan, f.service(plan))).toThrow(
      "Inline mounts require provider preparation",
    );
  });

  test("gives each service its own copy and reuses it across repeated preparations", async () => {
    // Given
    await using f = await fixture();
    const twoServices = appPlan(f.root, servicePlan("web", inline()), servicePlan("cli", inline()));
    // When
    const first = await f.prepare(twoServices);
    const second = await f.prepare(twoServices);
    // Then
    expect(f.copy(first, "cli")).not.toBe(f.copy(first, "web"));
    expect(f.copy(second, "web")).toBe(f.copy(first, "web"));
    expect(f.copy(second, "cli")).toBe(f.copy(first, "cli"));
    expect((await readdir(dirname(f.copy(first, "web")))).filter((name) => !name.startsWith("."))).toEqual([
      expect.stringMatching(/^[0-9a-f]{32}-444$/u),
    ]);
  });

  test("republishes a copy whose bytes were changed after publication", async () => {
    // Given
    await using f = await fixture();
    const source = f.copy(await f.prepare(f.plan()));
    await chmod(source, 0o644);
    await writeFile(source, "memory_limit = -1\n");
    await chmod(source, 0o444);
    // When
    const prepared = await f.prepare(f.plan());
    // Then
    expect(f.copy(prepared)).toBe(source);
    expect(await Bun.file(source).text()).toBe(CONTENT);
  });

  test("republishes a copy whose mode was changed after publication", async () => {
    // Given
    await using f = await fixture();
    const source = f.copy(await f.prepare(f.plan()));
    await chmod(source, 0o666);
    // When
    await f.prepare(f.plan());
    // Then
    expect((await stat(source)).mode & 0o7777).toBe(0o444);
  });

  test("keeps the create fingerprint a pure function of target, mode, and content", async () => {
    // Given
    await using f = await fixture();
    const logical = f.fingerprint(f.plan());
    // When
    const prepared = await f.prepare(f.plan());
    const { plan: elsewhere } = await Effect.runPromise(
      preparePrivateFileMounts(f.plan(), ctx, join(f.root, "other-data")),
    );
    // Then
    expect(f.fingerprint(prepared)).toBe(logical);
    expect(f.fingerprint(elsewhere)).toBe(logical);
    expect(f.fingerprint(f.plan(inline("memory_limit = 2G\n")))).not.toBe(logical);
    expect(f.fingerprint(f.plan(inline(CONTENT, 0o440)))).not.toBe(logical);
    expect(f.fingerprint(f.plan({ ...inline(), origin: "authored" }))).toBe(logical);
  });

  test("recreates the container when the inline content changes", async () => {
    // Given
    await using f = await fixture();
    const before = await f.prepare(f.plan());
    const inspected = {
      bindSources: { [TARGET]: f.copy(before) },
      labels: Result.getOrThrow(commonContainerLabels(before, f.service(before))),
    };
    // When
    const unchanged = await f.prepare(f.plan());
    const changed = await f.prepare(f.plan(inline("memory_limit = 2G\n")));
    // Then
    expect(Result.getOrThrow(bringUpRecreateReasons(unchanged, f.service(unchanged), inspected))).toEqual([]);
    expect(
      Result.getOrThrow(
        bringUpRecreateReasons(unchanged, f.service(unchanged), {
          ...inspected,
          bindSources: { [TARGET]: join(f.data, "file-mode-mounts", "legacy-copy", "legacy-copy") },
        }),
      ),
    ).toEqual([]);
    expect(Result.getOrThrow(bringUpRecreateReasons(changed, f.service(changed), inspected))).toEqual([
      "config",
    ]);
  });

  test("fails with a start error that names the target and never the content", async () => {
    // Given
    await using f = await fixture();
    await writeFile(f.data, "not a directory");
    // When
    const result = await Effect.runPromise(
      preparePrivateFileMounts(f.plan(inline("password = hunter2\n")), ctx, f.data).pipe(Effect.result),
    );
    // Then
    if (Result.isSuccess(result)) throw new Error("preparation must fail");
    expect(result.failure).toBeInstanceOf(ServiceStartError);
    expect(result.failure).toMatchObject({ operation: "bringUp.mounts", service: "web" });
    expect(result.failure.message).toContain(TARGET);
    expect(JSON.stringify(result.failure)).not.toContain("hunter2");
    expect(result.failure.message).not.toContain("hunter2");
  });
});
