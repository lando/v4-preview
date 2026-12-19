import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { COMMAND_SUPERVISION_EXTENSION_KEY } from "@lando/container-runtime/command-supervision";
import { type ProviderCapabilities, ServiceName } from "@lando/sdk/schema";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { Effect, Result } from "effect";
import * as PluginRegistryLayer from "../../src/plugins/registry.ts";
import { compileTestLandofile } from "../compiled-landofile.ts";
import { planApp } from "../plan-app.ts";
import { withAppRoot } from "../provenance-support.ts";

/** A provider that realizes the knob, and the same provider after it withholds it. */
const realized = (): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native",
  composeKnobs: { supported: ["deploy.resources"] },
});

const withholding = (): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native",
  composeKnobs: {
    supported: [],
    withheld: [
      {
        key: "deploy.resources",
        remediation: "Start the Lando runtime in a delegated systemd user scope.",
      },
    ],
  },
});

const resourceLimited = (root: string) =>
  withAppRoot(
    {
      name: "plan-purpose",
      services: {
        [ServiceName.make("web")]: {
          type: "compose",
          image: "alpine:3.22",
          home: false,
          deploy: { resources: { limits: { memory: "1g" } } },
        },
      },
    },
    root,
  );

const projectUserApp = (root: string) =>
  withAppRoot(
    {
      name: "plan-purpose",
      services: {
        [ServiceName.make("web")]: {
          type: "compose",
          image: "alpine:3.22",
          home: false,
          projectUser: "1000:1000",
        },
      },
    },
    root,
  );

/** A plan asking for both a withheld Compose knob and a published host port. */
const knobAndPortApp = (root: string) =>
  withAppRoot(
    {
      name: "plan-purpose",
      services: {
        [ServiceName.make("web")]: {
          type: "compose",
          image: "alpine:3.22",
          home: false,
          ports: ["13188:3188"],
          deploy: { resources: { limits: { memory: "1g" } } },
        },
      },
    },
    root,
  );

/** A supervised service whose stop signal the helper cannot deliver to it. */
const undeliverableStopSignal = (root: string) =>
  withAppRoot(
    {
      name: "plan-purpose",
      services: {
        [ServiceName.make("web")]: {
          type: "python:3.12",
          home: false,
          command: "python -m http.server",
          stop_signal: "SIGCHLD",
        },
      },
    },
    root,
  );

const stopKnobs = (): ProviderCapabilities => ({
  ...TestRuntimeProvider.capabilities,
  composeSpec: "native",
  composeKnobs: { supported: ["stop_signal"] },
});

const plan = async (
  capabilities: ProviderCapabilities,
  fixture: (root: string) => object,
  purpose?: "create" | "existing",
) => {
  const root = await mkdtemp(join(tmpdir(), "lando-plan-purpose-"));
  try {
    return await Effect.runPromise(
      compileTestLandofile(fixture(root), root).pipe(
        Effect.flatMap((landofile) =>
          planApp(
            { landofile, providerCapabilities: capabilities, ...(purpose === undefined ? {} : { purpose }) },
            PluginRegistryLayer.layer,
          ),
        ),
        Effect.result,
      ),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
};

describe("plan purpose", () => {
  test("a create-purpose plan fails while the provider withholds a Compose knob", async () => {
    // Given an app started while its provider realized deploy.resources, and a provider that now withholds it
    // When the app is planned for creation
    const result = await plan(withholding(), resourceLimited);
    // Then the create request it would send is refused
    expect(result).toMatchObject({
      failure: { _tag: "CapabilityError", capability: "composeSpec", key: "deploy.resources" },
    });
  });

  test("an existing-purpose plan derives the app while the provider withholds a Compose knob", async () => {
    // Given a provider that realizes the knob, so the fixture is otherwise sound
    const realizedPlan = await plan(realized(), resourceLimited, "existing");
    expect(Result.isSuccess(realizedPlan)).toBe(true);
    // When the same app is planned for containers that already exist while the knob is withheld
    const result = await plan(withholding(), resourceLimited, "existing");
    // Then planning derives the same services
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) expect(Object.keys(result.success.services)).toEqual(["web"]);
  });

  test("a plan with two creation-only violations reports them in the admission's order", async () => {
    // Given a plan that asks for both a withheld Compose knob and a host port this provider cannot
    // publish, and a provider that realizes the knob
    const unpublished = { ...TestRuntimeProvider.capabilities, hostPortPublish: "none" as const };
    // When the app is planned for creation
    const result = await plan(unpublished, knobAndPortApp);
    // Then publication is reported first, as it was before the admission was one function
    expect(result).toMatchObject({
      failure: { _tag: "PublicationUnsupportedError", capability: "hostPortPublish" },
    });
  });

  test("the same plan reports its withheld Compose knob once ports can publish", async () => {
    // Given the same plan under a provider that publishes host ports
    // When the app is planned for creation
    const result = await plan(TestRuntimeProvider.capabilities, knobAndPortApp);
    // Then the knob the provider withholds is the remaining refusal
    expect(result).toMatchObject({
      failure: { _tag: "CapabilityError", capability: "composeSpec", key: "deploy.resources" },
    });
  });

  test("an existing-purpose plan still refuses a project user the provider cannot realize", async () => {
    // Given a provider that cannot map a project user and a service that authors one
    // When the app is planned for containers that already exist
    const result = await plan(TestRuntimeProvider.capabilities, projectUserApp, "existing");
    // Then the refusal stands, because the command identity is a plan field
    expect(result).toMatchObject({
      failure: { _tag: "CapabilityError", capability: "projectUserMapping" },
    });
  });

  test("an existing-purpose plan derives a supervised service whose stop signal cannot be delivered", async () => {
    // Given a supervised service authored with SIGCHLD as its stop signal
    // When the app is planned for containers that already exist
    const result = await plan(stopKnobs(), undeliverableStopSignal, "existing");
    // Then planning derives the supervised service, because no container is created with that signal
    expect(Result.isSuccess(result)).toBe(true);
    if (Result.isSuccess(result)) {
      expect(result.success.services[ServiceName.make("web")]?.extensions).toMatchObject({
        [COMMAND_SUPERVISION_EXTENSION_KEY]: "service-run",
      });
    }
  });

  test("a create-purpose plan refuses a supervised stop signal at its authored field", async () => {
    // Given the same supervised service
    // When the app is planned for creation
    const result = await plan(stopKnobs(), undeliverableStopSignal, "create");
    // Then the refusal names the Landofile field the author has to correct
    expect(result).toMatchObject({
      failure: {
        _tag: "LandofileValidationError",
        issues: [expect.objectContaining({ path: ["services", "web", "stop_signal"] })],
      },
    });
  });
});
