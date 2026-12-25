import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { checkNetworkBoundary } from "./check-network-boundary.ts";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "network-boundary-"));
  await mkdir(join(root, "core", "src"), { recursive: true });
  await mkdir(join(root, "engine", "src"), { recursive: true });
  await mkdir(join(root, "plugins", "x", "src"), { recursive: true });
  await mkdir(join(root, "sdk", "src"), { recursive: true });
  await mkdir(join(root, "container-runtime", "src"), { recursive: true });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

const writeCore = async (name: string, contents: string): Promise<string> => {
  const file = join(root, "core", "src", name);
  await writeFile(file, contents);
  return `core/src/${name}`;
};

describe("check-network-boundary", () => {
  test("flags sdk/src and container-runtime/src global fetch offenders", async () => {
    await writeFile(
      join(root, "sdk", "src", "outbound.ts"),
      'export const sdkFetch = () => globalThis.fetch("https://sdk.test");\n',
    );
    await writeFile(
      join(root, "container-runtime", "src", "outbound.ts"),
      'export const runtimeFetch = () => fetch("https://runtime.test");\n',
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual([
      { file: "container-runtime/src/outbound.ts", line: 1, match: "fetch" },
      { file: "sdk/src/outbound.ts", line: 1, match: "globalThis.fetch" },
    ]);
  });

  test("flags FetchHttpClient subpath imports outside the egress owner", async () => {
    await writeCore("fetch-client.ts", 'import * as Client from "effect/http/FetchHttpClient";\n');
    const result = await checkNetworkBoundary({ root });
    expect(result.offenders).toEqual([
      { file: "core/src/fetch-client.ts", line: 1, match: "effect/http/FetchHttpClient" },
    ]);
  });

  test("flags aliased FetchHttpClient imports from the HTTP barrel", async () => {
    await writeCore("fetch-barrel.ts", 'import { FetchHttpClient as Client } from "effect/http";\n');
    const result = await checkNetworkBoundary({ root });
    expect(result.offenders).toEqual([
      { file: "core/src/fetch-barrel.ts", line: 1, match: "effect/http FetchHttpClient" },
    ]);
  });

  test("flags dynamic FetchHttpClient imports outside the egress owner", async () => {
    await writeCore("fetch-dynamic.ts", 'const client = import("effect/http/FetchHttpClient");\n');
    const result = await checkNetworkBoundary({ root });
    expect(result.offenders).toEqual([
      { file: "core/src/fetch-dynamic.ts", line: 1, match: "effect/http/FetchHttpClient" },
    ]);
  });

  test("allows standard HttpClient imports", async () => {
    await writeCore("http-client.ts", 'import { HttpClient } from "effect/http";\n');
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
  });

  test("allows FetchHttpClient imports within the egress owner", async () => {
    await mkdir(join(root, "http-client", "src"), { recursive: true });
    await writeFile(
      join(root, "http-client", "src", "adapter.ts"),
      'import * as Client from "effect/http/FetchHttpClient";\n',
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
  });
  test("flags a direct global fetch call", async () => {
    await writeCore("a.ts", `export const f = async () => fetch("https://example.com");\n`);
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toContain("fetch");
  });

  test("flags globalThis.fetch and Bun.fetch calls", async () => {
    await writeCore(
      "b.ts",
      `export const a = () => globalThis.fetch("https://a");\nexport const b = () => Bun.fetch("https://b");\n`,
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match).sort()).toEqual(["Bun.fetch", "globalThis.fetch"]);
  });

  test("flags self.fetch and window.fetch calls", async () => {
    await writeCore(
      "w.ts",
      `export const a = () => self.fetch("https://a");\nexport const b = () => window.fetch("https://b");\n`,
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match).sort()).toEqual(["self.fetch", "window.fetch"]);
  });

  test("flags globalThis['fetch'] element-access call", async () => {
    await writeCore("e.ts", `export const a = () => globalThis["fetch"]("https://a");\n`);
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toContain("globalThis['fetch']");
  });

  test("ignores object-method fetch calls and aliases", async () => {
    await writeCore(
      "ok.ts",
      [
        "declare const client: { fetch: (u: string) => Promise<unknown> };",
        "declare const fetchImpl: (u: string) => Promise<unknown>;",
        `export const a = () => client.fetch("https://a");`,
        `export const b = () => fetchImpl("https://b");`,
        `export const c = (ctx: { fetch: (u: string) => Promise<unknown> }) => ctx.fetch("https://c");`,
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  test("flags bare global fetch references used as injectable defaults", async () => {
    await writeCore(
      "ref.ts",
      [
        "export const make = (opts: { fetchImpl?: typeof fetch }) => {",
        "  const impl = opts.fetchImpl ?? globalThis.fetch;",
        "  return (u: string) => impl(u);",
        "};",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual([{ file: "core/src/ref.ts", line: 2, match: "globalThis.fetch" }]);
  });

  test("flags global fetch read as a value on global receivers", async () => {
    await writeCore(
      "read.ts",
      [
        "declare const pass: (value: unknown) => void;",
        "export const a = () => Bun.fetch;",
        'export const b = () => pass(window["fetch"]);',
        "export const c = () => self['fetch'];",
        "export const d = () => globalThis.fetch;",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toEqual([
      "Bun.fetch",
      "window['fetch']",
      "self['fetch']",
      "globalThis.fetch",
    ]);
  });

  test("flags shorthand fetch properties and unbound bare fetch references", async () => {
    await writeCore(
      "bare.ts",
      [
        "declare const pass: (value: unknown) => void;",
        "export const a = () => ({ fetch });",
        "export const b = (opts: { fetchImpl?: unknown }) => opts.fetchImpl ?? fetch;",
        "export const c = () => pass(fetch);",
        "export const d = () => { const fn = fetch; return fn; };",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual([
      { file: "core/src/bare.ts", line: 2, match: "fetch" },
      { file: "core/src/bare.ts", line: 3, match: "fetch" },
      { file: "core/src/bare.ts", line: 4, match: "fetch" },
      { file: "core/src/bare.ts", line: 5, match: "fetch" },
    ]);
  });

  test("flags destructured fetch from unshadowed global receivers", async () => {
    await writeCore(
      "destructure.ts",
      [
        "export const a = () => { const { fetch } = globalThis; return fetch; };",
        "export const b = () => { const { fetch: f } = Bun; return f; };",
        'export const c = () => { const { ["fetch"]: f } = globalThis; return f; };',
        "export const d = () => { const { fetch: f } = window; return f; };",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toEqual([
      "globalThis.fetch",
      "Bun.fetch",
      "globalThis['fetch']",
      "window.fetch",
    ]);
  });

  test("flags a runtime typeof expression containing fetch", async () => {
    await writeCore(
      "typeof-runtime.ts",
      [
        'export const a = () => typeof fetch("https://a");',
        "export const b = () => typeof globalThis.fetch;",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toEqual(["fetch", "globalThis.fetch"]);
  });

  test("allows type-level typeof fetch positions", async () => {
    await writeCore(
      "types.ts",
      [
        "export type FetchLike = typeof fetch;",
        "export type GlobalFetch = typeof globalThis.fetch;",
        "export interface ClientLike { readonly fetch: typeof fetch; }",
        'export const a = (fetcher: typeof fetch) => fetcher("https://a");',
        "declare const fetch: (u: string) => Promise<unknown>;",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  test("allows locally bound or shadowed fetch and global receivers", async () => {
    await writeCore(
      "bound.ts",
      [
        "declare const inject: (u: string) => Promise<unknown>;",
        'export const a = () => { const fetch = inject; return fetch("https://a"); };',
        'export const b = (fetch: (u: string) => Promise<unknown>) => fetch("https://b");',
        'export const c = (globalThis: { fetch: (u: string) => Promise<unknown> }) => globalThis.fetch("https://c");',
        'export const d = (Bun: { fetch: (u: string) => Promise<unknown> }) => Bun.fetch("https://d");',
        'export const e = (self: { fetch: (u: string) => Promise<unknown> }) => self.fetch("https://e");',
        'export const f = (window: { fetch: (u: string) => Promise<unknown> }) => window.fetch("https://f");',
        'export const g = () => { const { fetch } = { fetch: inject }; return fetch("https://g"); };',
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  test("allows non-computed fetch property keys and dynamic element keys", async () => {
    await writeCore(
      "keys.ts",
      [
        "declare const fn: (u: string) => Promise<unknown>;",
        "const key = 'fetch';",
        "export const a = { fetch: fn };",
        "export const b = () => globalThis[key];",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  test("ignores .test.ts files", async () => {
    await writeCore("c.test.ts", `export const f = () => fetch("https://example.com");\n`);
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
  });

  test("allows the owning @lando/http-client package", async () => {
    await mkdir(join(root, "http-client", "src"), { recursive: true });
    await writeFile(
      join(root, "http-client", "src", "live.ts"),
      `export const f = (fetchImpl: typeof fetch) => () => fetchImpl("https://a");\nexport const g = () => fetch("https://b");\n`,
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
  });

  test("reports plugin offenders too", async () => {
    const file = join(root, "plugins", "x", "src", "p.ts");
    await writeFile(file, `export const f = () => fetch("https://a");\n`);
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.file)).toContain("plugins/x/src/p.ts");
  });

  test("flags single-quoted element-access global fetch", async () => {
    await writeCore("sq.ts", `export const a = () => globalThis['fetch']("https://a");\n`);
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match)).toContain("globalThis['fetch']");
  });

  test("ignores nested member fetch and non-literal element access", async () => {
    await writeCore(
      "nested.ts",
      [
        "declare const env: { Bun: { fetch: (u: string) => Promise<unknown> }; globalThis: { fetch: (u: string) => Promise<unknown> } };",
        "const key = 'fetch';",
        `export const a = () => env.Bun.fetch("https://a");`,
        `export const b = () => env.globalThis.fetch("https://b");`,
        `export const c = () => globalThis[key]("https://c");`,
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(true);
    expect(result.offenders).toEqual([]);
  });

  test("reports line numbers for offenders", async () => {
    await writeCore("lines.ts", ["// header", `export const a = () => fetch("https://a");`, ""].join("\n"));
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders).toEqual([{ file: "core/src/lines.ts", line: 2, match: "fetch" }]);
  });

  test("flags quoted destructuring keys and parenthesized global receivers", async () => {
    await writeCore(
      "quoted-and-paren.ts",
      [
        'export const { "fetch": a } = globalThis;',
        "export const { 'fetch': b } = Bun;",
        "export const c = (globalThis).fetch;",
        'export const d = (Bun)["fetch"];',
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match).sort()).toEqual([
      "Bun['fetch']",
      "Bun['fetch']",
      "globalThis.fetch",
      "globalThis['fetch']",
    ]);
  });

  test("flags destructuring assignments from global fetch receivers", async () => {
    await writeCore(
      "destruct-assign.ts",
      [
        "let f: unknown;",
        "let g: unknown;",
        "({ fetch: f } = globalThis);",
        '({ "fetch": g } = Bun);',
        "export { f, g };",
        "",
      ].join("\n"),
    );
    const result = await checkNetworkBoundary({ root });
    expect(result.ok).toBe(false);
    expect(result.offenders.map((o) => o.match).sort()).toEqual(["Bun['fetch']", "globalThis.fetch"]);
  });
});
