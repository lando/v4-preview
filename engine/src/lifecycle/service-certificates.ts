/**
 * Apply-time preparation of generated service leaf certificates.
 *
 * Planning only records where a service's leaf pair lives and which authority
 * issues it. Before a plan reaches the provider, this module keeps the pair at
 * those Lando-owned paths current. A pair that covers the requested names, is
 * outside the renewal margin, matches its key, and was signed by the
 * authority's current root is reused without asking the authority; otherwise
 * the authority issues a fresh pair, which is checked and then published. The
 * certificate digest is stamped onto both binds as `sourceIdentity`. The
 * create fingerprint covers that identity, so changed material recreates the
 * service and unchanged material never does.
 *
 * A plan whose services trust the local root binds the owner's copy of it,
 * and a service whose Node reads injected CAs binds a file of the root and
 * those CAs. Preparation reads the root once, rewrites each file when it
 * differs, and stamps the file's digest onto its binds, so a changed root
 * recreates the services and an unchanged one never does.
 *
 * Preparation returns the stamped plan and a proof bound to the owner key, to
 * each service's certificate request and bind sources, and to the root copy.
 * The activation applier takes that proof and stamps the plan it applies, so
 * no apply can carry an identity that was not prepared for it.
 *
 * Publication is atomic per file. An incomplete pair is rejected and repaired
 * before the next Lando apply; a container the runtime starts on its own
 * before then may fail to load its certificate.
 */
import { X509Certificate } from "node:crypto";
import { chmod, mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";

import { currentCertificatePair, prepareCertificatePair } from "@lando/sdk/certificates";
import { causeRemediation, mapFailures } from "@lando/sdk/command-result";
import { sha256Hex } from "@lando/sdk/digest";
import { CaError, isErrnoCode } from "@lando/sdk/errors";
import type { AppPlanBase, ServicePlan } from "@lando/sdk/schema";
import type { CertificateAuthorityShape } from "@lando/sdk/services";
import { writeFileAtomic } from "@lando/state-store/atomic";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Option, Redacted, Result } from "effect";

import {
  type InjectedCaFile,
  LOCAL_CA_CONTAINER_PATH,
  LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH,
  injectedCaFiles,
  withoutLocalCaTrust,
} from "../planner/local-ca-trust.ts";
import {
  CertificateAuthorityResolver,
  type CertificateAuthorityResolverShape,
} from "../plugins/certificate-authority-resolver.ts";
import { routeOwnerFromPlan } from "./route-owner.ts";
import {
  localCaBundlePath,
  localCaCertificatePath,
  resolveCertsDir,
  serviceCertificatePaths,
} from "./service-certificate-paths.ts";

type CertificateAuthorityResolutionError = Effect.Error<CertificateAuthorityResolverShape["resolve"]>;

const readText = (path: string) =>
  Effect.tryPromise(async () => {
    try {
      return await readFile(path, "utf8");
    } catch (cause) {
      // No pair: the write that follows reports a path it cannot create.
      if (isErrnoCode(cause, "ENOENT") || isErrnoCode(cause, "ENOTDIR")) return undefined;
      throw cause;
    }
  });

const hasBindFrom = (service: ServicePlan, source: string): boolean =>
  service.mounts.some((mount) => mount.type === "bind" && mount.source === source);

/** Fail closed before apply if two planned services would write the same leaf file. */
const duplicateLeafPath = (
  generated: ReadonlyArray<{
    readonly name: string;
    readonly certs: { readonly caId: string };
    readonly paths: { readonly certPath: string; readonly keyPath: string };
  }>,
): CaError | undefined => {
  const claimed = new Map<string, string>();
  for (const { name, certs, paths } of generated) {
    for (const path of [paths.certPath, paths.keyPath]) {
      const previous = claimed.get(path);
      if (previous !== undefined) {
        return new CaError({
          message: `Services ${previous} and ${name} were planned to share the certificate file ${path}.`,
          caId: certs.caId,
          remediation: "Rename one of the services and re-run the command so Lando plans the app again.",
        });
      }
      claimed.set(path, name);
    }
  }
  return undefined;
};

/**
 * The planner's binds of files apply writes from the local root: the root alone, or the root and the
 * CAs the service's image build installs. An authored mount at the same target is the author's.
 */
