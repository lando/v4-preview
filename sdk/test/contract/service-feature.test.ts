import { describe, expect, test } from "bun:test";
import { ServiceFeatureError } from "@lando/sdk/errors";
import { PortablePath } from "@lando/sdk/schema";
import {
  ServiceBuildAcquisition,
  ServiceCaFileDescriptor,
  type ServiceFeatureContext,
  type ServiceFeatureDefinition,
} from "@lando/sdk/services";
import { Effect, Schema } from "effect";

describe("ServiceFeature contract surface", () => {
  test("a ServiceFeatureDefinition is satisfiable with intent-only apply", () => {
    const feature: ServiceFeatureDefinition = {
      id: "test.feature",
      priority: 100,
      schema: Schema.Unknown,
      apply: (ctx: ServiceFeatureContext) =>
        Effect.sync(() => {
          ctx.addEnv("LANDO_TEST", "1");
          ctx.addMount({
            type: "bind",
            source: "/host",
            target: PortablePath.make("/app"),
            readOnly: false,
          });
          ctx.addBuildStep({ phase: "build", command: ["echo", "hi"] });
        }),
    };

    expect(feature.id).toBe("test.feature");
    expect(feature.priority).toBe(100);
    expect(typeof feature.apply).toBe("function");
  });

  test("apply may fail with ServiceFeatureError", () => {
    const feature: ServiceFeatureDefinition = {
      id: "test.failing",
      priority: 50,
      apply: () =>
        Effect.fail(
          new ServiceFeatureError({
            message: "nope",
            feature: "test.failing",
            remediation: "Correct the `test.failing` feature configuration in the Landofile, then re-run.",
          }),
        ),
    };
    expect(typeof feature.apply).toBe("function");
  });

  test("the context surface exposes no provider/capability/draft accessor", () => {
    // Compile-time probes: each of these accessors must NOT exist on the
    // published context surface. A regression that adds one breaks typecheck.
    type Ctx = ServiceFeatureContext;
    type HasProviderId = "providerId" extends keyof Ctx ? true : false;
    type HasProvider = "provider" extends keyof Ctx ? true : false;
    type HasCapabilities = "capabilities" extends keyof Ctx ? true : false;
    type HasDraft = "draft" extends keyof Ctx ? true : false;

    const noProviderId: HasProviderId = false;
    const noProvider: HasProvider = false;
    const noCapabilities: HasCapabilities = false;
    const noDraft: HasDraft = false;

    expect(noProviderId).toBe(false);
    expect(noProvider).toBe(false);
    expect(noCapabilities).toBe(false);
    expect(noDraft).toBe(false);
  });

  test("mount intent types omit realization, role, and mountKey decisions", () => {
    // A mount intent must NOT carry planner-only fields; features emit intent only.
    type MountIntent = Parameters<ServiceFeatureContext["addMount"]>[0];
    type HasRealization = "realization" extends keyof MountIntent ? true : false;
    type HasRole = "role" extends keyof MountIntent ? true : false;
    type HasMountKey = "mountKey" extends keyof MountIntent ? true : false;
    const noRealization: HasRealization = false;
    const noRole: HasRole = false;
    const noMountKey: HasMountKey = false;
    expect(noRealization).toBe(false);
    expect(noRole).toBe(false);
    expect(noMountKey).toBe(false);

    type AppMountIntent = Parameters<ServiceFeatureContext["setAppMount"]>[0];
    type AppHasRealization = "realization" extends keyof AppMountIntent ? true : false;
    type AppHasRole = "role" extends keyof AppMountIntent ? true : false;
    type AppHasMountKey = "mountKey" extends keyof AppMountIntent ? true : false;
    const appNoRealization: AppHasRealization = false;
    const appNoRole: AppHasRole = false;
    const appNoMountKey: AppHasMountKey = false;
    expect(appNoRealization).toBe(false);
    expect(appNoRole).toBe(false);
    expect(appNoMountKey).toBe(false);

    // addStorage takes a volume entry without the discriminant; addMount accepts tmpfs.
    type StorageIntent = Parameters<ServiceFeatureContext["addStorage"]>[0];
    type StorageHasType = "type" extends keyof StorageIntent ? true : false;
    const storageNoType: StorageHasType = false;
    expect(storageNoType).toBe(false);
    type TmpfsIntent = Extract<MountIntent, { type: "tmpfs" }>;
    const tmpfsOk: TmpfsIntent = {
      type: "tmpfs",
      target: PortablePath.make("/scratch"),
      readOnly: false,
      options: "size=8m",
    };
    expect(tmpfsOk.type).toBe("tmpfs");
  });

  test("CA file descriptors expose a runtime schema", () => {
    // Given
    const descriptor = {
      path: "/host/corp.pem",
      digest: "a".repeat(64),
      archiveName: "corp.crt",
    };

    // When
    const acceptsDescriptor = Schema.is(ServiceCaFileDescriptor)(descriptor);
    const acceptsUnsafeArchiveName = Schema.is(ServiceCaFileDescriptor)({
      ...descriptor,
      archiveName: "../corp.crt",
    });

    // Then
    expect(acceptsDescriptor).toBe(true);
    expect(acceptsUnsafeArchiveName).toBe(false);
  });

  test("file acquisitions accept only an HTTPS URL, a SHA-256 pin, and an absolute image path", () => {
    // Given
    const acquisition = {
      kind: "file",
      url: "https://example.test/tool.phar",
      sha256: "a".repeat(64),
      contextName: "tool-1.0.0",
      path: "/usr/local/bin/tool",
      executable: true,
    };
    const accepts = Schema.is(ServiceBuildAcquisition);

    // When
    const results = {
      valid: accepts(acquisition),
      plainHttp: accepts({ ...acquisition, url: "http://example.test/tool.phar" }),
      shortDigest: accepts({ ...acquisition, sha256: "a".repeat(63) }),
      relativePath: accepts({ ...acquisition, path: "usr/local/bin/tool" }),
    };

    // Then
    expect(results).toEqual({ valid: true, plainHttp: false, shortDigest: false, relativePath: false });
  });
});
