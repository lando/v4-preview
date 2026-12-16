import { isIP } from "node:net";
import { Schema } from "effect";

import type { RequestPolicyShape } from "./policy.ts";

export class ConnectionTargetError extends Schema.TaggedError<ConnectionTargetError>()(
  "ConnectionTargetError",
  {
    message: Schema.String,
    remediation: Schema.NonEmptyString.check(Schema.isPattern(/\S/u)),
  },
) {}

/** Validate an explicit connection target and stamp its Host header before egress. */
export const applyConnectionTarget = (
  url: URL,
  headers: Headers,
  target: RequestPolicyShape["connectionTarget"],
): void => {
  if (target === undefined) return;
  if (
    isIP(target.address) === 0 ||
    (url.protocol !== "http:" && url.protocol !== "https:") ||
    url.origin !== target.origin ||
    url.username !== "" ||
    url.password !== "" ||
    (headers.has("host") && headers.get("host") !== url.host)
  )
    throw new ConnectionTargetError({
      message: "Invalid connection target or conflicting authority",
      remediation:
        "Provide a connection target whose origin matches the request URL and does not set a conflicting Host header.",
    });
  headers.set("host", url.host);
};
