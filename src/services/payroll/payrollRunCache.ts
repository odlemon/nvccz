/**
 * Request-scoped read cache for one payroll preview / processing pass (NFR-003).
 *
 * Reference tables that every employee in a run reads identically (tax brackets, levy config,
 * statutory deduction types, failed attendance batches for the period) are loaded once per run
 * instead of once per employee. The cache lives only inside withPayrollRunCache(), so data never
 * goes stale across requests; outside a scope `runCached` just calls the loader.
 *
 * mapWithConcurrency runs per-employee work with a fixed number in flight, so a 1,000-employee run
 * does not queue thousands of queries at once against the 15-connection Prisma pool.
 */
import { AsyncLocalStorage } from "async_hooks";

const store = new AsyncLocalStorage<Map<string, Promise<any>>>();

export function withPayrollRunCache<T>(fn: () => Promise<T>): Promise<T> {
  return store.run(new Map(), fn);
}

export function runCached<T>(key: string, loader: () => Promise<T>): Promise<T> {
  const cache = store.getStore();
  if (!cache) return loader();
  let hit = cache.get(key);
  if (!hit) {
    hit = loader();
    cache.set(key, hit);
    hit.catch(() => cache.delete(key));
  }
  return hit;
}

/** Keeps input order in the result; at most `limit` calls run at once. */
export async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  let failed = false;
  const worker = async () => {
    // After any failure no new item starts, like the sequential loop it replaces; the
    // items already in flight finish, then the first error is thrown.
    while (!failed && next < items.length) {
      const i = next++;
      try { out[i] = await fn(items[i], i); } catch (error) { failed = true; throw error; }
    }
  };
  const settled = await Promise.allSettled(Array.from({ length: Math.min(limit, items.length) }, worker));
  const rejected = settled.find((r) => r.status === "rejected") as PromiseRejectedResult | undefined;
  if (rejected) throw rejected.reason;
  return out;
}

export const PAYROLL_EMPLOYEE_CONCURRENCY = 8;
