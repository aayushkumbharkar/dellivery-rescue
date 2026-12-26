/**
 * One request id per form submission. It is reused until the server gives a final answer, so a
 * retry after a lost response cannot run the same operator request twice.
 */
export function createRequestIds() {
  const pending = new Map<string, string>();
  return async function send<T>(submission: string, call: (requestId: string) => Promise<T>): Promise<T> {
    const id = pending.get(submission) ?? crypto.randomUUID();
    pending.set(submission, id);
    try {
      const result = await call(id);
      pending.delete(submission);
      return result;
    } catch (e) {
      // No status (network) or a server error: the outcome is unknown, keep the id.
      const status = (e as { status?: number }).status;
      if (status !== undefined && status < 500) pending.delete(submission);
      throw e;
    }
  };
}
