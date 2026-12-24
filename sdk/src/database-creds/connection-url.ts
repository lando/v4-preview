import { concatenateEnvironmentValues, encodeEnvironmentComponent } from "../expressions/index.ts";
import type {
  DatabaseClientCreds,
  DatabaseConnection,
  EnvironmentValue,
  KeyValueEndpoint,
} from "../schema/index.ts";
import type { DatabaseFamily } from "./families.ts";

interface DatabaseUrlShape {
  readonly scheme: string;
  readonly query: string;
}

// The configured user lives in `admin`, not in the application database.
const MONGO_URL_SHAPE: DatabaseUrlShape = { scheme: "mongodb", query: "?authSource=admin" };

/** The URL each family's clients share; SQL Server clients agree on no single form. */
const DATABASE_URL_SHAPES: Readonly<Record<DatabaseFamily, DatabaseUrlShape | undefined>> = {
  postgres: { scheme: "postgresql", query: "" },
  mysql: { scheme: "mysql", query: "" },
  mariadb: { scheme: "mysql", query: "" },
  mongodb: MONGO_URL_SHAPE,
  mssql: undefined,
};

const composeDatabaseUrl = (
  { scheme, query }: DatabaseUrlShape,
  creds: DatabaseClientCreds,
  host: string,
): EnvironmentValue =>
  concatenateEnvironmentValues([
    `${scheme}://`,
    encodeEnvironmentComponent(creds.user),
    ":",
    encodeEnvironmentComponent(creds.password),
    `@${host}:${creds.port}/`,
    encodeEnvironmentComponent(creds.database),
    query,
  ]);

export const mongoConnectionUrl = (creds: DatabaseClientCreds, host: string): EnvironmentValue =>
  composeDatabaseUrl(MONGO_URL_SHAPE, creds, host);

/** A deferred password stays a binding inside the returned value. */
export const databaseConnectionUrl = (
  { family, creds, port }: DatabaseConnection,
  host: string,
): EnvironmentValue | undefined => {
  const shape = DATABASE_URL_SHAPES[family];
  return shape === undefined ? undefined : composeDatabaseUrl(shape, { ...creds, port }, host);
};

export const keyValueConnectionUrl = (
  { scheme, port }: KeyValueEndpoint,
  host: string,
  password?: EnvironmentValue,
): EnvironmentValue =>
  concatenateEnvironmentValues([
    `${scheme}://`,
    ...(password === undefined ? [] : [":", encodeEnvironmentComponent(password), "@"]),
    `${host}:${port}`,
  ]);
