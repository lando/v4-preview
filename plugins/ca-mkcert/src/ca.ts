/**
 * mkcert-backed `CertificateAuthority`.
 *
 * `setup` provisions the pinned mkcert binary through `Downloader`, creates the
 * local root when `CAROOT` has none, and installs that root into the host trust
 * stores unless the caller opts out. `planHostChanges` proposes system trust,
 * the WSL Windows user-store import, and the NSS tool install read-only; setup
 * applies only approved changes. Lando pipes the verified root to fixed system
 * store commands, so mkcert never runs as root or runs `-install` outside Windows.
 *
 * Every trust store the authority manages (the system store, each Linux
 * browser NSS database, each Homebrew CA bundle, and the Windows store under
 * WSL) is reported as a row. `setup` inspects them before and after installing
 * and marks the ones it made trusted. A store that setup could not repair
 * is reported as a row, not a setup failure. `trustStores` only inspects. The
 * system row is a fresh read, never Bun's per-process snapshot that
 * `root.trusted` uses, so setup can verify its own install. Lando writes the
 * browser databases as the user so it can report each one, and mkcert's Java
 * keystore install is not used.
 *
 * Any issuing mkcert run creates a root when `CAROOT` has none, without
 * locking, and every Lando data root on a host shares one `CAROOT`. Only
 * `setup` creates the root, under an advisory lock inside `CAROOT`; `root` and
 * `issueCert` check for it first and never create one. Issued pairs are
 * written to a private temporary directory, read back, and the directory is
 * removed whether issuance succeeds, fails, or is interrupted: the authority
 * keeps no copy.
 */

import { existsSync } from "node:fs";

import { mapFailures } from "@lando/sdk/command-result";
import { CaError } from "@lando/sdk/errors";
import type { PluginStateStore } from "@lando/sdk/plugins";
import type { CaSetupOptions, CertificateAuthorityShape, ProcessRunner } from "@lando/sdk/services";
import {
  BROWSER_TRUST_REFRESH_MS,
  BrowserTrustRefreshDeadline,
  CertificateAuthority,
  Downloader,
  browserTrustClockMs,
} from "@lando/sdk/services";
import { type ToolError, resolveHostKey } from "@lando/sdk/tool-provisioning";
import type { PrivateFileAccess } from "@lando/state-store/private-file-access";
import { type Context, Effect } from "effect";

import { mkcertCaRoot } from "./caroot-location.ts";
import type { HostEnv } from "./homebrew-trust.ts";
import { hostTrustsPem } from "./host-trust.ts";
import { makeIssueCert, makeIssueInto } from "./issuance.ts";
import { CA_ID, type MkcertContext, SETUP_REMEDIATION, caError, makeRunMkcert } from "./mkcert-command.ts";
import { INSTALL_NSS_CERTUTIL } from "./nss-tool-change.ts";
import { MKCERT_TOOL_VERSION, mkcertInstallPath, provisionMkcert } from "./provision.ts";
import { makeMkcertRoot } from "./root.ts";
import { makeSystemStoreChange } from "./system-store-change.ts";
import { TRUST_SYSTEM_STORE } from "./system-store-declaration.ts";
import { makeTrustStores } from "./trust-stores.ts";
import { TRUST_WINDOWS_USER_STORE, makeWindowsStoreChange } from "./windows-store-change.ts";
import { WSL_WINDOWS_TRUST_PATHS, type WindowsTrustPaths } from "./windows-trust.ts";

export { CA_ID } from "./mkcert-command.ts";

export interface MkcertCertificateAuthorityOptions {
  readonly binDir: string;
  readonly toolDownloadsDir: string;
  readonly downloader: Context.Service.Shape<typeof Downloader>;
  readonly processRunner: Context.Service.Shape<typeof ProcessRunner>;
  readonly privateFileAccess: PrivateFileAccess;
  readonly stateStore: PluginStateStore;
  readonly platform?: string | undefined;
  readonly arch?: string | undefined;
  /** Environment used to find Homebrew, browser databases and their tools; defaults to `process.env`. */
  readonly env?: HostEnv | undefined;
  /** Whether the system store this process loaded holds a PEM; defaults to Bun's system snapshot. */
  readonly hostTrustsPem?: ((pem: string) => boolean) | undefined;
  /** Linux system bundle candidates for the fresh trust check; defaults to the distro paths. */
  readonly linuxSystemBundles?: ReadonlyArray<string> | undefined;
  /** WSL interop markers and the `certutil.exe` fallback; defaults to the WSL paths. */
  readonly windowsTrustPaths?: WindowsTrustPaths | undefined;
  /** Whether a host path exists, for finding the Linux anchor store and package manager. */
  readonly exists?: ((path: string) => boolean) | undefined;
}

