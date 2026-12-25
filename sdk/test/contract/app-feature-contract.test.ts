import { describe, expect, test } from "bun:test";
import { appFeatureServiceView, appFeatureUndeclaredMutationError } from "@lando/sdk/app-features";
import { PortablePath } from "@lando/sdk/schema";
import type { AppFeatureDefinition, ClonedServiceRequest } from "@lando/sdk/services";
import { type AppFeatureContractHarness, ContractFailure, runAppFeatureContract } from "@lando/sdk/test";
import { Cause, Duration, Effect, Option, Redacted } from "effect";

type DeclareEndpoints = NonNullable<AppFeatureDefinition["declareEndpoints"]>;

const services: AppFeatureContractHarness["services"] = [
  { serviceName: "php", serviceType: "php", framework: "drupal" },
  { serviceName: "node", serviceType: "node" },
];

const expectAppFeatureFailure = async (
  harness: AppFeatureContractHarness,
  assertion: string,
): Promise<ContractFailure> => {
  const result = await Effect.runPromiseExit(runAppFeatureContract(harness));

  expect(result._tag).toBe("Failure");
  if (result._tag !== "Failure") throw new Error("expected a contract failure");
  expect(result.cause.reasons).toHaveLength(1);
  const reason = result.cause.reasons[0];
  if (reason === undefined) throw new Error("expected a failure reason");
  expect(Cause.isFailReason(reason)).toBe(true);
  if (!Cause.isFailReason(reason)) throw new Error("expected a fail reason");
  expect(reason.error).toBeInstanceOf(ContractFailure);
  expect(reason.error._tag).toBe("ContractFailure");
  expect(reason.error.assertion).toBe(assertion);
  return reason.error;
};

const expectDeclarationFailure = (declareEndpoints: DeclareEndpoints, assertion: string) =>
  expectAppFeatureFailure(
    {
      feature: {
        id: "declaration",
        priority: 100,
        selectors: { types: ["php"] },
        declareEndpoints,
        apply: () => Effect.void,
      },
      services: [
        {
          serviceName: "php",
          serviceType: "php",
          connection: {
            family: "postgres",
            port: 5432,
            creds: { user: "app", password: "secret", database: "app" },
          },
        },
        { serviceName: "node", serviceType: "node" },
      ],
    },
    assertion,
  );

