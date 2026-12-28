import { describe, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { CREATE_CONFIG_LABEL } from "@lando/container-runtime/create-fingerprint";
import { commonContainerLabels } from "@lando/container-runtime/plan";
import { type CertificatePair, certificateIsCurrent } from "@lando/sdk/certificates";
import { FailureRoleAnnotation } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { CaError, EventError } from "@lando/sdk/errors";
import { type AppPlan, CertificateName, ServiceName } from "@lando/sdk/schema";
import { EventService, PathsService } from "@lando/sdk/services";
import { TEST_CERTIFICATES } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Cause, Context, Effect, Exit, Fiber, Result } from "effect";

import { retireAppRecords } from "../../src/lifecycle/app-records.ts";
import { routeOwnerFromPlan } from "../../src/lifecycle/route-owner.ts";
import {
  localCaCertificatePath,
  serviceCertificatePaths,
  serviceCertificatesOwnerDir,
} from "../../src/lifecycle/service-certificate-paths.ts";
import {
  prepareServiceCertificates,
  stampPreparedCertificates,
} from "../../src/lifecycle/service-certificates.ts";
import {
  LOCAL_CA_CONTAINER_PATH,
  LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH,
  withLocalCaTrust,
} from "../../src/planner/local-ca-trust.ts";
import { layer as eventLayer } from "../../src/services/event-service.ts";
import { makeTestStateStore } from "../../src/testing/state-store.ts";
import { ownerOnlyFileAccess } from "../private-file-access.ts";
import {
  DAY_MS,
  SERVICE_NAMES,
  basePlan,
  leafBind,
  type makeHarness,
  planWithCertificate,
  service,
  withHarness,
} from "./service-certificates-support.ts";

const fingerprint = (plan: AppPlan, name = "web") => {
  const target = plan.services[ServiceName.make(name)];
  if (target === undefined) throw new Error(`missing service ${name}`);
  return Result.getOrThrow(commonContainerLabels(plan, target))[CREATE_CONFIG_LABEL];
};

test("certificate cleanup surfaces failure to publish its removal warning as a cleanup defect", async () => {
  await withHarness(async ({ certsDir, paths }) => {
    await mkdir(dirname(certsDir), { recursive: true });
    await writeFile(certsDir, "");
    const dir = serviceCertificatesOwnerDir(certsDir, "owner");
    const publicationFailure = new EventError({
      event: "message.warn",
      message: "Warning subscriber failed.",
      remediation: "Repair the subscriber.",
    });

    const exit = await Effect.runPromiseExit(
      retireAppRecords("owner", { kind: "app", roots: [] }).pipe(
        Effect.provideService(PrivateFileAccessService, ownerOnlyFileAccess),
        Effect.updateService(EventService, (events) => ({
          ...events,
          publish: (event) =>
            event._tag === "message.warn" &&
            event.code === "LANDO_APP_RECORD_NOT_REMOVED" &&
            typeof event.context === "object" &&
            event.context !== null &&
            "path" in event.context &&
            event.context.path === dir
              ? Effect.fail(publicationFailure)
              : events.publish(event),
        })),
        Effect.provide(eventLayer),
        Effect.provideService(PathsService, paths),
        Effect.provide(makeTestStateStore().layer),
      ),
    );

    if (Exit.isSuccess(exit)) throw new TypeError("Expected warning publication to fail certificate cleanup");
    expect(
      exit.cause.reasons.filter(Cause.isDieReason).map((reason) => ({
        defect: reason.defect,
        role: Context.getOrUndefined(Cause.reasonAnnotations(reason), FailureRoleAnnotation),
      })),
    ).toEqual([{ defect: publicationFailure, role: "cleanup" }]);
  });
});

const sourceIdentities = (plan: AppPlan, name: string) =>
  (plan.services[ServiceName.make(name)]?.mounts ?? []).map((mount) =>
    mount.type === "bind" ? mount.sourceIdentity : undefined,
  );

const caFailure = <A>(exit: Exit.Exit<A, CaError>): CaError => {
  if (Exit.isSuccess(exit)) throw new Error("expected certificate preparation to fail");
  const error = exit.cause.reasons.find((reason) => reason._tag === "Fail")?.error;
  if (!(error instanceof CaError)) throw new Error("expected a CaError");
  return error;
};

const readPair = async (leaf: { readonly certPath: string; readonly keyPath: string }) => ({
  certificate: await readFile(leaf.certPath, "utf8"),
  privateKey: await readFile(leaf.keyPath, "utf8"),
});

