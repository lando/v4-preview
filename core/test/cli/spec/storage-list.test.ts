import { expect, test } from "bun:test";
import { StorageListResult } from "@lando/sdk/schema";
import { Schema } from "effect";
import { storageListSpec } from "../../../src/cli/command-specs/app/storage/list";

test("the human inventory leads with service and path for each mount", () => {
  const result = Schema.decodeUnknownSync(StorageListResult)({
    app: "example",
    stores: [
      {
        store: "deps",
        scope: "app",
        role: "dependency-environment",
        presence: "unknown",
        mounts: [
          { service: "web", target: "/app/venv", serviceReset: "shared", pathReset: true },
          { service: "worker", target: "/venv", serviceReset: "subpath", pathReset: false },
        ],
      },
    ],
    unused: { observed: true, volumes: [] },
  });
  const [header, web, worker] = storageListSpec.render(result).split("\n");
  expect(header?.split(/\s{2,}/u)).toEqual(["SERVICE", "PATH", "CONTENTS", "RESET", "VOLUME"]);
  expect(web?.split(/\s{2,}/u).slice(0, 4)).toEqual([
    "web",
    "/app/venv",
    expect.any(String),
    "kept (shared; name every service or use --path)",
  ]);
  expect(worker?.split(/\s{2,}/u).slice(0, 4)).toEqual([
    "worker",
    "/venv",
    expect.any(String),
    "kept (subpath)",
  ]);
});

test("columns stay aligned in terminal cells when a path has wide characters", () => {
  const result = Schema.decodeUnknownSync(StorageListResult)({
    app: "example",
    stores: [
      {
        store: "files",
        scope: "service",
        role: "data",
        presence: "present",
        mounts: [
          { service: "web", target: "/データ", serviceReset: "replaced", pathReset: true },
          { service: "worker", target: "/data", serviceReset: "replaced", pathReset: true },
        ],
      },
    ],
    unused: { observed: true, volumes: [] },
  });
  const rows = storageListSpec.render(result).split("\n").slice(0, 3);
  // Service and path cells hold no spaces, so the third column starts after the second gap.
  const contentsColumn = (row: string) => Bun.stringWidth(/^\S+\s{2,}\S+\s{2,}/u.exec(row)?.[0] ?? "");
  const [header, web, worker] = rows.map(contentsColumn);
  expect([web, worker]).toEqual([header, header]);
});

test("an unused volume held by containers says how to free it, by who holds them", () => {
  const result = Schema.decodeUnknownSync(StorageListResult)({
    app: "example",
    stores: [],
    unused: {
      observed: true,
      volumes: [
        { store: "old", usage: { kind: "held", holders: ["example--old"], heldBy: "app" } },
        { store: "other", usage: { kind: "held", holders: ["mine"], heldBy: "other" } },
      ],
    },
  });
  expect(storageListSpec.render(result).split("\n").slice(-2)).toEqual([
    "  old (mounted by example--old; run `lando start` to reconcile this app's containers, then run `lando storage:prune`)",
    "  other (mounted by mine; remove containers Lando doesn't manage for this app with your container runtime, then run `lando storage:prune`)",
  ]);
});

test("the unused volume listing identifies each removed service and the container prune would remove", () => {
  const rendered = storageListSpec.render({
    app: "example",
    stores: [],
    unused: {
      observed: true,
      volumes: [
        {
          store: "records",
          usage: { kind: "removed-service", containers: [{ service: "archiver", container: "native-271" }] },
        },
      ],
    },
  });
  const row = rendered.split("\n").find((line) => line.includes("records"));
  expect(row).toContain("archiver");
  expect(row).toContain("native-271");
  expect(row).toContain("storage:prune");
});