describe("runAppFeatureContract", () => {
  test.each(["config", "normalizedConfig", "connection", "primary", "featureIds"] as const)(
    "rejects declaration mutation of %s",
    async (field) => {
      // Given
      const declare: DeclareEndpoints = (ctx) =>
        Effect.sync(() => {
          const service = ctx.selected[0];
          if (service === undefined) throw new Error("Missing selected fixture service");
          switch (field) {
            case "config":
              Object.assign(ctx.config, { port: 9000 });
              break;
            case "normalizedConfig":
              Object.assign(service.normalizedConfig, { port: 9000 });
              break;
            case "connection":
              if (service.connection === undefined) throw new Error("Missing fixture connection");
              Object.assign(service.connection.creds, { user: "changed" });
              break;
            case "primary":
              Object.assign(service, { primary: true });
              break;
            case "featureIds":
              (service.featureIds as string[]).push("changed");
              break;
            default:
              field satisfies never;
          }
          return { php: [{ kind: "internal" as const, protocol: "http" as const, port: 8080 }] };
        });
      // When / Then
      const failure = await expectDeclarationFailure(declare, "endpoint declaration succeeds");
      expect(String(failure.details)).toContain("TypeError");
    },
  );

  test("rejects input mutation on the repeated declaration invocation", async () => {
    // Given
    let invocation = 0;
    const declare: DeclareEndpoints = (ctx) =>
      Effect.sync(() => {
        if (++invocation === 2) Object.assign(ctx.config, { port: 9000 });
        return { php: [{ kind: "internal" as const, protocol: "http" as const, port: 8080 }] };
      });
    // When / Then
    const failure = await expectDeclarationFailure(declare, "endpoint declaration succeeds");
    expect(String(failure.details)).toContain("TypeError");
  });

  test("rejects schema-invalid app endpoint publication", async () => {
    // Given
    const declare: DeclareEndpoints = () =>
      Effect.succeed({
        php: [{ kind: "published", protocol: "http", port: 8080, publication: { hostPort: 0 } }],
      });
    // When / Then
    await expectDeclarationFailure(declare, "app feature endpoint declarations match EndpointDeclaration");
  });

  test("rejects app declaration realization metadata", async () => {
    // Given
    const declare: DeclareEndpoints = () =>
      Effect.succeed({ php: [{ kind: "internal", protocol: "http", port: 8080, realization: "host" }] });
    // When / Then
    await expectDeclarationFailure(declare, "app feature endpoint declarations match EndpointDeclaration");
  });

  test.each(["throw", "defect"] as const)(
    "reports an app declaration %s as ContractFailure",
    async (failure) => {
      // Given
      const declare: DeclareEndpoints = () => {
        if (failure === "throw") throw new Error("Declaration fixture failure");
        return Effect.die("Declaration fixture defect");
      };
      // When / Then
      await expectDeclarationFailure(declare, "endpoint declaration succeeds");
    },
  );
  test("accepts declaration-only app features without application mutators", async () => {
    // Given
    const feature: AppFeatureDefinition = {
      id: "declared-listener",
      priority: 100,
      selectors: { types: ["php"] },
      declareEndpoints: (ctx) => {
        expect("forEachMutable" in ctx).toBe(false);
        return Effect.succeed({ php: [{ kind: "internal", protocol: "http", port: 8080 }] });
      },
      apply: () => Effect.void,
    };
    // When
    const result = await Effect.runPromiseExit(runAppFeatureContract({ feature, services }));
    // Then
    expect(result._tag).toBe("Success");
  });

  test.each([{}, { php: [] }] as const)(
    "accepts an expected active no-op with empty declarations %j",
    async (declarations) => {
      // Given an active feature that selects php but has nothing to contribute
      const feature: AppFeatureDefinition = {
        id: "conditional",
        priority: 100,
        activatedBy: { services: { type: "php" } },
        selectors: { types: ["php"] },
        declareEndpoints: () => Effect.succeed(declarations),
        apply: () => Effect.void,
      };
      // When / Then
      expect(
        await Effect.runPromiseExit(runAppFeatureContract({ feature, services, outcome: "active-no-op" })),
      ).toMatchObject({ _tag: "Success" });
      await expectAppFeatureFailure(
        { feature, services },
        "app feature mutates at least one selected service draft, queues a clone, or declares an endpoint",
      );
      await expectAppFeatureFailure(
        { feature, services: [{ serviceName: "node", serviceType: "node" }], outcome: "active-no-op" },
        "app feature activation matches at least one seeded service",
      );
    },
  );

  test("rejects contributions in an expected active no-op", async () => {
    const feature: AppFeatureDefinition = {
      id: "unexpected-contribution",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((service) => service.addEnv("X", "1"))),
    };
    await expectAppFeatureFailure(
      { feature, services, outcome: "active-no-op" },
      "active no-op feature makes no contributions",
    );
  });

  test("rejects an endpoint-only contribution in an expected active no-op", async () => {
    const feature: AppFeatureDefinition = {
      id: "unexpected-endpoint",
      priority: 100,
      selectors: { types: ["php"] },
      declareEndpoints: () => Effect.succeed({ php: [{ kind: "internal", protocol: "http", port: 8080 }] }),
      apply: () => Effect.void,
    };
    await expectAppFeatureFailure(
      { feature, services, outcome: "active-no-op" },
      "active no-op feature makes no contributions",
    );
  });

  test("rejects a clone contribution in an expected active no-op", async () => {
    const feature: AppFeatureDefinition = {
      id: "unexpected-clone",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => ctx.addClonedService({ from: "php", name: "php-companion", command: ["true"] })),
    };
    await expectAppFeatureFailure(
      { feature, services, outcome: "active-no-op" },
      "active no-op feature makes no contributions",
    );
  });

  test("rejects an active no-op that mutates only on replay", async () => {
    let calls = 0;
    const feature: AppFeatureDefinition = {
      id: "unstable-no-op",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          if (++calls === 2) ctx.forEachMutable((service) => service.addEnv("X", "1"));
        }),
    };
    await expectAppFeatureFailure(
      { feature, services, outcome: "active-no-op" },
      "app feature service mutations are replay-safe",
    );
  });

  test("rejects service mutations that change on replay", async () => {
    // Given a feature whose environment value changes each time it is applied
    let calls = 0;
    const feature: AppFeatureDefinition = {
      id: "drifting-env",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          calls += 1;
          ctx.forEachMutable((service) => service.addEnv("X", String(calls)));
        }),
    };
    // When / Then
    await expectAppFeatureFailure({ feature, services }, "app feature service mutations are replay-safe");
  });

  test("rejects unstable app endpoint declarations", async () => {
    // Given
    let port = 8080;
    const declare: DeclareEndpoints = () =>
      Effect.sync(() => ({ php: [{ kind: "internal", protocol: "http", port: port++ }] }));
    // When / Then
    await expectDeclarationFailure(declare, "app feature endpoint declarations are deterministic");
  });

  test("rejects app endpoint declarations for unselected services", async () => {
    // Given
    const declare: DeclareEndpoints = () =>
      Effect.succeed({ node: [{ kind: "internal", protocol: "http", port: 8080 }] });
    // When / Then
    await expectDeclarationFailure(declare, "app feature declares endpoints only for selected services");
  });
  test("passes for a Mailpit-style feature selecting php and injecting SMTP env", async () => {
    const mailpit: AppFeatureDefinition = {
      id: "mailpit.smtp",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      selectors: { types: ["php"] },
      requires: { globalServices: ["mailpit"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.addEnv("MAIL_HOST", "mailpit.global.internal");
            service.addEnv("MAIL_PORT", "1025");
          });
        }),
    };

    const result = await Effect.runPromiseExit(runAppFeatureContract({ feature: mailpit, services }));

    expect(result._tag).toBe("Success");
  });

  test("passes for a feature that mutates only non-env fields", async () => {
    const commandOnly: AppFeatureDefinition = {
      id: "command-only",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => service.setCommand(["sleep", "infinity"]));
        }),
    };

    const result = await Effect.runPromiseExit(runAppFeatureContract({ feature: commandOnly, services }));

    expect(result._tag).toBe("Success");
  });

  test("fails when a feature inspects provider capabilities", async () => {
    const leaky: AppFeatureDefinition = {
      id: "capability-leak",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          void (ctx as unknown as { capabilities?: unknown }).capabilities;
          ctx.forEachMutable((service) => service.addEnv("X", "1"));
        }),
    };

    await expectAppFeatureFailure(
      { feature: leaky, services },
      "app feature does not inspect provider capabilities",
    );
  });

  test("fails when a feature writes divergent values to the same env key", async () => {
    const divergent: AppFeatureDefinition = {
      id: "divergent",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.addEnv("K", "one");
            service.addEnv("K", "two");
          });
        }),
    };

    await expectAppFeatureFailure(
      { feature: divergent, services },
      "app feature mutations are idempotent (no divergent writes)",
    );
  });

  test("fails when selectors match no seeded service", async () => {
    const unmatched: AppFeatureDefinition = {
      id: "unmatched",
      priority: 100,
      selectors: { types: ["mysql"] },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((service) => service.addEnv("X", "1"))),
    };

    await expectAppFeatureFailure(
      { feature: unmatched, services },
      "app feature selectors match at least one service draft",
    );
  });

  test("passes as a verified no-op when activation matches no seeded service", async () => {
    const inactive: AppFeatureDefinition = {
      id: "inactive-mailpit",
      priority: 100,
      activatedBy: { services: { type: "python" } },
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => service.addEnv("SHOULD_NOT_MUTATE", "1"));
        }),
    };

    const result = await Effect.runPromiseExit(
      runAppFeatureContract({ feature: inactive, services, outcome: "inactive" }),
    );

    expect(result._tag).toBe("Success");
    await expectAppFeatureFailure(
      { feature: inactive, services },
      "app feature activation matches at least one seeded service",
    );
  });

  test("rejects an expected inactive outcome when activation matches a seeded service", async () => {
    // Given a feature with no trigger, which every seeded service activates
    const feature: AppFeatureDefinition = {
      id: "always-active",
      priority: 100,
      selectors: { types: ["php"] },
      apply: () => Effect.void,
    };
    // When / Then
    await expectAppFeatureFailure(
      { feature, services, outcome: "inactive" },
      "app feature activation matches no seeded service",
    );
  });

  test("fails when inactive feature declares malformed global service requirements", async () => {
    const inactive = {
      id: "inactive-malformed-requires",
      priority: 100,
      activatedBy: { services: { type: "python" } },
      selectors: { types: ["php"] },
      requires: { globalServices: [""] },
      apply: () => Effect.void,
    } as unknown as AppFeatureDefinition;

    await expectAppFeatureFailure(
      { feature: inactive, services, outcome: "inactive" },
      "app feature requires.globalServices entries are non-empty ids",
    );
  });
});