/** Content plus the identity of the file at each path, so any rewrite shows up. */
const fileState = async (leaf: { readonly certPath: string; readonly keyPath: string }) =>
  Promise.all(
    [leaf.certPath, leaf.keyPath].map(async (path) => {
      const info = await stat(path);
      return { content: await readFile(path, "utf8"), ino: info.ino, mtimeMs: info.mtimeMs };
    }),
  );

test("first issuance publishes the pair with owner-only key and stamps both binds", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // When
    const prepared = await harness.prepare(plan);
    // Then
    expect(await readPair(leaf)).toEqual(TEST_CERTIFICATES.service);
    expect((await stat(leaf.keyPath)).mode & 0o777).toBe(0o600);
    expect((await stat(leaf.certPath)).mode & 0o777).toBe(0o644);
    expect((await stat(dirname(leaf.certPath))).mode & 0o777).toBe(0o700);
    const identity = sha256Hex(TEST_CERTIFICATES.service.certificate);
    expect(sourceIdentities(prepared, "web")).toEqual([identity, identity]);
    expect(sourceIdentities(prepared, "custom")).toEqual([undefined]);
    expect(harness.issued).toEqual([{ cn: "web.app.internal", sans: SERVICE_NAMES }]);
  });
});

test("a current pair is reused without issuing or writing, and keeps the create fingerprint", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // Given: one preparation already applied
    const first = await harness.prepare(plan);
    const before = await fileState(leaf);
    // When: the next apply prepares the same plan, even with a different pair on offer
    harness.authority.issue = TEST_CERTIFICATES.serviceRenewed;
    const second = await harness.prepare(plan);
    // Then: no issuance, no write, and the provider sees an identical create configuration
    expect(harness.counts().issues).toBe(1);
    expect(await fileState(leaf)).toEqual(before);
    expect(fingerprint(second)).toBe(fingerprint(first));
    expect(fingerprint(first)).not.toBe(fingerprint(plan));
  });
});

test("a projection matches the next apply, and issues and writes nothing", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    const missing = await harness.project(plan);
    expect(missing.due).toEqual(["web"]);
    expect(harness.counts().issues).toBe(0);
    await expect(stat(harness.certsDir)).rejects.toMatchObject({ code: "ENOENT" });

    const applied = await harness.prepare(plan);
    expect(fingerprint(missing.plan)).not.toBe(fingerprint(applied));
    const files = await fileState(leaf);
    const current = await harness.project(plan);
    expect(current.due).toEqual([]);
    expect(fingerprint(current.plan)).toBe(fingerprint(applied));
    expect(harness.counts().issues).toBe(1);
    expect(await fileState(leaf)).toEqual(files);
  });
});

test("a certificate that also names something no longer requested is reused", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // Given: the published pair carries one more name than the plan requests
    await mkdir(dirname(leaf.certPath), { recursive: true });
    await writeFile(leaf.certPath, TEST_CERTIFICATES.serviceExtraName.certificate);
    await writeFile(leaf.keyPath, TEST_CERTIFICATES.serviceExtraName.privateKey);
    // When
    const prepared = await harness.prepare(plan);
    // Then
    expect(harness.counts().issues).toBe(0);
    expect(sourceIdentities(prepared, "web")[0]).toBe(
      sha256Hex(TEST_CERTIFICATES.serviceExtraName.certificate),
    );
  });
});

