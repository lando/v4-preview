import { describe, expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { AppPlan, PortablePath, ServiceName } from "@lando/sdk/schema";
import { Effect, Exit, Schema, Stream } from "effect";
import { serviceContainerName } from "../src/container-name.ts";
import { makeProviderDataPlane } from "../src/data-plane.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "../src/tar.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const plan = Schema.decodeUnknownSync(AppPlan)({
  id: "fixture",
  name: "fixture",
  slug: "fixture",
  root: "/fixture",
  provider: "test",
  services: {},
  routes: [],
  stores: [],
  fileSync: [],
  extensions: {},
  metadata: { resolvedAt: "2026-01-01T00:00:00Z", source: "/fixture/.lando.yml", runtime: 4 },
});
const target = { app: plan.id, service: ServiceName.make("database"), plan };
const payload = Uint8Array.of(0x00, 0xff, 0x01, 0x00, 0x2f);
const encoder = new TextEncoder();
const longPath = `${"d".repeat(100)}.bak`;

const member = (
  type: string,
  data = new Uint8Array(),
  { name = "backup.bak", size = data.byteLength } = {},
): Buffer => {
  const header = encodeUstarHeader({ typeflag: "0", size, name, mode: 0o644 });
  header[156] = type.charCodeAt(0);
  if (type === "1" || type === "2") header.set(encoder.encode("other.bak"), 157);
  header.fill(0x20, 148, 156);
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.set(encoder.encode(`${checksum.toString(8).padStart(6, "0")}\0 `), 148);
  return Buffer.concat([header, data, new Uint8Array(padToBlock(data.byteLength))]);
};

const pax = (key: string, value: string): string => {
  const body = ` ${key}=${value}\n`;
  let length = body.length + 1;
  while (`${length}${body}`.length !== length) length = `${length}${body}`.length;
  return `${length}${body}`;
};

const archive = (...members: readonly Uint8Array[]): Buffer => Buffer.concat([...members, endOfArchive()]);
const paxFile = (record: string): Buffer =>
  archive(member("x", encoder.encode(record)), member("0", payload, { size: 0 }));
const corrupt = (entry: Buffer): Buffer => {
  const bytes = Buffer.from(entry);
  bytes[0] = 0x78;
  return bytes;
};

const planeOn = (engine: FakeEngine) =>
  makeProviderDataPlane({
    providerId: "test",
    api: engine.api,
    capabilities: { volumeSnapshot: "none" },
    redactor: identityRedactor,
  });

const copy = (bytes: Uint8Array) => {
  const engine = new FakeEngine();
  const chunks = [];
  for (let offset = 0; offset < bytes.byteLength; offset += 137) {
    chunks.push(bytes.subarray(offset, offset + 137));
  }
  engine.feeds.set("archive.get", Stream.fromIterable(chunks));
  return planeOn(engine).copyFromService(target, { sourcePath: PortablePath.make(`/backup/${longPath}`) });
};

test.each([
  ["USTAR regular file", archive(member("0", payload)), payload],
  ["NUL regular-file flag", archive(member("\0", payload)), payload],
  ["empty regular file", archive(member("0")), new Uint8Array()],
  [
    "PAX long path",
    archive(
      member("x", encoder.encode(pax("path", longPath))),
      member("\0", payload, { name: "placeholder/" }),
    ),
    payload,
  ],
  ["PAX size override", paxFile(pax("size", `${payload.byteLength}`)), payload],
  [
    "global PAX headers",
    archive(member("g", encoder.encode(pax("size", "0") + pax("path", "not-a-file/"))), member("0", payload)),
    payload,
  ],
  [
    "GNU long name",
    archive(member("L", encoder.encode(`${longPath}\0`)), member("\0", payload, { name: "placeholder/" })),
    payload,
  ],
] as const)("copyFromService streams exact file bytes for %s", async (_case, bytes, expected) => {
  const copied = await Effect.runPromise(Effect.scoped(Stream.runCollect(copy(bytes))));
  expect(Buffer.concat(copied)).toEqual(Buffer.from(expected));
});

test.each([
  ["directory with a nested file", archive(member("5"), member("0", payload))],
  ["symlink", archive(member("2"))],
  ["hardlink", archive(member("1"))],
  ["FIFO", archive(member("6"))],
  ["unknown type", archive(member("Z", payload))],
  ["bad file checksum", archive(corrupt(member("0", payload)))],
  [
    "bad PAX checksum",
    archive(corrupt(member("x", encoder.encode(pax("path", longPath)))), member("0", payload)),
  ],
  ["malformed PAX record", paxFile("999 size=5\n")],
  ["PAX record without a newline", paxFile("8 size=5")],
  ["invalid PAX size", paxFile(pax("size", "5b"))],
  ["unsafe PAX size", paxFile(pax("size", "9007199254740992"))],
  [
    "PAX directory spelling on a legacy NUL entry",
    archive(member("x", encoder.encode(pax("path", "directory/"))), member("\0", payload)),
  ],
  ["orphan PAX header", archive(member("x", encoder.encode(pax("path", longPath))))],
  ["no file", archive()],
  ["two files", archive(member("0", payload), member("\0", payload))],
  ["directory after a file", archive(member("0", payload), member("5"))],
  ["truncated header", member("0", payload).subarray(0, 511)],
  ["truncated payload", member("0", payload).subarray(0, 514)],
  ["truncated padding", member("0", payload).subarray(0, 517)],
  ["missing archive terminator", member("0", payload)],
  ["truncated archive terminator", archive(member("0", payload)).subarray(0, -512)],
  [
    "another file appended after the terminator",
    Buffer.concat([archive(member("0", payload)), archive(member("0", payload))]),
  ],
  ["truncated PAX payload", member("x", encoder.encode(pax("path", longPath))).subarray(0, 520)],
] as const)("copyFromService rejects %s with a tagged copy failure", async (_case, bytes) => {
  const exit = await Effect.runPromiseExit(Effect.scoped(Stream.runDrain(copy(bytes))));
  if (Exit.isSuccess(exit)) throw new Error("Expected copy failure, got a successful stream");
  expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
    _tag: "ServiceCopyError",
    operation: "copyFromService",
    cause: expect.any(RangeError),
    remediation: expect.stringMatching(/\S/u),
  });
});

