import { expect, test } from "bun:test";
import { access, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ResolvedNetworkTrust } from "@lando/sdk/network-trust";
import type { ProcessSpawnOptions } from "@lando/sdk/services";
import { Effect } from "effect";
import { makeGitTransport, makeHostGitTransport } from "../src/transport.ts";
import { hostGitRunner } from "./support.ts";

const commit = "a".repeat(40);
const trust: ResolvedNetworkTrust = {
  proxy: {
    http: "http://user:secret@http-proxy.test:8080",
    https: "http://https-proxy.test:8081",
    noProxy: ["bypass.test"],
  },
  caPems: [],
  trustHost: true,
};

test.each([
  ["http://remote.test/r.git", trust.proxy.http],
  ["https://remote.test/r.git", trust.proxy.https],
  ["https://bypass.test/r.git", ""],
  ["https://127.0.0.1/r.git", ""],
  ["https://remote.test/r.git", ""],
])("git HTTP trust selects authoritative proxy for %s (%s)", async (url, proxy) => {
  const observed: ProcessSpawnOptions[] = [];
  const runner = {
    ...hostGitRunner(),
    run: (input: ProcessSpawnOptions) => {
      observed.push(input);
      return Effect.succeed({ exitCode: 0, stdout: `${commit}\tHEAD\n`, stderr: "" });
    },
  };
  const selected = proxy === "" && url.includes("remote.test") ? { ...trust, proxy: { noProxy: [] } } : trust;
  const transport = makeHostGitTransport(runner, { trust: selected, systemCaPems: () => [] });
  await transport.resolve?.({ url });
  expect(observed).toHaveLength(2);
  expect(observed[1]?.args).toContain(`http.proxy=${proxy}`);
  expect(observed[1]?.env).toMatchObject({ NO_PROXY: "", no_proxy: "", GIT_TERMINAL_PROMPT: "0" });
});

test.each(["ssh://git@remote.test/r.git", "git@remote.test:r.git"])(
  "SSH trust is untouched for %s",
  async (url) => {
    const observed: ProcessSpawnOptions[] = [];
    const transport = makeHostGitTransport(
      {
        ...hostGitRunner(),
        run: (input) => {
          observed.push(input);
          return Effect.succeed({ exitCode: 0, stdout: `${commit}\tHEAD`, stderr: "" });
        },
      },
      {
        trust: async () => {
          throw new Error("SSH must not resolve HTTP trust");
        },
        systemCaPems: () => [],
      },
    );
    expect(await transport.resolve?.({ url })).toBe(commit);
    expect(observed).toHaveLength(2);
    const gitDir = observed[0]?.args[1];
    if (gitDir === undefined) throw new Error("Expected Git's private directory");
    expect(observed[0]?.args).toEqual(["--git-dir", gitDir, "init", "-q", "--template="]);
    expect(observed[1]?.args).toEqual(["--git-dir", gitDir, "ls-remote", "--", url, "HEAD", "HEAD^{}"]);
    expect(observed[1]?.env).not.toHaveProperty("NO_PROXY");
    await expect(access(dirname(gitDir))).rejects.toMatchObject({ code: "ENOENT" });
  },
);

test("project Git resolves an additional approval before using a rewritten SSH repository", async () => {
  const original = "git@original.test:team/fixtures.git";
  const rewritten = "git@resolved.test:team/fixtures.git";
  const checks: string[] = [];
  const transport = makeGitTransport({
    ...hostGitRunner(),
    run: ({ args }) => {
      if (args.includes("init")) return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
      if (args.includes("--get-url")) return Effect.succeed({ exitCode: 0, stdout: rewritten, stderr: "" });
      return Effect.die("SSH network dispatch must wait for repository approval");
    },
  });
  const resolve = transport.resolve;
  if (resolve === undefined) throw new Error("Git resolve is unavailable");
  await expect(
    resolve({
      url: original,
      authorizeHostAccess: async ({ url, authentication }) => {
        checks.push(`${authentication} ${url}`);
        if (url === rewritten) throw new Error("synthetic approval refusal");
      },
    }),
  ).rejects.toThrow("synthetic approval refusal");
  expect(checks).toEqual([`ssh ${original}`, `ssh ${rewritten}`]);
});

test("undefined trust leaves inherited proxy and CA behavior unchanged", async () => {
  const observed: ProcessSpawnOptions[] = [];
  const transport = makeHostGitTransport({
    ...hostGitRunner(),
    run: (input) => {
      observed.push(input);
      return Effect.succeed({ exitCode: 0, stdout: `${commit}\tHEAD`, stderr: "" });
    },
  });
  await transport.resolve?.({ url: "https://remote.test/r.git" });
  const gitDir = observed[0]?.args[1];
  if (gitDir === undefined) throw new Error("Expected Git's private directory");
  expect(observed[1]?.args).toEqual([
    "--git-dir",
    gitDir,
    "ls-remote",
    "--",
    "https://remote.test/r.git",
    "HEAD",
    "HEAD^{}",
  ]);
  expect(observed[1]?.env).not.toHaveProperty("NO_PROXY");
});

