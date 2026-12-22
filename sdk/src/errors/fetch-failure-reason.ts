import { Schema } from "effect";

/** Why an HTTP fetch produced no usable response. */
export const FetchFailureReason = Schema.Literals([
  "connection-reset",
  "connection-refused",
  "timeout",
  "dns-temporary",
  "host-not-found",
  "network-unreachable",
  "tls-handshake",
  "trust",
  "redirect",
  "http-status",
  "transport",
]);
