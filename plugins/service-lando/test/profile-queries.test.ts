import { Database } from "bun:sqlite";
import { describe, expect, onTestFinished, test } from "bun:test";

import {
  CALLEES_SQL,
  CALLERS_SQL,
  NEWEST_RUNS_SQL,
  ONE_FUNCTION_SQL,
  PROFILE_TABLES_SQL,
  RUN_BY_ID_SQL,
  SIMILAR_FUNCTIONS_SQL,
  TOTALS_SQL,
  functionsSql,
} from "../src/profile/queries.ts";
import type { ProfileSort } from "../src/profile/schemas.ts";

const database = () => {
  const opened = new Database(":memory:", { strict: true });
  onTestFinished(() => opened.close());
  return opened;
};

type Edge = readonly [calls: number, wall: number, cpu?: number, memory?: number];

type Edges = Readonly<Record<string, Edge>>;
type Row = Record<string, string | number>;

const load = (edges: Edges) => {
  const profile = Object.fromEntries(
    Object.entries(edges).map(([edge, [ct, wt, cpu = 0, mu = 0]]) => [edge, { ct, wt, cpu, mu, pmu: 0 }]),
  );
  const opened = database();
  opened
    .query<unknown, { profile: string }>(PROFILE_TABLES_SQL.edges)
    .run({ profile: JSON.stringify(profile) });
  opened.run(PROFILE_TABLES_SQL.functions);
  const about = (sql: string) => (name: string) =>
    opened.query<Row, { function: string }>(sql).all({ function: name });
  const neighbors =
    (sql: string) =>
    (name: string, limit = 100) =>
      opened.query<Row, { function: string; limit: number }>(sql).all({ function: name, limit });
  return {
    totals: opened.query<Row, []>(TOTALS_SQL).get(),
    functions: (sort: ProfileSort = "self", limit = 100) =>
      opened.query<Row, { limit: number }>(functionsSql(sort)).all({ limit }),
    one: about(ONE_FUNCTION_SQL),
    similar: about(SIMILAR_FUNCTIONS_SQL),
    callers: neighbors(CALLERS_SQL),
    callees: neighbors(CALLEES_SQL),
  };
};
const brief = (rows: ReadonlyArray<Row>) => rows.map((row) => [row.name, row.calls, row.wallMicroseconds]);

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
    const profile = load(page);

    expect(profile.totals).toEqual({ totalCalls: 52, totalFunctions: 4 });
    expect(profile.functions()).toEqual([
      {
        name: "PDOStatement::execute",
        calls: 40,
        selfWallMicroseconds: 600,
        wallMicroseconds: 600,
        selfCpuMicroseconds: 50,
        cpuMicroseconds: 50,
        selfMemoryBytes: -100,
        memoryBytes: -100,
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
    expect(
      load(page)
        .functions(sort)
        .map(({ name }) => String(name)),
    ).toEqual([...names]);
  });

  test("returns only the rows asked for", () => {
    expect(brief(load(page).functions("self", 1))).toEqual([["PDOStatement::execute", 40, 600]]);
  });

  test("shows a recursive function once, without counting nested time twice", () => {
    const { functions, totals } = load({
      "main()": [1, 100],
      "main()==>walk": [1, 90],
      "walk==>walk@1": [2, 60],
      "walk@1==>walk@2": [4, 25],
      "walk@2==>strlen": [4, 5],
    });

    expect(totals).toEqual({ totalCalls: 12, totalFunctions: 3 });
    expect(
      functions().map((row) => [row.name, row.calls, row.selfWallMicroseconds, row.wallMicroseconds]),
    ).toEqual([
      ["walk", 7, 85, 90],
      ["main()", 1, 10, 100],
      ["strlen", 4, 5, 5],
    ]);
  });

  test("counts mutual recursion once: a calls b, b calls a, a calls b", () => {
    const { functions, callers, callees } = load({
      "main()": [1, 100],
      "main()==>a": [1, 90],
      "a==>b": [1, 70],
      "b==>a@1": [1, 40],
      "a@1==>b@1": [1, 15],
    });

    expect(
      functions("wall").map((row) => [row.name, row.calls, row.selfWallMicroseconds, row.wallMicroseconds]),
    ).toEqual([
      ["main()", 1, 10, 100],
      ["a", 2, 45, 90],
      ["b", 2, 45, 70],
    ]);
    // The second call from a to b runs inside the first. The call from b to a is b's own.
    expect(brief(callers("b"))).toEqual([["a", 2, 70]]);
    expect(brief(callees("a"))).toEqual([["b", 2, 70]]);
    expect(brief(callers("a"))).toEqual([
      ["main()", 1, 90],
      ["b", 1, 40],
    ]);
  });

  test("takes only a trailing level off a name", () => {
    const names = ["class@anonymous::run", "class@anonymous", "sha256", "md5@", "user@example", "f2"];
    const { functions } = load({
      "main()": [1, 100],
      ...Object.fromEntries(names.map((name) => [`main()==>${name}`, [1, 5]])),
      "class@anonymous::run==>class@anonymous::run@1": [1, 2],
      "class@anonymous==>class@anonymous@12": [1, 2],
      "f2==>f2@1": [1, 2],
    });

    expect(
      functions()
        .map(({ name }) => String(name))
        .sort(),
    ).toEqual([...names, "main()"].sort());
  });

  test("agrees with the time each function spent on the stack, for call trees of any shape", () => {
    for (let seed = 1; seed <= 200; seed++) {
      const { edges, onStack, betweenOnStack } = recordRandomRun(seed);
      const { functions, callers } = load(edges);

      expect(
        Object.fromEntries(functions().map((row) => [row.name, row.wallMicroseconds])),
        `run ${seed}`,
      ).toEqual(onStack);
      for (const name of Object.keys(onStack))
        for (const caller of callers(name))
          expect(
            Number(caller.wallMicroseconds),
            `run ${seed}: ${caller.name} to ${name}`,
          ).toBeLessThanOrEqual(betweenOnStack[`${caller.name} ${name}`] ?? 0);
    }
  });
});