describe("runAppFeatureContract clones", () => {
  test("seeds extra normalizedConfig fields and exposes recorded clone requests", async () => {
    // Given a feature that only clones when the seeded config carries its image.
    const recorded: Array<ClonedServiceRequest> = [];
    const feature: AppFeatureDefinition = {
      id: "clone-recorder",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          if (ctx.selected[0]?.normalizedConfig.image !== "acme/php:8.3") return;
          ctx.addClonedService({ from: "php", name: "php-schedule", command: ["true"] });
        }),
    };

    // When
    const result = await Effect.runPromise(
      runAppFeatureContract({
        feature,
        services: [{ serviceName: "php", serviceType: "php", normalizedConfig: { image: "acme/php:8.3" } }],
        onRecordedClones: (clones) => recorded.push(...clones),
      }),
    );

    // Then
    expect(result).toBeUndefined();
    expect(recorded).toEqual([{ from: "php", name: "php-schedule", command: ["true"] }]);
  });

  test("rejects a clone whose parent is not one of the selected services", async () => {
    await expectAppFeatureFailure(
      {
        feature: {
          id: "clone-unselected",
          priority: 100,
          selectors: { types: ["php"] },
          apply: (ctx) =>
            Effect.sync(() => {
              ctx.addClonedService({ from: "node", name: "node-schedule", command: ["true"] });
            }),
        },
        services,
      },
      "app feature clones only selected services",
    );
  });

  test("rejects clone requests that differ across a replay", async () => {
    // Given an apply whose clone name depends on how often it ran.
    let invocations = 0;
    const feature: AppFeatureDefinition = {
      id: "clone-unstable",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          invocations += 1;
          ctx.addClonedService({
            from: "php",
            name: invocations === 1 ? "php-first" : "php-second",
            command: ["true"],
          });
        }),
    };

    // When / Then
    await expectAppFeatureFailure({ feature, services }, "app feature clone requests are replay-safe");
  });
});