test("copyFromService uses a PAX-only size above 8 GiB before reporting truncated file data", async () => {
  const prefix = Buffer.concat([
    member("x", encoder.encode(pax("size", `${8 * 1024 ** 3 + 1}`))),
    member("0", payload, { size: 0 }).subarray(0, 512 + payload.byteLength),
  ]);
  const received: Uint8Array[] = [];
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      copy(prefix).pipe(
        Stream.tap((chunk) =>
          Effect.sync(() => {
            received.push(chunk);
          }),
        ),
        Stream.runDrain,
      ),
    ),
  );
  if (Exit.isSuccess(exit)) throw new Error("Expected a truncated-file failure");
  expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
    _tag: "ServiceCopyError",
    operation: "copyFromService",
    remediation: expect.stringMatching(/\S/u),
  });
  expect(Buffer.concat(received)).toEqual(Buffer.from(payload));
});

describe("copyFromService bound to an inspected container", () => {
  const containerName = serviceContainerName(plan, "database");
  const bound = (engine: FakeEngine, expectedContainerId: string) => {
    engine.feeds.set("archive.get", Stream.make(archive(member("0", payload))));
    return planeOn(engine).copyFromService(
      { ...target, expectedContainerId },
      { sourcePath: PortablePath.make("/tmp/status.json") },
    );
  };
  const archiveReads = (engine: FakeEngine) =>
    engine.requests.filter(({ operation }) => operation === "archive.get").map(({ path }) => path);

  test("reads the inspected container by its id", async () => {
    // Given
    const engine = new FakeEngine().seedContainer(containerName);
    const inspected = engine.containers.get(containerName)?.id ?? "";

    // When
    const copied = await Effect.runPromise(Effect.scoped(Stream.runCollect(bound(engine, inspected))));

    // Then
    expect(Buffer.concat(copied)).toEqual(Buffer.from(payload));
    expect(archiveReads(engine)).toEqual([
      `/containers/${inspected}/archive?path=${encodeURIComponent("/tmp/status.json")}`,
    ]);
  });

  test("refuses a container replaced after inspection and reads no bytes", async () => {
    // Given the service's container is replaced between the caller's inspect and its copy.
    const engine = new FakeEngine().seedContainer(containerName);
    const inspected = engine.containers.get(containerName)?.id ?? "";
    engine.containers.remove(containerName);
    engine.seedContainer(containerName);

    // When
    const exit = await Effect.runPromiseExit(Effect.scoped(Stream.runCollect(bound(engine, inspected))));

    // Then
    if (Exit.isSuccess(exit)) throw new Error("Expected the replaced container to fail the copy");
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "ServiceCopyError",
      operation: "copyFromService",
      service: "database",
      message: expect.stringContaining("replaced"),
      details: { reason: "container-identity-changed" },
    });
    expect(archiveReads(engine)).toEqual([]);
  });

  test("marks a container removed after inspection as changed, not as a missing path", async () => {
    // Given the service's container is gone by the time the copy inspects it, so the engine answers 404.
    const engine = new FakeEngine().seedContainer(containerName);
    const inspected = engine.containers.get(containerName)?.id ?? "";
    engine.containers.remove(containerName);

    // When
    const exit = await Effect.runPromiseExit(Effect.scoped(Stream.runCollect(bound(engine, inspected))));

    // Then the 404 is attributed to the container, which callers that read 404 as "no such path" can tell apart.
    if (Exit.isSuccess(exit)) throw new Error("Expected the removed container to fail the copy");
    expect(failureOutcomeFromCause(exit.cause).error).toMatchObject({
      _tag: "ServiceCopyError",
      service: "database",
      details: { reason: "container-identity-changed", status: 404, expectedContainerId: inspected },
    });
    expect(archiveReads(engine)).toEqual([]);
  });
});