const localRootBinds = (
  service: ServicePlan,
): ReadonlyArray<{ readonly source: string; readonly injected: ReadonlyArray<InjectedCaFile> }> =>
  service.mounts.flatMap((mount) => {
    if (mount.type !== "bind" || mount.origin !== "derived") return [];
    if (mount.target === LOCAL_CA_CONTAINER_PATH) return [{ source: mount.source, injected: [] }];
    if (mount.target === LOCAL_CA_NODE_BUNDLE_CONTAINER_PATH)
      return [{ source: mount.source, injected: injectedCaFiles(service.extensions) }];
    return [];
  });

const localRootFilePath = (localCaPath: string, injected: ReadonlyArray<InjectedCaFile>): string =>
  injected.length === 0
    ? localCaPath
    : localCaBundlePath(
        localCaPath,
        injected.map(({ digest }) => digest),
      );

const isCertificate = (pem: string): boolean => {
  try {
    new X509Certificate(pem);
    return true;
  } catch {
    return false;
  }
};

declare const preparedCertificates: unique symbol;

type PreparedCertificate = {
  readonly certs: NonNullable<ServicePlan["certs"]>;
  readonly certPath: string;
  readonly keyPath: string;
  readonly identity: string;
};

type PreparedLocalCa = {
  readonly caId: string;
  /** Each file written from the root, by host path, with the digest of its content. */
  readonly files: ReadonlyMap<string, string>;
};

export interface PreparedCertificates {
  readonly [preparedCertificates]: true;
  readonly ownerKey: string;
  readonly services: ReadonlyMap<string, PreparedCertificate>;
  /**
   * The files written from the local root, or `withheld` when no service needs a generated leaf
   * and the authority has no root to give: the plan is then applied without local-root trust.
   */
  readonly localCa: PreparedLocalCa | "withheld" | undefined;
}

/** The only constructor of the proof; called once preparation has made every pair and the root copy current. */
const certificateProof = (
  ownerKey: string,
  services: ReadonlyMap<string, PreparedCertificate>,
  localCa: PreparedLocalCa | "withheld" | undefined,
): PreparedCertificates => ({ ownerKey, services, localCa }) as PreparedCertificates;

/** Checks a plan against the proof, then writes the prepared identity onto each certificate bind. */
export const stampPreparedCertificates = Effect.fn("ServiceCertificates.stamp")(function* <
  P extends AppPlanBase,
>(plan: P, certificates: PreparedCertificates): Effect.fn.Return<P, CaError> {
  const sameOwner = routeOwnerFromPlan(plan).ownerKey === certificates.ownerKey;
  const services = { ...plan.services };
  const { localCa } = certificates;
  for (const planned of Object.values(plan.services)) {
    const service = sameOwner && localCa === "withheld" ? withoutLocalCaTrust(planned) : planned;
    const sources = localRootBinds(service).map(({ source }) => source);
    const files = localCa === "withheld" ? undefined : localCa?.files;
    if (sources.length > 0 && (!sameOwner || sources.some((source) => !files?.has(source)))) {
      return yield* Effect.fail(
        new CaError({
          caId: (localCa === "withheld" ? undefined : localCa?.caId) ?? service.certs?.caId ?? "unresolved",
          message: `The prepared local CA copy does not match service ${service.name}.`,
          remediation: "Re-run the command so Lando plans and prepares the app again.",
        }),
      );
    }
    const trusting =
      sources.length === 0 || files === undefined
        ? service
        : {
            ...service,
            mounts: service.mounts.map((mount) => {
              const identity = mount.type === "bind" ? files.get(mount.source) : undefined;
              return identity === undefined ? mount : { ...mount, sourceIdentity: identity };
            }),
          };
    services[service.name] = trusting;
    const certs = service.certs;
    if (certs === undefined) continue;
    const prepared = certificates.services.get(service.name);
    if (
      !sameOwner ||
      prepared === undefined ||
      certs.caId !== prepared.certs.caId ||
      certs.cn !== prepared.certs.cn ||
      new Set(certs.sans).size !== new Set(prepared.certs.sans).size ||
      certs.sans.some((name) => !prepared.certs.sans.includes(name)) ||
      !hasBindFrom(service, prepared.certPath) ||
      !hasBindFrom(service, prepared.keyPath)
    ) {
      return yield* Effect.fail(
        new CaError({
          caId: certs.caId,
          message: `Prepared certificates do not match service ${service.name}.`,
          remediation: "Re-run the command so Lando plans and prepares the app again.",
        }),
      );
    }
    services[service.name] = {
      ...trusting,
      mounts: trusting.mounts.map((mount) =>
        mount.type === "bind" && (mount.source === prepared.certPath || mount.source === prepared.keyPath)
          ? { ...mount, sourceIdentity: prepared.identity }
          : mount,
      ),
    };
  }
  return { ...plan, services };
});

