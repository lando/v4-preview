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

// `wall` is the inclusive time. The other three sort by what a function costs by itself, because
// inclusive values always put main() and its front controllers first.
const SORT_COLUMNS = {
  self: "selfWallMicroseconds",
  wall: "wallMicroseconds",
  cpu: "selfCpuMicroseconds",
  memory: "selfMemoryBytes",
  calls: "calls",
} as const satisfies Record<ProfileSort, string>;

/**
 * Aggregates one XHProf profile, a JSON object of `caller==>callee` edges plus `main()`. A function's
 * inclusive value is the sum of the edges into it, and its self value subtracts the edges out of it.
 * Every row repeats the two totals, which cover the functions the limit leaves out.
 */
export const profileFunctionsSql = (sort: ProfileSort): string => `
with edges as materialized (
  select
    iif(instr(key, '==>') > 0, substr(key, 1, instr(key, '==>') - 1), null) as caller,
    iif(instr(key, '==>') > 0, substr(key, instr(key, '==>') + 3), key) as name,
    coalesce(value ->> '$.ct', 0) as calls,
    coalesce(value ->> '$.wt', 0) as wall,
    coalesce(value ->> '$.cpu', 0) as cpu,
    coalesce(value ->> '$.mu', 0) as memory
  from json_each(:profile)
), parts as (
  select name, 1 as called, calls, wall, wall as selfWall, cpu, cpu as selfCpu, memory, memory as selfMemory
  from edges
  union all
  select caller, 0, 0, 0, -wall, 0, -cpu, 0, -memory from edges where caller is not null
)
select name,
  sum(calls) as calls,
  sum(selfWall) as selfWallMicroseconds,
  sum(wall) as wallMicroseconds,
  sum(selfCpu) as selfCpuMicroseconds,
  sum(cpu) as cpuMicroseconds,
  sum(selfMemory) as selfMemoryBytes,
  sum(memory) as memoryBytes,
  sum(sum(calls)) over () as totalCalls,
  count(*) over () as totalFunctions
from parts
group by name
having max(called) = 1
order by ${SORT_COLUMNS[sort]} desc, name
limit :limit`;
