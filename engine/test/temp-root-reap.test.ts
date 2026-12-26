import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHttpApi } from "@lando/container-runtime/engine-api";
import { LANDO_DATA_ROOT_LABEL } from "@lando/sdk/schema";
import { Effect } from "effect";
import { reapTempRoots } from "../src/testing/temp-root-reap.ts";

const labels = (root: string) => ({ [LANDO_DATA_ROOT_LABEL]: root });

async function fixture(run: (parent: string) => Promise<void>) {
  const parent = await realpath(await mkdtemp(join(tmpdir(), "temp-root-reap-test-")));
  try {
    await run(parent);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
}

const options = (under: string, yes: boolean) => ({ under, yes, endpoint: "/unused-fake.sock", env: {} });

test("dry run selects only missing absolute data roots strictly below the resolved boundary", async () => {
  await fixture(async (parent) => {
    const under = join(parent, "scope");
    const alias = join(parent, "alias");
    const existing = join(under, "existing");
    await mkdir(existing, { recursive: true });
    await symlink(under, alias, "junction");
    const file = join(under, "file");
    await writeFile(file, "");
    const gone = join(under, "gone");
    const falseCandidates = [
      existing,
      under,
      file,
      join(parent, "outside"),
      join(parent, "scope-other", "missing"),
      `${under}/../escaped`,
      "relative/missing",
    ];
    const api: EngineHttpApi = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          expect(method).toBe("GET");
          const url = new URL(path, "http://fake");
          expect(url.searchParams.get("filters")).toBe(JSON.stringify({ label: [LANDO_DATA_ROOT_LABEL] }));
          switch (url.pathname) {
            case "/containers/json":
              expect(url.searchParams.get("all")).toBe("true");
              return {
                status: 200,
                body: JSON.stringify([
                  { Id: "stopped", State: "exited", Names: ["/my-app"], Labels: labels(`${under}/./gone`) },
                  ...falseCandidates.map((root, id) => ({ Id: `protected-${id}`, Labels: labels(root) })),
                  { Id: "unlabeled" },
                ]),
              };
            case "/networks":
              return {
                status: 200,
                body: JSON.stringify([{ Id: "net-id", Name: "net", Labels: labels(gone) }]),
              };
            case "/volumes":
              return {
                status: 200,
                body: JSON.stringify({ Volumes: [{ Name: "vol", Labels: labels(gone) }] }),
              };
            default:
              throw new Error(`Unexpected request: ${method} ${path}`);
          }
        }),
    };

    const { reports, exitCode } = await reapTempRoots(options(alias, false), api);

    expect(exitCode).toBe(0);
    expect(reports).toEqual([
      {
        root: gone,
        entries: [
          {
            resource: expect.objectContaining({
              kind: "container",
              id: "stopped",
              name: "my-app",
              state: "exited",
            }),
            outcome: { kind: "candidate" },
          },
          {
            resource: expect.objectContaining({ kind: "network", id: "net-id", name: "net" }),
            outcome: { kind: "candidate" },
          },
          {
            resource: expect.objectContaining({ kind: "volume", id: "vol" }),
            outcome: { kind: "candidate" },
          },
        ],
      },
    ]);
  });
});

test.each([
  { networkStatus: 204, volumeOwnerChanged: false, expected: ["removed", "removed", "removed"], exitCode: 0 },
  { networkStatus: 409, volumeOwnerChanged: false, expected: ["removed", "failed", "removed"], exitCode: 1 },
  { networkStatus: 204, volumeOwnerChanged: true, expected: ["removed", "removed", "skipped"], exitCode: 0 },
])(
  "reaps in dependency order and reports failures (network=$networkStatus, reused volume=$volumeOwnerChanged)",
  async (scenario) => {
    await fixture(async (parent) => {
      const Labels = labels(join(parent, "gone"));
      const mutations: string[] = [];
      const api: EngineHttpApi = {
        request: ({ method, path }) =>
          Effect.sync(() => {
            const url = new URL(path, "http://fake");
            if (method === "GET") {
              const volume = { Name: "vol", Labels };
              switch (url.pathname) {
                case "/containers/json":
                  return { status: 200, body: JSON.stringify([{ Id: "ctr-id", Names: ["/ctr"], Labels }]) };
                case "/networks":
                  return { status: 200, body: JSON.stringify([{ Id: "net-id", Name: "net", Labels }]) };
                case "/volumes":
                  return { status: 200, body: JSON.stringify({ Volumes: [volume] }) };
                case "/containers/ctr-id/json":
                  return {
                    status: 200,
                    body: JSON.stringify({ Id: "ctr-id", Name: "/ctr", Config: { Labels } }),
                  };
                case "/networks/net-id":
                  return { status: 200, body: JSON.stringify({ Id: "net-id", Name: "net", Labels }) };
                case "/volumes/vol":
                  return {
                    status: 200,
                    body: JSON.stringify(scenario.volumeOwnerChanged ? { Name: "vol" } : volume),
                  };
                default:
                  throw new Error(`Unexpected request: ${method} ${path}`);
              }
            }
            mutations.push(`${method} ${url.pathname}`);
            if (url.pathname === "/containers/ctr-id") expect(url.searchParams.get("v")).toBe("true");
            return {
              status:
                method === "POST" ? 304 : url.pathname === "/networks/net-id" ? scenario.networkStatus : 204,
              body: "",
            };
          }),
      };

      const { reports, exitCode } = await reapTempRoots(options(parent, true), api);

      expect(exitCode).toBe(scenario.exitCode);
      const findings = reports.flatMap(({ entries }) => entries.map(({ outcome }) => outcome));
      expect(findings.map(({ kind }) => kind)).toEqual([...scenario.expected]);
      if (scenario.networkStatus === 409) {
        expect(findings[1]).toEqual({ kind: "failed", reason: expect.stringContaining("409") });
      }
      expect(mutations).toEqual([
        "POST /containers/ctr-id/stop",
        "DELETE /containers/ctr-id",
        "DELETE /networks/net-id",
        ...(scenario.volumeOwnerChanged ? [] : ["DELETE /volumes/vol"]),
      ]);
    });
  },
);

