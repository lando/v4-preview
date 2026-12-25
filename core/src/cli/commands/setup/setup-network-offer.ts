/**
 * Offers to give containers what this computer needs to reach the internet: the certificate
 * authority of a network that re-signs HTTPS, and the proxy. Setup asks before it plans anything and
 * saves the answers after its host changes are approved, so a run that stops early changes nothing.
 */
import { writeFileAtomicViaRename } from "@lando/engine/cache/atomic";
import { config as writeConfig } from "@lando/engine/operations/config";
import { publishCommandWarnings } from "@lando/engine/services/command-warnings";
import { GlobalConfigSources } from "@lando/engine/services/config";
import { resolveServiceInherit } from "@lando/http-client/network-trust";
import { networkCaCertificatePath } from "@lando/paths";
import { sha256Hex } from "@lando/sdk/digest";
import { ConfigError, type InteractionUnavailableError } from "@lando/sdk/errors";
import { MessageInfoEvent } from "@lando/sdk/events";
import { isLexicalLoopbackHost, parseProxyUrl } from "@lando/sdk/network-trust";
import type { GlobalConfig, LandoCommandWarning } from "@lando/sdk/schema";
import {
  EventService,
  type InteractionError,
  type InteractionServiceShape,
  PathsService,
} from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

import { askingInteraction } from "../../host-changes/approve";
import type { ResolvedSetupNetworkTrust } from "../setup-network-trust";
import { inputBooleanFlag } from "./setup-inputs";
import { type InterceptingCa, findInterceptingCa } from "./setup-network-ca";

const CA_CERTS_KEY = "tls.ca.certs";
const PROXY_INHERIT_KEY = "serviceDefaults.outboundProxy.inherit";

/** The answer to one offer: "unasked" is a run that neither may ask nor was told yes. */
type Answer = "yes" | "no" | "unasked";

interface HostProxy {
  /** Host and port only, so it is safe to print. */
  readonly address: string;
  readonly hasCredentials: boolean;
}

const caWarning = ({ name }: InterceptingCa): LandoCommandWarning => ({
  code: "LANDO_NETWORK_CA_NOT_SHARED",
  message: `This network re-signs HTTPS with "${name}". This computer trusts it, but containers don't, so HTTPS requests from your apps and image builds can fail.`,
  remediation:
    "Run `lando setup --yes` to let your apps and image builds trust it, or run `lando setup` in a terminal and answer yes.",
  context: { ca: name },
});

const proxyWarning = ({ address, hasCredentials }: HostProxy): LandoCommandWarning => ({
  code: "LANDO_PROXY_NOT_SHARED",
  message: `This computer uses the proxy ${address}, but your apps' containers don't.${hasCredentials ? " The proxy URL includes a username or password, which containers could read." : ""}`,
  remediation: `Run \`lando config set ${PROXY_INHERIT_KEY} true\` to let them use it, or \`lando config set ${PROXY_INHERIT_KEY} false\` to keep it out of them.`,
  context: { proxy: address },
});

/**
 * The resolved proxy, when containers could use it. A proxy on a loopback address usually listens
 * only there, where containers cannot reach it.
 */
const shareableProxy = ({ outboundProxy }: ResolvedSetupNetworkTrust): HostProxy | undefined => {
  const urls = [...new Set([outboundProxy.https, outboundProxy.http])].filter((url) => url !== undefined);
  const proxies = urls.map(parseProxyUrl).filter((proxy) => proxy !== undefined);
  if (urls.length === 0 || proxies.length < urls.length) return undefined;
  if (proxies.some(({ hostname }) => isLexicalLoopbackHost(hostname))) return undefined;
  return {
    address: [...new Set(proxies.map(({ host }) => host))].join(" and "),
    hasCredentials: proxies.some(({ hasCredentials }) => hasCredentials),
  };
};

interface Offer {
  readonly name: string;
  readonly message: string;
  readonly default: boolean;
  /** Whether `--yes` accepts it. */
  readonly acceptedByYes: boolean;
}

const answerOffer = Effect.fnUntraced(function* (
  { acceptedByYes, ...question }: Offer,
  run: { readonly yes: boolean; readonly asking: InteractionServiceShape | undefined },
): Effect.fn.Return<Answer, Exclude<InteractionError, InteractionUnavailableError>> {
  if (run.yes) return acceptedByYes ? "yes" : "unasked";
  if (run.asking === undefined) return "unasked";
  return yield* Effect.scoped(run.asking.confirm(question)).pipe(
    Effect.map((accepted): Answer => (accepted ? "yes" : "no")),
    Effect.catchTag("InteractionUnavailableError", () => Effect.succeed<Answer>("unasked")),
  );
});

const narrate = Effect.fnUntraced(function* (body: string) {
  const events = yield* Effect.serviceOption(EventService);
  if (events._tag === "None") return;
  // Best-effort: a renderer failure must not fail the step it describes.
  yield* events.value
    .publish(MessageInfoEvent.make({ body, timestamp: yield* DateTime.now }))
    .pipe(Effect.ignore);
});

