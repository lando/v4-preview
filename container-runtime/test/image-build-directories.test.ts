import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerBuildHttpRequest, buildContainerArtifact } from "@lando/container-runtime/image-build";
import { AbsolutePath, AppId, type AppPlan, ProviderId, ServiceName } from "@lando/sdk/schema";
import type { ServiceCaFileDescriptor } from "@lando/sdk/services";
import { DateTime, Effect } from "effect";

const providerId = ProviderId.make("docker");
const serviceName = ServiceName.make("web");
const metadata = {
  resolvedAt: DateTime.makeUnsafe("2026-09-23T00:00:00Z"),
  source: "image-build-directories.test.ts",
  runtime: 4 as const,
};

const planFor = (
  directories: readonly string[],
  caFiles: readonly ServiceCaFileDescriptor[] = [],
): AppPlan => ({
  id: AppId.make("shellless"),
  name: "shellless",
  slug: "shellless",
  root: AbsolutePath.make("/tmp/shellless"),
  provider: providerId,
  services: {
    [serviceName]: {
      name: serviceName,
      type: "lando",
      provider: providerId,
      artifact: { kind: "ref", ref: "scratch" },
      environment: {},
      mounts: [],
      endpoints: [],
      routes: [],
      dependsOn: [],
      hostAliases: [],
      metadata,
      extensions: {
        "@lando/core/service-features": {
          buildSteps: [{ phase: "build", command: { directories }, caFiles }],
        },
      },
    },
  },
  routes: [],
  stores: [],
  fileSync: [],
  metadata,
  extensions: {},
});

const directoryBuildArchive = async (directories: readonly string[]): Promise<Buffer> => {
  const plan = planFor(directories);
  const archives: Buffer[] = [];
  const api = {
    request: (request: ContainerBuildHttpRequest) =>
      Effect.promise(async () => {
        const chunks: Uint8Array[] = [];
        if (request.stdin !== undefined) {
          for await (const chunk of request.stdin) chunks.push(chunk);
          archives.push(Buffer.concat(chunks));
        }
        return { status: 200, body: "" };
      }),
  };
  await Effect.runPromise(
    buildContainerArtifact(
      {
        app: plan.id,
        service: serviceName,
        plan,
        buildKey: "directories",
        labels: { "dev.lando.test": "directories" },
        ref: "lando-build-test-directories",
      },
      { providerId, api, sourceEnv: {} },
    ),
  );
  expect(archives).toHaveLength(1);
  const [archive] = archives;
  if (archive === undefined) throw new Error("expected one build archive");
  return archive;
};

const copyLines = (archive: Buffer): readonly string[] =>
  archive
    .toString()
    .split("\n")
    .filter((line) => line.startsWith("COPY "));

test("creates scaffold directories with COPY when the image has no executables", async () => {
  // Given
  const directories = ["/etc/lando", "/etc/lando/env.d", "/etc/lando/certs"];
  // When
  const archive = await directoryBuildArchive(directories);
  // Then: each COPY is a layer, and copying into a nested directory creates its
  // missing parents the way copying into the parent itself would, so only the
  // deepest directories get their own COPY.
  expect(copyLines(archive)).toEqual([
    'COPY [".lando-empty/","/etc/lando/env.d/"]',
    'COPY [".lando-empty/","/etc/lando/certs/"]',
  ]);
  const text = archive.toString();
  expect(text).not.toContain("RUN ");
  expect(text).not.toContain("USER ");
  const directoryHeader = archive.indexOf(".lando-empty/", 1024);
  expect(directoryHeader).toBeGreaterThan(0);
  expect(archive[directoryHeader + 156]).toBe("5".charCodeAt(0));
});

test.each([
  { directories: ["/srv/a", "/srv/ab"], copies: ["/srv/a/", "/srv/ab/"] },
  { directories: ["/srv/a/b", "/srv/a"], copies: ["/srv/a/b/"] },
  { directories: ["/srv/a", "/srv/a"], copies: ["/srv/a/"] },
  { directories: ["/srv/a", "/opt/b", "/srv/a/c/d"], copies: ["/opt/b/", "/srv/a/c/d/"] },
])(
  "copies only directories no other declared directory lies under: $directories",
  async ({ directories, copies }) => {
    // When
    const archive = await directoryBuildArchive(directories);
    // Then
    expect(copyLines(archive)).toEqual(
      copies.map((destination) => `COPY ${JSON.stringify([".lando-empty/", destination])}`),
    );
  },
);

test.each(["relative", "/", "/etc/../tmp", "/etc/lando\nRUN evil"])(
  "rejects unsafe directory %j before any provider request",
  async (directory) => {
    // Given
    const plan = planFor([directory]);
    let requests = 0;
    // When
    const result = await Effect.runPromise(
      Effect.result(
        buildContainerArtifact(
          {
            app: plan.id,
            service: serviceName,
            plan,
            buildKey: "unsafe",
            ref: "lando-build-test-unsafe",
            labels: { "dev.lando.test": "directories" },
          },
          {
            providerId,
            sourceEnv: {},
            api: {
              request: () => {
                requests++;
                return Effect.succeed({ status: 200, body: "" });
              },
            },
          },
        ),
      ),
    );
    // Then
    expect(result._tag).toBe("Failure");
    expect(requests).toBe(0);
  },
);

test("copies attached CA files when the owning build step creates directories", async () => {
  // Given
  const root = await mkdtemp(join(tmpdir(), "lando-directory-ca-"));
  try {
    const content = "test-ca";
    const path = join(root, "ca.pem");
    await writeFile(path, content);
    const plan = planFor(
      ["/etc/lando/certs"],
      [{ path, digest: createHash("sha256").update(content).digest("hex"), archiveName: "corp.crt" }],
    );
    const chunks: Uint8Array[] = [];
    // When
    await Effect.runPromise(
      buildContainerArtifact(
        {
          app: plan.id,
          service: serviceName,
          plan,
          buildKey: "directory-ca",
          labels: { "dev.lando.test": "directories" },
          ref: "lando-build-test-directory-ca",
        },
        {
          providerId,
          sourceEnv: {},
          api: {
            request: (request: ContainerBuildHttpRequest) =>
              Effect.promise(async () => {
                if (request.stdin !== undefined) {
                  for await (const chunk of request.stdin) chunks.push(chunk);
                }
                return { status: 200, body: "" };
              }),
          },
        },
      ),
    );
    // Then
    const archive = Buffer.concat(chunks).toString();
    expect(archive).toContain("COPY .lando-ca/corp.crt /usr/local/share/ca-certificates/corp.crt");
    expect(archive).toContain('COPY [".lando-empty/","/etc/lando/certs/"]');
    expect(archive).not.toContain("RUN ");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
