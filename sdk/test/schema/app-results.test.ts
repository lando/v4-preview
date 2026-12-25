import { describe, expect, test } from "bun:test";
import {
  AppRemoteEntry,
  AppRemoteMutationResult,
  CheckAppResult,
  DestroyAppResult,
  ExecAppResult,
  InfoAppResult,
  LandofileEventsOutcome,
  PreviewAppResult,
  RebuildAppResult,
  RestartAppResult,
  ServiceName,
  ShareStopAppResult,
  StartAppResult,
  StopAppResult,
  ToolingResult,
} from "@lando/sdk/schema";
import { Result, Schema } from "effect";

const decode = <A, I>(schema: Schema.Codec<A, I>, input: unknown) =>
  Schema.decodeUnknownResult(schema)(input, { onExcessProperty: "error" });

const roundTrip = <A, I>(schema: Schema.Codec<A, I>, value: unknown): A => {
  const encoded = Schema.encodeUnknownSync(schema)(value, { onExcessProperty: "error" });
  return Schema.decodeUnknownSync(schema)(encoded, { onExcessProperty: "error" });
};

const startedService = { name: "web", state: "running", connections: [], routes: [] } as const;

const infoService = {
  app: "demo",
  service: "web",
  api: 4 as const,
  type: "nginx",
  provider: "test",
  primary: true,
  status: "running" as const,
  connections: [] as const,
  routes: [] as const,
};

test("requires routes on both start and info service rows", () => {
  const { routes: _startedRoutes, ...incompleteStart } = startedService;
  const { routes: _infoRoutes, ...incompleteInfo } = infoService;
  expect(Result.isFailure(decode(StartAppResult, { app: "demo", servicesStarted: [incompleteStart] }))).toBe(
    true,
  );
  expect(Result.isFailure(decode(InfoAppResult, { app: "demo", services: [incompleteInfo] }))).toBe(true);
});

describe("LandofileEventsOutcome", () => {
  test("skipped requires reason", () => {
    expect(Result.isFailure(decode(LandofileEventsOutcome, { status: "skipped" }))).toBe(true);
    const encoded = { status: "skipped" as const, reason: "no landofile at applied root" };
    expect(roundTrip(LandofileEventsOutcome, encoded)).toEqual(encoded);
  });

  test("rejects unknown status", () => {
    expect(Result.isFailure(decode(LandofileEventsOutcome, { status: "pending" }))).toBe(true);
    expect(Result.isFailure(decode(LandofileEventsOutcome, { status: "failed", reason: "x" }))).toBe(true);
  });

  test("rejects excess properties", () => {
    expect(Result.isFailure(decode(LandofileEventsOutcome, { status: "ran", extra: true }))).toBe(true);
  });
});

describe("StartAppResult", () => {
  test("encode→decode round-trip preserves services and optional checks", () => {
    const withChecks = {
      app: "demo",
      servicesStarted: [startedService],
      checks: [
        {
          id: "http:web:http://localhost/",
          kind: "http" as const,
          service: Schema.decodeUnknownSync(ServiceName)("web"),
          url: "http://localhost/",
          verdict: "ready" as const,
        },
      ],
    };
    expect(roundTrip(StartAppResult, withChecks)).toEqual(withChecks);
  });

  test("preserves servicesRemoved when present and when absent", () => {
    for (const servicesRemoved of [undefined, [], ["db"]]) {
      const value = {
        app: "demo",
        servicesStarted: [startedService],
        ...(servicesRemoved === undefined ? {} : { servicesRemoved }),
      };
      expect(roundTrip(StartAppResult, value)).toStrictEqual(value);
    }
  });

  test("preserves servicesStayedDown when present and when absent", () => {
    for (const servicesStayedDown of [undefined, [], ["redis"]]) {
      const value = {
        app: "demo",
        servicesStarted: [startedService],
        ...(servicesStayedDown === undefined ? {} : { servicesStayedDown }),
      };
      expect(roundTrip(StartAppResult, value)).toStrictEqual(value);
    }
  });

  test("rejects excess properties", () => {
    expect(
      Result.isFailure(
        decode(StartAppResult, { app: "demo", servicesStarted: [startedService], unexpected: 1 }),
      ),
    ).toBe(true);
  });
});

describe("RestartAppResult", () => {
  test("preserves servicesRemoved when present and when absent", () => {
    for (const servicesRemoved of [undefined, [], ["db"]]) {
      const value = {
        app: "demo",
        servicesStarted: [startedService],
        ...(servicesRemoved === undefined ? {} : { servicesRemoved }),
      };
      expect(roundTrip(RestartAppResult, value)).toStrictEqual(value);
    }
  });
});

describe("RebuildAppResult", () => {
  test("preserves servicesRemoved when present and when absent", () => {
    for (const servicesRemoved of [undefined, [], ["db"]]) {
      const value = {
        app: "demo",
        servicesRebuilt: ["web"],
        servicesStarted: [startedService],
        ...(servicesRemoved === undefined ? {} : { servicesRemoved }),
      };
      expect(roundTrip(RebuildAppResult, value)).toStrictEqual(value);
    }
  });
});

