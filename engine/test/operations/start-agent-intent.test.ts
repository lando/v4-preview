import { expect, test } from "bun:test";
import {
  ConfigError,
  GpgAgentTransportError,
  HostApprovalRequiredError,
  LandofileParseError,
  SshAgentTransportError,
} from "@lando/sdk/errors";
import { AbsolutePath, GlobalConfig } from "@lando/sdk/schema";
import { ConfigService, LandofileService, StateStore } from "@lando/sdk/services";
import { makeTestStateStore } from "@lando/state-store/testing";
import { Effect, Layer, Result, Schema } from "effect";
import { type ResolvedAppTarget, userAppRef } from "../../src/landofile/app-resolution.ts";
import { resolveStartAgentIntent } from "../../src/operations/start-agent-intent.ts";
import { resolveStartGpgAgentIntent } from "../../src/operations/start-gpg-agent-intent.ts";
import { resolveStartSshAgentIntent } from "../../src/operations/start-ssh-agent-intent.ts";
import { projectApprovalLayer } from "../../src/project-approval/authorize.ts";
import { requireProjectExposures } from "../../src/project-approval/exposure.ts";
import { gpgAgentPlanExtension, resolveGpgAgentIntent } from "../../src/subsystems/gpg-agent/intent.ts";
import { gpgAgentEligibleServices } from "../../src/subsystems/gpg-agent/overlay.ts";
import { resolveSshAgentIntent, sshAgentPlanExtension } from "../../src/subsystems/ssh/intent.ts";
import { sshAgentEligibleServices } from "../../src/subsystems/ssh-agent/overlay.ts";
import { approvedToolingFixture } from "../_support/project-tooling-approval.ts";
import { literalTestLandofile } from "../compiled-landofile.ts";
import { plan } from "../subsystems/gpg-agent/fixture.ts";

const ssh = resolveStartAgentIntent({
  label: "SSH",
  agent: "ssh",
  usesHost: (intent) => intent.mode === "host",
  error: SshAgentTransportError,
  eligibleServices: sshAgentEligibleServices,
  planExtension: sshAgentPlanExtension,
  fallbackLandofile: (extension) => ({ sshAgent: { sidecar: extension.mode !== "host" } }),
  resolveIntent: resolveSshAgentIntent,
});
const gpg = resolveStartAgentIntent({
  label: "GPG",
  agent: "gpg",
  usesHost: (intent) => intent.forward,
  error: GpgAgentTransportError,
  eligibleServices: gpgAgentEligibleServices,
  planExtension: gpgAgentPlanExtension,
  fallbackLandofile: (extension) => ({ gpgAgent: { forward: extension.forward } }),
  resolveIntent: resolveGpgAgentIntent,
});
type Intent = Effect.Success<ReturnType<typeof ssh>> | Effect.Success<ReturnType<typeof gpg>>;
type ResolveIntent = (
  target: ResolvedAppTarget,
) => Effect.Effect<Intent, SshAgentTransportError | GpgAgentTransportError | HostApprovalRequiredError>;
const cases: readonly {
  readonly label: "SSH" | "GPG";
  readonly resolve: ResolveIntent;
  readonly existing: ResolveIntent;
  readonly defaults: Intent;
  readonly configured: Intent;
}[] = [
  {
    label: "SSH",
    resolve: ssh,
    existing: resolveStartSshAgentIntent,
    defaults: { mode: "sidecar" },
    configured: { mode: "host", socket: "/app/agent" },
  },
  {
    label: "GPG",
    resolve: gpg,
    existing: resolveStartGpgAgentIntent,
    defaults: { forward: false },
    configured: { forward: true, socket: "/app/agent" },
  },
];
const landofile = literalTestLandofile({
  name: "agent",
  services: {},
  sshAgent: { sidecar: false, socket: "/app/agent" },
  gpgAgent: { forward: true, socket: "/app/agent" },
});
const globalConfig = Schema.decodeUnknownSync(GlobalConfig)({
  sshAgent: { sidecar: true, socket: "/global/agent" },
  gpgAgent: { forward: false, socket: "/global/agent" },
});
const eligiblePlan = {
  ...plan,
  root: AbsolutePath.make(process.cwd()),
  services: Object.fromEntries(
    Object.entries(plan.services).map(([name, service]) => [
      name,
      {
        ...service,
        extensions: { "@lando/core/ssh-agent": { mode: "host" }, "@lando/core/gpg-agent": { forward: true } },
      },
    ]),
  ),
};
const target: ResolvedAppTarget = {
  plan: eligiblePlan,
  root: eligiblePlan.root,
  app: userAppRef(eligiblePlan),
};
const loadFailure = new LandofileParseError({
  message: "invalid",
  filePath: ".lando.yml",
  line: undefined,
  column: undefined,
  remediation: "Correct the YAML syntax in .lando.yml.",
});

const withApprovedSyntheticAgent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(approvedToolingFixture(eligiblePlan.root)));