describe("reissues and recreates when the published pair is not current", () => {
  const cases: ReadonlyArray<{
    readonly name: string;
    readonly change: (input: {
      readonly harness: Awaited<ReturnType<typeof makeHarness>>;
      readonly leaf: { readonly certPath: string; readonly keyPath: string };
    }) => Promise<{ readonly sans?: ReadonlyArray<string> } | undefined>;
    readonly renewed: CertificatePair;
  }> = [
    {
      name: "a requested name is not covered",
      change: async () => ({ sans: [...SERVICE_NAMES, "web.app.lndo.site"] }),
      renewed: TEST_CERTIFICATES.serviceExtraName,
    },
    {
      name: "the authority's root changed",
      change: async ({ harness }) => {
        harness.authority.root = TEST_CERTIFICATES.rootB;
        return undefined;
      },
      renewed: TEST_CERTIFICATES.serviceFromRootB,
    },
    {
      name: "the key on disk does not match the certificate",
      change: async ({ leaf }) => {
        await writeFile(leaf.keyPath, TEST_CERTIFICATES.serviceRenewed.privateKey);
        return undefined;
      },
      renewed: TEST_CERTIFICATES.serviceRenewed,
    },
    {
      name: "the certificate is missing",
      change: async ({ leaf }) => {
        await rm(leaf.certPath);
        return undefined;
      },
      renewed: TEST_CERTIFICATES.serviceRenewed,
    },
    {
      name: "the key is missing",
      change: async ({ leaf }) => {
        await rm(leaf.keyPath);
        return undefined;
      },
      renewed: TEST_CERTIFICATES.serviceRenewed,
    },
  ];

  test.each(cases)("$name", async ({ change, renewed }) => {
    await withHarness(async (harness) => {
      const { plan, leaf } = planWithCertificate(harness.certsDir);
      const first = await harness.prepare(plan);
      // Given
      const changed = await change({ harness, leaf });
      harness.authority.issue = renewed;
      const next = changed?.sans === undefined ? plan : planWithCertificate(harness.certsDir, changed).plan;
      // When
      const prepared = await harness.prepare(next);
      // Then: the authority issued once more, the new pair is published, and the service is recreated
      expect(harness.counts().issues).toBe(2);
      expect(await readPair(leaf)).toEqual(renewed);
      expect(sourceIdentities(prepared, "web")[0]).toBe(sha256Hex(renewed.certificate));
      expect(fingerprint(prepared)).not.toBe(fingerprint(first));
    });
  });
});

test("renews 30 days before expiry and not earlier", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // Given: a published one-year leaf
    harness.authority.issue = TEST_CERTIFICATES.serviceOneYear;
    await harness.prepare(plan);
    harness.authority.issue = TEST_CERTIFICATES.service;
    // When: the clock reaches one millisecond before the 30-day margin
    harness.clock.now = TEST_CERTIFICATES.oneYearValidTo - 30 * DAY_MS - 1;
    await harness.prepare(plan);
    // Then: still reused
    expect(harness.counts().issues).toBe(1);
    // When: the clock enters the margin
    harness.clock.now = TEST_CERTIFICATES.oneYearValidTo - 30 * DAY_MS;
    await harness.prepare(plan);
    // Then: renewed
    expect(harness.counts().issues).toBe(2);
    expect(await readPair(leaf)).toEqual(TEST_CERTIFICATES.service);
  });
});

describe("refuses material the authority issued that is not current for the request", () => {
  test.each([
    {
      name: "it does not cover the requested names",
      authority: { issue: TEST_CERTIFICATES.contract },
    },
    {
      name: "a root other than the one it reports signed it",
      authority: { issue: TEST_CERTIFICATES.serviceFromRootB },
    },
    {
      name: "the root it reports for the issuance did not sign it",
      authority: { issue: TEST_CERTIFICATES.service, issuedRoot: TEST_CERTIFICATES.rootB },
    },
  ])("$name", async ({ authority }) => {
    await withHarness(async (harness) => {
      const { plan, leaf } = planWithCertificate(harness.certsDir);
      // Given: a published pair whose key was replaced, so the next apply must issue
      await harness.prepare(plan);
      await writeFile(leaf.keyPath, TEST_CERTIFICATES.serviceRenewed.privateKey);
      const before = await fileState(leaf);
      Object.assign(harness.authority, authority);
      // When
      const error = caFailure(await harness.prepareExit(plan));
      // Then: nothing is published
      expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
      expect(error.remediation).toContain("lando setup");
      expect(await fileState(leaf)).toEqual(before);
    });
  });
});

test.each(["root", "issueCert"] as const)(
  "a failing %s maps to CaError with the authority's remediation",
  async (operation) => {
    await withHarness(async (harness) => {
      const { plan, leaf } = planWithCertificate(harness.certsDir);
      const cause = new CaError({
        message: "mkcert v1.4.4 is not installed at /bin/mkcert.",
        caId: "fake",
        remediation: "Run `lando setup` to download mkcert and install the local CA.",
      });
      if (operation === "root") harness.authority.rootFailure = cause;
      else harness.authority.issueFailure = cause;
      const error = caFailure(await harness.prepareExit(plan));
      expect(error).toMatchObject({ _tag: "CaError", caId: "fake", remediation: cause.remediation });
      expect(error.cause).toBe(cause);
      expect(harness.counts().issues).toBe(operation === "root" ? 0 : 1);
      await expect(stat(leaf.certPath)).rejects.toMatchObject({ code: "ENOENT" });
    });
  },
);

