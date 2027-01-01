import { ASSIGNABLE_ENVIRONMENT_NAME, EQUALS_IN_ENVIRONMENT_NAME } from "./environment-name.ts";
import type { AssignmentSyntax } from "./layer-merge.ts";
import { indexedPropertyNameCheck } from "./property-name-check.ts";

const nonempty = /^[\s\S]/u;
const nonreserved = /^(?!__proto__(?![\s\S]))/u;
const noEquals = /^[^=]*$/u;

export const emptyEnvironmentName = "Environment names cannot be empty.";
export const reservedEnvironmentName =
  'The key "__proto__" is reserved and cannot be used in an environment map. Choose another name.';

const names = {
  environment: [
    [nonempty, emptyEnvironmentName, "environment.empty-name"],
    [nonreserved, reservedEnvironmentName, "environment.reserved-name"],
    [ASSIGNABLE_ENVIRONMENT_NAME, EQUALS_IN_ENVIRONMENT_NAME.message, EQUALS_IN_ENVIRONMENT_NAME.reason],
  ],
  labels: [
    [nonempty, "Label names cannot be empty.", "labels.empty-name"],
    [
      nonreserved,
      'The key "__proto__" is reserved and cannot be used in a Landofile map; choose another key.',
    ],
  ],
  args: [
    [nonempty, "Build argument names cannot be empty."],
    [nonreserved, 'The key "__proto__" is reserved and cannot be used as a build argument name.'],
    [noEquals, 'Build argument names cannot contain "=". Put any "=" in the argument value.'],
  ],
} as const;

export const isAssignmentMapName = (syntax: AssignmentSyntax, name: string): boolean =>
  names[syntax].every(([pattern]) => pattern.test(name));

export const assignmentMapNameChecks = (syntax: AssignmentSyntax) => {
  const [[pattern, message, reason], ...otherChecks] = names[syntax];
  return [
    indexedPropertyNameCheck(pattern, message, reason),
    ...otherChecks.map(([pattern, message, reason]) => indexedPropertyNameCheck(pattern, message, reason)),
  ] as const;
};