for (const agent of cases) {
  test(`${agent.label} checks the selected host socket at start and exempts managed defaults`, async () => {
    const store = makeTestStateStore().service;
    const field = agent.label === "SSH" ? "sshAgent" : "gpgAgent";
    const approving = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provide(projectApprovalLayer(undefined, () => Effect.succeed(true))),
        Effect.provideService(StateStore, store),
      );
    // The start asks when it plans the app, so by now a yes comes too late.
    const resolve = (context: typeof landofile) =>
      approving(agent.existing({ ...target, landofile: context }));
    const denied = await Effect.runPromise(Effect.flip(resolve(landofile)));
    expect(denied).toBeInstanceOf(HostApprovalRequiredError);
    if (denied._tag === "HostApprovalRequiredError")
      expect(denied.items[0]).toMatchObject({ kind: "agent-forwarding", path: [field, expect.any(String)] });
    await Effect.runPromise(
      approving(
        requireProjectExposures(
          { landofile, plan: eligiblePlan, agent: agent.label === "SSH" ? "ssh" : "gpg" },
          "ask",
        ),
      ),
    );
    expect(await Effect.runPromise(resolve(landofile))).toEqual(agent.configured);
    const modified = literalTestLandofile({
      ...landofile.document,
      [field]: { ...landofile.document[field], socket: "/app/other-inert-agent" },
    });
    expect(await Effect.runPromise(Effect.flip(resolve(modified)))).toBeInstanceOf(HostApprovalRequiredError);
    const defaults = literalTestLandofile({ name: "managed-agent-defaults", services: {} });
    expect(await Effect.runPromise(resolve(defaults))).toEqual(agent.defaults);
  });

  test(`${agent.label} reloads an absent target Landofile before resolving intent`, async () => {
    // Given
    const calls: string[] = [];
    const layer = Layer.mergeAll(
      Layer.succeed(LandofileService, {
        discover: Effect.sync(() => {
          calls.push("load");
          return landofile;
        }),
      }),
      Layer.succeed(ConfigService, {
        load: Effect.sync(() => {
          calls.push("config");
          return globalConfig;
        }),
        get: (key) => Effect.succeed(globalConfig[key]),
      }),
    );
    // When
    const actual = await Effect.runPromise(
      withApprovedSyntheticAgent(agent.resolve(target).pipe(Effect.provide(layer))),
    );
    // Then
    expect(actual).toEqual(agent.configured);
    expect(calls).toEqual(["load", "config"]);
    expect(actual).toEqual(
      await Effect.runPromise(withApprovedSyntheticAgent(agent.existing(target).pipe(Effect.provide(layer)))),
    );
  });

  test(`${agent.label} maps reload failures to its broker error`, async () => {
    // Given
    const layer = Layer.succeed(LandofileService, { discover: Effect.fail(loadFailure) });
    // When
    const result = await Effect.runPromise(agent.resolve(target).pipe(Effect.provide(layer), Effect.result));
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: `${agent.label === "SSH" ? "Ssh" : "Gpg"}AgentTransportError`,
        stage: "broker",
        cause: loadFailure,
        message: `Unable to resolve the current ${agent.label} agent configuration.`,
        remediation: "Fix the app Landofile and retry lando start.",
      });
  });

  test(`${agent.label} uses a supplied Landofile without reloading it`, async () => {
    // Given
    const layer = Layer.succeed(LandofileService, { discover: Effect.die("Unexpected reload") });
    // When
    const actual = await Effect.runPromise(
      withApprovedSyntheticAgent(agent.resolve({ ...target, landofile }).pipe(Effect.provide(layer))),
    );
    // Then
    expect(actual).toEqual(agent.configured);
  });

  test(`${agent.label} maps global configuration failures to its broker error`, async () => {
    // Given
    const layer = Layer.effect(
      ConfigService,
      Effect.fail(
        new ConfigError({ message: "invalid", remediation: "Injected config failure for agent intent." }),
      ),
    );
    // When
    const result = await Effect.runPromise(
      agent.resolve({ ...target, landofile }).pipe(Effect.provide(layer), Effect.result),
    );
    // Then
    expect(Result.isFailure(result)).toBe(true);
    if (Result.isFailure(result))
      expect(result.failure).toMatchObject({
        _tag: "ConfigError",
        message: "invalid",
      });
  });

  test(`${agent.label} refuses host forwarding from its plan extension when reload is unavailable`, async () => {
    // Given
    const extended = {
      ...target,
      plan: {
        ...eligiblePlan,
        extensions: { "@lando/core/ssh-agent": { mode: "host" }, "@lando/core/gpg-agent": { forward: true } },
      },
    };
    // When
    const refusal = await Effect.runPromise(Effect.flip(withApprovedSyntheticAgent(agent.resolve(extended))));
    // Then
    expect(refusal).toBeInstanceOf(HostApprovalRequiredError);
  });

  for (const kind of ["global", "ineligible"] as const) {
    test(`${agent.label} returns its default without loading configuration for ${kind} targets`, async () => {
      // Given
      const selected: ResolvedAppTarget =
        kind === "global"
          ? { ...target, app: { kind: "global", id: "global", root: target.root } }
          : { ...target, plan: { ...eligiblePlan, services: {} } };
      const layer = Layer.mergeAll(
        Layer.succeed(LandofileService, { discover: Effect.die("Unexpected Landofile load") }),
        Layer.succeed(ConfigService, {
          load: Effect.die("Unexpected config load"),
          get: () => Effect.die("Unexpected get"),
        }),
      );
      // When
      const actual = await Effect.runPromise(agent.resolve(selected).pipe(Effect.provide(layer)));
      // Then
      expect(actual).toEqual(agent.defaults);
      expect(actual).toEqual(await Effect.runPromise(agent.existing(selected).pipe(Effect.provide(layer))));
    });
  }
}