test("reads the root once per call for every service", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    const web = plan.services[ServiceName.make("web")];
    if (web?.certs === undefined) throw new Error("missing web service");
    const api = serviceCertificatePaths(harness.certsDir, routeOwnerFromPlan(plan).ownerKey, "api");
    const twoServices = basePlan([
      web,
      {
        ...service("api"),
        certs: web.certs,
        mounts: [leafBind(api.certPath, "/etc/api.crt"), leafBind(api.keyPath, "/etc/api.key")],
      },
    ]);
    await harness.prepare(twoServices);
    expect(harness.counts()).toEqual({ resolves: 1, rootReads: 1, issues: 2 });
  });
});

test("gives services whose former stems collided distinct leaves and reuses both (#3075)", async () => {
  await withHarness(async (harness) => {
    // Given: two names whose 48-character readable prefix and 12-hex digest were identical
    const first = `${"a".repeat(48)}.7pcc8`;
    const second = `${"a".repeat(48)}.agu5u`;
    const owner = routeOwnerFromPlan(basePlan([])).ownerKey;
    const firstLeaf = serviceCertificatePaths(harness.certsDir, owner, first);
    const secondLeaf = serviceCertificatePaths(harness.certsDir, owner, second);
    expect(firstLeaf.certPath).not.toBe(secondLeaf.certPath);
    expect(firstLeaf.keyPath).not.toBe(secondLeaf.keyPath);
    const firstCerts = {
      cn: CertificateName.make("web.app.internal"),
      sans: [CertificateName.make("web"), CertificateName.make("web.app.internal")],
      caId: "fake",
    };
    const secondCerts = {
      cn: CertificateName.make("localhost"),
      sans: [CertificateName.make("localhost"), CertificateName.make("127.0.0.1")],
      caId: "fake",
    };
    const plan = basePlan([
      {
        ...service(first),
        certs: firstCerts,
        mounts: [
          leafBind(firstLeaf.certPath, "/etc/lando/certs/leaf/first.crt"),
          leafBind(firstLeaf.keyPath, "/etc/lando/certs/leaf/first.key"),
        ],
      },
      {
        ...service(second),
        certs: secondCerts,
        mounts: [
          leafBind(secondLeaf.certPath, "/etc/lando/certs/leaf/second.crt"),
          leafBind(secondLeaf.keyPath, "/etc/lando/certs/leaf/second.key"),
        ],
      },
    ]);
    // When: the plan is prepared for the first time
    const prepared = await harness.prepare(plan);
    // Then: both leaves are issued and each covers its own service identities
    expect(harness.counts().issues).toBe(2);
    expect(harness.issued).toEqual([
      { cn: firstCerts.cn, sans: firstCerts.sans },
      { cn: secondCerts.cn, sans: secondCerts.sans },
    ]);
    const firstPair = await readPair(firstLeaf);
    const secondPair = await readPair(secondLeaf);
    for (const [pair, certs] of [
      [firstPair, firstCerts],
      [secondPair, secondCerts],
    ] as const) {
      expect(
        certificateIsCurrent(pair.certificate, {
          names: [certs.cn, ...certs.sans],
          now: harness.clock.now,
          root: TEST_CERTIFICATES.rootA,
          renewalMarginMs: 30 * DAY_MS,
        }),
      ).toBe(true);
    }
    const identity = sha256Hex(TEST_CERTIFICATES.service.certificate);
    expect(sourceIdentities(prepared, first)).toEqual([identity, identity]);
    expect(sourceIdentities(prepared, second)).toEqual([identity, identity]);
    // When: the same plan is prepared again
    const repeated = await harness.prepare(plan);
    // Then: neither leaf is reissued and both bind identities stay the same
    expect(harness.counts().issues).toBe(2);
    expect(await readPair(firstLeaf)).toEqual(firstPair);
    expect(await readPair(secondLeaf)).toEqual(secondPair);
    expect(sourceIdentities(repeated, first)).toEqual(sourceIdentities(prepared, first));
    expect(sourceIdentities(repeated, second)).toEqual(sourceIdentities(prepared, second));
  });
});

