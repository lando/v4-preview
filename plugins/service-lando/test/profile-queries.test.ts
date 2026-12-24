import { Database } from "bun:sqlite";
import { describe, expect, onTestFinished, test } from "bun:test";

import { NEWEST_RUNS_SQL, RUN_BY_ID_SQL, profileFunctionsSql } from "../src/profile/queries.ts";
import type { ProfileSort } from "../src/profile/schemas.ts";

const database = () => {
  const opened = new Database(":memory:", { strict: true });
  onTestFinished(() => opened.close());
  return opened;
};

type Edge = readonly [calls: number, wall: number, cpu?: number, memory?: number];

const functionsOf = (edges: Readonly<Record<string, Edge>>, sort: ProfileSort = "self", limit = 100) => {
  const profile = Object.fromEntries(
    Object.entries(edges).map(([edge, [ct, wt, cpu = 0, mu = 0]]) => [edge, { ct, wt, cpu, mu, pmu: 0 }]),
  );
  return database()
    .query<Record<string, string | number>, { profile: string; limit: number }>(profileFunctionsSql(sort))
    .all({ profile: JSON.stringify(profile), limit });
};

// main() 1000 = load 700 + strlen 10 + 290 of its own; load 700 = query 600 + strlen 30 + 70 of its own.
const page = {
  "main()": [1, 1000, 500, 4000],
  "main()==>App\\Repo::load": [2, 700, 300, 3000],
  "App\\Repo::load==>PDOStatement::execute": [40, 600, 50, -100],
  "App\\Repo::load==>strlen": [6, 30, 30, 0],
  "main()==>strlen": [3, 10, 10, 0],
} satisfies Record<string, Edge>;

describe("profile aggregation", () => {
  test("adds up a function's callers and subtracts what it called", () => {
    const rows = functionsOf(page);

    const totals = { totalCalls: 52, totalFunctions: 4 };
    expect(rows).toEqual([
      {
        name: "PDOStatement::execute",
        calls: 40,
        selfWallMicroseconds: 600,
        wallMicroseconds: 600,
        selfCpuMicroseconds: 50,
        cpuMicroseconds: 50,
        selfMemoryBytes: -100,
        memoryBytes: -100,
        ...totals,
      },
      {
        name: "main()",
        calls: 1,
        selfWallMicroseconds: 290,
        wallMicroseconds: 1000,
        selfCpuMicroseconds: 190,
        cpuMicroseconds: 500,
        selfMemoryBytes: 1000,
        memoryBytes: 4000,
        ...totals,
      },
      {
        name: "App\\Repo::load",
        calls: 2,
        selfWallMicroseconds: 70,
        wallMicroseconds: 700,
        selfCpuMicroseconds: 220,
        cpuMicroseconds: 300,
        selfMemoryBytes: 3100,
        memoryBytes: 3000,
        ...totals,
      },
      {
        name: "strlen",
        calls: 9,
        selfWallMicroseconds: 40,
        wallMicroseconds: 40,
        selfCpuMicroseconds: 40,
        cpuMicroseconds: 40,
        selfMemoryBytes: 0,
        memoryBytes: 0,
        ...totals,
      },
    ]);
  });

  test.each([
    ["self", ["PDOStatement::execute", "main()", "App\\Repo::load", "strlen"]],
    ["wall", ["main()", "App\\Repo::load", "PDOStatement::execute", "strlen"]],
    ["cpu", ["App\\Repo::load", "main()", "PDOStatement::execute", "strlen"]],
    ["memory", ["App\\Repo::load", "main()", "strlen", "PDOStatement::execute"]],
    ["calls", ["PDOStatement::execute", "strlen", "App\\Repo::load", "main()"]],
  ] as const)("sorts by %s", (sort, names) => {
    expect(functionsOf(page, sort).map(({ name }) => String(name))).toEqual([...names]);
  });

  test("keeps XHProf's name for each level of recursion, and the levels share the total self time", () => {
    const rows = functionsOf({
      "main()": [1, 100],
      "main()==>walk": [1, 90],
      "walk==>walk@1": [2, 60],
      "walk@1==>walk@2": [4, 25],
    });

    expect(rows.map((row) => [row.name, row.calls, row.selfWallMicroseconds, row.wallMicroseconds])).toEqual([
      ["walk@1", 2, 35, 60],
      ["walk", 1, 30, 90],
      ["walk@2", 4, 25, 25],
      ["main()", 1, 10, 100],
    ]);
  });

  test("returns only the rows asked for, with totals for the whole run", () => {
    const rows = functionsOf(page, "self", 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ name: "PDOStatement::execute", totalCalls: 52, totalFunctions: 4 });
  });
});

describe("stored runs", () => {
  // The table as XHGui 0.26 creates it.
  const stored = () => {
    const opened = database();
    opened.run(`create table "results" (
      "id" CHAR(24) PRIMARY KEY, "profile" TEXT NOT NULL, "url" TEXT NULL, "SERVER" TEXT NULL, "GET" TEXT NULL,
      "ENV" TEXT NULL, "simple_url" TEXT NULL, "request_ts" INTEGER NOT NULL,
      "request_ts_micro" NUMERIC(15, 4) NOT NULL, "request_date" DATE NOT NULL, "main_wt" INTEGER NOT NULL,
      "main_ct" INTEGER NOT NULL, "main_cpu" INTEGER NOT NULL, "main_mu" INTEGER NOT NULL, "main_pmu" INTEGER NOT NULL)`);
    const insert = opened.query(
      `insert into "results" values (?, 'not a profile', ?, ?, '[]', '[]', ?, 1766600000, ?, '2025-12-24', 1200, 1, 800, 10, 4096)`,
    );
    insert.run("ffff", "/first?q=*", '{"REQUEST_METHOD":"POST"}', "/first", "1766600000.012345");
    insert.run("0000", null, "", "/second", "1766600001.5");
    insert.run("8888", "/third", "[]", "/third", "1766600002.5");
    return opened;
  };

  test("lists the most recently stored runs without reading their profiles as JSON", () => {
    const rows = stored().query<{ id: string }, { limit: number }>(NEWEST_RUNS_SQL).all({ limit: 2 });
    expect(rows.map(({ id }) => id)).toEqual(["8888", "0000"]);
  });

  test("reads one run by id, and a run whose server fields are missing", () => {
    const byId = stored().query<Record<string, unknown>, { id: string }>(RUN_BY_ID_SQL);
    expect(byId.all({ id: "ffff" })).toEqual([
      {
        id: "ffff",
        method: "POST",
        url: "/first?q=*",
        wallMicroseconds: 1200,
        cpuMicroseconds: 800,
        peakMemoryBytes: 4096,
        startedAtSeconds: 1766600000.012345,
      },
    ]);
    expect(byId.all({ id: "0000" })).toMatchObject([{ method: null, url: "/second" }]);
    expect(byId.all({ id: "missing" })).toEqual([]);
  });
});
