import { expect } from "bun:test";
import { join } from "node:path";
import { sha256Hex } from "@lando/sdk/digest";
import { Effect, Schema } from "effect";
import type { GuideCase } from "../../../scripts/guides/guide-case.ts";
import { podman, runWith } from "./secret-case-support.ts";

const WITHOUT_SOURCES = { LANDO_SECRET_API_KEY: undefined, LANDO_SECRET_DB_PASSWORD: undefined } as const;
const FIRST = {
  LANDO_SECRET_API_KEY: "first-api-key-canary",
  LANDO_SECRET_DB_PASSWORD: "first-password-canary",
} as const;
const SECOND = {
  LANDO_SECRET_API_KEY: "second-api-key-canary",
  LANDO_SECRET_DB_PASSWORD: "second-password-canary",
} as const;

const BUILD_APP = "build-secrets-live";

const buildLandofile = (reference: string) => `name: ${BUILD_APP}
primary: steps
secrets:
  api_key:
    content: "\${secret:${reference}}"
services:
  steps:
    type: compose
    image: alpine:3.22
    user: "1000:1000"
    command: sleep infinity
    build:
      secrets:
        - source: api_key
          target: npm
          uid: 1000
          gid: 1000
          mode: 0400
      artifact: |
        echo "step $(id -u) read $(cat /run/secrets/npm)."
        sha256sum < /run/secrets/npm | cut -d' ' -f1 > /tmp/digest
  dockerfile:
    type: compose
    command: sleep infinity
    build:
      context: ./image
      secrets:
        - source: '\${secret:${reference}}'
          target: api_key
`;
const DOCKERFILE = `FROM alpine:3.22
RUN adduser -D -u 1000 app
USER app
RUN --mount=type=secret,id=api_key,uid=1000 echo "dockerfile $(id -u) read $(cat /run/secrets/api_key)." && sha256sum < /run/secrets/api_key | cut -d' ' -f1 > /tmp/digest
COPY . /context
`;

const ImageOf = Schema.fromJsonString(Schema.Struct({ Image: Schema.String }));

export const cases: readonly GuideCase[] = [
  {
    id: "build-secrets-live",
    reason:
      "A Dockerfile and a build step read a stored secret as a normal user; the value stays out of the image, its history, and the output, and only a changed reference rebuilds (#1994)",
    tags: ["secrets"],
    layer: "e2e",
    platforms: ["linux"],
    timeout: 600_000,
    run: (context) =>
      Effect.gen(function* () {
        const withFirst = runWith(context, FIRST);
        const withSecond = runWith(context, SECOND);
        const withoutSources = runWith(context, WITHOUT_SOURCES);
        const landofilePath = join(context.testDir, ".lando.yml");
        const services = ["steps", "dockerfile"] as const;
        const image = Effect.fnUntraced(function* (service: string) {
          const container = yield* podman(`/v1.41/containers/lando-${BUILD_APP}--${service}/json`);
          return Schema.decodeUnknownSync(ImageOf)(container.toString()).Image;
        });
        const digest = (service: string) =>
          withoutSources(["exec", "--service", service, "--", "cat", "/tmp/digest"]).pipe(
            Effect.map((text) => text.trim()),
          );

        yield* Effect.promise(async () => {
          await Bun.write(landofilePath, buildLandofile("API_KEY"));
          await Bun.write(join(context.testDir, "image", "Dockerfile"), DOCKERFILE);
        });
        yield* Effect.addFinalizer(() => withoutSources("lando destroy --yes --volumes").pipe(Effect.orDie));
        const output = yield* withFirst("lando start --trust-project --format=json");

        expect(output).toContain("step 1000 read [redacted].");
        expect(output).toContain("dockerfile 1000 read [redacted].");
        expect(output).not.toContain(FIRST.LANDO_SECRET_API_KEY);
        const built = new Map<string, string>();
        for (const service of services) {
          expect(yield* digest(service), service).toBe(sha256Hex(FIRST.LANDO_SECRET_API_KEY));
          const id = yield* image(service);
          built.set(service, id);
          const history = yield* podman(`/v1.41/images/${id}/history`);
          const exported = yield* podman(`/v1.41/images/${id}/get`);
          for (const [place, bytes] of [
            ["history", history],
            ["image", exported],
          ] as const) {
            expect(bytes.length, `${service} ${place}`).toBeGreaterThan(0);
            for (const text of [FIRST.LANDO_SECRET_API_KEY, ".lando-secret-"])
              expect(bytes.includes(text), `${service} ${place} holds ${text}`).toBe(false);
          }
          // The search above would find the value: the digest a step wrote is there.
          expect(exported.includes(sha256Hex(FIRST.LANDO_SECRET_API_KEY)), service).toBe(true);
        }

        yield* withoutSources("lando stop --format=json");
        yield* withSecond("lando start --trust-project --format=json");
        for (const service of services) expect(yield* image(service), service).toBe(built.get(service) ?? "");

        yield* Effect.promise(() => Bun.write(landofilePath, buildLandofile("DB_PASSWORD")));
        yield* withSecond("lando start --trust-project --format=json");
        for (const service of services) {
          expect(yield* image(service), service).not.toBe(built.get(service) ?? "");
          expect(yield* digest(service), service).toBe(sha256Hex(SECOND.LANDO_SECRET_DB_PASSWORD));
        }
      }),
  },
];