describe("runAppFeatureContract shared selection", () => {
  test("selects services through fromConfig using the supplied env snapshot and feature config", async () => {
    // Given a feature whose only selector reads the environment and its configuration
    const feature: AppFeatureDefinition = {
      id: "from-config",
      priority: 100,
      selectors: { fromConfig: "{{ vars.pick == env.TARGET ? [env.TARGET] : [] }}" },
      apply: (ctx) => Effect.sync(() => ctx.forEachMutable((service) => service.addEnv("SELECTED", "1"))),
    };

    // When
    const result = await Effect.runPromiseExit(
      runAppFeatureContract({ feature, services, env: { TARGET: "node" }, config: { pick: "node" } }),
    );

    // Then
    expect(result._tag).toBe("Success");
  });

  test("reports a fromConfig parse failure as a ContractFailure naming the selector error", async () => {
    // Given
    const feature: AppFeatureDefinition = {
      id: "from-config-parse",
      priority: 100,
      selectors: { fromConfig: "{{ " },
      apply: () => Effect.void,
    };

    // When
    const failure = await expectAppFeatureFailure(
      { feature, services },
      "app feature selectors evaluate to service names",
    );

    // Then
    expect(failure.details).toMatchObject({ message: "fromConfig selector failed to parse: {{ " });
  });

  test("reports a fromConfig result that is not a string[] as a ContractFailure", async () => {
    // Given a selector expression that evaluates to one string, not a list
    const feature: AppFeatureDefinition = {
      id: "from-config-shape",
      priority: 100,
      selectors: { fromConfig: "{{ env.TARGET }}" },
      apply: () => Effect.void,
    };

    // When
    const failure = await expectAppFeatureFailure(
      { feature, services, env: { TARGET: "php" } },
      "app feature selectors evaluate to service names",
    );

    // Then
    expect(failure.details).toMatchObject({
      message: "fromConfig selector must yield a string[] of service names: {{ env.TARGET }}",
    });
  });

  test("exposes seeded resolution metadata to the applied feature", async () => {
    // Given a service carrying immutable service-type resolution facts
    let observed: unknown;
    const feature: AppFeatureDefinition = {
      id: "resolution-metadata",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          observed = ctx.selected[0]?.resolutionMetadata;
          ctx.forEachMutable((service) => service.setUser("1000"));
        }),
    };

    // When
    const result = await Effect.runPromiseExit(
      runAppFeatureContract({
        feature,
        services: [
          { serviceName: "php", serviceType: "php", resolutionMetadata: { "example/owner": "plugin" } },
        ],
      }),
    );

    // Then
    expect(result._tag).toBe("Success");
    expect(observed).toEqual({ "example/owner": "plugin" });
  });
});

