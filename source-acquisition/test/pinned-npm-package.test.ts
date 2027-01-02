import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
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

const tarball = "https://registry.invalid/@fixture/starter/-/starter-1.2.3.tgz";
const routes = {
  registry: "https://registry.invalid/",
  metadataUrl: "https://registry.invalid/@fixture%2fstarter",
  tarball,
};
const reviewedArchive = makeTarGz([manifest]);
const reviewedIntegrity = `sha512-${createHash("sha512").update(reviewedArchive).digest("base64")}`;
const reviewedShasum = createHash("sha1").update(reviewedArchive).digest("hex");
const packumentFor = (
  dist: Record<string, unknown> = { tarball, integrity: reviewedIntegrity, shasum: reviewedShasum },
  version: Record<string, unknown> = identity,
) => ({
  name: identity.name,
  "dist-tags": { latest: "99.0.0", [identity.version]: "99.0.0" },
  versions: { [identity.version]: { ...version, dist } },
});

test.each(["sha256", "sha384", "sha512"] as const)(
  "verifies exact reviewed registry identity and %s SRI independently of dist-tags",
  async (algorithm) => {
    const integrity = `${algorithm}-${createHash(algorithm).update(reviewedArchive).digest("base64")}`;
    const packument = text(JSON.stringify(packumentFor({ tarball, integrity })));
    const result = await Effect.runPromise(
      readPinnedNpmPackage(reviewedArchive, pinFor(reviewedArchive), { packument, ...routes }),
    );
    expect([...result.files.keys()]).toEqual(["package.json"]);
  },
);

test.each([
  ["wrong package", text(JSON.stringify({ ...packumentFor(), name: "@fixture/other" }))],
  ["no exact version", text(JSON.stringify({ ...packumentFor(), versions: {} }))],
  ["wrong release name", text(JSON.stringify(packumentFor(undefined, { ...identity, name: "other" })))],
  ["wrong release version", text(JSON.stringify(packumentFor(undefined, { ...identity, version: "1.2.4" })))],
  ["missing identity", text(JSON.stringify(packumentFor(undefined, {})))],
  [
    "different tarball",
    text(JSON.stringify(packumentFor({ tarball: `${tarball}?other`, integrity: reviewedIntegrity }))),
  ],
  ["SHA-1 only", text(JSON.stringify(packumentFor({ tarball, shasum: reviewedShasum })))],
  [
    "multiple SRI entries",
    text(JSON.stringify(packumentFor({ tarball, integrity: `${reviewedIntegrity} ${reviewedIntegrity}` }))),
  ],
  [
    "noncanonical SRI",
    text(JSON.stringify(packumentFor({ tarball, integrity: reviewedIntegrity.replace(/=+$/u, "") }))),
  ],
  [
    "malformed shasum",
    text(JSON.stringify(packumentFor({ tarball, integrity: reviewedIntegrity, shasum: null }))),
  ],
  [
    "conflicting shasum",
    text(JSON.stringify(packumentFor({ tarball, integrity: reviewedIntegrity, shasum: "0".repeat(40) }))),
  ],
  [
    "duplicate key",
    text(String.raw`{"ignored":{"key":true,"\u006bey":false},${JSON.stringify(packumentFor()).slice(1)}`),
  ],
  ["invalid UTF-8", new Uint8Array([0xff])],
  ["oversized packument", new Uint8Array(4 * 1024 * 1024 + 1)],
] as const)("refuses registry evidence with %s", async (_label, packument) => {
  const result = await Effect.runPromise(
    Effect.flip(readPinnedNpmPackage(reviewedArchive, pinFor(reviewedArchive), { packument, ...routes })),
  );
  expect(result.kind).toBe("extract-failed");
});

test.each([
  [
    "registry userinfo",
    {
      registry: "https://user@registry.invalid/",
      metadataUrl: "https://user@registry.invalid/@fixture%2fstarter",
    },
  ],
  ["transfer query", { tarball: "https://registry.invalid/archive.tgz?marker" }],
  ["wrong scope", { metadataUrl: "https://registry.invalid/@other%2fstarter" }],
  ["wrong port", { registry: "https://registry.invalid:8443/" }],
  ["wrong registry path", { registry: "https://registry.invalid/private/" }],
  ["credentials", { tarball: "https://user@registry.invalid/archive.tgz" }],
  ["insecure transfer", { tarball: "http://registry.invalid/archive.tgz" }],
  ["encoded path", { tarball: "https://registry.invalid/a%2fb" }],
  ["ambiguous path", { tarball: "https://registry.invalid/a/../archive.tgz" }],
  ["fragment", { tarball: "https://registry.invalid/archive.tgz#fragment" }],
  ["missing file", { tarball: "https://registry.invalid" }],
] as const)("refuses recorded routes with %s", async (_label, overrides) => {
  const route = { ...routes, ...overrides };
  const packument = text(
    JSON.stringify(packumentFor({ tarball: route.tarball, integrity: reviewedIntegrity })),
  );
  const result = await Effect.runPromise(
    Effect.flip(readPinnedNpmPackage(reviewedArchive, pinFor(reviewedArchive), { ...route, packument })),
  );
  expect(result.kind).toBe("extract-failed");
});

test("requires the registry SRI and index pin to verify the same archive bytes", async () => {
  const differentArchive = makeTar([manifest]);
  const packument = text(JSON.stringify(packumentFor()));
  const result = await Effect.runPromiseExit(
    readPinnedNpmPackage(differentArchive, pinFor(differentArchive), { packument, ...routes }),
  );
  expect(result._tag).toBe("Failure");
});