/** Stands in for the digest of a certificate that is still to be issued, so it matches no container. */
const NOT_ISSUED = "not-issued";

/** With `project`, nothing is issued or written, and `due` names the services that get a new certificate. */
const prepareCertificates = Effect.fnUntraced(function* <P extends AppPlanBase>(
  plan: P,
  mode: "apply" | "project",
): Effect.fn.Return<
  { readonly plan: P; readonly certificates: PreparedCertificates; readonly due: ReadonlyArray<string> },
  CaError
> {
  const due: string[] = [];
  const ownerKey = routeOwnerFromPlan(plan).ownerKey;
  const prepared = new Map<string, PreparedCertificate>();
  const withCerts = Object.values(plan.services).flatMap((service) =>
    service.certs === undefined ? [] : [{ service, certs: service.certs, name: service.name }],
  );
  const trusting = Object.values(plan.services).flatMap((service) =>
    localRootBinds(service).map((bind) => ({ name: service.name, ...bind })),
  );
  if (withCerts.length === 0 && trusting.length === 0)
    return { plan, certificates: certificateProof(ownerKey, prepared, undefined), due };
  const certsDir = yield* resolveCertsDir();
  const localCaPath = localCaCertificatePath(certsDir, ownerKey);

  const generated = withCerts.map((entry) => ({
    ...entry,
    paths: serviceCertificatePaths(certsDir, ownerKey, entry.name),
  }));
  const duplicate = duplicateLeafPath(generated);
  if (duplicate !== undefined) return yield* Effect.fail(duplicate);
  // A plan made against another certificate directory (stale cache, other data root) mounts
  // different files; writing here would leave the container without the material.
  for (const { service, certs, name, paths } of generated) {
    if (hasBindFrom(service, paths.certPath) && hasBindFrom(service, paths.keyPath)) continue;
    return yield* Effect.fail(
      new CaError({
        message: `Service ${name} has planned certificate paths that do not match this runtime's certificate directory ${certsDir}.`,
        caId: certs.caId,
        remediation:
          "Re-run the command so Lando plans the app again. For a cached scratch app, acquire it again.",
      }),
    );
  }
  const resolver = yield* Effect.serviceOption(CertificateAuthorityResolver);
  const privateFiles = yield* Effect.serviceOption(PrivateFileAccessService);
  const resolve: Effect.Effect<CertificateAuthorityShape, CaError | CertificateAuthorityResolutionError> =
    Option.isSome(resolver)
      ? resolver.value.resolve
      : Effect.fail(
          new CaError({
            message: "This runtime has no certificate authority resolver.",
            caId: "unresolved",
            remediation: "Run the command through the standard Lando runtime, which selects the active CA.",
          }),
        );
  const authority = yield* Effect.cached(resolve);
  let root: string | undefined;
  for (const { service, certs, name, paths } of generated) {
    const dir = dirname(paths.certPath);
    const ca: CertificateAuthorityShape = yield* authority.pipe(
      mapFailures(
        (cause) =>
          new CaError({
            message: `Unable to resolve the certificate authority for service ${name}.`,
            caId: certs.caId,
            remediation:
              causeRemediation(cause) ??
              "Install a certificate-authority plugin with `lando setup` and select it as the active CA, then re-run.",
            cause,
          }),
      ),
    );
    if (ca.id !== certs.caId) {
      return yield* Effect.fail(
        new CaError({
          message: `Service ${name} was planned for certificate authority ${certs.caId}, but the active certificate authority is ${ca.id}.`,
          caId: ca.id,
          remediation: `Keep exactly one certificate authority plugin enabled, then retry. Set services.${name}.tls.cert to false to run it without a generated certificate.`,
        }),
      );
    }
    const issueError = (cause: CaError) =>
      new CaError({
        message: `Unable to issue the certificate for service ${name}.`,
        caId: cause.caId,
        remediation: cause.remediation,
        cause,
      });
    // Every service in this call is judged against one reading of the root.
    root ??= (yield* ca.root.pipe(mapFailures(issueError))).certificate;
    const [existingCertificate, existingKey] = yield* Effect.all([
      readText(paths.certPath),
      readText(paths.keyPath),
    ]).pipe(
      mapFailures(
        (cause) =>
          new CaError({
            message: `Unable to read the certificate for service ${name} from ${dir}.`,
            caId: ca.id,
            remediation: `Make sure ${dir} is readable by the current user, then retry.`,
            cause,
          }),
      ),
    );
    const request = {
      spec: { cn: certs.cn, sans: certs.sans },
      root,
      subject: `service ${name}`,
      ...(existingCertificate !== undefined && existingKey !== undefined
        ? { existing: { certificate: existingCertificate, privateKey: Redacted.make(existingKey) } }
        : {}),
    };
    if (mode === "project") {
      const current = yield* currentCertificatePair(request);
      if (current === undefined) due.push(name);
      prepared.set(service.name, {
        certs: { ...certs, sans: [...certs.sans] },
        ...paths,
        identity: current === undefined ? NOT_ISSUED : sha256Hex(current.certificate),
      });
      continue;
    }
    const pair = yield* prepareCertificatePair(
      { id: ca.id, issueCert: (spec) => ca.issueCert(spec).pipe(mapFailures(issueError)) },
      request,
    );
    switch (pair.source) {
      case "reused":
        break;
      case "issued": {
        const write = (target: string, content: string, mode: number) =>
          Effect.tryPromise(() =>
            writeFileAtomic(target, content, {
              mode,
              ...(mode === 0o600 && Option.isSome(privateFiles)
                ? { privateFileAccess: privateFiles.value.enforce }
                : { ownerOnly: "best-effort" as const }),
            }),
          );
        // Key first, then certificate; an interrupt waits for both. A pair a failed write leaves
        // mixed no longer verifies, so the next apply replaces it.
        yield* Effect.gen(function* () {
          yield* Effect.tryPromise(async () => {
            await mkdir(dir, { recursive: true, mode: 0o700 });
            await chmod(dir, 0o700);
          });
          yield* write(paths.keyPath, Redacted.value(pair.privateKey), 0o600);
          yield* write(paths.certPath, pair.certificate, 0o644);
        }).pipe(
          Effect.uninterruptible,
          mapFailures(
            (cause) =>
              new CaError({
                message: `Unable to write the certificate for service ${name} to ${dir}.`,
                caId: ca.id,
                remediation: `Make sure ${dir} is writable by the current user, then retry.`,
                cause,
              }),
          ),
        );
        break;
      }
      default: {
        const unreachable: never = pair.source;
        return unreachable;
      }
    }
    prepared.set(service.name, {
      certs: { ...certs, sans: [...certs.sans] },
      ...paths,
      identity: sha256Hex(pair.certificate),
    });
  }
  const localCa =
    trusting.length === 0
      ? undefined
      : yield* prepareLocalRootFiles(authority, { certsDir, localCaPath }, trusting, {
          rootRead: root,
          optional: withCerts.length === 0,
          mode,
        });
  const certificates = certificateProof(ownerKey, prepared, localCa);
  return { plan: yield* stampPreparedCertificates(plan, certificates), certificates, due };
});

