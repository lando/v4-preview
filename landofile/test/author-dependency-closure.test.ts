import { afterEach, expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rename, rm, symlink, truncate } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { HostApprovalRequiredError, ProcessExecError } from "@lando/sdk/errors";
import type { ProcessRunner } from "@lando/sdk/services";
import { Effect, Stream } from "effect";
import {
  discoverAuthorClosure,
  verifyAuthorClosure,
  withVerifiedAuthorEdges,
} from "../src/author-dependency-closure.ts";
import { scanAuthorImports } from "../src/author-imports.ts";
import { prepareLandofileSource } from "../src/source.ts";
import { readSourceFile } from "../src/source-file.ts";
import { loadLandofileTs } from "../src/ts-loader.ts";
import {
  AuthorizeProjectTypeScript,
  prepareTypeScriptApprovalContent,
} from "../src/typescript-approval-content.ts";
import {
  type ApprovedTypeScriptEvaluation,
  mintTypeScriptEvaluation,
  pinTypeScriptEvaluationRoot,
} from "../src/typescript-evaluation.ts";

test("the low-level loader refuses unminted and mismatched snapshots before evaluation", async () => {
  const root = await fixture({ ".lando.ts": "export default {};" });
  const symbol = Symbol.for(`lando.test.snapshot-${crypto.randomUUID()}`);
  let calls = 0;
  Reflect.set(globalThis, symbol, () => calls++);
  try {
    const input = { appRoot: root, filePath: join(root, ".lando.ts"), content: "export default {};" };
    const code = `Reflect.get(globalThis, Symbol.for(${JSON.stringify(Symbol.keyFor(symbol))}))(); export default {};`;
    const fabricated = code as unknown as ApprovedTypeScriptEvaluation;
    const real = await mintTypeScriptEvaluation(input, code, await pinTypeScriptEvaluationRoot(root));
    const unminted = await Effect.runPromise(
      Effect.flip(loadLandofileTs({ ...input, approvedSnapshot: fabricated })),
    );
    const mismatched = await Effect.runPromise(
      Effect.flip(
        loadLandofileTs({
          ...input,
          content: "export default { name: 'different-source' };",
          approvedSnapshot: real,
        }),
      ),
    );
    expect(unminted._tag).toBe("HostApprovalRequiredError");
    expect(mismatched._tag).toBe("HostApprovalRequiredError");
    expect(calls).toBe(0);
    await Effect.runPromise(loadLandofileTs({ ...input, approvedSnapshot: real }));
    expect(calls).toBe(1);
    const suppliedVerifier = (() => Promise.resolve(true)) as unknown as Awaited<
      ReturnType<typeof pinTypeScriptEvaluationRoot>
    >;
    await expect(mintTypeScriptEvaluation(input, code, suppliedVerifier)).rejects.toThrow();
    const stale = await mintTypeScriptEvaluation(input, code, await pinTypeScriptEvaluationRoot(root));
    const displaced = await fixture({});
    await rename(root, join(displaced, "original"));
    await mkdir(root);
    const changedRoot = await Effect.runPromise(
      Effect.flip(loadLandofileTs({ ...input, approvedSnapshot: stale })),
    );
    expect(changedRoot._tag).toBe("HostApprovalRequiredError");
    expect(calls).toBe(1);
  } finally {
    Reflect.deleteProperty(globalThis, symbol);
  }
});

test("pre-approval JSX discovery scans without transforming the source", () => {
  const transform = spyOn(Bun.Transpiler.prototype, "transformSync").mockImplementation(() => {
    throw new Error("Pre-approval discovery invoked the transformer");
  });
  try {
    const imports = scanAuthorImports("fixture.tsx", 'import "./inert.ts"; export default <div />;', true);
    expect(imports).toContainEqual({ specifier: "./inert.ts", mode: "import" });

    const classic = "/** @jsxRuntime classic */\n/** @jsx make */\nexport default <div />;";
    expect(scanAuthorImports("fixture.tsx", classic, true)).toEqual([]);
    expect(scanAuthorImports("fixture.tsx", `${classic}\nrequire("react");`, true)).toContainEqual({
      specifier: "react",
      mode: "require",
    });
    expect(transform).not.toHaveBeenCalled();
  } finally {
    transform.mockRestore();
  }
});

