import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { folderAppName, landofileNameSource } from "@lando/landofile/app-name";
import { findReservedAppName, makeUserAppResolution } from "@lando/landofile/app-resolution";
import { lintLandofile } from "@lando/landofile/lint";
import { loadLandofileLayers } from "@lando/landofile/service";
import { Effect } from "effect";
import { provenanceOf } from "../src/provenance.ts";
import { makeTestLandofilePorts } from "./support.ts";

const withFolder = async (
  name: string,
  files: Readonly<Record<string, string>>,
  run: (root: string) => Promise<void>,
) => {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "lando-app-name-")));
  const root = join(parent, name);
  try {
    await mkdir(root);
    for (const [file, content] of Object.entries(files)) await writeFile(join(root, file), content);
    await run(root);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
};

const load = (root: string, folderName?: string) =>
  Effect.runPromise(
    loadLandofileLayers(
      root,
      join(root, ".lando.yml"),
      folderName === undefined
        ? undefined
        : { folderName, ports: makeTestLandofilePorts(root), templates: { modules: [] } },
    ),
  );

const unnamed = 'lando: "^4"\n';
const resolution = makeUserAppResolution({ assertVersionConstraint: () => Effect.void });

describe("the name of an app whose Landofile sets none", () => {
  test.each(["shop", "My Client Site", "日本語"])("is its folder's name: %s", (folder) =>
    withFolder(folder, { ".lando.yml": unnamed }, async (root) => {
      const landofile = await load(root);

      expect(landofile.document.name).toBe(folder);
      expect(landofileNameSource(landofile)).toEqual({ kind: "folder" });
    }),
  );

  test("points at the override whose `!reset` removed the authored name", () =>
    withFolder(
      "shop",
      { ".lando.yml": "name: authored\n", ".lando.user.yml": "name: !reset null\n" },
      async (root) => {
        const landofile = await load(root);

        expect(landofile.document.name).toBe("shop");
        expect(landofileNameSource(landofile)).toEqual({ kind: "folder", reset: true });
        expect(provenanceOf(landofile)?.origins.children.get("name")?.source).toMatchObject({
          file: join(root, ".lando.user.yml"),
          layer: "user",
        });
      },
    ));

  test("is the real folder's name when the app is opened through a symlink", () =>
    withFolder("shop", { ".lando.yml": unnamed }, async (root) => {
      const link = join(root, "..", "current");
      await symlink(root, link);

      expect((await load(link)).document.name).toBe("shop");
    }));

  test("is `app` at a filesystem root and the path's last part when the folder does not exist", async () => {
    expect(await Effect.runPromise(folderAppName("/"))).toBe("app");
    expect(await Effect.runPromise(folderAppName("/no/such/folder/shop"))).toBe("shop");
  });

  test("changes neither the file nor its recorded source digests", () =>
    withFolder("shop", { ".lando.yml": unnamed }, async (root) => {
      const first = await load(root, "first");
      const second = await load(root, "second");

      expect([first.document.name, second.document.name]).toEqual(["first", "second"]);
      expect(provenanceOf(first)?.documents).toEqual(provenanceOf(second)?.documents);
      expect(await readFile(join(root, ".lando.yml"), "utf8")).toBe(unnamed);
    }));
});

describe("an authored name", () => {
  test.each([
    ["the Landofile", { ".lando.yml": "name: authored\n" }, ".lando.yml", "canonical"],
    [
      "the local override",
      { ".lando.yml": unnamed, ".lando.local.yml": "name: authored\n" },
      ".lando.local.yml",
      "local",
    ],
    [
      "an expression",
      { ".lando.yml": "name: \"{{ env.LANDO_NO_SUCH_VARIABLE | default('authored') }}\"\n" },
      ".lando.yml",
      "canonical",
    ],
  ] as const)("wins over the folder from %s", (_label, files, file, layer) =>
    withFolder("folder", files, async (root) => {
      const landofile = await load(root);

      expect(landofile.document.name).toBe("authored");
      expect(landofileNameSource(landofile)).toEqual({ kind: "landofile", file: join(root, file), layer });
    }),
  );

  test.each(['""', '"   "'])("cannot be blank: %s", (name) =>
    withFolder("folder", { ".lando.yml": `name: ${name}\n` }, async (root) => {
      await expect(load(root)).rejects.toMatchObject({
        _tag: "LandofileValidationError",
        issues: [
          expect.objectContaining({
            path: ["name"],
            message: "The app name is empty.",
            suggestion: "Set a name, or remove `name:` to use the name of the app's folder.",
          }),
        ],
      });
    }),
  );
});

describe("a folder with a reserved name", () => {
  test.each([
    ["global", "app-global"],
    ["Scratch Shop A1B2C3", "shop-a1b2c3"],
  ])("refuses an unnamed app in %s and explains where the name came from", (folder, suggested) =>
    withFolder(folder, { ".lando.yml": unnamed }, async (root) => {
      const file = join(root, ".lando.yml");
      const open = () => Effect.runPromise(resolution.loadUserLandofileFile(file));

      await expect(open()).rejects.toMatchObject({
        _tag: "AppIdReservedError",
        suggested,
        remediation: expect.stringMatching(
          new RegExp(`named after its folder, "${folder}".*name: ${suggested}`, "u"),
        ),
      });
      await writeFile(file, `name: ${suggested}\n`);
      expect((await open()).document.name).toBe(suggested);
    }),
  );

  test("is found from the layers' text, unless a layer names the app", () =>
    withFolder("global", { ".lando.yml": "services: nonsense\n" }, async (root) => {
      const find = () => Effect.runPromise(findReservedAppName(root, new Map()));

      expect(await find()).toMatchObject({ source: "folder", file: join(root, ".lando.yml") });
      await writeFile(join(root, ".lando.local.yml"), "name: shop\n");
      expect(await find()).toBeUndefined();
    }));

  test("is found when an override resets the authored name", () =>
    withFolder(
      "global",
      { ".lando.yml": "name: shop\nservices: nonsense\n", ".lando.local.yml": "name: !reset null\n" },
      async (root) => {
        const find = () => Effect.runPromise(findReservedAppName(root, new Map()));

        expect(await find()).toMatchObject({
          source: "folder",
          layer: "local",
          file: join(root, ".lando.local.yml"),
          refusal: { suggested: "app-global" },
        });
        await writeFile(join(root, ".lando.user.yml"), "name: mine\n");
        expect(await find()).toBeUndefined();
      },
    ));
});

test("lint of a Landofile that cannot load names the app like the loader would", () =>
  withFolder("shop", { ".lando.yml": "services: nonsense\n" }, async (root) => {
    const app = async () => (await Effect.runPromise(lintLandofile({ cwd: root }))).app;

    expect(await app()).toBe("shop");
    await writeFile(join(root, ".lando.dist.yml"), "name: base\n");
    await writeFile(join(root, ".lando.local.yml"), "name: mine\n");
    expect(await app()).toBe("mine");
  }));
