import { Schema } from "effect";

import { NEWEST_RUNS_SQL, RUN_BY_ID_SQL, profileFunctionsSql } from "./queries.ts";
import { ProfileFunction, type ProfileSort, StoredRun } from "./schemas.ts";

export type ReadRequest =
  | { readonly kind: "list"; readonly limit: number }
  | {
      readonly kind: "show";
      readonly id: string | undefined;
      readonly sort: ProfileSort;
      readonly limit: number;
    };

/**
 * Runs in the XHGui container. The database is opened read-only because this process is root while
 * XHGui's workers are not: it must neither create the file nor leave a journal behind. A profile is
 * aggregated on a second, in-memory connection so that a large one never holds the lock XHGui needs
 * to store the next run. Only the driver of a well-formed DSN is reported, since the rest can hold a password.
 */
export const profileReaderScript = String.raw`
[, $runsSql, $runsParameter, $functionsSql, $limit] = $argv;
$answer = static function (array $answer): never {
    echo json_encode($answer, JSON_THROW_ON_ERROR | JSON_INVALID_UTF8_SUBSTITUTE | JSON_UNESCAPED_SLASHES);
    exit(0);
};
$query = static function (PDO $database, string $sql, array $parameters): array {
    $statement = $database->prepare($sql);
    foreach ($parameters as $name => $value) {
        $statement->bindValue($name, $value, is_int($value) ? PDO::PARAM_INT : PDO::PARAM_STR);
    }
    $statement->execute();
    return $statement->fetchAll(PDO::FETCH_ASSOC);
};
try {
    // The same variables and defaults as XHGui's own configuration.
    $handler = getenv('XHGUI_SAVE_HANDLER') ?: 'mongodb';
    [$driver, $file] = preg_match('/^([a-z][a-z0-9_]*):(.*)/is', (string) getenv('XHGUI_PDO_DSN'), $dsn) ? [$dsn[1], $dsn[2]] : ['unknown', ''];
    if ($handler !== 'pdo' || $driver !== 'sqlite' || $file === '' || $file === ':memory:') {
        $answer(['status' => 'unsupported', 'storage' => $handler === 'pdo' ? $driver : $handler]);
    }
    $table = getenv('XHGUI_PDO_TABLE') ?: 'results';
    $quoted = '"' . str_replace('"', '""', $table) . '"';
    if (!is_file($file)) {
        $answer(['status' => 'read', 'total' => 0, 'runs' => []]);
    }
    $database = new PDO("sqlite:$file", null, null, [
        PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION,
        PDO::ATTR_TIMEOUT => 10,
        PDO::SQLITE_ATTR_OPEN_FLAGS => PDO::SQLITE_OPEN_READONLY,
    ]);
    if ($query($database, "select 1 from sqlite_master where type = 'table' and name = :name", ['name' => $table]) === []) {
        $answer(['status' => 'read', 'total' => 0, 'runs' => []]);
    }
    $runs = $query($database, str_replace('"results"', $quoted, $runsSql), json_decode($runsParameter, true));
    $read = ['status' => 'read', 'total' => $query($database, "select count(*) as total from $quoted", [])[0]['total'], 'runs' => $runs];
    if ($functionsSql === '' || $runs === []) {
        $answer($read);
    }
    $profile = $query($database, "select \"profile\" from $quoted where \"id\" = :id", ['id' => $runs[0]['id']])[0]['profile'];
    unset($database);
    $memory = new PDO('sqlite::memory:', null, null, [PDO::ATTR_ERRMODE => PDO::ERRMODE_EXCEPTION]);
    $answer($read + ['functions' => $query($memory, $functionsSql, ['profile' => $profile, 'limit' => (int) $limit])]);
} catch (Throwable $error) {
    fwrite(STDERR, $error->getMessage());
    exit(1);
}
`.trim();

export const profileReaderCommand = (request: ReadRequest): ReadonlyArray<string> => {
  const byId = request.kind === "show" && request.id !== undefined;
  const parameters = byId ? { id: request.id } : { limit: request.kind === "list" ? request.limit : 1 };
  return [
    "php",
    // Anything PHP prints besides the answer would break it.
    "-d",
    "display_errors=stderr",
    "-d",
    "memory_limit=-1",
    "-r",
    profileReaderScript,
    "--",
    byId ? RUN_BY_ID_SQL : NEWEST_RUNS_SQL,
    JSON.stringify(parameters),
    request.kind === "show" ? profileFunctionsSql(request.sort) : "",
    String(request.limit),
  ];
};

export const ReaderAnswer = Schema.fromJsonString(
  Schema.Union([
    Schema.Struct({ status: Schema.Literal("unsupported"), storage: Schema.String }),
    Schema.Struct({
      status: Schema.Literal("read"),
      total: Schema.Number,
      runs: Schema.Array(StoredRun),
      functions: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            ...ProfileFunction.fields,
            totalCalls: Schema.Number,
            totalFunctions: Schema.Number,
          }),
        ),
      ),
    }),
  ]),
);
