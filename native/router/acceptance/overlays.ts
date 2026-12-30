// Called only by overlays.sh, inside a private home with disposable agents.
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import type { AppPlan, ServicePlan } from "@lando/sdk/schema";

const [, , root, recipes] = process.argv;
const home = process.env.HOME;
if (!home || process.env.SSH_AUTH_SOCK !== `${home}/agent.sock` || process.env.GNUPGHOME !== `${home}/gnupg`)
  throw new Error("Run through overlays.sh");
const data = `${home}/data`;
const paths = { userDataRoot: data };
const engine = `${root}/engine/src`;
const Effect = await import(`${root}/node_modules/effect/dist/Effect.js`);
const ssh = await import(`${engine}/subsystems/ssh-agent/overlay.ts`);
const gpg = await import(`${engine}/subsystems/gpg-agent/overlay.ts`);
const { discoverHostSshAgent } = await import(`${engine}/subsystems/ssh-agent/host-agent-discovery.ts`);
const { discoverHostGpgAgent } = await import(`${engine}/subsystems/gpg-agent/discovery.ts`);
const { hostKnownHostsFile } = await import(`${engine}/subsystems/ssh-agent/host-known-hosts.ts`);
const { sshAgentSessionPaths } = await import(`${engine}/subsystems/ssh-agent/session.ts`);
const { sessionPaths } = await import(`${engine}/subsystems/host-proxy/transport-session.ts`);
const { hostProxyContainerGeneration } = await import(`${engine}/subsystems/host-proxy/run-directory.ts`);
const { withHostProxyRunLando, validateHostProxyOverlay } = await import(
  `${engine}/operations/start-host-proxy.ts`
);
const { applyDebuggerHost } = await import(`${engine}/subsystems/debugger-host.ts`);
const { sha256Hex } = await import(`${root}/sdk/src/digest/index.ts`);
const { AppId, PortablePath } = await import(`${root}/sdk/src/schema/index.ts`);
const helper = sha256Hex(readFileSync(`${root}/core/container-helper/dist/linux-x64/lando-container-helper`));
const capabilities = {
  hostReachability: "emulated",
  hostProxy: { containerTargets: [{ os: "linux", arch: "x64" }] },
};

interface Case {
  plan: AppPlan;
  ssh_host?: boolean;
  ssh_socket?: string;
  gpg_forward?: boolean;
  gpg_socket?: string;
  debugger_host?: string;
  helper_digest?: string;
  bridge?: string;
  gateway?: string;
  global?: ReturnType<typeof readyGlobal>;
}

function readyGlobal({ events, identity, ...plan }: AppPlan) {
  const store = "plugin-owned-agent";
  const mounts = [{ type: "volume", target: "/run/lando/ssh-agent", store, readOnly: false }];
  return {
    ...plan,
    id: "global",
    root: `${data}/global`,
    services: { "ssh-agent": { ...Object.values(plan.services)[0], name: "ssh-agent", mounts } },
  };
}