describe("StopAppResult", () => {
  test.each(["idle", "running"] as const)(
    "preserves observed runtime state %s",
    (runtimeState: "idle" | "running") => {
      const value = { app: "demo", servicesStopped: [], runtimeState };
      expect(roundTrip(StopAppResult, value)).toEqual(value);
    },
  );
  test("outcome may be omitted or present", () => {
    const omitted = { app: "demo", servicesStopped: ["web"] };
    expect(roundTrip(StopAppResult, omitted)).toStrictEqual(omitted);

    for (const outcome of ["stopped", "unchanged"] as const) {
      const present = { app: "demo", outcome, servicesStopped: ["web"] };
      expect(roundTrip(StopAppResult, present)).toEqual(present);
    }
  });

  test("preserves landofileEvents when present", () => {
    const encoded = {
      app: "demo",
      outcome: "stopped" as const,
      servicesStopped: ["web"],
      landofileEvents: { status: "skipped" as const, reason: "landofile load failed" },
    };
    expect(roundTrip(StopAppResult, encoded)).toEqual(encoded);
  });

  test("rejects excess properties", () => {
    expect(Result.isFailure(decode(StopAppResult, { app: "demo", servicesStopped: [], extra: true }))).toBe(
      true,
    );
  });

  test("preserves servicesKeptRunning only when present", () => {
    const omitted = { app: "demo", outcome: "stopped" as const, servicesStopped: ["web"] };
    expect(roundTrip(StopAppResult, omitted)).toStrictEqual(omitted);
    const present = { ...omitted, servicesKeptRunning: ["redis"] };
    expect(roundTrip(StopAppResult, present)).toEqual(present);
  });
});

describe("DestroyAppResult", () => {
  test("preserves landofileEvents when present", () => {
    // Given
    const value = {
      app: "demo",
      servicesDestroyed: ["web"],
      dataVolumesRemoved: true,
      cacheVolumesRemoved: false,
      snapshotsRemoved: 0,
      landofileEvents: { status: "skipped" as const, reason: "landofile load failed" },
    };
    // When
    const decoded = roundTrip(DestroyAppResult, value);
    // Then
    expect(decoded).toStrictEqual(value);
  });

  test("outcome may be omitted or present", () => {
    const omitted = {
      app: "demo",
      servicesDestroyed: ["web"],
      dataVolumesRemoved: false,
      cacheVolumesRemoved: true,
      snapshotsRemoved: 0,
    };
    expect(roundTrip(DestroyAppResult, omitted)).toStrictEqual(omitted);

    for (const outcome of ["destroyed", "unchanged"] as const) {
      const present = { ...omitted, outcome };
      expect(roundTrip(DestroyAppResult, present)).toEqual(present);
    }
  });

  test("rejects excess properties", () => {
    expect(
      Result.isFailure(
        decode(DestroyAppResult, {
          app: "demo",
          servicesDestroyed: [],
          dataVolumesRemoved: false,
          cacheVolumesRemoved: false,
          snapshotsRemoved: 0,
          extra: true,
        }),
      ),
    ).toBe(true);
  });
});

describe("DestroyAppResult volume classes", () => {
  test("requires both class flags and rejects the conflated boolean", () => {
    const base = {
      app: "demo",
      servicesDestroyed: [],
      snapshotsRemoved: 0,
    };
    expect(Result.isFailure(decode(DestroyAppResult, { ...base, volumesRemoved: true }))).toBe(true);
    expect(Result.isFailure(decode(DestroyAppResult, { ...base, dataVolumesRemoved: true }))).toBe(true);
    const separate = { ...base, dataVolumesRemoved: false, cacheVolumesRemoved: true };
    expect(roundTrip(DestroyAppResult, separate)).toStrictEqual(separate);
  });
});

describe("InfoAppResult", () => {
  test("hostProxy is preserved through encode→decode", () => {
    const hostProxy = {
      runLando: { availability: "unavailable" as const, reason: "provider lacks container targets" },
    };

    const encoded = {
      app: "demo",
      services: [infoService],
      agentEnv: { enabled: true, forwarded: ["SSH_AUTH_SOCK"] },
      hostProxy,
    };
    expect(roundTrip(InfoAppResult, encoded)).toEqual(encoded);
  });

  test("rejects excess properties", () => {
    expect(
      Result.isFailure(decode(InfoAppResult, { app: "demo", services: [infoService], unexpected: true })),
    ).toBe(true);
  });
});

