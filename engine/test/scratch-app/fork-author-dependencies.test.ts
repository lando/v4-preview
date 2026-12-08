import { expect, test } from "bun:test";
import { resolve } from "node:path";
import { planForkAuthorProjection } from "../../src/scratch-app/fork-author-layout.ts";

const app = resolve("project");
const scratch = resolve("managed");
const linked = resolve("workspace/first");
const nested = resolve("workspace/first/node_modules/leaf");
const options = {
  appRoot: app,
  destinationRoot: scratch,
  explicitExcludes: [],
  omittedLayers: [],
  selectedFiles: [".lando.ts"],
};

test("places reached aliases at their lookup slots without duplicating the linked package", () => {
  const { entries } = planForkAuthorProjection(options, {
    packages: [
      {
        root: linked,
        aliases: [
          { owner: app, relative: "node_modules/first" },
          { owner: app, relative: "node_modules/second" },
        ],
      },
      { root: nested, aliases: [{ owner: linked, relative: "node_modules/leaf" }] },
    ],
    files: [],
    links: [],
    edges: [],
  });

  expect(entries.map(({ kind, destination }) => [kind, destination])).toEqual([
    ["tree", "node_modules/first"],
    ["link", "node_modules/second"],
    ["tree", "node_modules/first/node_modules/leaf"],
  ]);
  expect(entries[1]).toMatchObject({ target: "node_modules/first" });
});

test("preserves physical store scopes and records the managed target for replay", () => {
  const physical = "node_modules/.pnpm/tool/node_modules/@fixture/tool";
  const root = resolve(app, physical);
  const { entries, edges } = planForkAuthorProjection(options, {
    packages: [{ root, aliases: [{ owner: app, relative: "node_modules/@fixture/tool" }] }],
    files: [],
    links: [],
    edges: [
      {
        importer: resolve(app, ".lando.ts"),
        mode: "import",
        specifier: "@fixture/tool",
        target: resolve(root, "entry.js"),
      },
    ],
  });
  expect(entries[0]).toMatchObject({ kind: "tree", source: root, destination: physical });
  expect(entries[1]).toEqual({
    kind: "link",
    target: physical,
    destination: "node_modules/@fixture/tool",
    directory: true,
  });
  expect(edges).toEqual([
    {
      importer: resolve(scratch, ".lando.ts"),
      mode: "import",
      specifier: "@fixture/tool",
      target: resolve(scratch, physical, "entry.js"),
    },
  ]);
});

test("refuses an explicit alias exclusion rather than making the package available through another alias", () => {
  const origin = { kind: "file", file: resolve(app, ".lando/fork-ignore"), line: 2 } as const;
  expect(() =>
    planForkAuthorProjection(
      { ...options, explicitExcludes: [{ pattern: "node_modules/second/", origin }] },
      {
        packages: [
          {
            root: linked,
            aliases: [
              { owner: app, relative: "node_modules/first" },
              { owner: app, relative: "node_modules/second" },
            ],
          },
        ],
        files: [],
        links: [],
        edges: [
          {
            importer: resolve(app, ".lando.ts"),
            specifier: "second",
            target: resolve(linked, "index.js"),
            mode: "import",
          },
        ],
      },
    ),
  ).toThrow(
    expect.objectContaining({ reason: "excluded", rule: "node_modules/second/", ruleOrigin: origin }),
  );
});

test("reserves an empty dependency directory when no packages are reached, unless excluded", () => {
  const closure = { packages: [], files: [], links: [], edges: [] };
  expect(planForkAuthorProjection(options, closure).entries).toEqual([
    { kind: "directory", destination: "node_modules" },
  ]);
  expect(() =>
    planForkAuthorProjection(
      { ...options, explicitExcludes: [{ pattern: "node_modules/", origin: { kind: "flag", index: 0 } }] },
      closure,
    ),
  ).toThrow(
    expect.objectContaining({
      reason: "excluded",
      rule: "node_modules/",
      ruleOrigin: { kind: "flag", index: 0 },
    }),
  );
});

test("does not restore an omitted layer through a required app-local link", () => {
  const omitted = resolve(app, ".lando.local.ts");
  expect(() =>
    planForkAuthorProjection(
      { ...options, omittedLayers: [".lando.local.ts"] },
      {
        packages: [],
        files: [omitted],
        links: [{ path: resolve(app, "renamed.ts"), target: omitted, directory: false }],
        edges: [
          {
            importer: resolve(app, ".lando.ts"),
            mode: "import",
            specifier: "./renamed.ts",
            target: omitted,
          },
        ],
      },
    ),
  ).toThrow(
    expect.objectContaining({
      reason: "excluded",
      rule: "--no-local-overrides",
      importer: resolve(app, ".lando.ts"),
    }),
  );
});
