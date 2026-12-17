export const isSafePathSegment = (part: string) =>
  part.length > 0 &&
  !/[\\/:\p{Cc}]|[. ]$/u.test(part) &&
  !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(part);