describe("runAppFeatureContract shared mutation ledger", () => {
  test("rejects a divergent setCommand within one pass", async () => {
    // Given a selected service written two different command values
    const feature: AppFeatureDefinition = {
      id: "divergent-command",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.setCommand(["serve", "one"]);
            service.setCommand(["serve", "two"]);
          });
        }),
    };

    // When / Then
    await expectAppFeatureFailure(
      { feature, services },
      "app feature mutations are idempotent (no divergent writes)",
    );
  });

  test("rejects setCommand with differing projectUser options within one pass", async () => {
    const feature: AppFeatureDefinition = {
      id: "divergent-command-project-user",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.setCommand(["serve"], { projectUser: true });
            service.setCommand(["serve"]);
          });
        }),
    };

    await expectAppFeatureFailure(
      { feature, services },
      "app feature mutations are idempotent (no divergent writes)",
    );
  });

  test("treats omitted, undefined, and runtime false projectUser as equal in setCommand", async () => {
    const feature: AppFeatureDefinition = {
      id: "equivalent-command-project-user",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => {
            service.setCommand(["serve"]);
            service.setCommand(["serve"], {});
            Reflect.apply(service.setCommand, service, [["serve"], { projectUser: false }]);
          });
        }),
    };

    await expect(Effect.runPromise(runAppFeatureContract({ feature, services }))).resolves.toBeUndefined();
  });

  test("rejects non-env mutation arguments that change on replay", async () => {
    // Given an apply whose mount source depends on how often it ran
    let invocations = 0;
    const feature: AppFeatureDefinition = {
      id: "drifting-mount",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          invocations += 1;
          ctx.forEachMutable((service) =>
            service.addMount({
              type: "bind",
              source: `/host/${invocations}`,
              target: PortablePath.make("/app"),
              readOnly: false,
            }),
          );
        }),
    };

    // When / Then
    await expectAppFeatureFailure({ feature, services }, "app feature service mutations are replay-safe");
  });

  test("does not call apply or declareEndpoints for an inactive feature", async () => {
    // Given a feature planning never activates for the seeded services
    const feature: AppFeatureDefinition = {
      id: "inactive-hooks",
      priority: 100,
      activatedBy: { services: { type: "python" } },
      selectors: { types: ["php"] },
      declareEndpoints: () => Effect.die("declareEndpoints must not run"),
      apply: () => Effect.die("apply must not run"),
    };

    // When
    const result = await Effect.runPromiseExit(
      runAppFeatureContract({ feature, services, outcome: "inactive" }),
    );

    // Then
    expect(result._tag).toBe("Success");
  });

  test("rejects mutator arguments shared and mutated between passes", async () => {
    // Given one argv array the feature rewrites after each pass records it
    const argv = ["serve"];
    const feature: AppFeatureDefinition = {
      id: "shared-argv",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.forEachMutable((service) => service.setCommand(argv));
          argv[0] = argv[0] === "serve" ? "sleep" : "serve";
        }),
    };

    // When / Then
    await expectAppFeatureFailure({ feature, services }, "app feature service mutations are replay-safe");
  });

  test("checks the replay pass for divergent writes", async () => {
    // Given a feature that writes one command first and a conflicting pair on replay
    let invocations = 0;
    const feature: AppFeatureDefinition = {
      id: "replay-conflict",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          invocations += 1;
          if (invocations === 1) {
            ctx.forEachMutable((service) => service.setCommand(["serve"]));
            return;
          }
          ctx.forEachMutable((service) => {
            service.setCommand(["serve", "one"]);
            service.setCommand(["serve", "two"]);
          });
        }),
    };

    // When / Then
    await expectAppFeatureFailure(
      { feature, services },
      "app feature mutations are idempotent (no divergent writes)",
    );
  });

  test("verifies rejectedCases fail with an attributed ServiceFeatureError (#3299)", async () => {
    const { ServiceFeatureError } = await import("@lando/sdk/errors");
    const unlocated: AppFeatureDefinition = {
      id: "unlocated-rejection",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) => {
        if (ctx.selected.some((s) => s.normalizedConfig.user === "bad")) {
          return Effect.fail(
            new ServiceFeatureError({
              feature: "unlocated-rejection",
              message: "Bad user",
              remediation: "Pick a valid user.",
            }),
          );
        }
        ctx.forEachMutable((service) => service.addEnv("OK", "1"));
        return Effect.void;
      },
    };

    await expectAppFeatureFailure(
      {
        feature: unlocated,
        services,
        rejectedCases: [
          {
            label: "bad user",
            services: [{ serviceName: "web", serviceType: "php", normalizedConfig: { user: "bad" } }],
            expectedPath: ["services", "web", "user"],
          },
        ],
      },
      'rejected case "bad user" attributes its failure to an authored service or field',
    );
  });
});

