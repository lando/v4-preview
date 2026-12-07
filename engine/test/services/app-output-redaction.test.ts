import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { makeLandoPaths } from "@lando/paths";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { sha256Hex } from "@lando/sdk/digest";
import { AbsolutePath, AppPlan } from "@lando/sdk/schema";
import { PathsService } from "@lando/sdk/services";
import { TestRuntimeProvider } from "@lando/sdk/test";
import { PrivateFileAccessService } from "@lando/state-store/private-file-access";
import { Effect, Redacted, Schema } from "effect";
import { registerProviderOutput } from "../../src/providers/output-redaction.ts";
import { sshAgentSessionPaths } from "../../src/subsystems/ssh-agent/session.ts";

test.each([false, true])(
  "preserves authored plan tiers unless container read-back registers substring: %s",
  async (readBack) => {
    const plan = Schema.decodeUnknownSync(AppPlan)({
      id: "tier-output",
      name: "tier-output",
      slug: "tier-output",
      root: "/tmp/tier-output",
      provider: "test",
      services: {
        web: {
          name: "web",
          type: "test",
          provider: "test",
          environment: { DB_PASSWORD: "wordpress" },
          mounts: [],
          endpoints: [],
          routes: [],
          dependsOn: [],
          hostAliases: [],
          metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: "test", runtime: 4 },
          extensions: {},
        },
      },
      routes: [],
      stores: [],
      fileSync: [],
      metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: "test", runtime: 4 },
      extensions: {},
      committedLiteralDigests: [sha256Hex("wordpress")],
    });
    const redaction = makeRedactionService();
    const output = await Effect.runPromise(
      Effect.gen(function* () {
        yield* registerProviderOutput({
          target: { app: plan.id, plan },
          appliedPlans: [],
          provider: {
            ...TestRuntimeProvider,
            readAppEnvironment: () => Effect.succeed(readBack ? [Redacted.make("wordpress")] : []),
          },
        });
        return (yield* redaction.forProfile("secrets")).redactString("wordpress wordpress-seo");
      }).pipe(Effect.provideService(RedactionService, redaction)),
    );
    expect(output).toBe(readBack ? "[redacted] [redacted]-seo" : "[redacted] wordpress-seo");
  },
);

test.each([
  ["ssh", false],
  ["ssh", true],
  ["gpg", false],
  ["gpg", true],
] as const)(
  "registers trusted %s relay credentials with a synthetic selection root: %s",
  async (kind, synthetic) => {
    const root = await mkdtemp(join(tmpdir(), "lando-output-relay-"));
    const paths = makeLandoPaths({ userDataRoot: root });
    const plan = Schema.decodeUnknownSync(AppPlan)({
      id: "relay-output",
      name: "relay-output",
      slug: "relay-output",
      root,
      provider: "test",
      services: {},
      routes: [],
      stores: [],
      fileSync: [],
      metadata: { resolvedAt: "2026-10-21T00:00:00Z", source: "test", runtime: 4 },
      extensions: {},
    });
    const recordPath = sshAgentSessionPaths(plan, paths.roots, kind).recordPath;
    const token = `${kind}-relay-private-control`;
    await mkdir(dirname(recordPath), { recursive: true });
    await writeFile(
      recordPath,
      JSON.stringify({
        appId: plan.id,
        appRoot: plan.root,
        sessionId: "session",
        kind,
        protocolVersion: 2,
        configDigest: "digest",
        pid: 123,
        controlToken: token,
        controlPort: 12345,
        socketName: "agent.sock",
        mount: { _tag: "bind-directory", directory: root },
      }),
      { mode: 0o600 },
    );
    const redaction = makeRedactionService();
    try {
      const output = await Effect.runPromise(
        Effect.gen(function* () {
          yield* registerProviderOutput({
            target: { app: plan.id, plan: synthetic ? { ...plan, root: AbsolutePath.make("/") } : plan },
            provider: TestRuntimeProvider,
            appliedPlans: [plan],
          });
          return (yield* redaction.forProfile("secrets")).redactString(token);
        }).pipe(
          Effect.provideService(PathsService, paths),
          Effect.provideService(RedactionService, redaction),
          Effect.provide(PrivateFileAccessService.layer),
        ),
      );
      expect(output).toBe("[redacted]");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