export const makeMkcertCertificateAuthority = (
  options: MkcertCertificateAuthorityOptions,
): CertificateAuthorityShape => {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const binary = mkcertInstallPath(options.binDir, platform);

  const runMkcert = makeRunMkcert(options.processRunner, binary);
  const context: MkcertContext = {
    binDir: options.binDir,
    platform,
    arch,
    binary,
    privateFileAccess: options.privateFileAccess,
    runMkcert,
  };
  const issueInto = makeIssueInto(context);
  const env = options.env ?? process.env;
  const trusts = options.hostTrustsPem ?? hostTrustsPem;
  const stores = makeTrustStores({
    processRunner: options.processRunner,
    stateStore: options.stateStore,
    env,
    platform,
    linuxSystemBundles: options.linuxSystemBundles,
    windowsPaths: options.windowsTrustPaths ?? WSL_WINDOWS_TRUST_PATHS,
    exists: options.exists,
  });
  const { caRoot, currentRoot, readCurrentRoot, ensureRoot, readRoot } = makeMkcertRoot(
    context,
    issueInto,
    trusts,
  );

  const provisionError = (cause: ToolError): CaError =>
    cause._tag === "ToolManifestError"
      ? caError(
          `mkcert ${MKCERT_TOOL_VERSION} does not publish a binary for this host (${resolveHostKey(platform, arch)}). Install mkcert manually, or contribute a CertificateAuthority plugin for this platform.`,
          { cause },
        )
      : new CaError({
          message: cause.message,
          caId: CA_ID,
          cause,
          remediation: `${cause.remediation} Then run \`lando setup\`.`,
        });

  // CertificateAuthorityShape has no Effect requirements channel; inject Downloader here.
  const provision = (force: boolean): Effect.Effect<void, CaError> =>
    Effect.scoped(
      provisionMkcert({
        binDir: options.binDir,
        toolDownloadsDir: options.toolDownloadsDir,
        platform,
        arch,
        force,
      }),
    ).pipe(Effect.provideService(Downloader, options.downloader), mapFailures(provisionError));

  const ensuredRoot = Effect.gen(function* () {
    const caroot = yield* caRoot;
    return { caroot, root: yield* ensureRoot(caroot) };
  });
  const systemStore = makeSystemStoreChange({
    platform,
    env,
    binary,
    exists: options.exists ?? existsSync,
    readRoot,
    inspect: stores.inspectSystem,
    ensuredRoot,
  });
  const windowsStore = makeWindowsStoreChange({
    trust: stores.windows,
    caroot: Effect.sync(() => mkcertCaRoot("wsl", env)),
    readRoot,
    ensuredRoot,
  });

  /** Apply the approved system-store change; a stale one leaves the store untrusted, which setup reports. */
  const trustSystemStore = (hostChanges: CaSetupOptions["hostChanges"]) =>
    hostChanges?.approved(TRUST_SYSTEM_STORE) === undefined
      ? Effect.void
      : hostChanges.apply(TRUST_SYSTEM_STORE).pipe(
          Effect.asVoid,
          Effect.catchTag("HostChangeStaleError", () => Effect.void),
        );

  const issueCert = makeIssueCert(currentRoot, issueInto);
  const linuxCaRoot = Effect.sync(() => mkcertCaRoot("linux", env));
  const plannedRoot = Effect.gen(function* () {
    if (platform !== "linux") return undefined;
    const caroot = yield* linuxCaRoot;
    return caroot === undefined ? undefined : yield* readRoot(caroot);
  });
  const localRoot =
    platform === "linux"
      ? readCurrentRoot(
          linuxCaRoot.pipe(
            Effect.flatMap((dir) =>
              dir === undefined
                ? Effect.fail(caError("mkcert has no CA directory.", { remediation: SETUP_REMEDIATION }))
                : Effect.succeed(dir),
            ),
          ),
        )
      : currentRoot;

  return CertificateAuthority.of({
    id: CA_ID,
    planHostChanges: Effect.gen(function* () {
      return [
        ...(yield* systemStore.plan()),
        ...(yield* windowsStore.plan()),
        ...(yield* stores.planNssToolInstall(plannedRoot)),
      ];
    }).pipe(Effect.withSpan("CertificateAuthority.planHostChanges")),
    setup: Effect.fn("CertificateAuthority.setup")(function* (setupOptions: CaSetupOptions) {
      yield* provision(setupOptions.force);
      const caroot = yield* caRoot;
      const root = yield* ensureRoot(caroot);
      const before = yield* stores.snapshot(caroot, root);
      if (setupOptions.skipTrustInstall === true) {
        return { trustStores: before.rows.map((row) => ({ ...row, changed: false })) };
      }
      // A system store that already trusts the root needs no change, so reruns never ask for sudo.
      if (before.system.state !== "trusted") yield* trustSystemStore(setupOptions.hostChanges);
      const hostChanges = setupOptions.hostChanges;
      if (hostChanges?.approved(TRUST_WINDOWS_USER_STORE) !== undefined) {
        yield* hostChanges.apply(TRUST_WINDOWS_USER_STORE).pipe(
          Effect.catchTag("HostChangeStaleError", () => Effect.void),
          Effect.catchTag("HostChangeFailedError", (error) =>
            error.changeId === TRUST_WINDOWS_USER_STORE && error.stepId === "import"
              ? Effect.void
              : Effect.fail(error),
          ),
        );
      }
      if (
        hostChanges?.approved(INSTALL_NSS_CERTUTIL) !== undefined &&
        before.nss.some(({ action }) => action !== "leave")
      ) {
        yield* hostChanges.apply(INSTALL_NSS_CERTUTIL);
      }
      return { trustStores: yield* stores.repair(caroot, root, before) };
    }),
    root: localRoot.pipe(
      Effect.map(({ root }) => root),
      Effect.withSpan("CertificateAuthority.root"),
    ),
    trustStores: currentRoot.pipe(
      Effect.flatMap(({ caroot, root }) => stores.inspect(caroot, root.certificate)),
      Effect.withSpan("CertificateAuthority.trustStores"),
    ),
    ...(platform === "linux"
      ? {
          refreshTrust: Effect.gen(function* () {
            const deadlineMs =
              (yield* BrowserTrustRefreshDeadline) ?? (yield* browserTrustClockMs) + BROWSER_TRUST_REFRESH_MS;
            const caroot = yield* linuxCaRoot;
            if (caroot === undefined) return [];
            const root = yield* readRoot(caroot);
            if (root === undefined || !trusts(root)) return [];
            return yield* stores.refreshBrowserTrust({ caroot, root, deadlineMs });
          }).pipe(Effect.withSpan("CertificateAuthority.refreshTrust")),
        }
      : {}),
    issueCert,
  });
};
