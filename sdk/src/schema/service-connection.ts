import { Schema } from "effect";
import { EndpointRef } from "./endpoint.ts";
import { PortNumber } from "./primitives.ts";

// ============================================================================
// Scoped service connections and shared runtime state vocabulary.
// ============================================================================

export const ServiceState = Schema.Literals([
  "unknown",
  "stopped",
  "starting",
  "running",
  "healthy",
  "unhealthy",
  "ready",
  "completed",
  "restarting",
  "paused",
  "error",
]);
export type ServiceState = typeof ServiceState.Type;

const common = {
  host: Schema.String.annotate({ description: "Connection hostname or unbracketed IP address." }),
  endpoint: EndpointRef.annotate({ description: "Logical listener from which this connection originates." }),
};
const assigned = {
  binding: Schema.Literal("assigned").annotate({
    description: "An address and port are assigned; activity is reported separately.",
  }),
  port: PortNumber.annotate({ description: "Assigned connection port in this scope." }),
  state: Schema.Literals(["active", "inactive", "unknown"]).annotate({
    description: "Observed connection activity, not a health assertion.",
  }),
};
const uriClient = {
  url: Schema.String.annotate({ description: "Canonical client URI without a password." }),
  alternateUrls: Schema.Array(Schema.String).annotate({
    description: "Additional client URIs for the same connection.",
  }),
  database: Schema.optionalKey(Schema.Never).annotate({
    description: "A connection with a client URI carries its database in that URI.",
  }),
  user: Schema.optionalKey(Schema.Never).annotate({
    description: "A connection with a client URI carries its user in that URI.",
  }),
};
const parameterClient = {
  url: Schema.optionalKey(Schema.Never).annotate({
    description: "No client URI names this database faithfully; connect with separate parameters.",
  }),
  alternateUrls: Schema.optionalKey(Schema.Never).annotate({
    description: "A connection without a client URI has no alternate URIs.",
  }),
  database: Schema.String.annotate({
    description: "Exact database name to pass as a separate client parameter.",
  }),
  user: Schema.String.annotate({
    description: "Database user to pass as a separate client parameter; never a password.",
  }),
};
const pending = {
  binding: Schema.Literal("pending").annotate({
    description: "The configured connection has no assigned address yet.",
  }),
  state: Schema.Literals(["inactive", "unknown"]).annotate({
    description: "Pending connections cannot be active.",
  }),
  port: Schema.optionalKey(Schema.Never).annotate({
    description: "A pending connection has no assigned port.",
  }),
  url: Schema.optionalKey(Schema.Never).annotate({
    description: "A pending connection has no canonical URI.",
  }),
  alternateUrls: Schema.optionalKey(Schema.Never).annotate({
    description: "A pending connection has no alternate URIs.",
  }),
  database: Schema.optionalKey(Schema.Never).annotate({
    description: "A pending connection has no client parameters.",
  }),
  user: Schema.optionalKey(Schema.Never).annotate({
    description: "A pending connection has no client parameters.",
  }),
};
const network = Schema.Literals(["http", "https", "tcp", "udp"]).annotate({
  description: "Declared listener protocol, independent of opaque application metadata.",
});
const publication = {
  scope: Schema.Literal("host").annotate({ description: "Connection is addressed from the host." }),
  source: Schema.Literal("publication").annotate({ description: "Direct host publication of the listener." }),
  protocol: network,
};
const listener = {
  scope: Schema.Literal("app").annotate({ description: "Connection is addressed inside the app network." }),
  source: Schema.Literal("listener").annotate({ description: "Configured app-network listener." }),
  protocol: network,
};
export const ServiceConnection = Schema.Union([
  Schema.Struct({ ...common, ...assigned, ...uriClient, ...listener }),
  Schema.Struct({ ...common, ...publication, ...assigned, ...uriClient }),
  Schema.Struct({ ...common, ...publication, ...pending }),
  Schema.Struct({ ...common, ...assigned, ...parameterClient, ...listener }),
  Schema.Struct({ ...common, ...publication, ...assigned, ...parameterClient }),
]);
export type ServiceConnection = typeof ServiceConnection.Type;