const runner: typeof ProcessRunner.Service = {
  run: (options) =>
    Effect.tryPromise({
      try: async (signal) => {
        const child = Bun.spawn([options.cmd, ...options.args], {
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.env === undefined ? {} : { env: options.env }),
          stdin:
            typeof options.stdin === "string"
              ? new TextEncoder().encode(options.stdin)
              : (options.stdin ?? "ignore"),
          stdout: "pipe",
          stderr: "pipe",
          signal,
        });
        const [exitCode, stdout, stderr] = await Promise.all([
          child.exited,
          child.stdout.text(),
          child.stderr.text(),
        ]);
        return { exitCode, stdout, stderr };
      },
      catch: () =>
        new ProcessExecError({
          cmd: options.cmd,
          message: "Could not run the test child",
          remediation: "Check the Bun executable",
        }),
    }),
  stream: () => Stream.empty,
  streamWithExit: () => Stream.empty,
};

const tempDirs: string[] = [];
afterEach(async () => {
  for (const path of tempDirs.splice(0)) await rm(path, { recursive: true, force: true });
});

const fixture = async (files: Readonly<Record<string, string>>) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "lando-author-closure-")));
  tempDirs.push(root);
  for (const [file, contents] of Object.entries(files)) {
    const target = join(root, file);
    await mkdir(dirname(target), { recursive: true });
    await Bun.write(target, contents);
  }
  return root;
};

const discover = (appRoot: string, explicitExcludes: readonly string[] = []) =>
  discoverAuthorClosure(
    { appRoot, tsLayers: [join(appRoot, ".lando.ts")], explicitExcludes, omittedLayers: [] },
    runner,
  );

test("a second discovery resolves edited exports and retargeted package links in the same parent", async () => {
  const root = await fixture({
    "app/.lando.ts": `import "linked"; import "entry"; throw new Error("must not evaluate");`,
    "app/bunfig.toml": `preload = ["./preload.ts"]`,
    "app/preload.ts": `await Bun.write(${JSON.stringify("launched")}, "bad"); process.exit(71);`,
    "app/node_modules/entry/package.json": '{"exports":"./old.js"}',
    "app/node_modules/entry/old.js": "export {};",
    "app/node_modules/entry/new.js": "export {};",
    "one/package.json": '{"main":"entry.js"}',
    "one/entry.js": "export {};",
    "two/package.json": '{"main":"entry.js"}',
    "two/entry.js": "export {};",
  });
  const app = join(root, "app");
  const alias = join(app, "node_modules/linked");
  await symlink(join(root, "one"), alias, "junction");
  const first = await Effect.runPromise(discover(app));
  expect(first.edges.map(({ target }) => target)).toEqual([
    join(root, "one/entry.js"),
    join(app, "node_modules/entry/old.js"),
  ]);
  await rename(alias, join(app, "node_modules/previous"));
  await symlink(join(root, "two"), alias, "junction");
  await Bun.write(join(app, "node_modules/entry/package.json"), '{"exports":"./new.js"}');

  const changed = await Effect.runPromise(Effect.flip(verifyAuthorClosure(first)));
  expect(changed.reason).toBe("changed");
  const second = await Effect.runPromise(discover(app));
  expect(second.edges.map(({ target }) => target)).toEqual([
    join(root, "two/entry.js"),
    join(app, "node_modules/entry/new.js"),
  ]);
});

