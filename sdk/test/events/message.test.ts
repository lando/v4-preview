import { describe, expect, test } from "bun:test";

import { LandoEvent, commandWarningEvent } from "@lando/sdk/events";
import { DateTime, Result, Schema } from "effect";

const timestamp = "2026-11-29T00:00:00.000Z";

const decode = (fields: Record<string, unknown>) =>
  Schema.decodeUnknownResult(LandoEvent)(
    { _tag: "message.warn", body: "Quota is nearly used.", timestamp, ...fields },
    { onExcessProperty: "error" },
  );

describe("message.warn", () => {
  test("a Lando warning publishes its code, message, remediation, and context", () => {
    const when = DateTime.makeUnsafe(timestamp);
    const event = commandWarningEvent(
      {
        code: "LANDO_SERVICE_NOT_RESUMED",
        message: "Database remains stopped.",
        remediation: "Start it.",
        context: { service: "db" },
      },
      when,
    );
    expect(Schema.encodeSync(LandoEvent)(event)).toEqual({
      _tag: "message.warn",
      body: "Database remains stopped.",
      code: "LANDO_SERVICE_NOT_RESUMED",
      remediation: "Start it.",
      context: { service: "db" },
      timestamp,
    });
  });

  test("omits undefined context entries from a Lando warning", () => {
    const pluginFields: Record<string, string | undefined> = { provider: undefined };
    const event = commandWarningEvent(
      {
        code: "LANDO_BUILT_IMAGE_CLEANUP_FAILED",
        message: "Could not clean up the image index.",
        context: { phase: "index", ...pluginFields },
      },
      DateTime.makeUnsafe(timestamp),
    );

    expect(event.context).toStrictEqual({ phase: "index" });
  });

  test("carries a coded warning's code, remediation, and string context", () => {
    const fields = {
      code: "FIXTURE_QUOTA_LOW",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
    };
    const event = Result.getOrThrow(decode(fields));
    expect(event).toMatchObject(fields);
    expect(Schema.encodeSync(LandoEvent)(event)).toMatchObject({ ...fields, timestamp });
  });

  test("stays valid without a code, remediation, or context", () => {
    const event = Result.getOrThrow(decode({}));
    expect(event).toEqual({
      _tag: "message.warn",
      body: "Quota is nearly used.",
      timestamp: DateTime.makeUnsafe(timestamp),
    });
    expect(Schema.encodeSync(LandoEvent)(event)).toEqual({
      _tag: "message.warn",
      body: "Quota is nearly used.",
      timestamp,
    });
  });

  test("rejects a context value that is not a string", () => {
    expect(Result.isSuccess(decode({ context: { used: "95" } }))).toBe(true);
    expect(Result.isFailure(decode({ context: { used: 95 } }))).toBe(true);
  });

  test("rejects a message.warn carrying an undeclared field", () => {
    const declared = {
      code: "FIXTURE_QUOTA_LOW",
      remediation: "Run `lando quota:raise`.",
      context: { used: "95" },
    };
    expect(Result.isSuccess(decode(declared))).toBe(true);
    expect(Result.isFailure(decode({ ...declared, severity: "warn" }))).toBe(true);
  });
});