test("services without a generated certificate never resolve the certificate authority", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    const custom = plan.services[ServiceName.make("custom")];
    if (custom === undefined) throw new Error("missing custom service");
    const withoutGenerated = basePlan([custom, service("plain")]);
    const prepared = await harness.prepare(withoutGenerated);
    expect(prepared).toEqual(withoutGenerated);
    expect(harness.counts()).toEqual({ resolves: 0, rootReads: 0, issues: 0 });
  });
});

test("rejects a plan whose certificate authority is not the active one", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir, { caId: "mkcert" });
    const error = caFailure(await harness.prepareExit(plan));
    expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
    expect(harness.counts()).toEqual({ resolves: 1, rootReads: 0, issues: 0 });
  });
});

test("fails without a certificate authority resolver", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    const exit = await Effect.runPromiseExit(
      prepareServiceCertificates(plan).pipe(Effect.provideService(PathsService, harness.paths)),
    );
    expect(caFailure(exit)).toMatchObject({
      _tag: "CaError",
      cause: { _tag: "CaError", caId: "unresolved" },
    });
    await expect(stat(leaf.certPath)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("reports a filesystem remediation when the owned paths cannot be written", async () => {
  await withHarness(async (harness) => {
    const { plan } = planWithCertificate(harness.certsDir);
    // Given: the certs directory is a regular file, so no owner directory can be created below it
    await mkdir(join(harness.certsDir, ".."), { recursive: true });
    await writeFile(harness.certsDir, "not a directory\n");
    const error = caFailure(await harness.prepareExit(plan));
    expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
    expect(error.remediation).toContain("is writable by the current user");
  });
});

test("a certificate write that fails after the key was replaced leaves a pair the next apply repairs", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // Given: a published pair, and a renewal during which the certificate path stops being replaceable
    await harness.prepare(plan);
    harness.authority.root = TEST_CERTIFICATES.rootB;
    harness.authority.issue = TEST_CERTIFICATES.serviceFromRootB;
    const obstruct = PrivateFileAccessService.of({
      enforce: async () => {
        await rm(leaf.certPath);
        await mkdir(join(leaf.certPath, "obstruction"), { recursive: true });
      },
      verify: async () => {},
    });
    // When
    const error = caFailure(
      await Effect.runPromiseExit(
        harness.run(plan).pipe(Effect.provideService(PrivateFileAccessService, obstruct)),
      ),
    );
    // Then: the new key is in place and the certificate is not
    expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
    expect(await readFile(leaf.keyPath, "utf8")).toBe(TEST_CERTIFICATES.serviceFromRootB.privateKey);
    // Given: the old certificate back beside the new key, a mixed pair
    await rm(leaf.certPath, { recursive: true });
    await writeFile(leaf.certPath, TEST_CERTIFICATES.service.certificate);
    // When: the next apply runs
    await harness.prepare(plan);
    // Then: the mixed pair is replaced by a whole one
    expect(harness.counts().issues).toBe(3);
    expect(await readPair(leaf)).toEqual(TEST_CERTIFICATES.serviceFromRootB);
  });
});

