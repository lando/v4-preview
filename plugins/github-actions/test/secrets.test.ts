import { expect, test } from "bun:test";
import { makeRedactionService } from "@lando/redaction/service";
import { Effect } from "effect";
import { makeWorkflowCommands } from "../src/protocol/workflow-commands.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
test.each(["stdout", "stderr"] as const)(
  "registers fragmented masks after 64 KiB on %s before display on either stream",
  (stream) => {
    const seen: string[] = [];
    const service = makeRedactionService();
    const parser = makeWorkflowCommands({
      ...service,
      observe: ({ text }) =>
        Effect.sync(() => {
          seen.push(text);
        }),
    });
    const other = stream === "stdout" ? "stderr" : "stdout";
    const original = bytes(
      "sk::synthetic%25part%0Aother-synthetic additional-synthetic\n::warning::synthetic%part\n",
    );
    const copy = original.slice();
    Effect.runSync(
      Effect.gen(function* () {
        yield* service.registerValues(["initial-synthetic"]);
        yield* parser.write(stream, bytes(`${"x".repeat(40000)}\n`));
        yield* parser.write(stream, bytes(`${"x".repeat(40000)}\n::add-ma`));
        yield* parser.write(stream, original);
        yield* parser.write(other, bytes("other-synthetic initial-synthetic\n"));
        yield* parser.end(stream);
        yield* parser.end(other);
      }),
    );
    expect(original).toEqual(copy);
    expect(seen).toHaveLength(4);
    expect(seen.slice(2).join("")).not.toContain("synthetic");
  },
);
test("unsafe masks and malformed control lines fail permanently without exposing payloads", () => {
  for (const line of [
    "::add-mask::1234",
    "::add-mask::synthetic 1234",
    `::add-mask::${"a".repeat(1025)}`,
    "::add-mask bad::synthetic",
    "::set-env name=X::synthetic",
    "##[add-mask]synthetic",
  ]) {
    const parser = makeWorkflowCommands({
      ...makeRedactionService(),
      observe: () => Effect.die("unexpected display"),
    });
    const error = Effect.runSync(Effect.flip(parser.write("stderr", bytes(`${line}\n`))));
    expect(JSON.stringify(error)).not.toContain("synthetic");
    expect(Effect.runSync(Effect.exit(parser.write("stdout", bytes("synthetic\n"))))._tag).toBe("Failure");
  }
});
