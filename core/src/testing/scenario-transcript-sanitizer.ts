import { createStandaloneRedactor } from "@lando/redaction/service";
import { redactDetails } from "../cli/redact";

const TIMESTAMP_PATTERN = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z\b|\b\d{10,13}\b/g;

export const sanitizeTranscriptValue = (value: unknown, testDir: string): unknown => {
  const redacted = redactDetails(value, createStandaloneRedactor("secrets", { sourceEnv: {} }));
  const sanitize = (input: unknown, key?: string): unknown => {
    if (typeof input === "string") {
      const withPath = input.split(testDir).join("<testDir>");
      const lowerKey = key?.toLowerCase() ?? "";
      return lowerKey === "stderr" || lowerKey.includes("stdout")
        ? withPath.replace(TIMESTAMP_PATTERN, "<timestamp>")
        : withPath;
    }
    if (Array.isArray(input)) return input.map((child) => sanitize(child, key));
    if (input === null || typeof input !== "object") return input;
    return Object.fromEntries(
      Object.entries(input as Record<string, unknown>).map(([childKey, child]) => [
        childKey,
        sanitize(child, childKey),
      ]),
    );
  };
  return sanitize(redacted);
};
