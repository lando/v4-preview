import { describe, expect, test } from "bun:test";
import { chmod, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ServiceStartError } from "@lando/sdk/errors";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  type InlineMountPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { DateTime, Effect, Result } from "effect";
import { containerMountIntent } from "../src/container-mounts.ts";
import { createConfigFingerprint } from "../src/create-fingerprint.ts";
import { commonContainerLabels, containerHostConfigFragment } from "../src/plan.ts";
import { bringUpRecreateReasons } from "../src/podman/bring-up-recreate.ts";
import { renderCompose } from "../src/podman/compose.ts";
import { preparePrivateFileMounts } from "../src/private-file-mounts.ts";

const ctx = { providerId: "podman", remediation: "Retry.", env: {} };
const TARGET = PortablePath.make("/usr/local/etc/php/conf.d/zzz-landofile.ini");
const CONTENT = "memory_limit = 1G\n";

const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-12-07T00:00:00Z"),
  source: "inline-test",
  runtime: 4 as const,
};

const inline = (content = CONTENT, mode = 0o444): InlineMountPlan => ({
  type: "inline",
  target: TARGET,
  content,
  mode,
  readOnly: true,
  origin: "service",
});

const servicePlan = (name: string, mount: InlineMountPlan): ServicePlan => ({
  name: ServiceName.make(name),
  type: "php",
  provider: ProviderId.make("podman"),
  artifact: { kind: "ref", ref: "php:8.3-fpm" },
  environment: {},
  mounts: [mount],
  endpoints: [],
  hostAliases: [],
  routes: [],
  dependsOn: [],
  extensions: {},
  metadata,
});

const appPlan = (root: string, ...services: ReadonlyArray<ServicePlan>): AppPlan => ({
  valueModel: 1,
  id: AppId.make("inline"),
  name: "inline",
  slug: "inline",
  root: AbsolutePath.make(root),
  provider: ProviderId.make("podman"),
  services: Object.fromEntries(services.map((service) => [service.name, service])),
  routes: [],
  stores: [],
  fileSync: [],
  extensions: {},
  metadata,
});

const fixture = async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-inline-mount-"));
  const data = join(root, "data");
  const plan = (mount = inline()) => appPlan(root, servicePlan("web", mount));
  const prepare = (input: AppPlan) => Effect.runPromise(preparePrivateFileMounts(input, ctx, data));
  const service = (prepared: AppPlan, name = "web"): ServicePlan => {
    const value = prepared.services[ServiceName.make(name)];
    if (value === undefined) throw new TypeError(`Missing fixture service ${name}`);
    return value;
  };
  const copy = (prepared: AppPlan, name = "web"): string => {
    const mount = containerMountIntent(prepared, service(prepared, name)).mounts.find(
      (entry) => entry.Target === TARGET,
    );
    if (mount === undefined) throw new TypeError("Missing rendered inline mount");
    return mount.Source;
  };
  const fingerprint = (input: AppPlan) => createConfigFingerprint(input, service(input), {});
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
    expect(source.startsWith(join(f.data, "file-mode-mounts"))).toBe(true);
    expect(await Bun.file(source).text()).toBe(CONTENT);
    expect((await stat(source)).mode & 0o7777).toBe(0o440);
  });

  test("renders a strict read-only bind in the create request", async () => {
    // Given
    await using f = await fixture();
    const prepared = await f.prepare(f.plan());
    // When
    const host = containerHostConfigFragment(prepared, f.service(prepared));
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

  test("renders a strict read-only bind in Compose output without the content", async () => {
    // Given
    await using f = await fixture();
    const prepared = await f.prepare(f.plan());
    // When
    const compose = renderCompose(prepared, ctx);
    // Then
    expect(compose).toContain(
      [
        '      - type: "bind"',
        `        source: "${f.copy(prepared)}"`,
        `        target: "${TARGET}"`,
        "        read_only: true",
        "        bind:",
        "          create_host_path: false",
      ].join("\n"),
    );
    expect(compose).not.toContain("memory_limit");
  });

  test("refuses to render an inline mount before provider preparation", async () => {
    // Given
    await using f = await fixture();
    const plan = f.plan();
    // When / Then
    expect(() => containerHostConfigFragment(plan, f.service(plan))).toThrow(
      "Inline mounts require provider preparation",
    );
    expect(() => renderCompose(plan, ctx)).toThrow("Inline mounts require provider preparation");
  });

  test("reuses one copy for identical content and mode across services and preparations", async () => {
    // Given
    await using f = await fixture();
    const twoServices = appPlan(f.root, servicePlan("web", inline()), servicePlan("cli", inline()));
    // When
    const first = await f.prepare(twoServices);
    const second = await f.prepare(twoServices);
    // Then
    expect(f.copy(first, "cli")).toBe(f.copy(first, "web"));
    expect(f.copy(second, "web")).toBe(f.copy(first, "web"));
    expect((await readdir(join(f.data, "file-mode-mounts"))).filter((name) => !name.startsWith("."))).toEqual(
      [expect.stringMatching(/^[0-9a-f]{64}-444$/u)],
    );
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
    const elsewhere = await Effect.runPromise(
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
      labels: commonContainerLabels(before, f.service(before)),
    };
    // When
    const unchanged = await f.prepare(f.plan());
    const changed = await f.prepare(f.plan(inline("memory_limit = 2G\n")));
    // Then
    expect(bringUpRecreateReasons(unchanged, f.service(unchanged), inspected)).toEqual([]);
    expect(bringUpRecreateReasons(changed, f.service(changed), inspected)).toEqual(["config"]);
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