test("rejects a plan whose certificate binds do not match this runtime's certificate directory", async () => {
  await withHarness(async (harness) => {
    // Given: a plan recorded against another data root's certificate directory
    const { plan } = planWithCertificate(join(harness.root, "other-data", "certs"));
    // When
    const error = caFailure(await harness.prepareExit(plan));
    // Then: it fails before resolving the authority or writing any material
    expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
    expect(error.remediation).toContain("Re-run the command");
    expect(harness.counts()).toEqual({ resolves: 0, rootReads: 0, issues: 0 });
    await expect(stat(harness.certsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("refuses a plan in which two services would share a leaf certificate path", async () => {
  await withHarness(async (harness) => {
    // Given: two service entries that resolve to the same planned leaf paths
    const { plan } = planWithCertificate(harness.certsDir);
    const web = plan.services[ServiceName.make("web")];
    if (web === undefined) throw new Error("missing web service");
    const duplicated: AppPlan = {
      ...plan,
      services: {
        [ServiceName.make("first")]: web,
        [ServiceName.make("second")]: web,
      },
    };
    // When
    const error = caFailure(await harness.prepareExit(duplicated));
    // Then: it fails before resolving the authority or writing any material
    expect(error).toMatchObject({ _tag: "CaError", caId: "fake" });
    expect(error.message).toContain("share the certificate file");
    expect(error.remediation).toContain("Rename");
    expect(harness.counts()).toEqual({ resolves: 0, rootReads: 0, issues: 0 });
    await expect(stat(harness.certsDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});

test("service names that differ only by case get distinct leaf files, and a name always gets the same files", () => {
  const lower = serviceCertificatePaths("/certs", "owner", "web");
  const upper = serviceCertificatePaths("/certs", "owner", "WEB");
  // Case-insensitive host filesystems (Windows, macOS) compare names after folding case.
  expect(upper.certPath.toLowerCase()).not.toBe(lower.certPath.toLowerCase());
  expect(upper.keyPath.toLowerCase()).not.toBe(lower.keyPath.toLowerCase());
  expect(serviceCertificatePaths("/certs", "owner", "web")).toEqual(lower);
  expect(serviceCertificatePaths("/certs", "owner", "WEB")).toEqual(upper);
});

test.each(["aux", "con", "nul", "com1"])("service %s does not get a Windows reserved device name", (name) => {
  const { certPath, keyPath } = serviceCertificatePaths("/certs", "owner", name);
  for (const path of [certPath, keyPath]) {
    const stem = basename(path).split(".")[0];
    expect(stem).not.toMatch(/^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i);
  }
});

test("names outside the safe character set stay bounded plain files inside the owner directory", () => {
  const ownerDir = serviceCertificatesOwnerDir("/certs", "owner");
  for (const name of [
    "../escape",
    "a/b\\c",
    "..",
    'we b:*?<>|"',
    "caf\u00e9.d\u00e9j\u00e0",
    "x".repeat(300),
  ]) {
    const { certPath, keyPath } = serviceCertificatePaths("/certs", "owner", name);
    for (const path of [certPath, keyPath]) {
      expect(dirname(path)).toBe(ownerDir);
      expect(basename(path)).toMatch(/^[a-z0-9_-]{1,65}\.(crt|key)$/);
    }
  }
});

test("an apply interrupted while the pair is being published still publishes the whole pair", async () => {
  await withHarness(async (harness) => {
    const { plan, leaf } = planWithCertificate(harness.certsDir);
    // Given: a published pair, and an authority whose root rotated, so the next apply renews
    await harness.prepare(plan);
    harness.authority.root = TEST_CERTIFICATES.rootB;
    harness.authority.issue = TEST_CERTIFICATES.serviceFromRootB;
    // The private-file check runs on the new key's temp file, so the interrupt lands mid-publication.
    const keyWriting = Promise.withResolvers<void>();
    const releaseKey = Promise.withResolvers<void>();
    const privateFiles = PrivateFileAccessService.of({
      enforce: async () => {
        keyWriting.resolve();
        await releaseKey.promise;
      },
      verify: async () => {},
    });
    const fiber = Effect.runFork(
      harness.run(plan).pipe(Effect.provideService(PrivateFileAccessService, privateFiles)),
    );
    // When: the apply is interrupted while the new key is being written
    await keyWriting.promise;
    const interrupted = Effect.runPromise(Fiber.interrupt(fiber));
    releaseKey.resolve();
    await interrupted;
    // Then: the interrupt waited for publication, so the renewed key and certificate are both in place
    expect(await readPair(leaf)).toEqual(TEST_CERTIFICATES.serviceFromRootB);
  });
});

describe("the local root copy the app's services trust", () => {
  const trusting = (certsDir: string, plan: AppPlan, owner = routeOwnerFromPlan(plan).ownerKey) =>
    basePlan(
      Object.values(plan.services).map((entry) =>
        withLocalCaTrust(entry, localCaCertificatePath(certsDir, owner), "lando"),
      ),
    );
  const localCaIdentities = (plan: AppPlan) =>
    Object.values(plan.services).map((entry) =>
      entry.mounts.flatMap((mount) =>
        mount.type === "bind" && mount.target === LOCAL_CA_CONTAINER_PATH ? [mount.sourceIdentity] : [],
      ),
    );

  test("is written once from the root and stamped on every service, without a generated leaf", async () => {
    await withHarness(async (harness) => {
      const plan = trusting(harness.certsDir, basePlan([service("web"), service("db")]));
      const path = localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(plan).ownerKey);
      // When
      const prepared = await harness.prepare(plan);
      // Then
      expect(await readFile(path, "utf8")).toBe(TEST_CERTIFICATES.rootA);
      expect((await stat(path)).mode & 0o777).toBe(0o644);
      const identity = sha256Hex(TEST_CERTIFICATES.rootA);
      expect(localCaIdentities(prepared)).toEqual([[identity], [identity]]);
      expect(harness.counts()).toEqual({ resolves: 1, rootReads: 1, issues: 0 });
    });
  });

  test("shares the one root reading with generated leaves", async () => {
    await withHarness(async (harness) => {
      const { plan } = planWithCertificate(harness.certsDir);
      await harness.prepare(trusting(harness.certsDir, plan));
      expect(harness.counts()).toEqual({ resolves: 1, rootReads: 1, issues: 1 });
    });
  });

  test("keeps the create fingerprint while the root is unchanged and changes it when the root changes", async () => {
    await withHarness(async (harness) => {
      const plan = trusting(harness.certsDir, basePlan([service("web")]));
      const path = localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(plan).ownerKey);
      const first = await harness.prepare(plan);
      const before = await stat(path);
      // When: the same root again
      const second = await harness.prepare(plan);
      // Then: no rewrite and an identical create configuration
      expect((await stat(path)).ino).toBe(before.ino);
      expect(fingerprint(second)).toBe(fingerprint(first));
      // When: the authority's root changes
      harness.authority.root = TEST_CERTIFICATES.rootB;
      const third = await harness.prepare(plan);
      // Then: the copy follows it and the service is recreated
      expect(await readFile(path, "utf8")).toBe(TEST_CERTIFICATES.rootB);
      expect(fingerprint(third)).not.toBe(fingerprint(first));
    });
  });

  test("leaves an authored mount at the root's path alone", async () => {
    await withHarness(async (harness) => {
      const authored = basePlan([
        {
          ...service("web"),
          mounts: [
            { ...leafBind("/host/certs-apply/root.pem", LOCAL_CA_CONTAINER_PATH), origin: "authored" },
          ],
        },
      ]);
      expect(await harness.prepare(authored)).toEqual(authored);
      expect(harness.counts()).toEqual({ resolves: 0, rootReads: 0, issues: 0 });
    });
  });

  const noRoot = () =>
    new CaError({
      caId: "fake",
      message: "mkcert v1.4.4 is not installed at /data/bin/mkcert.",
      remediation: "Run `lando setup` to download mkcert and install the local CA.",
    });

  test("without a root, an app that only routes HTTPS starts without local-root trust", async () => {
    await withHarness(async (harness) => {
      // Given a route-only app whose services were planned to trust the root, and no root.
      harness.authority.rootFailure = noRoot();
      const install = { id: "install", phase: "app", command: ["npm", "ci"] };
      const withSteps = (steps: ReadonlyArray<unknown>) => ({
        ...service("web"),
        extensions: { "@lando/core/service-features": { buildSteps: steps } },
      });
      const trustInstall = {
        id: "lando.security:local-ca-trust",
        phase: "app",
        command: ["sh", "-c", "install"],
        advisory: { code: "LANDO_SERVICE_CA_TRUST_NOT_INSTALLED", message: "m", remediation: "r" },
      };
      const plan = trusting(harness.certsDir, basePlan([withSteps([trustInstall, install])]));
      // When
      const prepared = await harness.prepare(plan);
      // Then the applied plan has no root bind, variable, or install step, and nothing is written.
      expect(prepared).toEqual(basePlan([withSteps([install])]));
      const path = localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(plan).ownerKey);
      await expect(stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  test("without a resolvable authority, an app that only routes HTTPS starts without local-root trust", async () => {
    await withHarness(async (harness) => {
      const plan = trusting(harness.certsDir, basePlan([service("web")]));
      const prepared = await Effect.runPromise(
        prepareServiceCertificates(plan).pipe(Effect.provideService(PathsService, harness.paths)),
      );
      expect(prepared.plan).toEqual(basePlan([service("web")]));
      // The proof stamps a plan that still names the trust the same way.
      expect(await Effect.runPromise(stampPreparedCertificates(plan, prepared.certificates))).toEqual(
        prepared.plan,
      );
    });
  });

  test("without a root, a service that needs a generated leaf still fails with the setup remediation", async () => {
    await withHarness(async (harness) => {
      harness.authority.rootFailure = noRoot();
      const { plan } = planWithCertificate(harness.certsDir);
      const error = caFailure(await harness.prepareExit(trusting(harness.certsDir, plan)));
      expect(error).toMatchObject({
        _tag: "CaError",
        remediation: "Run `lando setup` to download mkcert and install the local CA.",
      });
    });
  });

  test("a root that is not a certificate fails instead of withholding trust", async () => {
    await withHarness(async (harness) => {
      harness.authority.root = "-----BEGIN CERTIFICATE-----\nnot base64\n-----END CERTIFICATE-----\n";
      const error = caFailure(
        await harness.prepareExit(trusting(harness.certsDir, basePlan([service("web")]))),
      );
      expect(error.message).toContain("not a PEM certificate");
    });
  });

  test("a readable root whose copy cannot be written fails", async () => {
    await withHarness(async (harness) => {
      const plan = trusting(harness.certsDir, basePlan([service("web")]));
      // A directory where the copy goes makes the write fail on every platform.
      await mkdir(localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(plan).ownerKey), {
        recursive: true,
      });
      expect(caFailure(await harness.prepareExit(plan)).message).toContain("Unable to");
    });
  });

  test("rejects a plan whose root copy is outside this runtime's certificate directory", async () => {
    await withHarness(async (harness) => {
      const plan = trusting(join(harness.root, "other-data", "certs"), basePlan([service("web")]));
      const error = caFailure(await harness.prepareExit(plan));
      expect(error.remediation).toContain("Re-run the command");
      const copy = localCaCertificatePath(harness.certsDir, routeOwnerFromPlan(plan).ownerKey);
      await expect(stat(copy)).rejects.toMatchObject({ code: "ENOENT" });
    });
  });

  test("writes Node's extra CAs from the service's injected CAs and the root before the container starts", async () => {
    await withHarness(async (harness) => {
      // Given a service whose image build installs two CAs and whose Node reads the injected bundle.
      const corporate = TEST_CERTIFICATES.rootB;
      const team = TEST_CERTIFICATES.serviceFromRootB.certificate.trimEnd();
      const files = [
        { path: join(harness.root, "corporate.pem"), pem: corporate },
        { path: join(harness.root, "team.pem"), pem: team },
      ];
      for (const file of files) await writeFile(file.path, file.pem);
      const injecting = {
        ...service("web"),
        environment: { NODE_EXTRA_CA_CERTS: "/etc/lando/certs/ca-bundle.pem" },
        extensions: {
          "@lando/core/service-features": {
            buildSteps: [
              {
                id: "lando.security:trust-store",
                phase: "build",
                command: "install-lando-cas",
                caFiles: files.map(({ path, pem }) => ({
                  path,
                  digest: sha256Hex(pem),
                  archiveName: `lando-${sha256Hex(pem)}.crt`,
                })),
              },
            ],
          },
        },
      };
      const plan = trusting(harness.certsDir, basePlan([injecting]));
      const web = plan.services[ServiceName.make("web")];
      const bundle = web?.mounts.find((mount) => mount.target === LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH);
      if (bundle?.type !== "bind") throw new Error("expected Node's extra-CA bind");
      // When
      const prepared = await harness.prepare(plan);
      // Then Node starts with a file that already holds the injected CAs and the local root.
      expect(web?.environment.NODE_EXTRA_CA_CERTS).toBe(LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH);
      const content = await readFile(bundle.source, "utf8");
      expect(content).toBe(`${TEST_CERTIFICATES.rootA}${corporate}${team}\n`);
      expect(
        prepared.services[ServiceName.make("web")]?.mounts.find(
          (mount) => mount.target === LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH,
        ),
      ).toMatchObject({ sourceIdentity: sha256Hex(content) });
      // When the root changes, the file follows it and the service is recreated.
      harness.authority.root = TEST_CERTIFICATES.rootB;
      const rotated = await harness.prepare(plan);
      expect(await readFile(bundle.source, "utf8")).toBe(`${TEST_CERTIFICATES.rootB}${corporate}${team}\n`);
      expect(fingerprint(rotated)).not.toBe(fingerprint(prepared));
      // When an injected CA changes after planning, apply refuses instead of writing stale trust.
      await writeFile(files[0]?.path ?? "", TEST_CERTIFICATES.rootA);
      expect(caFailure(await harness.prepareExit(plan)).remediation).toContain("Re-run the command");
    });
  });

  test("a proof prepared without the root copy cannot stamp a plan that binds it", async () => {
    await withHarness(async (harness) => {
      const plain = basePlan([service("web")]);
      const { certificates } = await Effect.runPromise(harness.run(plain));
      const exit = await Effect.runPromiseExit(
        stampPreparedCertificates(trusting(harness.certsDir, plain), certificates),
      );
      expect(caFailure(exit).remediation).toContain("Re-run the command");
    });
  });
});