/** Returns whether later commands will use the saved certificate authority. */
const saveCa = Effect.fnUntraced(function* (ca: InterceptingCa, path: string) {
  yield* Effect.tryPromise({
    try: () => writeFileAtomicViaRename(path, ca.pem, { mode: 0o644 }),
    catch: (cause) =>
      new ConfigError({
        message: `Could not save the network's certificate authority to ${path}.`,
        path,
        remediation: "Check that you can write to that directory, then rerun `lando setup`.",
        cause,
      }),
  });
  const saved = yield* writeConfig({ subcommand: "get", key: CA_CERTS_KEY, source: "raw" });
  const existing = "value" in saved && Array.isArray(saved.value) ? saved.value : [];
  if (!existing.includes(path)) {
    yield* writeConfig({
      subcommand: "set",
      key: CA_CERTS_KEY,
      value: JSON.stringify([...existing, path]),
      type: "json",
    });
  }
  // A config.d file replaces the whole list, so read back what a new run would use.
  const resolved = yield* writeConfig({ subcommand: "get", key: CA_CERTS_KEY }).pipe(
    Effect.updateService(GlobalConfigSources, ({ coldConfig: _stale, ...sources }) => sources),
  );
  if ("value" in resolved && Array.isArray(resolved.value) && resolved.value.includes(path)) {
    yield* narrate(`Your apps and image builds will trust "${ca.name}" (${path}).`);
    return true;
  }
  yield* publishCommandWarnings([
    {
      ...caWarning(ca),
      remediation: `Another config file replaces ${CA_CERTS_KEY} from config.yml. Add ${path} to the list in that file.`,
    },
  ]);
  return false;
});

const saveProxy = Effect.fnUntraced(function* (address: string, inherit: boolean) {
  yield* writeConfig({
    subcommand: "set",
    key: PROXY_INHERIT_KEY,
    value: String(inherit),
    type: "boolean",
  });
  if (inherit) yield* narrate(`Your apps' containers will use the proxy ${address}.`);
});

const withCa = (
  network: ResolvedSetupNetworkTrust,
  path: string,
  pem: string,
): ResolvedSetupNetworkTrust => ({
  ...network,
  tls: {
    ca: {
      ...network.tls.ca,
      certs: [...network.tls.ca.certs, path],
      loadedCerts: [...network.tls.ca.loadedCerts, { path, pem, digest: sha256Hex(pem) }],
    },
  },
});

/**
 * Asks about each finding. Returns the config and network for later steps, and the effect that saves
 * the answers and returns the network that later commands will resolve.
 */
export const offerNetworkToContainers = Effect.fn("SetupCommand.offerNetworkToContainers")(function* ({
  input,
  globalConfig,
  network,
  interaction,
}: {
  readonly input: unknown;
  readonly globalConfig: GlobalConfig;
  readonly network: ResolvedSetupNetworkTrust;
  readonly interaction: InteractionServiceShape | undefined;
}) {
  const { serviceDefaults } = globalConfig;
  const run = {
    yes: inputBooleanFlag(input, "yes"),
    asking: yield* askingInteraction(interaction, inputBooleanFlag(input, "no-interactive")),
  };

  const ca = resolveServiceInherit(serviceDefaults).tlsCa ? yield* findInterceptingCa(network) : undefined;
  const caAnswer =
    ca === undefined
      ? undefined
      : yield* answerOffer(
          {
            name: "setup-network-ca",
            message: `This network re-signs HTTPS with "${ca.name}". This computer trusts it, but containers don't. Let your apps and image builds trust it too?`,
            default: true,
            acceptedByYes: true,
          },
          run,
        );

  const proxy = serviceDefaults?.outboundProxy?.inherit === undefined ? shareableProxy(network) : undefined;
  const proxyAnswer =
    proxy === undefined
      ? undefined
      : yield* answerOffer(
          {
            name: "setup-network-proxy",
            message: `This computer uses the proxy ${proxy.address}.${proxy.hasCredentials ? " Its URL includes a username or password, which containers could read." : ""} Let your apps' containers use it too?`,
            default: !proxy.hasCredentials,
            acceptedByYes: !proxy.hasCredentials,
          },
          run,
        );

  yield* publishCommandWarnings([
    ...(ca !== undefined && caAnswer === "unasked" ? [caWarning(ca)] : []),
    ...(proxy !== undefined && proxyAnswer === "unasked" ? [proxyWarning(proxy)] : []),
  ]);

  const { userConfRoot } = (yield* PathsService).roots;
  const accepted =
    ca !== undefined && caAnswer === "yes"
      ? { ca, path: networkCaCertificatePath(userConfRoot, ca.fingerprint.slice(0, 16)) }
      : undefined;
  const settledNetwork = accepted === undefined ? network : withCa(network, accepted.path, accepted.ca.pem);
  return {
    globalConfig: {
      ...globalConfig,
      ...(accepted === undefined
        ? {}
        : {
            tls: {
              ca: {
                trustHost: network.tls.ca.trustHost,
                certs: [...(globalConfig.tls?.ca?.certs ?? []), accepted.path],
              },
            },
          }),
      ...(proxy === undefined || proxyAnswer === "unasked"
        ? {}
        : {
            serviceDefaults: {
              ...serviceDefaults,
              outboundProxy: { ...serviceDefaults?.outboundProxy, inherit: proxyAnswer === "yes" },
            },
          }),
    } satisfies GlobalConfig,
    network: settledNetwork,
    save: Effect.gen(function* () {
      const caApplies = accepted === undefined || (yield* saveCa(accepted.ca, accepted.path));
      // Saving a no as well keeps the next setup from asking again.
      if (proxy !== undefined && proxyAnswer !== "unasked")
        yield* saveProxy(proxy.address, proxyAnswer === "yes");
      return caApplies ? settledNetwork : network;
    }),
  };
});
