import { databaseConnectionUrl, keyValueConnectionUrl } from "@lando/sdk/database-creds";
import type {
  DatabaseConnection,
  EnvironmentValue,
  KeyValueEndpoint,
  PortNumber,
  PublicRouteFact,
  RouteText,
  ServiceCreds,
} from "@lando/sdk/schema";

export interface ServiceExpressionFacts extends Readonly<Record<PublicRouteFact, RouteText>> {
  readonly creds?: ServiceCreds;
  readonly port?: PortNumber;
  /** How another service in the app connects, as one value; a deferred password stays deferred. */
  readonly connectionUrl?: EnvironmentValue;
}

export const serviceExpressionFacts = (
  name: string,
  service?: {
    readonly connection?: DatabaseConnection;
    readonly nonSqlCreds?: ServiceCreds;
    readonly keyValueEndpoint?: KeyValueEndpoint;
  },
  /** The type's planned listen port, published when the service has no database connection. */
  plannedPort?: PortNumber,
): ServiceExpressionFacts => {
  const binding = (fact: PublicRouteFact): RouteText => ({
    _tag: "RouteText",
    parts: [{ service: name, ...(fact === "url" ? {} : { member: fact }), encoding: "raw" }],
  });
  const route = {
    url: binding("url"),
    hostname: binding("hostname"),
    origin: binding("origin"),
    publicPort: binding("publicPort"),
    scheme: binding("scheme"),
  } satisfies Readonly<Record<PublicRouteFact, RouteText>>;
  if (service?.connection !== undefined) {
    const connectionUrl = databaseConnectionUrl(service.connection, name);
    return {
      ...route,
      creds: service.connection.creds,
      port: service.connection.port,
      ...(connectionUrl === undefined ? {} : { connectionUrl }),
    };
  }
  return {
    ...route,
    ...(service?.nonSqlCreds === undefined ? {} : { creds: service.nonSqlCreds }),
    ...(plannedPort === undefined ? {} : { port: plannedPort }),
    ...(service?.keyValueEndpoint === undefined
      ? {}
      : {
          connectionUrl: keyValueConnectionUrl(service.keyValueEndpoint, name, service.nonSqlCreds?.password),
        }),
  };
};
