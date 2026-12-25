import { mapFailures } from "@lando/sdk/command-result";
import { ProviderUnavailableError } from "@lando/sdk/errors";
import {
  type NetworkTrustPlan,
  isLexicalLoopbackHost,
  parseProxyUrl,
  proxyUrlWithHost,
} from "@lando/sdk/network-trust";
import type { PluginStateStore } from "@lando/sdk/plugins";
import { type HostPlatform, hostPlatformFamily } from "@lando/sdk/schema";
import type { ProcessRunner } from "@lando/sdk/services";
import { defineTransitions, illegalTransitionMessage } from "@lando/sdk/transitions";
import { storeErrorRemediation } from "@lando/state-store";
import { type Context, Effect, Option, Schema } from "effect";
import {
  type LoadedRuntimeNetwork,
  type RuntimeNetwork,
  configuredProxyEnv,
  hasNetworkSettings,
  loadRuntimeNetwork,
  registryMirrorsToml,
  runtimeNetworkDigest,
} from "./runtime-network.ts";
import { MANAGED_MACHINE_NAME, managedMachineCliEnv } from "./setup.ts";
import { recordedMachineCreatedAt } from "./setup-machine-ownership.ts";
import { wslGuestSystemdScript } from "./windows-guest-systemd.ts";
import { WslUnresponsiveError, isUnexplainedWslExit, isWslTimeout } from "./windows-wsl-calls.ts";

const DROP_IN = "podman.service.d/lando-network.conf";
const SYSTEM_DROP_IN = `/etc/systemd/system/${DROP_IN}`;
const USER_DROP_IN = `/etc/systemd/user/${DROP_IN}`;
/** The machine's own user is always in it, and it can already become root. */
const MACHINE_USER_GROUP = "wheel";
/** Added to the guest's own trust store when the host's roots stay trusted. */
const CA_ANCHOR = "/etc/pki/ca-trust/source/anchors/lando-tls-ca.pem";
/** The only certificates Podman trusts when they do not; alone in its directory. */
const CA_ONLY_BUNDLE = "/etc/lando/ca/ca-bundle.pem";
const MIRRORS = "/etc/containers/registries.conf.d/999-lando-mirrors.conf";

/**
 * A proxy on the host's loopback is another machine to the guest. Podman's own start does the same
 * for localhost, and leaves WSL alone because that name does not resolve there.
 */
const guestProxyUrl = (url: string): string =>
  isLexicalLoopbackHost(parseProxyUrl(url)?.hostname ?? "")
    ? proxyUrlWithHost(url, "host.containers.internal")
    : url;

const guestProxy = (proxy: NetworkTrustPlan["proxy"], wsl: boolean): NetworkTrustPlan["proxy"] =>
  wsl
    ? proxy
    : {
        ...proxy,
        ...(proxy.http === undefined ? {} : { http: guestProxyUrl(proxy.http) }),
        ...(proxy.https === undefined ? {} : { https: guestProxyUrl(proxy.https) }),
      };

const unitEnvironment = (name: string, value: string): string =>
  `Environment="${name}=${value.replace(/[\\"]/gu, "\\$&").replaceAll("%", "%%").replaceAll("\n", "\\n")}"`;

/** Podman's own start may have given the guest another proxy; an empty value hides it. */
const dropIn = ({ proxy, ca }: LoadedRuntimeNetwork, wsl: boolean): string | undefined => {
  const lines = [
    ...(proxy === undefined ? [] : Object.entries(configuredProxyEnv(guestProxy(proxy, wsl)))).map(
      ([name, value]) => unitEnvironment(name, value ?? ""),
    ),
    ...(ca === undefined || ca.trustHost
      ? []
      : [
          unitEnvironment("SSL_CERT_FILE", CA_ONLY_BUNDLE),
          unitEnvironment("SSL_CERT_DIR", CA_ONLY_BUNDLE.slice(0, CA_ONLY_BUNDLE.lastIndexOf("/"))),
        ]),
  ];
  return lines.length === 0 ? undefined : `[Service]\n${lines.join("\n")}\n`;
};

const guestFile = (path: string, mode: string, content: string | undefined, group = "root"): string =>
  content === undefined
    ? `rm -f ${path}`
    : `write ${path} ${mode} ${Buffer.from(content, "utf8").toString("base64")} ${group}`;

/**
 * Makes the guest hold exactly these settings, whatever it held before. It arrives on stdin, so no
 * argument list shows a password, and the function reads all of it before a command can eat the rest.
 * Podman's service stops while its socket keeps listening and its containers keep running: the next
 * request starts it with the new settings.
 */
