import { describe, expect, test } from "bun:test";
import { validateToolInput } from "@lando/mcp/registry";
import { mcpRegistryFromBuiltIns } from "../../src/cli/commands/meta/mcp.ts";
import { loadedBuiltIns } from "../_support/built-in-specs.ts";
import { FOLLOW_LOGS_CALL } from "./mcp-cli-client.ts";

describe("live MCP client", () => {
  test("its log-follow call passes the CLI catalog's input validation", () => {
    const tool = mcpRegistryFromBuiltIns(loadedBuiltIns).commandEntries.find(
      (entry) => entry.spec.id === FOLLOW_LOGS_CALL.name,
    );
    if (tool === undefined) throw new Error(`The CLI catalog has no ${FOLLOW_LOGS_CALL.name} tool`);

    expect(validateToolInput(tool.spec, FOLLOW_LOGS_CALL.arguments).flags).toEqual(
      FOLLOW_LOGS_CALL.arguments.flags,
    );
  });
});