test("skips a root that reappears before removal", async () => {
  await fixture(async (parent) => {
    const gone = join(parent, "gone");
    const Labels = labels(gone);
    const mutations: string[] = [];
    const api: EngineHttpApi = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          const url = new URL(path, "http://fake");
          if (method === "GET") {
            switch (url.pathname) {
              case "/containers/json":
                return {
                  status: 200,
                  body: JSON.stringify([{ Id: "ctr-id", Names: ["/ctr"], Labels }]),
                };
              case "/networks":
                return { status: 200, body: "[]" };
              case "/volumes":
                return { status: 200, body: JSON.stringify({ Volumes: [] }) };
              case "/containers/ctr-id/json":
                mkdirSync(gone);
                return {
                  status: 200,
                  body: JSON.stringify({ Id: "ctr-id", Name: "/ctr", Config: { Labels } }),
                };
              default:
                throw new Error(`Unexpected request: ${method} ${path}`);
            }
          }
          mutations.push(`${method} ${url.pathname}`);
          return { status: 204, body: "" };
        }),
    };

    const { reports, exitCode } = await reapTempRoots(options(parent, true), api);

    expect(exitCode).toBe(0);
    expect(reports).toHaveLength(1);
    expect(reports[0]?.entries[0]?.outcome).toEqual({ kind: "skipped" });
    expect(mutations).toEqual([]);
  });
});

test("removes a resource whose data-root label is not normalized", async () => {
  await fixture(async (parent) => {
    const under = join(parent, "scope");
    const gone = join(under, "gone");
    const raw = `${under}/./gone`;
    await mkdir(under, { recursive: true });
    const Labels = labels(raw);
    const mutations: string[] = [];
    const api: EngineHttpApi = {
      request: ({ method, path }) =>
        Effect.sync(() => {
          const url = new URL(path, "http://fake");
          if (method === "GET") {
            switch (url.pathname) {
              case "/containers/json":
                return {
                  status: 200,
                  body: JSON.stringify([{ Id: "ctr-id", Names: ["/ctr"], Labels }]),
                };
              case "/networks":
                return { status: 200, body: "[]" };
              case "/volumes":
                return { status: 200, body: JSON.stringify({ Volumes: [] }) };
              case "/containers/ctr-id/json":
                return {
                  status: 200,
                  body: JSON.stringify({ Id: "ctr-id", Name: "/ctr", Config: { Labels } }),
                };
              default:
                throw new Error(`Unexpected request: ${method} ${path}`);
            }
          }
          mutations.push(`${method} ${url.pathname}`);
          return { status: method === "POST" ? 304 : 204, body: "" };
        }),
    };

    const { reports, exitCode } = await reapTempRoots(options(under, true), api);

    expect(exitCode).toBe(0);
    expect(reports).toEqual([
      {
        root: gone,
        entries: [
          {
            resource: expect.objectContaining({ kind: "container", id: "ctr-id", name: "ctr" }),
            outcome: { kind: "removed" },
          },
        ],
      },
    ]);
    expect(mutations).toEqual(["POST /containers/ctr-id/stop", "DELETE /containers/ctr-id"]);
  });
});

test("refuses a non-local test engine endpoint", async () => {
  await fixture(async (parent) => {
    await expect(reapTempRoots({ ...options(parent, false), endpoint: "tcp://host:2375" })).rejects.toThrow(
      "local Unix socket or Windows named pipe",
    );
  });
});