export const guestNetworkScript = (
  network: LoadedRuntimeNetwork,
  options: { readonly wsl: boolean },
): string => {
  const { ca, registryMirrors } = network;
  const unit = dropIn(network, options.wsl);
  const certificates = ca?.certificates.map((pem) => `${pem.trim()}\n`).join("");
  return `set -eu
write() {
  mkdir -p "\${1%/*}"
  (umask 077 && printf %s "$3" | base64 -d >"$1.new")
  chgrp "$4" "$1.new"
  chmod "$2" "$1.new"
  mv -f "$1.new" "$1"
}
apply() {
  umask 022
  ${guestFile(SYSTEM_DROP_IN, "0600", unit)}
  ${guestFile(USER_DROP_IN, "0640", unit, MACHINE_USER_GROUP)}
  ${guestFile(CA_ANCHOR, "0644", ca?.trustHost === true ? certificates : undefined)}
  ${guestFile(CA_ONLY_BUNDLE, "0644", ca?.trustHost === false ? certificates : undefined)}
  ${guestFile(MIRRORS, "0644", registryMirrors === undefined ? undefined : registryMirrorsToml(registryMirrors))}
  update-ca-trust
  systemctl daemon-reload
  systemctl stop podman.service
  for runtime in /run/user/*; do
    [ -S "$runtime/systemd/private" ] || continue
    set -- runuser -u "$(stat -c %U "$runtime")" -- env XDG_RUNTIME_DIR="$runtime" systemctl --user
    "$@" daemon-reload
    "$@" stop podman.service
  done
}
apply </dev/null
`;
};

/** What Lando last put in the machine created at `createdAt`; absent when it never put anything there. */
export const MachineNetworkRecord = Schema.Union([
  /** Interrupted or still running, so the guest may hold any mix of old and new settings. */
  Schema.Struct({ createdAt: Schema.NonEmptyString, phase: Schema.Literal("applying") }),
  Schema.Struct({
    createdAt: Schema.NonEmptyString,
    phase: Schema.Literal("applied"),
    /** When the process that applied them read its config; one with older config leaves them alone. */
    configReadAt: Schema.Number,
    /** Absent once the settings were removed. */
    digest: Schema.optionalKey(Schema.NonEmptyString),
  }),
]);
type MachineNetworkRecord = typeof MachineNetworkRecord.Type;
export const MACHINE_NETWORK_VERSION = 1;

export const machineNetworkTransitions = defineTransitions<MachineNetworkRecord["phase"] | "absent">()({
  begin: { from: ["absent", "applying", "applied"], to: "applying" },
  settle: { from: ["applying"], to: "applied" },
  forget: { from: ["applying", "applied"], to: "absent", settledIn: ["absent"] },
});

const recordError = (cause: unknown) =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message: "Could not read or update the record of the Lando machine's network settings.",
    remediation: storeErrorRemediation(
      cause,
      "Verify the provider-lando plugin state directory is writable, then retry.",
    ),
    cause,
  });

const openRecord = (stateStore: PluginStateStore) =>
  stateStore
    .open({
      key: "machine-network.json",
      schema: MachineNetworkRecord,
      version: MACHINE_NETWORK_VERSION,
      codec: "json",
      mode: 0o600,
      lock: "advisory",
      onCorrupt: "fail",
      onVersionMismatch: "fail",
    })
    .pipe(mapFailures(recordError));

const applyError = (cause: unknown) =>
  new ProviderUnavailableError({
    providerId: "lando",
    operation: "setup",
    message:
      "Could not apply the proxy, certificate, and registry mirror settings to the Lando Podman machine.",
    remediation:
      "Your containers keep running. Retry the command; if it fails again, run `lando poweroff`, then retry.",
    cause,
  });

export type MachineNetworkSync = (machine: {
  readonly createdAt: Effect.Effect<string, ProviderUnavailableError>;
  readonly withLock: <A>(
    body: Effect.Effect<A, ProviderUnavailableError>,
  ) => Effect.Effect<A, ProviderUnavailableError>;
}) => Effect.Effect<void, ProviderUnavailableError>;

/**
 * Brings the running machine's Podman in line with Lando config. It changes only a machine Lando
 * created, and starts no process unless the settings differ from the ones it last applied.
 */
