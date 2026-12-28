import type { ProfileSort } from "./schemas.ts";

// XHGui stores one row per run and never reuses a rowid, so the highest rowid is the newest run.
// Reading in that order needs no scan: XHGui has no index on the time columns, and each row carries
// a whole profile. The reader replaces "results" when XHGUI_PDO_TABLE names another table.
const runs = (clause: string): string => `
select "id" as id,
  case when json_valid("SERVER") then json_extract("SERVER", '$.REQUEST_METHOD') end as method,
  coalesce("url", "simple_url", '') as url,
  "main_wt" as wallMicroseconds,
  "main_cpu" as cpuMicroseconds,
  "main_pmu" as peakMemoryBytes,
  "request_ts_micro" as startedAtSeconds
from "results"
${clause}`;

export const NEWEST_RUNS_SQL = runs("order by rowid desc limit :limit");
export const RUN_BY_ID_SQL = runs('where "id" = :id');

/**
 * XHProf names a call `f@N` while N calls of `f` are already running, so every `f@N` runs inside an
 * `f`. Only a trailing `@` and digits is a level: `class@anonymous` is a name.
 */
const withoutLevel = (name: string): string => {
  const stem = `rtrim(${name}, '0123456789')`;
  return `iif(${stem} <> ${name} and substr(${stem}, -1) = '@', substr(${name}, 1, length(${stem}) - 1), ${name})`;
};

/**
 * Loads one XHProf profile, a JSON object of `caller==>callee` edges plus `main()`, into two tables.
 * A function's calls and self values add up over its levels. Its inclusive value counts the edges
 * into the first level only, because the time of every deeper level is already part of those.
 * Without `materialized`, SQLite would work out both names again for each column that uses them.
 */
export const PROFILE_TABLES_SQL = {
  edges: `
create temp table edges as
with split as materialized (
  select
    iif(instr(key, '==>') > 0, substr(key, 1, instr(key, '==>') - 1), null) as rawCaller,
    iif(instr(key, '==>') > 0, substr(key, instr(key, '==>') + 3), key) as rawCallee,
    coalesce(value ->> '$.ct', 0) as calls,
    coalesce(value ->> '$.wt', 0) as wall,
    coalesce(value ->> '$.cpu', 0) as cpu,
    coalesce(value ->> '$.mu', 0) as memory
  from json_each(:profile)
), merged as materialized (
  select *, ${withoutLevel("rawCaller")} as caller, ${withoutLevel("rawCallee")} as callee from split
)
select caller, callee, caller = rawCaller as firstCaller, callee = rawCallee as firstCallee,
  calls, wall, cpu, memory
from merged`,
  functions: `
create temp table functions as
with parts as (
  select callee as name, calls, wall as selfWall, iif(firstCallee, wall, 0) as wall,
    cpu as selfCpu, iif(firstCallee, cpu, 0) as cpu,
    memory as selfMemory, iif(firstCallee, memory, 0) as memory
  from edges
  union all
  select caller, 0, -wall, 0, -cpu, 0, -memory, 0 from edges where caller is not null
)
select name,
  sum(calls) as calls,
  sum(selfWall) as selfWallMicroseconds,
  sum(wall) as wallMicroseconds,
  sum(selfCpu) as selfCpuMicroseconds,
  sum(cpu) as cpuMicroseconds,
  sum(selfMemory) as selfMemoryBytes,
  sum(memory) as memoryBytes
from parts
group by name`,
} as const;

export const TOTALS_SQL =
  "select coalesce(sum(calls), 0) as totalCalls, count(*) as totalFunctions from functions";

// `wall` is the inclusive time. The other three sort by what a function costs by itself, because
// inclusive values always put main() and its front controllers first.
const SORT_COLUMNS = {
  self: "selfWallMicroseconds",
  wall: "wallMicroseconds",
  cpu: "selfCpuMicroseconds",
  memory: "selfMemoryBytes",
  calls: "calls",
} as const satisfies Record<ProfileSort, string>;

export const functionsSql = (sort: ProfileSort): string =>
  `select * from functions order by ${SORT_COLUMNS[sort]} desc, name limit :limit`;

// PHP ignores the case of a function name. An exact match still wins.
const MATCH =
  "(select name from functions where lower(name) = lower(:function) order by name = :function desc, name limit 1)";

export const ONE_FUNCTION_SQL = `select * from functions where name = ${MATCH}`;

/**
 * The functions on the other end of a function's edges. An edge between two levels of the same
 * function is recursion, not a caller. One call of a pair can only run inside another call of the
 * same pair when both functions are already running, so an edge with either end at its first level
 * is never counted twice.
 */
const neighborsSql = (other: "caller" | "callee", own: "caller" | "callee"): string => `
select ${other} as name,
  sum(calls) as calls,
  sum(iif(firstCaller or firstCallee, wall, 0)) as wallMicroseconds,
  sum(iif(firstCaller or firstCallee, cpu, 0)) as cpuMicroseconds,
  sum(iif(firstCaller or firstCallee, memory, 0)) as memoryBytes,
  count(*) over () as total
from edges
where ${own} = ${MATCH} and caller <> callee
group by ${other}
order by wallMicroseconds desc, name
limit :limit`;

export const CALLERS_SQL = neighborsSql("caller", "callee");
export const CALLEES_SQL = neighborsSql("callee", "caller");

// Without backslashes, because a shell removes them from a namespaced name that is not quoted.
export const SIMILAR_FUNCTIONS_SQL = String.raw`
select name from functions
where instr(replace(lower(name), '\', ''), replace(lower(:function), '\', '')) > 0
order by wallMicroseconds desc, name
limit 5`;
