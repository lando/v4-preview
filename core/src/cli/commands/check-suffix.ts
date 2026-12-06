import type { CheckResult } from "@lando/sdk/schema";

/**
 * The verdict words appended after a checked URL, shared by the start, rebuild, and check
 * summaries. This module stays out of `@lando/core/cli/operations`.
 */
export const checkSuffix = (check: CheckResult): string => {
  const redirect = check.statusCode !== undefined && check.statusCode >= 300 && check.statusCode < 400;
  switch (check.verdict) {
    case "ready":
      return check.statusCode === undefined ? "" : ` ${check.detail ?? check.statusCode}`;
    case "expected": {
      const next =
        check.next === undefined ? undefined : `${check.next.charAt(0).toLowerCase()}${check.next.slice(1)}`;
      const parts = [check.detail, next].filter((part) => part !== undefined);
      return ` · expected${parts.length === 0 ? "" : `: ${parts.join("; ")}`}`;
    }
    case "app-error":
      return redirect && check.detail !== undefined
        ? ` · ${check.detail}`
        : ` ${check.statusCode} from your app`;
    case "service-error":
      return ` ${check.statusCode} from the web server`;
    case "lando-error":
      return " unreachable";
    default: {
      const unreachable: never = check.verdict;
      return unreachable;
    }
  }
};
