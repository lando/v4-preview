import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildContainerArtifact } from "@lando/container-runtime/image-build";
import { RedactionService, makeRedactionService } from "@lando/redaction/service";
import { AbsolutePath, PortablePath, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { LandoEvent } from "@lando/sdk/services";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect, Stream } from "effect";
import { registerBuildRedaction } from "../../src/services/build-redaction.ts";
import { openBuildStepOutput } from "../../src/services/build-step-output.ts";

const encoder = new TextEncoder();
const hostSecrets = {
  LANDO_TEST_API_TOKEN: "host-token-9f8e7d6c",
  LANDO_TEST_SIGNING_KEY: "-----BEGIN KEY-----\nMIIabcdef0123456\n-----END KEY-----",
};

beforeEach(() => {
  Object.assign(process.env, hostSecrets);
});
afterEach(() => {
  for (const name of Object.keys(hostSecrets)) delete process.env[name];
});

/** One BuildKit progress frame that starts a step with this name. */
const stepFrame = (name: string) => {
  const field = (number: number, bytes: Uint8Array) =>
    Uint8Array.of((number << 3) | 2, (bytes.length & 0x7f) | 0x80, bytes.length >> 7, ...bytes);
  const vertex = [
    field(1, encoder.encode(name)),
    field(3, encoder.encode(name)),
    field(5, Uint8Array.of(8, 1)),
  ];
  const aux = Buffer.from(field(1, Buffer.concat(vertex))).toString("base64");
  return `${JSON.stringify({ id: "moby.buildkit.trace", aux })}\n`;
};

test("a host secret behind an innocuous build argument is masked where BuildKit expands it", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-build-argument-")));
  try {
    await writeFile(join(root, "Dockerfile"), "FROM scratch\n");
    const args = {
      FLAVOR: hostSecrets.LANDO_TEST_API_TOKEN,
      COLOR: hostSecrets.LANDO_TEST_SIGNING_KEY,
      EDITION: "community",
    };
    const service = makeServicePlanFixture({
      name: ServiceName.make("web"),
      artifact: {
        kind: "build",
        context: AbsolutePath.make(root),
        spec: PortablePath.make("Dockerfile"),
        args,
      },
    });
    const plan = makeAppPlanFixture({ root: AbsolutePath.make(root), services: { [service.name]: service } });
    // BuildKit names a step by its instruction with the build's arguments filled in.
    const steps = [`[1/2] RUN fetch "${args.FLAVOR}" ${args.EDITION}`, `[2/2] RUN sign "${args.COLOR}"`];
    const request = () => Effect.succeed({ status: 200, body: "{}" });
    const published: LandoEvent[] = [];
    const transcriptPath = AbsolutePath.make(join(root, "builds", "app", "web", "build.log"));

    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const redaction = yield* registerBuildRedaction(plan);
          const output = yield* openBuildStepOutput({
            events: { publish: (event) => Effect.sync(() => void published.push(event)) },
            taskId: "web",
            transcriptPath,
            providerId: "docker",
            userDataRoot: root,
            redaction,
          });
          yield* buildContainerArtifact(
            {
              app: plan.id,
              service: service.name,
              plan,
              labels: {},
              buildKey: "key",
              ref: "lando-build-test",
              onOutput: (text) => output.write("stdout", encoder.encode(text)).pipe(Effect.orDie),
            },
            {
              providerId: ProviderId.make("docker"),
              api: {
                request,
                stream: () => Stream.make(encoder.encode(steps.map(stepFrame).join(""))),
              },
              sourceEnv: process.env,
            },
          );
          yield* output.end;
        }),
      ).pipe(Effect.provideService(RedactionService, makeRedactionService())),
    );

    const transcript = await readFile(transcriptPath, "utf8");
    // Terminal and JSON output both render these events.
    for (const text of [transcript, JSON.stringify(published)]) {
      expect(text).toContain("RUN fetch");
      expect(text).toContain("community");
      expect(text).toContain("RUN sign");
      expect(text).not.toContain(hostSecrets.LANDO_TEST_API_TOKEN);
      expect(text).not.toContain("MIIabcdef0123456");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
