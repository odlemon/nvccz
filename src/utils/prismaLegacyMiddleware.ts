import type { PrismaClient } from '@prisma/client';

/** The subset of Prisma's pre-extension middleware contract used by this app. */
export interface LegacyMiddlewareParams {
  model?: string;
  action: string;
  args: Record<string, unknown>;
}

export type LegacyMiddlewareNext = (params: LegacyMiddlewareParams) => Promise<unknown>;
export type LegacyPrismaMiddleware = (
  params: LegacyMiddlewareParams,
  next: LegacyMiddlewareNext,
) => Promise<unknown>;

export type PrismaClientWithLegacyMiddleware = PrismaClient & {
  $use(middleware: LegacyPrismaMiddleware): void;
};

/**
 * Registers middleware on Prisma versions that still expose `$use`; otherwise,
 * adapts the same ordered middleware chain to Prisma Client query extensions.
 * The proxy passed to middleware preserves the old behavior where middleware
 * can make supporting reads using the same client (for example, status guards).
 */
export function withLegacyPrismaMiddleware(
  client: PrismaClient,
  register: (client: PrismaClientWithLegacyMiddleware) => void,
): PrismaClient {
  const clientWithMiddleware = client as PrismaClientWithLegacyMiddleware;
  if (typeof clientWithMiddleware.$use === 'function') {
    register(clientWithMiddleware);
    return client;
  }

  const middleware: LegacyPrismaMiddleware[] = [];
  let extendedClient: PrismaClient = client;
  const registrationClient = new Proxy(client, {
    get(_target, property) {
      if (property === '$use') {
        return (handler: LegacyPrismaMiddleware) => middleware.push(handler);
      }
      const value = Reflect.get(extendedClient, property, extendedClient);
      return typeof value === 'function' ? value.bind(extendedClient) : value;
    },
  }) as PrismaClientWithLegacyMiddleware;

  // Prisma types the extension context per-model; the application middleware
  // contract is intentionally narrower and is adapted at this one boundary.
  const extension = {
    query: {
      $allOperations: async (context: {
        model?: string;
        operation: string;
        args: Record<string, unknown>;
        query(args: Record<string, unknown>): Promise<unknown>;
      }) => {
        const params: LegacyMiddlewareParams = {
          model: context.model,
          action: context.operation,
          args: context.args,
        };

        const run = async (index: number, current: LegacyMiddlewareParams): Promise<unknown> => {
          const handler = middleware[index];
          if (!handler) return context.query(current.args);
          return handler(current, (nextParams) => run(index + 1, nextParams));
        };

        return run(0, params);
      },
    },
  };

  extendedClient = (client as unknown as { $extends(extension: object): PrismaClient }).$extends(extension);
  register(registrationClient);
  return extendedClient;
}
