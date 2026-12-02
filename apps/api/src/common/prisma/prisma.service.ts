import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import {
  withTransientDbRetry,
  withTransientTransactionRetry,
} from './transientDbRetry';

const CONNECT_MAX_ATTEMPTS = 5;
const CONNECT_RETRY_DELAY_MS = 2_000;
/** Neon pooler: sized for multi-user concurrent API traffic. Override via PRISMA_CONNECTION_LIMIT. */
const DEFAULT_CONNECTION_LIMIT = 20;
const NEON_POOLER_CONNECTION_LIMIT = 15;
const DEFAULT_POOL_TIMEOUT_S = 60;
/**
 * Interactive transaction budget. Prisma defaults to a 5s timeout, but Neon
 * round-trips put a 4-query transaction at 3-7s — and after an auto-suspend
 * the compute wake-up alone takes 13-30s, which used to blow the old 20s
 * budget (P2028 bursts in the morning / after idle gaps). 60s rides out a
 * cold start; heavy callers can still pass their own timeout/maxWait.
 */
const DEFAULT_INTERACTIVE_TX_OPTIONS = { maxWait: 15_000, timeout: 60_000 };

function resolveDatabaseUrl(url?: string): string | undefined {
  if (!url) return url;
  try {
    const parsed = new URL(url);
    const isNeonPooler = parsed.hostname.includes('-pooler.');

    if (!parsed.searchParams.has('sslmode')) {
      parsed.searchParams.set('sslmode', 'require');
    }
    // Prisma + Neon PgBouncer (transaction pooler) needs this to avoid prepared-statement / drop issues.
    if (isNeonPooler && !parsed.searchParams.has('pgbouncer')) {
      parsed.searchParams.set('pgbouncer', 'true');
    }
    if (!parsed.searchParams.has('connect_timeout')) {
      parsed.searchParams.set('connect_timeout', '30');
    }

    if (!parsed.searchParams.has('connection_limit')) {
      const fallback = isNeonPooler
        ? NEON_POOLER_CONNECTION_LIMIT
        : DEFAULT_CONNECTION_LIMIT;
      parsed.searchParams.set(
        'connection_limit',
        process.env.PRISMA_CONNECTION_LIMIT ?? String(fallback),
      );
    }
    if (!parsed.searchParams.has('pool_timeout')) {
      parsed.searchParams.set(
        'pool_timeout',
        process.env.PRISMA_POOL_TIMEOUT ?? String(DEFAULT_POOL_TIMEOUT_S),
      );
    }
    return parsed.toString();
  } catch {
    return url;
  }
}

const tenantScopedModels = new Set([
  'Item',
  'ItemLocationStock',
  'Job',
  'LedgerEntry',
  'Supplier',
  'StockMovement',
  'User',
  'Customer',
  'Sale',
  'Payment',
  'PaymentAccount',
  'AccountTransaction',
  'Appointment',
  'AuditLog',
  'Vehicle',
  'Requisition',
  'SalonService',
  'CafeTable',
  'Expense',
  'ExpenseCategory',
  'Payroll',
  'PayrollGroup',
  'PayComponent',
  'Designation',
  'Employee',
  'CustomerGroup',
  'LeaveType',
  'Leave',
  'Holiday',
  'AttendanceShift',
  'Attendance',
  'SalesTarget',
  'TenantRole',
  'Discount',
  'VariationTemplate',
  'ProductCategory',
  'Brand',
  'ProductUnit',
  'Warranty',
  'SellingPriceGroup',
  'Invoice',
  'InvoiceLayout',
  'InvoiceScheme',
  'ReceiptPrinter',
]);

const modelsWithoutSoftDelete = new Set([
  'Notification',
  'AuditLog',
  'MigrationLegacyId',
  'AuthToken',
  'IdempotencyRecord',
  'ItemLocationStock',
  'SaleLine',
  'JobMaterial',
  'JobLabour',
  'TenantDailyFinance',
]);

function applySoftDeleteFilter(args: { where?: Record<string, unknown> }) {
  if (!args.where) args.where = {};
  if (args.where.deletedAt === undefined) {
    args.where.deletedAt = null;
  }
}

function prismaLogQueriesEnabled(): boolean {
  return process.env.PRISMA_LOG_QUERIES === 'true';
}