export const makeMachineNetworkSync = (input: {
  readonly platform: HostPlatform;
  readonly podmanBin: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly stateDir: string;
  readonly stateStore: PluginStateStore;
  readonly processRunner: Option.Option<Context.Service.Shape<typeof ProcessRunner>>;
  readonly network?: RuntimeNetwork;
}): MachineNetworkSync => {
  const run = Effect.fnUntraced(function* (cmd: string, args: ReadonlyArray<string>, stdin?: string) {
    if (Option.isNone(input.processRunner))
      return yield* Effect.fail(applyError("No process runner is available."));
    const result = yield* input.processRunner.value
      .run({
        cmd,
        args,
        env: managedMachineCliEnv(input.env),
        replaceEnv: true,
        capture: true,
        ...(stdin === undefined ? {} : { stdin }),
      })
      .pipe(mapFailures(applyError));
    if (result.exitCode !== 0) {
      // wsl.exe writes its own messages as UTF-16.
      const output = `${result.stdout}\n${result.stderr}`.replaceAll("\0", "");
      const cause = { exitCode: result.exitCode, stderr: result.stderr };
      return yield* Effect.fail(
        isWslTimeout(output) || isUnexplainedWslExit(output)
          ? new WslUnresponsiveError("setup", cause)
          : applyError(cause),
      );
    }
    return result.stdout;
  });
  const isWsl =
    hostPlatformFamily(input.platform) === "win32"
      ? run(input.podmanBin, ["machine", "info", "--format", "{{.Host.VMType}}"]).pipe(
          Effect.map((type) => type.trim() === "wsl"),
        )
      : Effect.succeed(false);
  const runInGuest = Effect.fnUntraced(function* (network: LoadedRuntimeNetwork) {
    const wsl = yield* isWsl;
    const [command, args] = wsl
      ? ([
          "wsl.exe",
          [
            ...["--distribution", `podman-${MANAGED_MACHINE_NAME}`, "--user", "root", "--exec"],
            ...["sh", "-c", wslGuestSystemdScript("bash -s")],
          ],
        ] as const)
      : ([
          input.podmanBin,
          ["machine", "ssh", "--username", "root", MANAGED_MACHINE_NAME, "bash", "-s"],
        ] as const);
    yield* run(command, args, guestNetworkScript(network, { wsl }));
  });

  return Effect.fn("ProviderLando.syncMachineNetwork")(function* (machine) {
    const bucket = yield* openRecord(input.stateStore);
    const change = (
      operation: "begin" | "settle" | "forget",
      next: MachineNetworkRecord | null,
    ): Effect.Effect<void, ProviderUnavailableError> =>
      bucket
        .transition({
          transitions: machineNetworkTransitions,
          operation,
          state: (current) => current?.phase ?? "absent",
          next: () => next,
          illegal: (verdict) =>
            recordError(
              new Error(illegalTransitionMessage("The machine network record", operation, verdict)),
            ),
        })
        .pipe(
          mapFailures((cause) => (cause instanceof ProviderUnavailableError ? cause : recordError(cause))),
        );
    const read = bucket.get.pipe(mapFailures(recordError));
    const { network: configured } = input;
    const settings =
      configured !== undefined && hasNetworkSettings(configured.settings) ? configured.settings : undefined;
    if (settings === undefined && (yield* read) === null) return;

    const createdAt = yield* recordedMachineCreatedAt(input.stateDir);
    // A record about another machine says nothing about this one, which starts out with no settings.
    const recorded = Effect.map(read, (record) => (record?.createdAt === createdAt ? record : null));
    if (settings === undefined && (yield* recorded) === null) return yield* change("forget", null);
    if (createdAt === undefined) return;

    const network = settings === undefined ? {} : yield* loadRuntimeNetwork(settings);
    const digest =
      configured === undefined || settings === undefined
        ? undefined
        : runtimeNetworkDigest(yield* configured.digestKey, network);
    const upToDate = Effect.map(recorded, (record) =>
      record === null
        ? digest === undefined
        : record.phase === "applied" &&
          (record.digest === digest ||
            (configured !== undefined && record.configReadAt > configured.settings.configReadAt)),
    );
    if (yield* upToDate) return;

    yield* machine.withLock(
      Effect.gen(function* () {
        if (yield* upToDate) return;
        // The name could belong to a machine someone made after removing Lando's.
        if ((yield* machine.createdAt) !== createdAt) return;
        yield* change("begin", { createdAt, phase: "applying" });
        yield* runInGuest(network);
        yield* change("settle", {
          createdAt,
          phase: "applied",
          configReadAt: configured?.settings.configReadAt ?? 0,
          ...(digest === undefined ? {} : { digest }),
        });
      }),
    );
  });
};