test("replays both import and require branches of an installed nested package", async () => {
  const root = await fixture({
    ".lando.ts": `import "@scope/pkg"; import type {} from "missing"; import "effect";`,
    "node_modules/@scope/pkg/package.json": '{"main":"index.js"}',
    "node_modules/@scope/pkg/index.js": `import "branch"; require("branch");`,
    "node_modules/@scope/pkg/node_modules/branch/package.json":
      '{"exports":{"import":"./import.js","require":"./require.cjs"}}',
    "node_modules/@scope/pkg/node_modules/branch/import.js": "export {};",
    "node_modules/@scope/pkg/node_modules/branch/require.cjs": "module.exports = {};",
  });
  const receipt = await Effect.runPromise(discover(root));
  const branch = join(root, "node_modules/@scope/pkg/node_modules/branch");
  expect(receipt.edges.filter(({ specifier }) => specifier === "branch")).toEqual([
    {
      importer: join(root, "node_modules/@scope/pkg/index.js"),
      specifier: "branch",
      mode: "import",
      target: join(branch, "import.js"),
    },
    {
      importer: join(root, "node_modules/@scope/pkg/index.js"),
      specifier: "branch",
      mode: "require",
      target: join(branch, "require.cjs"),
    },
  ]);
  expect(receipt.packages.find(({ root }) => root === branch)?.aliases).toEqual([
    { owner: join(root, "node_modules/@scope/pkg"), relative: "node_modules/branch" },
  ]);
  const filePath = join(root, ".lando.ts");
  await Effect.runPromise(
    withVerifiedAuthorEdges({ root, edges: receipt.edges, tsLayers: [filePath] }, Effect.void),
  );
  const wrong = receipt.edges.map((edge) =>
    edge.mode === "require" ? { ...edge, target: join(branch, "import.js") } : edge,
  );
  const content = await Bun.file(filePath).text();
  const approvedSnapshot = await mintTypeScriptEvaluation(
    { filePath, appRoot: root, content },
    "export default {};",
    await pinTypeScriptEvaluationRoot(root),
  );
  await expect(
    Effect.runPromise(
      withVerifiedAuthorEdges(
        { root, edges: wrong, tsLayers: [filePath] },
        loadLandofileTs({ filePath, appRoot: root, content, contained: true, approvedSnapshot }),
      ),
    ),
  ).rejects.toMatchObject({ _tag: "LandofileSandboxError" });
});

test("reports exclusion before reading an invalid helper's source", async () => {
  const root = await fixture({ ".lando.ts": `import "./linked/helper";`, "real/helper.ts": "export #" });
  await symlink(join(root, "real"), join(root, "linked"), "junction");
  for (const rule of ["./linked/", "real/"]) {
    const error = await Effect.runPromise(Effect.flip(discover(root, [rule])));
    expect(error).toMatchObject({ reason: "excluded", rule, importer: join(root, ".lando.ts") });
  }
});

test("preserves exact pnpm lookup slots rather than hoisting a transitive dependency", async () => {
  const root = await fixture({
    ".lando.ts": `import "outer";`,
    "node_modules/.pnpm/outer@1/node_modules/outer/package.json": '{"main":"index.js"}',
    "node_modules/.pnpm/outer@1/node_modules/outer/index.js": `import "inner";`,
    "node_modules/.pnpm/inner@1/node_modules/inner/package.json": '{"main":"index.js"}',
    "node_modules/.pnpm/inner@1/node_modules/inner/index.js": "export {};",
  });
  const outer = "node_modules/.pnpm/outer@1/node_modules/outer";
  const inner = "node_modules/.pnpm/inner@1/node_modules/inner";
  const innerSlot = "node_modules/.pnpm/outer@1/node_modules/inner";
  await symlink(join(root, outer), join(root, "node_modules/outer"), "junction");
  await symlink(join(root, inner), join(root, innerSlot), "junction");

  const closure = await Effect.runPromise(discover(root));

  expect(closure.packages).toEqual([
    { root: join(root, outer), aliases: [{ owner: root, relative: "node_modules/outer" }] },
    { root: join(root, inner), aliases: [{ owner: root, relative: innerSlot }] },
  ]);
});

test("replays package self references and package imports against the owning manifest", async () => {
  const root = await fixture({
    ".lando.ts": `import "demo/start";`,
    "package.json":
      '{"name":"demo","exports":{"./start":"./start.js"},"imports":{"#local":"./lib/value.js","#dependency":"dep"}}',
    "start.js": `import "#local"; import "#dependency";`,
    "lib/value.js": "export {};",
    "node_modules/dep/package.json": '{"main":"index.js"}',
    "node_modules/dep/index.js": "export {};",
  });

  const closure = await Effect.runPromise(discover(root, [".lando.ts"]));

  expect(closure.edges.map(({ target }) => target)).toEqual([
    join(root, "start.js"),
    join(root, "lib/value.js"),
    join(root, "node_modules/dep/index.js"),
  ]);
  expect(closure.packages).toEqual([
    { root: join(root, "node_modules/dep"), aliases: [{ owner: root, relative: "node_modules/dep" }] },
  ]);
  await Effect.runPromise(
    withVerifiedAuthorEdges({ root, edges: closure.edges, tsLayers: [join(root, ".lando.ts")] }, Effect.void),
  );
});