async function reference(test: Case) {
  let app = test.plan;
  if (app.id === "global") return applyDebuggerHost(app, test.debugger_host);
  const hasSsh = ssh.sshAgentEligibleServices(app).length > 0;
  const hasGpg = test.gpg_forward && gpg.gpgAgentEligibleServices(app).length > 0;
  const run = (effect: unknown) => Effect.runPromise(Effect.result(effect));
  if (hasSsh && (await run(ssh.validateSshAgentOverlay(app)))._tag === "Failure")
    return { error: "collision" };
  if (hasGpg && (await run(gpg.validateGpgAgentOverlay(app)))._tag === "Failure")
    return { error: "collision" };
  if (
    test.helper_digest &&
    (await run(validateHostProxyOverlay(app, capabilities, "linux")))._tag === "Failure"
  )
    return { error: "collision" };
  if (hasGpg) {
    const agent = await run(discoverHostGpgAgent({ explicitSocket: test.gpg_socket, launch: false }));
    if (agent._tag === "Failure") return { error: agent.failure.reason };
    const relay = sshAgentSessionPaths(app, paths, "gpg");
    app = await Effect.runPromise(
      gpg.withGpgAgentOverlay(
        app,
        {
          kind: "gpg",
          socketName: "S.gpg-agent",
          mount: { _tag: "bind-directory", directory: relay.socketDir },
        },
        `${relay.stateDir}/keyring`,
      ),
    );
  }
  if (hasSsh) {
    if (test.ssh_host) {
      const agent = await run(
        discoverHostSshAgent({
          home,
          env: process.env,
          platform: process.platform,
          explicitSocket: test.ssh_socket,
        }),
      );
      if (agent._tag === "Failure") return { error: agent.failure.reason };
      if (agent.success.identities !== 1) throw new Error("Expected one disposable SSH identity");
    }
    const volume = test.global?.services["ssh-agent"].mounts[0]?.store;
    if (test.ssh_host || volume) {
      const known = await Effect.runPromise(hostKnownHostsFile(home));
      const mount = volume
        ? { _tag: "volume", volume }
        : { _tag: "bind-directory", directory: sshAgentSessionPaths(app, paths, "ssh").socketDir };
      app = await Effect.runPromise(
        ssh.withSshAgentOverlay(
          app,
          { kind: "ssh", socketName: "agent.sock", mount },
          {
            knownHostsFile: known?.path,
            knownHostsSourceIdentity: known?.sourceIdentity,
          },
        ),
      );
    } else app = ssh.stripSshAgentOverlay(app);
  }
  if (test.helper_digest) {
    const session = sessionPaths({ app, paths, hostGatewayName: test.gateway ? "host.internal" : undefined });
    app = await Effect.runPromise(
      withHostProxyRunLando(app, {
        ...session,
        socketPath: test.bridge ?? session.socketPath,
        containerUrl: test.gateway,
        shimDigest: test.helper_digest,
        containerGeneration: await hostProxyContainerGeneration(session.stateDir),
      }),
    );
  }
  return applyDebuggerHost(app, test.debugger_host);
}

function difference(a: unknown, b: unknown, path = "$"): string | undefined {
  if (a === b) return;
  if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b))
    return path;
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    const diff = difference(Reflect.get(a, key), Reflect.get(b, key), `${path}.${key}`);
    if (diff) return diff;
  }
}

