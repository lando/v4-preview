import { expect, test } from "bun:test";
import { failureOutcomeFromCause, identityRedactor } from "@lando/sdk/command-result";
import { AppId } from "@lando/sdk/schema";
import { Effect, Exit, Stream } from "effect";
import { dataHelperImage, makeProviderDataPlane } from "../src/data-plane.ts";
import { encodeUstarHeader, endOfArchive, padToBlock } from "../src/tar.ts";
import { FakeEngine } from "./support/fake-engine.ts";

const member = (name: string, size: number): Buffer =>
  Buffer.concat([
    encodeUstarHeader({ typeflag: "0", size, name, mode: 0o600 }),
    Buffer.alloc(size, 0x61),
    new Uint8Array(padToBlock(size)),
  ]);
const first = member("./ibdata1", 700);
const second = member("./mysql.ibd", 300);
const complete = Buffer.concat([first, second, endOfArchive()]);

const exportFrom = async (stdout: Uint8Array, exitCode = 0) => {
  const received: Uint8Array[] = [];
  const plane = makeProviderDataPlane({
    providerId: "test",
    api: new FakeEngine({ stdout, exitCode, frameSize: 137 }).api,
    capabilities: { volumeSnapshot: "none", volumeArchive: true },
    redactor: identityRedactor,
    pullHelperImage: (ref) => Effect.succeed({ ref, digest: dataHelperImage.digest }),
  });
  const exit = await Effect.runPromiseExit(
    Effect.scoped(
      plane
        .exportVolume({ app: AppId.make("app"), store: "data" })
        .pipe(Stream.runForEach((chunk) => Effect.sync(() => void received.push(chunk)))),
    ),
  );
  return {
    bytes: Buffer.concat(received),
    error: Exit.isFailure(exit) ? failureOutcomeFromCause(exit.cause).error : undefined,
  };
};

test.each([
  ["both end blocks", complete],
  ["only the first end block", complete.subarray(0, complete.length - 512)],
  ["blocking-factor padding", Buffer.concat([complete, new Uint8Array(8192)])],
])("exportVolume passes an archive with %s through unchanged", async (_case, archive) => {
  const exported = await exportFrom(archive);
  expect(exported.error).toBeUndefined();
  expect(exported.bytes.equals(archive)).toBe(true);
});

test.each([
  ["at a member boundary", first],
  ["inside a member", complete.subarray(0, first.length + 600)],
  ["inside a header", complete.subarray(0, first.length + 100)],
  ["before any byte", new Uint8Array()],
])("exportVolume fails when the stream ends %s although the helper exits 0", async (_case, archive) => {
  const { error } = await exportFrom(archive);
  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    operation: "exportVolume",
    store: "data",
    remediation: expect.stringMatching(/lando doctor.*retry/u),
  });
});

test("a failed export helper keeps its exit code instead of reporting a short archive", async () => {
  const { error } = await exportFrom(first, 2);
  expect(error).toMatchObject({
    _tag: "VolumeOperationError",
    message: "Lando's volume archive helper exited unsuccessfully.",
    details: { exitCode: 2 },
  });
});
