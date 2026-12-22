import { expect, test } from "bun:test";
import { orDieWithRole } from "@lando/sdk/command-result";
import { Effect } from "effect";
import { archiveAcquisition } from "../src/acquire-archive.ts";
import { npmAcquisition } from "../src/acquire-npm.ts";
import { makeStorage } from "../src/storage.ts";
import { withTestSources } from "../src/testing.ts";
import {
  makeFakeNpmRegistry,
  makeTarGz,
  npmVersion,
  packageTarball,
  sha256Of,
  sriSha512,
} from "./support.ts";

test("only a verified cold npm acquisition delivers the requested bounded records", async () => {
  const name = "fixture";
  const version = "1.0.0";
  const tarball = "https://registry.test/fixture.tgz";
  const descriptor = { id: "fixture", path: "starter", summary: "Fixture starter" };
  const manifest = JSON.stringify({
    name,
    version,
    landoPlugin: {
      contributes: { templates: [descriptor] },
    },
  });
  const template = "id: fixture\n";
  const encode = new TextEncoder();
  const paths = "declared-template";
  const bytes = makeTarGz([
    { name: "package/package.json", bytes: encode.encode(manifest) },
    { name: "package/starter/template.yml", bytes: encode.encode(template) },
    { name: "package/starter/files/index.txt", bytes: encode.encode("hello") },
    { name: "package/other/files/index.txt", bytes: encode.encode("undeclared") },
    { name: "package/README.md", bytes: encode.encode("a".repeat(64 * 1024 + 1)) },
    { name: "package/empty/", bytes: new Uint8Array(), typeflag: 0x35 },
  ]);
  const npm = makeFakeNpmRegistry();
  npm.setPackument(name, npmVersion({ name, version, dist: { tarball, integrity: sriSha512(bytes) } }));
  npm.setTarball(tarball, packageTarball({ "package.json": manifest }));

  await withTestSources({}, ({ root, stateStore, session }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const options = { stateStore, transports: { npmRegistry: npm.transport } };
        const storage = makeStorage(options, root, { token: crypto.randomUUID(), createdAt: 0 });
        yield* Effect.acquireRelease(storage.initialize, () =>
          storage.release.pipe(orDieWithRole("cleanup")),
        );
        const archives = archiveAcquisition(options, storage);
        const acquire = npmAcquisition(options, storage, archives);
        const pin = yield* acquire.session.resolveNpm({ name, selector: version });
        expect(yield* Effect.result(acquire.materializeNpmWithCapture(pin, {}, paths))).toMatchObject({
          _tag: "Failure",
          failure: { kind: "integrity-mismatch" },
        });

        npm.setTarball(tarball, bytes);
        const { snapshot, capture } = yield* acquire.materializeNpmWithCapture(pin, {}, paths);
        if (capture.status !== "captured") throw new Error("Expected verified records");
        expect(capture.value.descriptor).toStrictEqual(descriptor);
        expect(Object.isFrozen(capture.value.descriptor)).toBe(true);
        expect(capture.value.archiveSha256).toBe(sha256Of(bytes));
        expect(capture.value.copyRecords()).toEqual(
          new Map([
            ["package/package.json", encode.encode(manifest)],
            ["package/starter/template.yml", encode.encode(template)],
            ["package/starter/files/index.txt", encode.encode("hello")],
          ]),
        );
        const copiedTemplate = capture.value.copyRecords().get("package/starter/template.yml");
        if (copiedTemplate === undefined) throw new Error("Expected the requested template");
        copiedTemplate.fill(0);
        expect(capture.value.copyRecords().get("package/starter/template.yml")).toEqual(
          encode.encode(template),
        );

        expect(yield* acquire.materializeNpmWithCapture(pin, { network: false }, paths)).toEqual({
          snapshot,
          capture: { status: "unavailable", reason: "warm" },
        });
        expect(npm.calls.tarball).toHaveLength(2);

        for (const [requested, expected] of [
          [["package/missing.yml"], { status: "unavailable", reason: "missing" }],
          [["package/empty"], { status: "refused", reason: "record" }],
          [["package/README.md"], { status: "refused", reason: "budget" }],
          [
            Array.from({ length: 9 }, (_, index) => `package/file-${index}.txt`),
            { status: "refused", reason: "budget" },
          ],
        ] as const) {
          expect(yield* acquire.materializeNpmWithCapture(pin, { exact: true }, requested)).toEqual({
            snapshot,
            capture: expected,
          });
        }
        expect(yield* session.materializeNpm(pin, { network: false })).toStrictEqual({
          root: snapshot.root,
          key: snapshot.key,
          pin: snapshot.pin,
          treeDigest: snapshot.treeDigest,
        });
        expect("materializeNpmWithCapture" in session).toBe(false);
        expect(npm.calls.tarball).toHaveLength(6);

        for (const [selector, packageJson, payload, expected] of [
          ["1.0.1", JSON.stringify({ name }), "hello", { status: "unavailable", reason: "missing" }],
          [
            "1.0.2",
            manifest.replace('"summary":"Fixture starter"', '"summary":42'),
            "hello",
            { status: "refused", reason: "record" },
          ],
          ["1.0.3", manifest, "a".repeat(64 * 1024), { status: "refused", reason: "budget" }],
        ] as const) {
          const variant = packageTarball({
            "package.json": packageJson,
            "starter/template.yml": template,
            "starter/files/index.txt": payload,
          });
          npm.setPackument(
            name,
            npmVersion({
              name,
              version: selector,
              dist: { tarball, integrity: sriSha512(variant) },
            }),
          );
          npm.setTarball(tarball, variant);
          const variantPin = yield* acquire.session.resolveNpm({ name, selector });
          const result = yield* acquire.materializeNpmWithCapture(variantPin, {}, paths);
          expect(result.capture).toEqual(expected);
        }
      }),
    ),
  );
});
