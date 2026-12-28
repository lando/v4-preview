const declined = new WeakSet<readonly unknown[]>();

/** Remember that somebody just read `items` and said no, so a terminal doesn't list them again. */
export const rememberDeclined = (items: readonly unknown[]): void => void declined.add(items);

export const wasDeclined = (items: readonly unknown[]): boolean => declined.has(items);