/** Runs a random call tree, recording edges as XHProf names them and, apart from that, time on the stack. */
const recordRandomRun = (seed: number) => {
  let state = seed;
  const random = (below: number) => {
    state = (state * 48_271) % 2_147_483_647;
    return state % below;
  };
  const edges: Record<string, [calls: number, wall: number]> = {};
  const onStack: Record<string, number> = {};
  const betweenOnStack: Record<string, number> = {};
  const add = (times: Record<string, number>, key: string) => {
    times[key] = (times[key] ?? 0) + 1;
  };
  let clock = 0;
  const levelled = (stack: ReadonlyArray<string>) => {
    const name = stack.at(-1) ?? "";
    const level = stack.filter((other) => other === name).length - 1;
    return level === 0 ? name : `${name}@${level}`;
  };
  const call = (stack: ReadonlyArray<string>) => {
    const started = clock;
    for (let step = 0; step < 3; step++) {
      clock++;
      for (const name of new Set(stack)) add(onStack, name);
      for (const pair of new Set(stack.slice(1).map((name, index) => `${stack[index]} ${name}`)))
        add(betweenOnStack, pair);
      if (stack.length < 8 && random(2) === 0) call([...stack, ["a", "b", "c"][random(3)] ?? "a"]);
    }
    const edge =
      stack.length === 1 ? levelled(stack) : `${levelled(stack.slice(0, -1))}==>${levelled(stack)}`;
    const [calls, wall] = edges[edge] ?? [0, 0];
    edges[edge] = [calls + 1, wall + clock - started];
  };
  call(["main()"]);
  return { edges, onStack, betweenOnStack };
};

describe("one function", () => {
  test("lists who calls it and what it calls, slowest first, without itself", () => {
    const { callers, callees } = load({
      "main()": [1, 1000],
      "main()==>App\\Shop::page": [1, 900],
      "App\\Shop::page==>App\\Repo::find": [3, 700, 60, 512],
      "main()==>App\\Repo::find": [1, 50],
      "App\\Repo::find==>App\\Repo::find@1": [2, 100],
      "App\\Repo::find==>PDOStatement::execute": [3, 500],
      "App\\Repo::find@1==>PDOStatement::execute": [2, 80],
      "App\\Repo::find@1==>strlen": [9, 4],
    });

    expect(callers("App\\Repo::find")).toEqual([
      {
        name: "App\\Shop::page",
        calls: 3,
        wallMicroseconds: 700,
        cpuMicroseconds: 60,
        memoryBytes: 512,
        total: 2,
      },
      { name: "main()", calls: 1, wallMicroseconds: 50, cpuMicroseconds: 0, memoryBytes: 0, total: 2 },
    ]);
    expect(brief(callees("App\\Repo::find"))).toEqual([
      ["PDOStatement::execute", 5, 580],
      ["strlen", 9, 4],
    ]);
    expect(callees("App\\Repo::find", 1)).toMatchObject([{ name: "PDOStatement::execute", total: 2 }]);
    expect(callers("main()")).toEqual([]);
    expect(callees("strlen")).toEqual([]);
  });

  test("keeps the time of a caller that runs inside the function, as with nested middleware", () => {
    const { callers } = load({
      "main()": [1, 100],
      "main()==>handle": [1, 95],
      "handle==>controller": [1, 90],
      "controller==>handle@1": [1, 80],
    });

    expect(brief(callers("handle"))).toEqual([
      ["main()", 1, 95],
      ["controller", 1, 80],
    ]);
  });

  test("is found exactly first, then without regard to case", () => {
    const { one } = load({ "main()": [1, 9], "main()==>Load": [1, 5], "main()==>load": [1, 3] });

    expect(brief(one("load"))).toEqual([["load", 1, 3]]);
    expect(brief(one("Load"))).toEqual([["Load", 1, 5]]);
    expect(brief(one("MAIN()"))).toEqual([["main()", 1, 9]]);
    expect(one("loa")).toEqual([]);
  });

  test("suggests names that contain the text, also when a shell removed the backslashes", () => {
    const { similar } = load(page);

    expect(similar("EXEC").map(({ name }) => name)).toEqual(["PDOStatement::execute"]);
    expect(similar("AppRepo::load").map(({ name }) => name)).toEqual(["App\\Repo::load"]);
    expect(similar("curl")).toEqual([]);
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
