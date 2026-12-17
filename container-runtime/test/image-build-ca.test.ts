import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ContainerBuildHttpRequest, buildContainerArtifact } from "@lando/container-runtime/image-build";
import { createSourceTreeDigest } from "@lando/sdk/digest";
import {
  AbsolutePath,
  AppId,
  type AppPlan,
  PortablePath,
  ProviderId,
  ServiceName,
  type ServicePlan,
} from "@lando/sdk/schema";
import { makeAppPlanFixture, makeServicePlanFixture } from "@lando/sdk/test";
import { Effect } from "effect";
import { copyInstructions, prepareDerivedBuild } from "../src/image-build-ca.ts";

const providerId = ProviderId.make("docker");
const appId = AppId.make("ca-build-app");
const serviceName = ServiceName.make("web");
// A stand-in: this package renders a feature's trust-store command verbatim and never reads it.
const trustStoreCommand = "install-lando-cas";

type TarEntry = { readonly name: string; readonly mode: number; readonly content: Uint8Array };

const collect = async (input: AsyncIterable<Uint8Array> | undefined): Promise<Uint8Array> => {
  const chunks: Uint8Array[] = [];
  if (input !== undefined) for await (const chunk of input) chunks.push(chunk);
  return Buffer.concat(chunks);
};

const tarEntries = (archive: Uint8Array): ReadonlyArray<TarEntry> => {
  const entries: TarEntry[] = [];
  let offset = 0;
  while (offset + 512 <= archive.byteLength) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const stringAt = (start: number, end: number): string =>
      new TextDecoder().decode(header.subarray(start, end)).replace(/\0.*$/u, "");
    const size = Number.parseInt(stringAt(124, 136).trim() || "0", 8);
    const contentOffset = offset + 512;
    entries.push({
      name: stringAt(0, 100),
      mode: Number.parseInt(stringAt(100, 108).trim() || "0", 8),
      content: archive.subarray(contentOffset, contentOffset + size),
    });
    offset = contentOffset + size + ((512 - (size % 512)) % 512);
  }
  return entries;
};

const service = (
  artifact: ServicePlan["artifact"],
  caFiles: ReadonlyArray<Readonly<Record<string, unknown>>>,
): ServicePlan =>
  makeServicePlanFixture({
    name: serviceName,
    type: "node",
    provider: providerId,
    ...(artifact === undefined ? {} : { artifact }),
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          { id: "lando.security:trust-store", phase: "build", command: trustStoreCommand, caFiles },
        ],
      },
    },
  });

const plan = (servicePlan: ServicePlan): AppPlan =>
  makeAppPlanFixture({
    id: appId,
    name: "CA Build App",
    slug: "ca-build-app",
    root: AbsolutePath.make("/tmp/ca-build-app"),
    provider: providerId,
    services: { [serviceName]: servicePlan },
  });

const descriptor = (path: string, content: Uint8Array) => {
  const digest = createHash("sha256").update(content).digest("hex");
  return { path, digest, archiveName: `lando-${digest}.crt` };
};