describe("PreviewAppResult", () => {
  const preview = {
    dryRun: true,
    app: "demo",
    operation: "start",
    runtime: "running",
    services: [
      { service: "web", action: "replace", reason: "config", changedSettings: ["environment.API_URL"] },
      { service: "db", action: "undecided", otherwise: "keep", open: ["image-build"] },
    ],
    imageBuilds: ["db"],
    removed: [{ service: "old", observed: true }],
    volumesLeftUnused: ["old-data"],
    secrets: [{ name: "TOKEN", source: "store", services: ["web"], needed: "yes", status: "unchecked" }],
    notes: [{ code: "events-not-run", message: "The app runs steps for pre-start." }],
  };

  test("keeps every field through encode→decode", () => {
    expect<unknown>(roundTrip(PreviewAppResult, preview)).toEqual(preview);
  });

  test.each([
    ["a replacement without a reason", { service: "web", action: "replace" }],
    [
      "an undecided service without an open fact",
      { service: "web", action: "undecided", otherwise: "keep", open: [] },
    ],
    ["a definite answer with open facts", { service: "web", action: "keep", open: ["image-build"] }],
  ])("rejects %s", (_label, service) => {
    expect(Result.isFailure(decode(PreviewAppResult, { ...preview, services: [service] }))).toBe(true);
  });
});

describe("CheckAppResult", () => {
  const check = {
    id: "http:web:http://localhost:3000/",
    kind: "http" as const,
    service: ServiceName.make("web"),
    url: "http://localhost:3000/",
    verdict: "lando-error" as const,
    cause: "upstream" as const,
    next: "Bind it to all interfaces (0.0.0.0) instead of loopback.",
  };

  test("preserves checks and servicesDown through encode→decode", () => {
    const encoded = { app: "demo", checks: [check], servicesDown: ["db"] };
    expect(roundTrip(CheckAppResult, encoded)).toEqual(encoded);
    expect(roundTrip(CheckAppResult, { app: "demo", checks: [] })).toEqual({ app: "demo", checks: [] });
  });

  test("rejects excess properties", () => {
    expect(Result.isFailure(decode(CheckAppResult, { app: "demo", checks: [], servicesStarted: [] }))).toBe(
      true,
    );
  });
});

describe("ShareStopAppResult", () => {
  test("round-trips session acknowledgement without a redundant status", () => {
    const withProvider = { sessionId: "sess-1", provider: "ngrok" };
    expect(roundTrip(ShareStopAppResult, withProvider)).toEqual(withProvider);
  });

  test.each(["ready", "stopped", "starting"])("rejects redundant status %s", (status) => {
    expect(Result.isFailure(decode(ShareStopAppResult, { sessionId: "sess-1", status }))).toBe(true);
  });

  test("rejects excess properties", () => {
    expect(Result.isFailure(decode(ShareStopAppResult, { sessionId: "sess-1", extra: 1 }))).toBe(true);
  });
});

describe("execution result capture", () => {
  const exec = { app: "demo", service: "web", command: ["true"], exitCode: 0 };
  const tooling = { tool: "check", service: "web", exitCode: 0 };
  test.each([
    ["exec", ExecAppResult, exec],
    ["tooling", ToolingResult, tooling],
  ] as const)("%s preserves absent, empty and nonempty capture", (_name, schema, metadata) => {
    // Given / When / Then
    for (const output of [{}, { stdout: "", stderr: "" }, { stdout: "ok", stderr: "failed" }]) {
      const value = { ...metadata, ...output };
      expect(roundTrip<unknown, unknown>(schema, value)).toStrictEqual(value);
    }
  });

  test("tooling started names round-trip and an empty list is rejected", () => {
    const value = { tool: "check", service: "web", exitCode: 0, started: ["cache", "web"] as const };
    expect(roundTrip(ToolingResult, value)).toEqual(value);
    expect(
      Result.isFailure(decode(ToolingResult, { tool: "check", service: "web", exitCode: 0, started: [] })),
    ).toBe(true);
  });
});

describe("AppRemoteEntry and AppRemoteMutationResult", () => {
  test("preserve provider custom nested keys per RemoteConfig", () => {
    const config = {
      source: "pantheon",
      site: "site-id",
      nested: { token: "opaque", region: "us" },
      flags: ["a", "b"],
    };

    const entry = { name: "pantheon", config };
    expect(roundTrip(AppRemoteEntry, entry)).toEqual(entry);

    const mutation = {
      app: "demo",
      remote: "pantheon",
      file: "/tmp/demo/.lando.yml",
      config,
    };
    expect(roundTrip(AppRemoteMutationResult, mutation)).toEqual(mutation);
  });

  test("rejects excess top-level properties", () => {
    expect(
      Result.isFailure(decode(AppRemoteEntry, { name: "pantheon", config: { source: "x" }, extra: true })),
    ).toBe(true);
    expect(
      Result.isFailure(
        decode(AppRemoteMutationResult, {
          app: "demo",
          remote: "pantheon",
          file: "/tmp/x",
          config: { source: "x" },
          extra: true,
        }),
      ),
    ).toBe(true);
  });
});
