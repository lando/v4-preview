import { decimalNumberText } from "../yaml/scalar-codec.ts";
import type { SettingsDialect, SettingsScalar, SettingsValueText } from "./render.ts";

// Spelling rules for one group of a MySQL or MariaDB option file. Every string reads
// back through the server's option-file parser as exactly the authored text.

export const MYSQL_CNF_KEY_PATTERN = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/u;

// Unquoted text the parser keeps as written: no quotes, escapes, `#`, `=`, or spaces.
const BARE = /^[A-Za-z0-9][A-Za-z0-9_.-]*$/u;

// MariaDB and MySQL 5.7 read a longer line as two, and the rest of it as another option.
const MAX_LINE_BYTES = 4094;

const text = (value: string): SettingsValueText => ({ _tag: "Text", text: value });

// The parser processes backslash escapes even in quotes, so a literal backslash is doubled.
const stringText = (value: string): string =>
  BARE.test(value) ? value : `"${value.replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;

const line = (key: string, valueText: string): string => `${key} = ${valueText}`;

const scalarText = (key: string, value: SettingsScalar): SettingsValueText => {
  switch (typeof value) {
    case "boolean":
      return text(value ? "ON" : "OFF");
    case "number":
      if (!Number.isFinite(value))
        return {
          _tag: "Problem",
          problem: { reason: "settings.value", message: `${key} must be a finite number.` },
        };
      return text(decimalNumberText(value === 0 ? 0 : value));
    case "string": {
      const written = stringText(value);
      return new TextEncoder().encode(line(key, written)).length > MAX_LINE_BYTES
        ? {
            _tag: "Problem",
            problem: {
              reason: "settings.unrepresentable",
              message: `${key} is too long. An option file line holds ${MAX_LINE_BYTES} bytes, including the option name and quotes; MariaDB would read the rest as another option.`,
              suggestion: `Shorten ${key}.`,
            },
          }
        : text(written);
    }
    default:
      return value satisfies never;
  }
};

/** Renders option lines only; the caller owns the group header, such as `[mysqld]`. */
export const mysqlCnfDialect: SettingsDialect = {
  id: "mysql-cnf",
  commentPrefix: "#",
  keyProblem: (key) =>
    MYSQL_CNF_KEY_PATTERN.test(key)
      ? undefined
      : {
          reason: "settings.key",
          message: `${JSON.stringify(key)} is not a MySQL or MariaDB option name.`,
          suggestion:
            "Use the option name as my.cnf spells it: start with a letter, then letters, digits, _ and -, with dots only for component variables, such as max_allowed_packet or validate_password.policy.",
        },
  repeatable: () => false,
  value: scalarText,
  line,
};