let passed = 0;
let failed = 0;
async function compare(name: string, test: Case, refusal?: string) {
  const expected = await reference(test);
  if (expected.error !== refusal) throw new Error(`${name}: unexpected reference outcome`);
  const result = Bun.spawnSync({
    cmd: [`${home}/driver`, "overlay"],
    stdin: new TextEncoder().encode(JSON.stringify({ ...test, data_root: data, home })),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!result.success) throw new Error(`${name}: driver exit ${result.exitCode}`);
  const output = result.stdout.toString();
  if (output.includes("canary-")) throw new Error(`${name}: private data escaped`);
  const diff = difference(expected, JSON.parse(output));
  if (diff) {
    failed++;
    console.error(`${name}: mismatch at ${diff}`);
  } else passed++;
}

const planFor = (id: string): AppPlan => JSON.parse(readFileSync(`${recipes}/plans/${id}.json`, "utf8")).plan;
const plan = planFor("hugo");
const global = readyGlobal(plan);
const ids = readdirSync(`${recipes}/apps`, { withFileTypes: true }).filter((file) => file.isDirectory());
if (ids.length !== 28) throw new Error("Expected the 28-recipe oracle corpus");
for (const { name } of ids) {
  await compare(name, { plan: planFor(name), global, helper_digest: helper });
}
console.log(`Recipe projections: ${passed}/${ids.length}`);
const recipePasses = passed;
if (!Bun.spawnSync({ cmd: ["ssh-add", `${home}/key`], stdout: "pipe", stderr: "pipe" }).success)
  throw new Error("Unable to load disposable SSH identity");
writeFileSync(`${home}/.ssh/known_hosts`, "canary-known-hosts");
const proxy = { plan, helper_digest: helper };
await compare("managed-absent", proxy);
await compare("managed-known-hosts", { ...proxy, global });
await compare("ssh-env", { ...proxy, ssh_host: true });
await compare("ssh-explicit", { plan, ssh_host: true, ssh_socket: `${home}/agent.sock` });
await compare("ssh-missing", { plan, ssh_host: true, ssh_socket: `${home}/absent` }, "socket-missing");
await compare(
  "ssh-not-socket",
  { plan, ssh_host: true, ssh_socket: `${home}/.ssh/known_hosts` },
  "socket-not-socket",
);
await compare("proxy-bridge", { ...proxy, bridge: `${home}/bridge.sock` });
await compare("proxy-tcp", { ...proxy, gateway: "http://host.internal:54001" });
await compare("global", { ...proxy, plan: { ...plan, id: AppId.make("global") }, ssh_host: true });
function edit(app: AppPlan, change: (service: ServicePlan) => ServicePlan): AppPlan {
  return {
    ...app,
    services: Object.fromEntries(Object.values(app.services).map((s) => [s.name, change(s)])),
  };
}
const disabled = edit(plan, (s) => ({
  ...s,
  extensions: Object.fromEntries(
    Object.entries(s.extensions).filter(
      ([name]) => name !== "@lando/core/ssh-agent" && name !== "@lando/core/service-features",
    ),
  ),
}));
await compare("disabled", { ...proxy, plan: disabled, ssh_host: true, ssh_socket: `${home}/absent` });
const forwarding = edit(plan, (s) =>
  s.name === "web"
    ? {
        ...s,
        extensions: { ...s.extensions, "@lando/core/gpg-agent": { forward: true } },
      }
    : s,
);
const gpgCase = { ...proxy, plan: forwarding, gpg_forward: true, ssh_host: true };
await compare("gpg-disabled", { ...proxy, plan: forwarding });
await compare("gpg-restricted", { ...gpgCase, gpg_socket: `${home}/gnupg/S.gpg-agent.extra` });
await compare(
  "gpg-unrestricted",
  { ...gpgCase, gpg_socket: `${home}/gnupg/S.gpg-agent` },
  "unrestricted-socket",
);
await compare("gpg-missing", { ...gpgCase, gpg_socket: `${home}/absent` }, "socket-missing");
const debugging = edit(plan, (s) =>
  s.name === "web"
    ? {
        ...s,
        environment: {
          ...s.environment,
          LANDO_HOST_PROXY_TOKEN: "canary-token",
          LANDO_HOST_PROXY_SESSION: "canary-session",
        },
        hostAliases: [...s.hostAliases, { hostname: "debugger.lando.internal", ip: "host-gateway" }],
      }
    : s,
);
await compare("debugger-canary", { ...proxy, plan: debugging, debugger_host: "192.0.2.42" });
for (const target of [
  "/etc/ssh",
  "/usr/local/bin",
  "/run/lando/ssh-agent",
  "/usr/local/bin/lando",
  "/run/lando/gpg-agent",
]) {
  const mounted = edit(forwarding, (s) =>
    s.name === "web"
      ? {
          ...s,
          mounts: [
            ...s.mounts,
            { type: "volume", store: "user-store", target: PortablePath.make(target), readOnly: false },
          ],
        }
      : s,
  );
  const covered = target === "/etc/ssh" || target === "/usr/local/bin";
  await compare(
    target,
    { ...gpgCase, plan: mounted, gpg_socket: `${home}/gnupg/S.gpg-agent.extra` },
    covered ? undefined : "collision",
  );
}
console.log(`Configuration projections/refusals: ${passed - recipePasses}/${passed + failed - ids.length}`);
if (failed) process.exitCode = 1;
