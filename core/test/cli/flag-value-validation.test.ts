import { describe, expect, test } from "bun:test";

import { MalformedCliFlagValueError, UnknownCliFlagError } from "@lando/sdk/errors";
import { splitCommandTokens } from "../../src/cli/command-tokens.ts";
import { specOwnerPolicy } from "../../src/cli/flag-claims.ts";
import {
  validateCliFlagValues,
  validateCommandCliFlags,
  validateUnknownCliFlags,
} from "../../src/cli/flag-value-validation.ts";
import { Flags } from "../../src/cli/spec/metadata.ts";

const flags = {
  provider: { type: "option" },
  service: { type: "option", char: "s" },
  follow: { type: "boolean", char: "f" },
  shell: { type: "option", options: ["posix", "powershell", "pwsh"] },
  tail: Flags.integer(),
  days: Flags.integer({ min: 0 }),
  answer: { type: "option", multiple: true },
  yes: { type: "boolean" },
} as const;

const splitFlags = (argv: ReadonlyArray<string>) =>
  splitCommandTokens(argv, specOwnerPolicy({ id: "app:logs" }, flags)).command;

describe("CLI flag-value validation", () => {
  test.each(["-fv", "-fh", "-fjv"])("rejects a bundled dispatcher control in %s", (bundle) => {
    const result = splitCommandTokens([bundle], specOwnerPolicy({ id: "app:logs" }, flags));
    expect(result.controls).toEqual([]);
    expect(result.globals).toEqual([]);
    expect(
      validateCommandCliFlags({ tokens: result.command, definitions: flags, allowUnknownFlags: false }),
    ).toMatchObject({
      _tag: "UnknownCliFlagError",
      flag: bundle === "-fh" ? "-h" : "-v",
      remediation: expect.stringContaining("stand alone"),
    });
  });
  test.each([
    ["option at end", ["--provider"], "missing"],
    ["option before a recognized flag", ["--provider", "--yes"], "missing"],
    ["empty equals value", ["--provider="], "empty"],
    ["non-integer tail", ["--tail=12x"], "invalid_integer"],
    ["integer below its minimum", ["--days=-1"], "invalid_integer"],
    ["repeated non-repeatable option", ["--provider", "podman", "--provider=docker"], "repeated"],
    ["truncated short bundle", ["-fs"], "missing"],
    ["undeclared option value", ["--shell=private-shell"], "invalid_option"],
    ["boolean with attached value", ["--yes=private-confirmation"], "unexpected"],
    ["short boolean with attached value", ["-f=private-follow"], "unexpected"],
  ])("returns one tagged error for %s", (_name, argv, issue) => {
    const error = validateCliFlagValues(splitFlags(argv).argv, flags);

    expect(error).toBeInstanceOf(MalformedCliFlagValueError);
    expect(error).toMatchObject({ _tag: "MalformedCliFlagValueError", issue });
  });

  test("names the minimum in the remediation for an integer below it", () => {
    expect(validateCliFlagValues(["--days=-3"], flags)).toMatchObject({
      flag: "days",
      remediation: "Supply --days with a whole integer of at least 0.",
    });
  });

  test.each([
    ["separated values", ["--provider", "podman"]],
    ["equals values", ["--provider=podman"]],
    ["repeatable values", ["--answer", "php=8.3", "--answer=database=mysql"]],
    ["short boolean bundle with attached option value", ["-fsappserver"]],
    ["declared option value", ["--shell=pwsh"]],
    ["integer at its minimum", ["--days", "0"]],
    ["negative integer without a minimum", ["--tail=-1"]],
    ["unknown flags", ["--future", "value"]],
  ])("accepts %s", (_name, argv) => {
    expect(validateCliFlagValues(splitFlags(argv).argv, flags)).toBeUndefined();
  });

  test("does not disclose supplied values in the error", () => {
    const error = validateCliFlagValues(
      ["--provider", "private-provider", "--provider=private-provider-2"],
      flags,
    );

    expect(JSON.stringify(error)).not.toContain("private-provider");
  });

  test("does not disclose an invalid declared option value", () => {
    const error = validateCliFlagValues(["--shell=private-shell"], flags);

    expect(error).toMatchObject({
      _tag: "MalformedCliFlagValueError",
      flag: "shell",
      issue: "invalid_option",
      remediation: "Supply --shell with one of: posix, powershell, pwsh.",
    });
    expect(JSON.stringify(error)).not.toContain("private-shell");
  });

  test.each([
    ["long", ["--yes=private-confirmation"], "yes", "private-confirmation"],
    ["short", ["-f=private-follow"], "follow", "private-follow"],
  ])("does not disclose a value attached to a %s boolean flag", (_name, argv, flag, suppliedValue) => {
    const error = validateCliFlagValues(argv, flags);

    expect(error).toMatchObject({
      _tag: "MalformedCliFlagValueError",
      flag,
      issue: "unexpected",
    });
    expect(JSON.stringify(error)).not.toContain(suppliedValue);
  });

  test("accepts an explicitly allowed empty option value", () => {
    expect(
      validateCliFlagValues(["--provider="], { provider: Flags.string({ allowEmpty: true }) }),
    ).toBeUndefined();
  });

  test("rejects an unknown flag without retaining its attached value", () => {
    const error = validateUnknownCliFlags(["--future=private-value"], flags);

    expect(error).toBeInstanceOf(UnknownCliFlagError);
    expect(error).toMatchObject({
      _tag: "UnknownCliFlagError",
      flag: "--future",
      message: "Nonexistent flag: --future",
    });
    expect(JSON.stringify(error)).not.toContain("private-value");
  });

  test("rejects an unknown short flag without retaining its attached value", () => {
    const error = validateUnknownCliFlags(["-zprivate-value"], flags);

    expect(error).toMatchObject({
      _tag: "UnknownCliFlagError",
      flag: "-z",
      message: "Nonexistent flag: -z",
    });
    expect(JSON.stringify(error)).not.toContain("private-value");
  });

  const commandTail = { commandName: "app:exec" };

  test.each(["-fX", "-fjX"])("names the unknown option in %s, not its valid prefix", (bundle) => {
    expect(
      validateCommandCliFlags({ tokens: splitFlags([bundle]), definitions: flags, allowUnknownFlags: false }),
    ).toMatchObject({ _tag: "UnknownCliFlagError", flag: "-X" });
  });

  test("allows forwarded flags for non-strict passthrough commands", () => {
    expect(
      validateCommandCliFlags({
        tokens: splitFlags([]),
        definitions: flags,
        allowUnknownFlags: true,
        commandTail,
      }),
    ).toBeUndefined();
  });
  test.each([
    ["-c", ["-c"]],
    ["--image", ["--image=private"]],
    ["--typo", ["--provider", "podman", "--typo"]],
  ])("rejects the unknown prefix flag %s before a command tail", (flag, argv) => {
    const error = validateCommandCliFlags({
      tokens: splitFlags(argv),
      definitions: flags,
      allowUnknownFlags: true,
      commandTail,
    });
    expect(error).toMatchObject({ _tag: "UnknownCliFlagError", flag });
    expect(JSON.stringify(error)).not.toContain("private");
  });

  test.each([[[]], [["--service", "web"]], [["-fsweb"]]])(
    "validates values only in the command prefix: %j",
    (argv) => {
      expect(
        validateCommandCliFlags({
          tokens: splitFlags(argv),
          definitions: flags,
          allowUnknownFlags: true,
          commandTail,
        }),
      ).toBeUndefined();
    },
  );
});