describe("runAppFeatureContract mutates declaration", () => {
  test("passes for a broad-read feature that writes only its declared mutates set via forEachMutable", async () => {
    const visited: string[] = [];
    const feature: AppFeatureDefinition = {
      id: "broad-read",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      mutates: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          expect("forEachSelected" in ctx).toBe(false);
          ctx.forEachMutable((service) => {
            visited.push(service.service.serviceName);
            service.addEnv("SEEN", String(ctx.selected.length));
          });
        }),
    };

    await expect(Effect.runPromise(runAppFeatureContract({ feature, services }))).resolves.toBeUndefined();
    expect(visited).toEqual(["php", "php"]);
  });

  test("fails when apply writes a selected service outside its mutates declaration", async () => {
    const feature: AppFeatureDefinition = {
      id: "undeclared-write",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      mutates: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          ctx.select("node")?.addEnv("NOPE", "1");
        }),
    };

    await expectAppFeatureFailure(
      { feature, services },
      "app feature writes only services its mutates declaration covers",
    );
  });

  test("fails when apply swallows an undeclared-mutation refusal and returns success", async () => {
    const feature: AppFeatureDefinition = {
      id: "swallowed-write",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      mutates: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          try {
            ctx.select("node")?.addEnv("NOPE", "1");
          } catch {
            // Swallowed: the contract must still refuse.
          }
          ctx.select("php")?.addEnv("OK", "1");
        }),
    };

    await expectAppFeatureFailure(
      { feature, services },
      "app feature writes only services its mutates declaration covers",
    );
  });

  test("fails when apply returns an undeclared-mutation refusal as a typed failure", async () => {
    const feature: AppFeatureDefinition = {
      id: "typed-write",
      priority: 100,
      activatedBy: { services: { type: "php" } },
      mutates: { types: ["php"] },
      // The refusal arrives as a typed failure, not a mutator defect.
      apply: () => Effect.fail(appFeatureUndeclaredMutationError("typed-write", "node")),
    };

    await expectAppFeatureFailure(
      { feature, services },
      "app feature writes only services its mutates declaration covers",
    );
  });

  test("fails when mutates matches a service the selectors did not select", async () => {
    const feature: AppFeatureDefinition = {
      id: "mutates-unselected",
      priority: 100,
      selectors: { types: ["php"] },
      mutates: { types: ["php", "node"] },
      apply: () => Effect.void,
    };

    await expectAppFeatureFailure({ feature, services }, "app feature mutates only selected services");
  });
});