@Injectable()
export class PrismaService
  extends PrismaClient
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(PrismaService.name);
  private databaseConnected = false;
  private readonly tenantClients = new Map<string, TenantScopedPrisma>();
  private keepAliveTimer: NodeJS.Timeout | null = null;

  constructor() {
    super({
      datasources: {
        db: {
          url: resolveDatabaseUrl(process.env.DATABASE_URL),
        },
      },
      ...(prismaLogQueriesEnabled()
        ? { log: [{ emit: 'event', level: 'query' }] }
        : {}),
    });

    if (prismaLogQueriesEnabled()) {
      // Prisma event typing is narrow; cast keeps query logging opt-in only.
      (
        this as PrismaClient & {
          $on(event: 'query', cb: (e: { duration: number; query: string }) => void): void;
        }
      ).$on('query', (event) => {
        const sql = event.query.length > 200 ? `${event.query.slice(0, 200)}…` : event.query;
        this.logger.debug(`query ${event.duration}ms ${sql}`);
      });
    }

    wrapTransactionRetry(this);
  }

  async onModuleInit() {
    void this.connectInBackground();
    this.startKeepAlive();
  }

  async onModuleDestroy() {
    this.stopKeepAlive();
    this.tenantClients.clear();
    try {
      await this.$disconnect();
      this.databaseConnected = false;
      this.logger.log('Database disconnected');
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.logger.warn(`Database disconnect failed (${message})`);
    }
  }

  isDatabaseConnected(): boolean {
    return this.databaseConnected;
  }

  /**
   * Keep the DB compute awake: serverless Postgres suspends after a few idle
   * minutes, and the first request after that pays 5–8s of wake latency while
   * every other request queues behind it (the "12s page load"). A `SELECT 1`
   * per minute costs ~nothing and removes the cold hit entirely.
   * Set DB_KEEPALIVE_INTERVAL_MS=0 to disable (tests, one-off tooling).
   */
  private startKeepAlive(): void {
    const intervalMs = Number(process.env.DB_KEEPALIVE_INTERVAL_MS ?? 60_000);
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.keepAliveTimer = setInterval(() => {
      void this.$queryRaw`SELECT 1`.catch(() => undefined);
    }, intervalMs);
    // Never hold the process (or jest) open just for the ping.
    this.keepAliveTimer.unref();
  }

  private stopKeepAlive(): void {
    if (this.keepAliveTimer) {
      clearInterval(this.keepAliveTimer);
      this.keepAliveTimer = null;
    }
  }

  private async connectInBackground(): Promise<void> {
    for (let attempt = 1; attempt <= CONNECT_MAX_ATTEMPTS; attempt++) {
      try {
        await this.$connect();
        this.databaseConnected = true;
        const raw = process.env.DATABASE_URL ?? '';
        let poolHint = 'unknown';
        try {
          const resolved = resolveDatabaseUrl(raw);
          if (resolved) {
            const u = new URL(resolved);
            poolHint = `limit=${u.searchParams.get('connection_limit') ?? '?'} pgbouncer=${u.searchParams.get('pgbouncer') ?? 'off'} host=${u.hostname}`;
          }
        } catch {
          /* ignore */
        }
        this.logger.log(`Database connected (${poolHint})`);
        return;
      } catch (error) {
        const isLast = attempt === CONNECT_MAX_ATTEMPTS;
        const message = error instanceof Error ? error.message : String(error);
        if (isLast) {
          this.logger.error(
            `Database unavailable after ${CONNECT_MAX_ATTEMPTS} attempts (${message}). API will start without DB.`,
          );
          return;
        }
        this.logger.warn(
          `Database connect attempt ${attempt}/${CONNECT_MAX_ATTEMPTS} failed (${message}). Retrying in ${CONNECT_RETRY_DELAY_MS}ms…`,
        );
        await new Promise((resolve) =>
          setTimeout(resolve, CONNECT_RETRY_DELAY_MS),
        );
      }
    }
  }

  /** Returns a PrismaClient-shaped client; cast keeps query result types intact. */
  forTenant(tenantId: string | null): PrismaClient {
    const cacheKey = tenantId ?? '__global__';
    const cached = this.tenantClients.get(cacheKey);
    if (cached) return cached;

    const client = this.$extends({
      query: {
        // Raw SQL is not covered by $allModels — still retry Neon blips.
        async $allOperations({ operation, args, query }) {
          if (
            operation === 'queryRaw' ||
            operation === 'executeRaw' ||
            operation === 'queryRawUnsafe' ||
            operation === 'executeRawUnsafe'
          ) {
            return withTransientDbRetry(() => query(args), {
              label: operation,
            });
          }
          return query(args);
        },
        $allModels: {
          async findMany({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            if (!modelsWithoutSoftDelete.has(model))
              applySoftDeleteFilter(args);
            return withTransientDbRetry(() => query(args), {
              label: `${model}.findMany`,
            });
          },
          async findFirst({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            if (!modelsWithoutSoftDelete.has(model))
              applySoftDeleteFilter(args);
            return withTransientDbRetry(() => query(args), {
              label: `${model}.findFirst`,
            });
          },
          async findUnique({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            return withTransientDbRetry(() => query(args), {
              label: `${model}.findUnique`,
            });
          },
          async create({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.data = { ...args.data, tenantId } as typeof args.data;
            }
            return withTransientDbRetry(() => query(args), {
              label: `${model}.create`,
            });
          },
          async update({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            return withTransientDbRetry(() => query(args), {
              label: `${model}.update`,
            });
          },
          async count({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            if (!modelsWithoutSoftDelete.has(model))
              applySoftDeleteFilter(args);
            return withTransientDbRetry(() => query(args), {
              label: `${model}.count`,
            });
          },
          async aggregate({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            if (!modelsWithoutSoftDelete.has(model))
              applySoftDeleteFilter(args);
            return withTransientDbRetry(() => query(args), {
              label: `${model}.aggregate`,
            });
          },
          async groupBy({ model, args, query }) {
            if (tenantId !== null && tenantScopedModels.has(model)) {
              args.where = { ...args.where, tenantId };
            }
            if (!modelsWithoutSoftDelete.has(model))
              applySoftDeleteFilter(args);
            return withTransientDbRetry(() => query(args), {
              label: `${model}.groupBy`,
            });
          },
        },
      },
    }) as unknown as PrismaClient;

    wrapTransactionRetry(client);
    this.tenantClients.set(cacheKey, client);
    return client;
  }
}

function wrapTransactionRetry(client: PrismaClient): void {
  const original = client.$transaction.bind(client);
  client.$transaction = ((
    arg: unknown,
    options?: unknown,
  ) =>
    withTransientTransactionRetry(
      () =>
        (original as (first: unknown, second?: unknown) => Promise<unknown>)(
          arg,
          // Caller-provided timeout/maxWait wins over the default budget.
          typeof arg === 'function'
            ? {
                ...DEFAULT_INTERACTIVE_TX_OPTIONS,
                ...(options as object | undefined),
              }
            : options,
        ),
      { label: '$transaction' },
    )) as PrismaClient['$transaction'];
}

export type TenantScopedPrisma = ReturnType<PrismaService['forTenant']>;