export const prepareServiceCertificates = Effect.fn("ServiceCertificates.prepare")(
  <P extends AppPlanBase>(
    plan: P,
  ): Effect.Effect<{ readonly plan: P; readonly certificates: PreparedCertificates }, CaError> =>
    Effect.map(prepareCertificates(plan, "apply"), ({ plan, certificates }) => ({ plan, certificates })),
);

/** The plan `prepareServiceCertificates` would give and the services it would issue for. Only reads. */
export const projectServiceCertificates = Effect.fn("ServiceCertificates.project")(
  <P extends AppPlanBase>(
    plan: P,
  ): Effect.Effect<{ readonly plan: P; readonly due: ReadonlyArray<string> }, CaError> =>
    Effect.map(prepareCertificates(plan, "project"), ({ plan, due }) => ({ plan, due })),
);

/**
 * Keep each file written from the local root equal to the root the authority reports now.
 *
 * When `optional` (no service needs a generated leaf, so only routes ask for the root), an
 * authority that cannot be resolved or has no root withholds local-root trust instead of failing:
 * the router owns that failure when it publishes HTTPS routes. A root the authority does return
 * must be a certificate.
 */
const prepareLocalRootFiles = Effect.fnUntraced(function* (
  authority: Effect.Effect<CertificateAuthorityShape, CaError | CertificateAuthorityResolutionError>,
  { certsDir, localCaPath }: { readonly certsDir: string; readonly localCaPath: string },
  binds: ReadonlyArray<{
    readonly name: string;
    readonly source: string;
    readonly injected: ReadonlyArray<InjectedCaFile>;
  }>,
  {
    rootRead,
    optional,
    mode,
  }: {
    readonly rootRead: string | undefined;
    readonly optional: boolean;
    readonly mode: "apply" | "project";
  },
): Effect.fn.Return<PreparedLocalCa | "withheld", CaError> {
  const dir = dirname(localCaPath);
  const resolved = yield* authority.pipe(
    mapFailures(
      (cause) =>
        new CaError({
          message: "Unable to resolve the certificate authority whose root this app's services trust.",
          caId: "unresolved",
          remediation:
            causeRemediation(cause) ??
            "Install a certificate-authority plugin with `lando setup` and select it as the active CA, then re-run.",
          cause,
        }),
    ),
    Effect.flatMap((ca) =>
      rootRead === undefined
        ? ca.root.pipe(
            Effect.map(({ certificate }) => ({ ca, root: certificate })),
            mapFailures(
              (cause) =>
                new CaError({
                  message: "Unable to read the local CA root for this app's services.",
                  caId: cause.caId,
                  remediation: cause.remediation,
                  cause,
                }),
            ),
          )
        : Effect.succeed({ ca, root: rootRead }),
    ),
    Effect.result,
  );
  if (Result.isFailure(resolved)) {
    if (optional) return "withheld";
    return yield* Effect.fail(resolved.failure);
  }
  const { ca, root } = resolved.success;
  if (!isCertificate(root))
    return yield* Effect.fail(
      new CaError({
        message: `Certificate authority ${ca.id} returned a local CA root that is not a PEM certificate.`,
        caId: ca.id,
        remediation: "Repair the certificate authority with `lando setup`, then retry.",
      }),
    );
  // Checked once the root is known, so an app with no root to trust applies as planned without it.
  const stray = binds.find(({ source, injected }) => source !== localRootFilePath(localCaPath, injected));
  if (stray !== undefined) {
    return yield* Effect.fail(
      new CaError({
        message: `Service ${stray.name} has a planned local CA path that does not match this runtime's certificate directory ${certsDir}.`,
        caId: "unresolved",
        remediation:
          "Re-run the command so Lando plans the app again. For a cached scratch app, acquire it again.",
      }),
    );
  }
  const contents = new Map<string, string>();
  for (const { name, injected } of binds) {
    const path = localRootFilePath(localCaPath, injected);
    if (contents.has(path)) continue;
    const pems = [root];
    for (const file of injected) {
      const pem = yield* readText(file.path).pipe(
        mapFailures(
          (cause) =>
            new CaError({
              message: `Unable to read the CA file ${file.path} that service ${name} trusts.`,
              caId: ca.id,
              remediation: `Make sure ${file.path} is readable by the current user, then retry.`,
              cause,
            }),
        ),
      );
      if (pem === undefined || sha256Hex(pem) !== file.digest)
        return yield* Effect.fail(
          new CaError({
            message: `The CA file ${file.path} that service ${name} trusts changed after Lando planned the app.`,
            caId: ca.id,
            remediation: "Re-run the command so Lando plans the app again.",
          }),
        );
      pems.push(pem);
    }
    contents.set(path, pems.map((pem) => (pem.endsWith("\n") ? pem : `${pem}\n`)).join(""));
  }
  const files = new Map<string, string>();
  for (const [path, content] of contents) {
    const existing = yield* readText(path).pipe(
      mapFailures(
        (cause) =>
          new CaError({
            message: `Unable to read the local CA file at ${path}.`,
            caId: ca.id,
            remediation: `Make sure ${dir} is readable by the current user, then retry.`,
            cause,
          }),
      ),
    );
    if (existing !== content && mode === "apply") {
      yield* Effect.tryPromise(async () => {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await chmod(dir, 0o700);
        await writeFileAtomic(path, content, { mode: 0o644, ownerOnly: "best-effort" });
      }).pipe(
        mapFailures(
          (cause) =>
            new CaError({
              message: `Unable to write the local CA file to ${path}.`,
              caId: ca.id,
              remediation: `Make sure ${dir} is writable by the current user, then retry.`,
              cause,
            }),
        ),
      );
    }
    files.set(path, sha256Hex(content));
  }
  return { caId: ca.id, files };
});