describe("runAppFeatureContract read-only views (#4025)", () => {
  test("appFeatureServiceView copies and deep-freezes plain data without freezing caller inputs or non-plain values", () => {
    class CustomToken {
      readonly tag = "custom";
    }
    const sharedStorage = { store: "composer-cache", target: PortablePath.make("/cache"), readOnly: false };
    const timeout = Duration.seconds(30);
    const maybe = Option.some("value");
    const secret = Redacted.make("top-secret");
    const fn = () => "ok";
    const instance = new CustomToken();
    const withProto = JSON.parse('{"__proto__":{"polluted":true},"ok":1}') as Record<string, unknown>;
    const source = {
      serviceName: "php",
      serviceType: "php",
      base: "lando" as const,
      framework: "drupal",
      primary: false,
      featureIds: ["lando.system"],
      normalizedConfig: {
        type: "php",
        storage: [sharedStorage],
        xData: { timeout, maybe, secret, fn, instance, withProto },
      },
      resolutionMetadata: { "example/policy": { family: "debian" } },
      connection: {
        family: "postgres" as const,
        port: 5432,
        creds: { user: "app", password: "secret", database: "app" },
      },
    };

    const view = appFeatureServiceView(source);

    expect(Object.isFrozen(view)).toBe(true);
    expect(Object.isFrozen(view.featureIds)).toBe(true);
    expect(Object.isFrozen(view.normalizedConfig)).toBe(true);
    expect(Object.isFrozen(view.normalizedConfig.storage)).toBe(true);
    expect(Object.isFrozen(view.normalizedConfig.storage?.[0])).toBe(true);
    expect(Object.isFrozen(view.resolutionMetadata)).toBe(true);
    expect(Object.isFrozen(view.resolutionMetadata?.["example/policy"])).toBe(true);
    expect(Object.isFrozen(view.connection)).toBe(true);
    expect(Object.isFrozen(view.connection?.creds)).toBe(true);

    // Caller inputs stay unfrozen.
    expect(Object.isFrozen(source)).toBe(false);
    expect(Object.isFrozen(source.featureIds)).toBe(false);
    expect(Object.isFrozen(source.normalizedConfig)).toBe(false);
    expect(Object.isFrozen(sharedStorage)).toBe(false);
    expect(Object.isFrozen(source.resolutionMetadata)).toBe(false);
    expect(Object.isFrozen(source.connection)).toBe(false);
    expect(Object.isFrozen(source.connection.creds)).toBe(false);

    // Non-plain values pass through by reference, unfrozen.
    const xData = (view.normalizedConfig as Record<string, unknown>).xData as Record<string, unknown>;
    expect(xData.timeout).toBe(timeout);
    expect(Duration.isDuration(xData.timeout)).toBe(true);
    expect(xData.maybe).toBe(maybe);
    expect(Option.isOption(xData.maybe)).toBe(true);
    expect(xData.secret).toBe(secret);
    expect(Redacted.isRedacted(xData.secret)).toBe(true);
    expect(xData.fn).toBe(fn);
    expect(xData.instance).toBe(instance);
    expect(Object.isFrozen(instance)).toBe(false);

    // __proto__ stays plain own data, never mutates prototype.
    const copiedProto = xData.withProto as Record<string, unknown>;
    expect(Object.getPrototypeOf(copiedProto)).toBe(Object.prototype);
    expect(Object.hasOwn(copiedProto, "__proto__")).toBe(true);
    expect(Object.getOwnPropertyDescriptor(copiedProto, "__proto__")?.value).toEqual({ polluted: true });
    expect(Object.isFrozen(Object.getOwnPropertyDescriptor(copiedProto, "__proto__")?.value)).toBe(true);
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();

    expect(() => Object.assign(view.normalizedConfig, { port: 9000 })).toThrow(TypeError);
    expect(() => Object.assign(view.connection?.creds ?? {}, { user: "changed" })).toThrow(TypeError);
    expect(source.normalizedConfig).not.toHaveProperty("port");
    expect(source.connection.creds.user).toBe("app");
  });

  test.each([
    "config",
    "normalizedConfig",
    "connection",
    "primary",
    "featureIds",
    "resolutionMetadata",
  ] as const)("rejects apply mutation of %s across selected, select, and forEachMutable", async (field) => {
    const sharedStorage = { store: "composer-cache", target: PortablePath.make("/cache"), readOnly: false };
    const seededServices: AppFeatureContractHarness["services"] = [
      {
        serviceName: "php",
        serviceType: "php",
        featureIds: ["lando.system"],
        normalizedConfig: { type: "php", storage: [sharedStorage] },
        resolutionMetadata: { "example/policy": { family: "debian" } },
        connection: {
          family: "postgres",
          port: 5432,
          creds: { user: "app", password: "secret", database: "app" },
        },
      },
      { serviceName: "node", serviceType: "node" },
    ];
    const seededConfig = { nested: { port: 8080 } };

    for (const accessor of ["selected", "select", "forEachMutable"] as const) {
      const feature: AppFeatureDefinition = {
        id: `apply-mutates-${field}-${accessor}`,
        priority: 100,
        selectors: { types: ["php"] },
        apply: (ctx) =>
          Effect.sync(() => {
            let service = ctx.selected[0];
            if (accessor === "select") service = ctx.select("php")?.service;
            if (accessor === "forEachMutable") {
              ctx.forEachMutable((mutators) => {
                service = mutators.service;
              });
            }
            if (service === undefined) throw new Error("Missing selected fixture service");
            switch (field) {
              case "config":
                Object.assign(ctx.config, { port: 9000 });
                break;
              case "normalizedConfig":
                Object.assign(service.normalizedConfig, { port: 9000 });
                break;
              case "connection":
                if (service.connection === undefined) throw new Error("Missing fixture connection");
                Object.assign(service.connection.creds, { user: "changed" });
                break;
              case "primary":
                Object.assign(service, { primary: true });
                break;
              case "featureIds":
                (service.featureIds as string[]).push("changed");
                break;
              case "resolutionMetadata":
                if (service.resolutionMetadata === undefined) throw new Error("Missing resolutionMetadata");
                Object.assign(service.resolutionMetadata, { "example/extra": true });
                break;
              default:
                field satisfies never;
            }
          }),
      };

      const failure = await expectAppFeatureFailure(
        { feature, services: seededServices, config: seededConfig },
        "app feature apply succeeds",
      );
      expect(String(failure.details)).toContain("TypeError");
      expect(Object.isFrozen(sharedStorage)).toBe(false);
      expect(seededConfig).toEqual({ nested: { port: 8080 } });
      expect(seededServices[0]?.connection?.creds.user).toBe("app");
    }
  });

  test("reuses one frozen view per service across selected, select, and forEachMutable", async () => {
    let fromSelected: unknown;
    let fromSelect: unknown;
    let fromForEach: unknown;
    const feature: AppFeatureDefinition = {
      id: "view-identity",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          fromSelected = ctx.selected[0];
          fromSelect = ctx.select("php")?.service;
          ctx.forEachMutable((mutators) => {
            fromForEach = mutators.service;
            mutators.addEnv("OK", "1");
          });
        }),
    };

    const result = await Effect.runPromiseExit(runAppFeatureContract({ feature, services }));

    expect(result._tag).toBe("Success");
    expect(fromSelected).toBe(fromSelect);
    expect(fromSelected).toBe(fromForEach);
  });

  test("preserves Duration values in ctx.config during apply", async () => {
    const timeout = Duration.seconds(15);
    let observed: unknown;
    const feature: AppFeatureDefinition = {
      id: "duration-config",
      priority: 100,
      selectors: { types: ["php"] },
      apply: (ctx) =>
        Effect.sync(() => {
          observed = ctx.config.timeout;
          ctx.select("php")?.addEnv("TIMEOUT_MS", String(Duration.toMillis(observed as Duration.Duration)));
        }),
    };

    const result = await Effect.runPromiseExit(
      runAppFeatureContract({ feature, services, config: { timeout, nested: { retries: 2 } } }),
    );

    expect(result._tag).toBe("Success");
    expect(observed).toBe(timeout);
    expect(Duration.isDuration(observed)).toBe(true);
  });
});