test.each([true, false])(
  "git CA bundle honors host trust (%s), is private, and is removed after both network operations",
  async (trustHost) => {
    const root = await mkdtemp(join(tmpdir(), "lando-git-ca-test-"));
    const bundles: string[] = [];
    const runner = {
      ...hostGitRunner(),
      run: (input: ProcessSpawnOptions) =>
        Effect.promise(async () => {
          if (input.args.includes("ls-remote") || input.args.includes("fetch")) {
            const ca = input.args
              .find((arg) => arg.startsWith("http.sslCAInfo="))
              ?.slice("http.sslCAInfo=".length);
            if (ca === undefined) throw new Error("missing CA bundle");
            bundles.push(ca);
            if (process.platform !== "win32") expect((await stat(ca)).mode & 0o777).toBe(0o600);
            expect(await readFile(ca, "utf8")).toBe(trustHost ? "system-pem\ncustom-pem" : "custom-pem");
            expect(input.args).toContain(`http.proxy=${trust.proxy.https}`);
          }
          return {
            exitCode: 0,
            stdout: input.args.includes("ls-remote") ? `${commit}\tHEAD` : commit,
            stderr: "",
          };
        }),
    };
    const transport = makeHostGitTransport(runner, {
      trust: { ...trust, caPems: ["custom-pem"], trustHost },
      systemCaPems: () => ["system-pem"],
    });
    try {
      await transport.resolve?.({ url: "https://remote.test/r.git" });
      await transport.fetch({ url: "https://remote.test/r.git", dest: join(root, "tree") });
      expect(bundles).toHaveLength(2);
      for (const bundle of bundles) await expect(access(bundle)).rejects.toThrow();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test("git failure redacts proxy credentials and still cleans up its CA bundle", async () => {
  let bundle: string | undefined;
  let gitDir: string | undefined;
  const transport = makeHostGitTransport(
    {
      ...hostGitRunner(),
      run: (input) => {
        if (input.args.includes("init")) {
          gitDir = input.args[1];
          return Effect.succeed({ exitCode: 0, stdout: "", stderr: "" });
        }
        bundle = input.args.find((arg) => arg.startsWith("http.sslCAInfo="))?.slice("http.sslCAInfo=".length);
        return Effect.succeed({
          exitCode: 1,
          stdout: "",
          stderr: `Could not connect to ${trust.proxy.http}; credentials user:secret rejected`,
        });
      },
    },
    { trust: { ...trust, caPems: ["custom-pem"] }, systemCaPems: () => [] },
  );
  await expect(transport.resolve?.({ url: "http://remote.test/r.git" })).rejects.toMatchObject({
    kind: "fetch-failed",
    message: "Could not connect to http://http-proxy.test:8080; credentials [redacted]:[redacted] rejected",
  });
  expect(bundle).toBeDefined();
  if (bundle !== undefined) await expect(access(bundle)).rejects.toThrow();
  expect(gitDir).toBeDefined();
  if (gitDir !== undefined) await expect(access(dirname(gitDir))).rejects.toMatchObject({ code: "ENOENT" });
});

test("one transport resolves network trust once for ls-remote and fetch", async () => {
  let resolutions = 0;
  const runner = {
    ...hostGitRunner(),
    run: (input: ProcessSpawnOptions) =>
      Effect.succeed({
        exitCode: 0,
        stdout: input.args.includes("rev-parse") ? commit : `${commit}\tHEAD\n`,
        stderr: "",
      }),
  };
  const transport = makeHostGitTransport(runner, {
    trust: async () => {
      resolutions += 1;
      return trust;
    },
    systemCaPems: () => [],
  });
  const dest = await mkdtemp(join(tmpdir(), "lando-git-trust-once-"));
  try {
    await transport.resolve?.({ url: "https://remote.test/r.git" });
    await transport.fetch({ url: "https://remote.test/r.git", dest });
    expect(resolutions).toBe(1);
  } finally {
    await rm(dest, { recursive: true, force: true });
  }
});

test("a failed trust resolution is retried by the next git command", async () => {
  let resolutions = 0;
  const runner = {
    ...hostGitRunner(),
    run: () => Effect.succeed({ exitCode: 0, stdout: `${commit}\tHEAD\n`, stderr: "" }),
  };
  const transport = makeHostGitTransport(runner, {
    trust: async () => {
      resolutions += 1;
      if (resolutions === 1) throw new Error("config unreadable");
      return trust;
    },
    systemCaPems: () => [],
  });
  await expect(transport.resolve?.({ url: "https://remote.test/r.git" })).rejects.toThrow(
    "config unreadable",
  );
  expect(await transport.resolve?.({ url: "https://remote.test/r.git" })).toBe(commit);
  expect(resolutions).toBe(2);
});