test("refuses parent-only hoists and reports the importer and specifier", async () => {
  const root = await fixture({
    "app/.lando.ts": `import "outside";`,
    "node_modules/outside/package.json": '{"main":"index.js"}',
    "node_modules/outside/index.js": "export {};",
  });

  const error = await Effect.runPromise(Effect.flip(discover(join(root, "app"))));

  expect(error).toMatchObject({
    reason: "layout",
    importer: join(root, "app/.lando.ts"),
    specifier: "outside",
  });
});

test.each([
  {
    label: "missing installed dependency",
    entry: 'import "missing";',
    files: {},
    expected: { reason: "missing", specifier: "missing" },
  },
  {
    label: "unregistered host subpath",
    entry: 'import "effect/not-a-host-specifier";',
    files: {},
    expected: { reason: "missing", specifier: "effect/not-a-host-specifier" },
  },
  {
    label: "reached native addon",
    entry: 'import "./binding.node";',
    files: { "binding.node": "" },
    expected: { reason: "native", specifier: "./binding.node" },
  },
  {
    label: "TS path remapping",
    entry: 'import "~/helper";',
    files: { "tsconfig.json": '{"compilerOptions":{"paths":{"~/*":["./*"]}}}', "helper.ts": "export {};" },
    expected: { reason: "unsupported", rule: "paths" },
  },
])("refuses $label with structured provenance", async ({ entry, files, expected }) => {
  const root = await fixture({ ".lando.ts": entry, ...files });
  const error = await Effect.runPromise(Effect.flip(discover(root)));
  expect(error).toMatchObject({ ...expected, importer: join(root, ".lando.ts") });
});

test("rejects oversized inputs before scanning their bytes", async () => {
  const root = await fixture({ ".lando.ts": 'import "./large";', "large.ts": "" });
  const file = join(root, "large.ts");
  const limit = 8 * 1024 * 1024;
  await truncate(file, limit + 1);

  const error = await Effect.runPromise(Effect.flip(discover(root)));

  expect(error).toMatchObject({ reason: "limit", metric: "bytes per input", limit, path: file });
});

test("TypeScript approval preparation identifies imports without evaluating either source", async () => {
  const root = await fixture({
    ".lando.ts": 'import "./settings.ts"; throw new Error("the evaluator must remain idle");',
    "settings.ts": 'export const version = "first";',
  });
  const filePath = join(root, ".lando.ts");
  const { digest } = await readSourceFile(filePath);
  const prepare = prepareTypeScriptApprovalContent(root, [{ filePath, digest }], runner);
  const before = await Effect.runPromise(prepare);
  expect(before.canonicalRoot).toBe(root);
  expect((await Effect.runPromise(prepare)).digest).toBe(before.digest);
  await Bun.write(join(root, "settings.ts"), 'export const version = "second";');
  expect((await Effect.runPromise(Effect.flip(before.verifyUnchanged))).reason).toBe("changed");
  expect((await Effect.runPromise(prepare)).digest).not.toBe(before.digest);
});

test("project source loading preserves approval refusal and leaves declarative sources readable", async () => {
  const root = await fixture({
    ".lando.ts": 'throw new Error("the source evaluator must remain idle");',
    ".lando.yml": "name: plain-project",
  });
  const typed = join(root, ".lando.ts");
  const attempts: string[] = [];
  const denied = new HostApprovalRequiredError({
    appRoot: root,
    items: [{ kind: "typescript", file: typed, path: [] }],
    message: "Approval required.",
    remediation: "Review project host access.",
  });
  const authorization = (appRoot: string, { filePath }: { readonly filePath: string }) => {
    expect(appRoot).toBe(root);
    attempts.push(filePath);
    return Effect.fail(denied);
  };
  const result = await Effect.runPromise(
    Effect.flip(
      prepareLandofileSource(typed).pipe(Effect.provideService(AuthorizeProjectTypeScript, authorization)),
    ),
  );
  expect(result).toBe(denied);
  const yaml = await Effect.runPromise(
    prepareLandofileSource(join(root, ".lando.yml")).pipe(
      Effect.provideService(AuthorizeProjectTypeScript, authorization),
    ),
  );
  expect(yaml.value).toEqual({ name: "plain-project" });
  expect(attempts).toEqual([typed]);
});