test.each([
  "valid",
  "changed bytes",
  "symlink",
  "duplicate name",
  "nested destination",
  "unsafe destination",
  "integrity length mismatch",
] as const)("verified build context handles %s before dispatch", async (scenario) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-image-tree-")));
  try {
    const bytes = new TextEncoder().encode("verified bytes");
    const digest = createSourceTreeDigest();
    digest.entry("cli.js", "file", false, bytes);
    const hex = digest.hex();
    const contextName = "manager";
    const destination = scenario === "unsafe destination" ? "/usr/local/../bin" : "/usr/local/lib/manager";
    if (scenario === "symlink") await symlink("/etc/passwd", join(root, "cli.js"));
    else await writeFile(join(root, "cli.js"), scenario === "changed bytes" ? "another source" : bytes);
    const acquisition = {
      kind: "npm",
      name: "manager",
      version: "1.0.0",
      contextName,
      destination,
      ...(scenario === "integrity length mismatch"
        ? { integrity: { algorithm: "sha512", hex: "a".repeat(64) } }
        : {}),
    };
    const acquisitions =
      scenario === "duplicate name"
        ? [acquisition, { ...acquisition, destination: "/elsewhere" }]
        : scenario === "nested destination"
          ? [acquisition, { ...acquisition, contextName: "second", destination: `${destination}/child` }]
          : [acquisition];
    const input = {
      ...service({ kind: "ref", ref: "debian:12" }, []),
      extensions: {
        "@lando/core/service-features": { buildSteps: [{ phase: "build", command: "true", acquisitions }] },
      },
    };
    const result = await Effect.runPromise(
      Effect.result(
        prepareDerivedBuild(input, providerId, {
          contextTrees: acquisitions.map(({ contextName, destination }) => ({
            contextName,
            destination,
            root,
            digest: hex,
          })),
        }),
      ),
    );
    if (scenario !== "valid") {
      expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderInternalError" } });
      return;
    }
    expect(result._tag).toBe("Success");
    if (result._tag !== "Success") return;
    expect(result.success.entries).toContainEqual({
      kind: "file",
      name: ".lando-trees/manager/cli.js",
      mode: 0o644,
      content: Buffer.from(bytes),
    });
    expect(result.success.steps.flatMap(copyInstructions)).toEqual([
      'COPY [".lando-trees/manager/","/usr/local/lib/manager/"]',
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("ignores malformed CA descriptors outside the build phase", async () => {
  // Given
  const servicePlan = service({ kind: "ref", ref: "debian:12" }, []);
  const withMalformedAppStep: ServicePlan = makeServicePlanFixture({
    ...servicePlan,
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [
          {
            id: "lando.security:trust-store",
            phase: "app",
            command: "install-trust",
            user: 42,
            caFiles: [{ path: "" }],
          },
        ],
      },
    },
  });

  // When
  const prepared = await Effect.runPromise(prepareDerivedBuild(withMalformedAppStep, providerId));

  // Then
  expect(prepared).toEqual({ steps: [], entries: [] });
});

test.each([
  ["an object", { directories: ["/etc/lando"] }],
  ["an argv with a non-string part", ["echo", 1]],
  ["a missing command", undefined],
] as const)(
  "fails an image-phase step whose command is %s instead of skipping it",
  async (_label, command) => {
    const servicePlan = service({ kind: "ref", ref: "debian:12" }, []);
    const input: ServicePlan = makeServicePlanFixture({
      ...servicePlan,
      extensions: {
        "@lando/core/service-features": { buildSteps: [{ id: "plugin:setup", phase: "build", command }] },
      },
    });

    const result = await Effect.runPromise(Effect.result(prepareDerivedBuild(input, providerId)));

    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderInternalError" } });
  },
);

test("packs verified CAs and renders COPY before the owning trust-store RUN", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-image-ca-ref-"));
  try {
    // Given
    const pem = new TextEncoder().encode("-----BEGIN CERTIFICATE-----\ncorp\n-----END CERTIFICATE-----\n");
    const caPath = join(root, "corp.pem");
    await writeFile(caPath, pem);
    const ca = descriptor(caPath, pem);
    const postBodies: Uint8Array[] = [];
    const api = {
      request: (request: ContainerBuildHttpRequest) =>
        Effect.promise(async () => {
          if (request.method === "POST") postBodies.push(await collect(request.stdin));
          return {
            status: 200,
            body: request.method === "GET" ? "{}" : '{"aux":{"ID":"sha256:base-image"}}',
          };
        }),
    };

    // When
    await Effect.runPromise(
      buildContainerArtifact(
        {
          app: appId,
          service: serviceName,
          plan: plan(service({ kind: "ref", ref: "debian:12" }, [ca])),
          buildKey: "ca-ref",
          labels: { "dev.lando.test": "ca" },
          ref: "lando-build-docker-web-ca-ref",
        },
        { providerId, api, sourceEnv: {} },
      ),
    );

    // Then
    expect(postBodies).toHaveLength(1);
    const entries = tarEntries(postBodies[0] ?? new Uint8Array());
    const caEntry = entries.find((entry) => entry.name === `.lando-ca/${ca.archiveName}`);
    expect(caEntry?.mode).toBe(0o644);
    expect(caEntry?.content).toEqual(pem);
    const dockerfile = new TextDecoder().decode(
      entries.find((entry) => entry.name === "Dockerfile")?.content,
    );
    expect(dockerfile).toContain(
      `COPY .lando-ca/${ca.archiveName} /usr/local/share/ca-certificates/${ca.archiveName}`,
    );
    expect(dockerfile).toContain(`RUN ${trustStoreCommand}`);
    expect(dockerfile.indexOf("COPY ")).toBeLessThan(dockerfile.indexOf(`RUN ${trustStoreCommand}`));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("adds CA files only to the derived request for authored build plus steps", async () => {
  const root = await mkdtemp(join(tmpdir(), "lando-image-ca-build-"));
  try {
    // Given
    const pem = new TextEncoder().encode("corp-ca");
    const caPath = join(root, "corp.pem");
    await writeFile(join(root, "Containerfile"), "FROM alpine\n");
    await writeFile(caPath, pem);
    const ca = descriptor(caPath, pem);
    const postBodies: Uint8Array[] = [];
    const api = {
      request: (request: ContainerBuildHttpRequest) =>
        Effect.promise(async () => {
          if (request.method === "POST") postBodies.push(await collect(request.stdin));
          return {
            status: 200,
            body: request.method === "GET" ? "{}" : '{"aux":{"ID":"sha256:base-image"}}',
          };
        }),
    };

    // When
    await Effect.runPromise(
      buildContainerArtifact(
        {
          labels: { "dev.lando.test": "ca" },
          app: appId,
          service: serviceName,
          plan: plan(
            service(
              { kind: "build", context: AbsolutePath.make(root), spec: PortablePath.make("Containerfile") },
              [ca],
            ),
          ),
          buildKey: "ca-build",
          ref: "lando-build-docker-web-ca-build",
        },
        { providerId, api, sourceEnv: {} },
      ),
    );

    // Then
    expect(postBodies).toHaveLength(2);
    expect(tarEntries(postBodies[0] ?? new Uint8Array()).map((entry) => entry.name)).not.toContain(
      `.lando-ca/${ca.archiveName}`,
    );
    expect(tarEntries(postBodies[1] ?? new Uint8Array()).map((entry) => entry.name)).toContain(
      `.lando-ca/${ca.archiveName}`,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test.each([
  ["missing file", { path: "/missing/corp.pem", digest: "a".repeat(64), archiveName: "corp.crt" }],
  ["digest mismatch", { path: "FILE", digest: "b".repeat(64), archiveName: "corp.crt" }],
  ["uppercase digest", { path: "FILE", digest: "A".repeat(64), archiveName: "corp.crt" }],
  ["unsafe archive name", { path: "FILE", digest: "a".repeat(64), archiveName: "../corp.crt" }],
])("rejects %s before the first API request", async (_case, input) => {
  const root = await mkdtemp(join(tmpdir(), "lando-image-ca-failure-"));
  try {
    // Given
    const caPath = join(root, "corp.pem");
    await writeFile(caPath, "corp-ca");
    const ca = { ...input, path: input.path === "FILE" ? caPath : input.path };
    let requests = 0;
    const api = {
      request: () => {
        requests += 1;
        return Effect.succeed({ status: 200, body: "" });
      },
    };

    // When
    const failure = await Effect.runPromise(
      Effect.flip(
        buildContainerArtifact(
          {
            app: appId,
            service: serviceName,
            plan: plan(service({ kind: "ref", ref: "debian:12" }, [ca])),
            buildKey: "ca-failure",
            labels: { "dev.lando.test": "ca" },
            ref: "lando-build-docker-web-ca-failure",
          },
          { providerId, api, sourceEnv: {} },
        ),
      ),
    );

    // Then
    expect(failure._tag).toBe("ProviderInternalError");
    expect(failure.operation).toBe("buildArtifact");
    expect(requests).toBe(0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

const fileBytes = new TextEncoder().encode("#!/bin/sh\necho tool\n");
const fileSha256 = createHash("sha256").update(fileBytes).digest("hex");
const fileAcquisition = (executable: boolean) => ({
  kind: "file",
  url: "https://downloads.test/tool",
  sha256: fileSha256,
  contextName: "tool-1.0.0",
  path: "/usr/local/bin/tool",
  executable,
});
const fileStepService = (acquisitions: ReadonlyArray<Readonly<Record<string, unknown>>>): ServicePlan =>
  makeServicePlanFixture({
    ...service({ kind: "ref", ref: "debian:12" }, []),
    extensions: {
      "@lando/core/service-features": {
        buildSteps: [{ phase: "build", command: "tool --version", acquisitions }],
      },
    },
  });

test.each([
  [true, 0o755],
  [false, 0o644],
] as const)(
  "copies a pinned file (executable %p) to its image path before the step's RUN",
  async (executable, mode) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-image-file-")));
    try {
      // Given
      const source = join(root, "blob");
      await writeFile(source, fileBytes);
      const postBodies: Uint8Array[] = [];
      const api = {
        request: (request: ContainerBuildHttpRequest) =>
          Effect.promise(async () => {
            if (request.method === "POST") postBodies.push(await collect(request.stdin));
            return {
              status: 200,
              body: request.method === "GET" ? "{}" : '{"aux":{"ID":"sha256:base-image"}}',
            };
          }),
      };

      // When
      await Effect.runPromise(
        buildContainerArtifact(
          {
            app: appId,
            service: serviceName,
            plan: plan(fileStepService([fileAcquisition(executable)])),
            buildKey: "file-ref",
            labels: { "dev.lando.test": "file" },
            ref: "lando-build-docker-web-file-ref",
            contextFiles: [
              { contextName: "tool-1.0.0", path: "/usr/local/bin/tool", source, sha256: fileSha256 },
            ],
          },
          { providerId, api, sourceEnv: {} },
        ),
      );

      // Then
      const entries = tarEntries(postBodies[0] ?? new Uint8Array());
      const staged = entries.find((entry) => entry.name === ".lando-files/tool-1.0.0");
      expect({ mode: staged?.mode, content: staged?.content }).toEqual({
        mode,
        content: Buffer.from(fileBytes),
      });
      const dockerfile = new TextDecoder().decode(
        entries.find((entry) => entry.name === "Dockerfile")?.content,
      );
      const copy = 'COPY [".lando-files/tool-1.0.0","/usr/local/bin/tool"]';
      expect(dockerfile.indexOf(copy)).toBeGreaterThan(-1);
      expect(dockerfile.indexOf(copy)).toBeLessThan(dockerfile.indexOf("RUN "));
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test.each(["image", "Dockerfile"] as const)(
  "copies a git source tree to its image directory before the step's RUN on a %s base",
  async (base) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "lando-image-git-")));
    const context = await mkdtemp(join(tmpdir(), "lando-image-git-context-"));
    try {
      // Given a fetched repository tree and the step that declares it
      const readme = new TextEncoder().encode("private tool\n");
      const script = new TextEncoder().encode("#!/bin/sh\necho tool\n");
      await writeFile(join(root, "README.md"), readme);
      await mkdir(join(root, "bin"));
      await writeFile(join(root, "bin", "tool"), script, { mode: 0o755 });
      const digest = createSourceTreeDigest();
      digest.entry("README.md", "file", false, readme);
      digest.entry("bin", "dir", false, new Uint8Array());
      digest.entry("bin/tool", "file", true, script);
      await writeFile(join(context, "Dockerfile"), "FROM debian:12\n");
      const acquisition = {
        kind: "git",
        url: "git@example.test:acme/tool.git",
        ref: "v2.1.0",
        contextName: "authored-git-1-1",
        destination: "/opt/tool",
      };
      const postBodies: Uint8Array[] = [];
      const api = {
        request: (request: ContainerBuildHttpRequest) =>
          Effect.promise(async () => {
            if (request.method === "POST") postBodies.push(await collect(request.stdin));
            return {
              status: 200,
              body: request.method === "GET" ? "{}" : '{"aux":{"ID":"sha256:base-image"}}',
            };
          }),
      };

      // When
      await Effect.runPromise(
        buildContainerArtifact(
          {
            app: appId,
            service: serviceName,
            plan: plan(
              base === "image"
                ? fileStepService([acquisition])
                : {
                    ...fileStepService([acquisition]),
                    artifact: {
                      kind: "build",
                      context: AbsolutePath.make(context),
                      spec: PortablePath.make("Dockerfile"),
                    },
                  },
            ),
            buildKey: "git-ref",
            labels: { "dev.lando.test": "git" },
            ref: "lando-build-docker-web-git-ref",
            contextTrees: [
              { contextName: "authored-git-1-1", destination: "/opt/tool", root, digest: digest.hex() },
            ],
          },
          { providerId, api, sourceEnv: {} },
        ),
      );

      // Then the tree is in the build context, modes kept, and copied before the step runs
      // A Dockerfile base builds first; the tree belongs to the derived build on top of it.
      expect(postBodies).toHaveLength(base === "image" ? 1 : 2);
      const entries = tarEntries(postBodies.at(-1) ?? new Uint8Array());
      const staged = (name: string) =>
        entries.find((entry) => entry.name === `.lando-trees/authored-git-1-1/${name}`);
      expect(staged("README.md")).toMatchObject({ mode: 0o644, content: Buffer.from(readme) });
      expect(staged("bin/tool")).toMatchObject({ mode: 0o755, content: Buffer.from(script) });
      const dockerfile = new TextDecoder().decode(
        entries.find((entry) => entry.name === "Dockerfile")?.content,
      );
      const copy = 'COPY [".lando-trees/authored-git-1-1/","/opt/tool/"]';
      expect(dockerfile.indexOf(copy)).toBeGreaterThan(-1);
      expect(dockerfile.indexOf(copy)).toBeLessThan(dockerfile.indexOf("RUN "));
    } finally {
      await rm(root, { recursive: true, force: true });
      await rm(context, { recursive: true, force: true });
    }
  },
);

test.each([
  ["SHA-256 mismatch", /SHA-256 mismatch/u],
  ["no realized file", /do not match declared acquisitions/u],
  ["path inside a tree destination", /Conflicting derived build context/u],
] as const)("rejects a pinned file with %s before dispatch", async (scenario, reason) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-image-file-reject-")));
  try {
    // Given
    const source = join(root, "blob");
    await writeFile(source, scenario === "SHA-256 mismatch" ? "other bytes" : fileBytes);
    const tree = join(root, "tree");
    await mkdir(tree);
    const treeDigest = createSourceTreeDigest().hex();
    const file = fileAcquisition(true);
    const overlapping = scenario === "path inside a tree destination";
    const acquisitions = overlapping
      ? [
          {
            kind: "npm",
            name: "manager",
            version: "1.0.0",
            contextName: "manager",
            destination: "/usr/local/bin",
          },
          file,
        ]
      : [file];
    const realized = {
      ...(overlapping
        ? {
            contextTrees: [
              { contextName: "manager", destination: "/usr/local/bin", root: tree, digest: treeDigest },
            ],
          }
        : {}),
      contextFiles:
        scenario === "no realized file"
          ? []
          : [{ contextName: file.contextName, path: file.path, source, sha256: fileSha256 }],
    };

    // When
    const result = await Effect.runPromise(
      Effect.result(prepareDerivedBuild(fileStepService(acquisitions), providerId, realized)),
    );

    // Then
    expect(result).toMatchObject({ _tag: "Failure", failure: { _tag: "ProviderInternalError" } });
    expect(result._tag === "Failure" ? result.failure.message : "").toMatch(reason);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
