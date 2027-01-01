import { expect, test } from "bun:test";
import { Effect } from "effect";
import { readPinnedNpmPackage } from "../src/archive.ts";
import { makeTar, makeTarGz, sha256Of } from "./support.ts";

const identity = { name: "@fixture/starter", version: "1.2.3" };
const text = (value: string) => new TextEncoder().encode(value);
const manifest = { name: "package/package.json", bytes: text(JSON.stringify(identity)) };
const pinFor = (bytes: Uint8Array) => ({
  ...identity,
  integrity: { algorithm: "sha256" as const, hex: sha256Of(bytes) },
});

test("reads a reviewed package with relative file keys", async () => {
  const bytes = makeTarGz([
    manifest,
    { name: "package/empty/", typeflag: 0x35 },
    { name: "package/templates/starter/template.yml", bytes: text("id: starter") },
  ]);
  const { files, directories } = await Effect.runPromise(readPinnedNpmPackage(bytes, pinFor(bytes)));
  expect([...directories]).toEqual(["empty", "templates", "templates/starter"]);
  expect([...files.keys()]).toEqual(["package.json", "templates/starter/template.yml"]);
  expect(new TextDecoder().decode(files.get("templates/starter/template.yml"))).toBe("id: starter");
});

test.each([
  ["traversal", { name: "package/../stray" }],
  ["outside the package root", { name: "stray/file" }],
  ["links", { name: "package/link", typeflag: 0x32, link: "package.json" }],
  ["special files", { name: "package/device", typeflag: 0x33 }],
  ["duplicate paths", manifest],
  ["case aliases", { name: "package/PACKAGE.json" }],
  ["file-directory conflicts", { name: "package/package.json/subdir" }],
] as const)("rejects %s", async (_label, record) => {
  const bytes = makeTarGz([manifest, record]);
  expect((await Effect.runPromiseExit(readPinnedNpmPackage(bytes, pinFor(bytes))))._tag).toBe("Failure");
});

test.each([
  '{"name":"@fixture/starter","\\u006eame":"@fixture/starter","version":"1.2.3"}',
  '{"name":"@fixture/starter","version":"1.2.4"}',
  '{"name":"@fixture/starter","version":"1.2.3","other":{"key":1,"key":2}}',
])("rejects ambiguous or mismatched package identity", async (json) => {
  const bytes = makeTarGz([{ ...manifest, bytes: text(json) }]);
  expect((await Effect.runPromiseExit(readPinnedNpmPackage(bytes, pinFor(bytes))))._tag).toBe("Failure");
});

test("rejects bad integrity and incomplete tar termination", async () => {
  const bytes = makeTar([manifest]);
  const wrong = { ...identity, integrity: { algorithm: "sha256" as const, hex: "0".repeat(64) } };
  expect((await Effect.runPromiseExit(readPinnedNpmPackage(bytes, wrong)))._tag).toBe("Failure");
  const truncated = bytes.subarray(0, bytes.length - 512);
  expect((await Effect.runPromiseExit(readPinnedNpmPackage(truncated, pinFor(truncated))))._tag).toBe(
    "Failure",
  );
});
