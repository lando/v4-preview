export const withAclDeadline = async <A>(work: () => Promise<A>, timeoutMs: number): Promise<A> => {
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => deadline.reject(new DOMException("Private file ACL worker timed out.", "TimeoutError")),
    timeoutMs,
  );
  try {
    return await Promise.race([work(), deadline.promise]);
  } finally {
    clearTimeout(timer);
  }
};
