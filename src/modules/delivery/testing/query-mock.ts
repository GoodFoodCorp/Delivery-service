/**
 * Chainable stand-in for a mongoose Query: every builder method (select, sort,
 * limit, lean, ...) returns the same object and is recorded in `calls`;
 * `exec()` resolves the given result.
 */
export interface QueryMock {
  calls: { method: string; args: unknown[] }[];
  exec: () => Promise<unknown>;
  [method: string]: unknown;
}

export function query(result: unknown): QueryMock {
  const calls: QueryMock['calls'] = [];
  const target = { calls, exec: () => Promise.resolve(result) } as QueryMock;
  const self: QueryMock = new Proxy(target, {
    get(obj, prop: string) {
      if (prop in obj) return obj[prop];
      return (...args: unknown[]) => {
        calls.push({ method: prop, args });
        return self;
      };
    },
  });
  return self;
}

/** Arguments of the first recorded call to `method`, or undefined. */
export function argsOf(q: QueryMock, method: string): unknown[] | undefined {
  return q.calls.find((c) => c.method === method)?.args;
}
