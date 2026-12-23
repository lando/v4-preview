export const countLabel = (count: number, noun: string): string =>
  `${count} ${noun}${count === 1 ? "" : "s"}`;

/** An empty list already explains itself in the body of the panel. */
export const countFooter = (count: number, noun: string, suffix = "") =>
  count === 0 ? {} : { footer: countLabel(count, noun) + suffix };
