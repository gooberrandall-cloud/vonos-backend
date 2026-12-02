import { createHash } from 'crypto';
import type { CallHandler, ExecutionContext } from '@nestjs/common';
import { ConflictException } from '@nestjs/common';
import { EmptyError, firstValueFrom, of } from 'rxjs';
import { catchError } from 'rxjs/operators';
import type { PrismaService } from '../prisma/prisma.service';
import { IdempotencyInterceptor } from './idempotency.interceptor';
import { IdempotencyReplaySentError } from './idempotency-replay-sent.error';

const HEADER = 'x-idempotency-key';

function requestHash(method: string, path: string, body: unknown): string {
  return createHash('sha256')
    .update(`${method}:${path}:${JSON.stringify(body)}`)
    .digest('hex');
}

function makeRes() {
  const res = {
    headersSent: false,
    statusCode: 200,
    status: jest.fn(function (this: { statusCode: number }, code: number) {
      this.statusCode = code;
      return this;
    }),
    json: jest.fn(function (this: { headersSent: boolean }) {
      this.headersSent = true;
      return this;
    }),
    end: jest.fn(function (this: { headersSent: boolean }) {
      this.headersSent = true;
      return this;
    }),
  };
  return res;
}

function makeContext(req: unknown, res: unknown): ExecutionContext {
  return {
    switchToHttp: () => ({
      getRequest: () => req,
      getResponse: () => res,
    }),
  } as unknown as ExecutionContext;
}

type RecordRow = {
  id: string;
  status: string;
  requestHash: string;
  responseStatus: number | null;
  responseBody: unknown;
  expiresAt: Date;
};

function makePrisma(existing: RecordRow | null) {
  return {
    isDatabaseConnected: jest.fn(() => true),
    idempotencyRecord: {
      findUnique: jest.fn().mockResolvedValue(existing),
      create: jest.fn().mockResolvedValue({}),
      update: jest.fn().mockResolvedValue({}),
      delete: jest.fn().mockResolvedValue({}),
      deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
    },
  } as unknown as PrismaService & {
    idempotencyRecord: {
      findUnique: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
    };
  };
}

function makeReq(body: unknown) {
  return {
    method: 'POST',
    headers: { [HEADER]: 'key-1' },
    body,
    baseUrl: '/hrm',
    path: '/payrolls/grp1/pay',
    url: '/payrolls/grp1/pay',
    user: { sub: 'user-1' },
  };
}

/** Errors are captured as values so firstValueFrom can resolve them. */
function outcomeOf(
  interceptor: IdempotencyInterceptor,
  ctx: ExecutionContext,
  next: CallHandler,
) {
  return firstValueFrom(
    interceptor
      .intercept(ctx, next)
      .pipe(catchError((error: unknown) => of({ capturedError: error }))),
  );
}

describe('IdempotencyInterceptor', () => {
  it('replays a stored success exactly once and signals the replay marker', async () => {
    const body = { payrollId: 'grp1', amount: 25_000 };
    const res = makeRes();
    const prisma = makePrisma({
      id: 'rec1',
      status: 'completed',
      requestHash: requestHash('POST', '/hrm/payrolls/grp1/pay', body),
      responseStatus: 201,
      responseBody: { ok: true, paid: 1 },
      expiresAt: new Date(Date.now() + 60_000),
    });
    const interceptor = new IdempotencyInterceptor(prisma);
    const next = {
      handle: jest.fn(() => of({ fromHandler: true })),
    };

    const outcome = await outcomeOf(
      interceptor,
      makeContext(makeReq(body), res),
      next,
    );

    const error = (outcome as { capturedError: unknown }).capturedError;
    // Explicit marker — not RxJS EmptyError (which caused the double-send).
    expect(error).toBeInstanceOf(IdempotencyReplaySentError);
    expect(error).not.toBeInstanceOf(EmptyError);
    // The stored response went out exactly once, with its stored status.
    expect(res.status).toHaveBeenCalledTimes(1);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledTimes(1);
    expect(res.json).toHaveBeenCalledWith({ ok: true, paid: 1 });
    // Handler never ran — replay must not re-execute the write.
    expect(next.handle).not.toHaveBeenCalled();
  });

  it('runs the handler and stores its result when no record exists', async () => {
    const body = { payrollId: 'grp1' };
    const res = makeRes();
    const prisma = makePrisma(null);
    const interceptor = new IdempotencyInterceptor(prisma);
    const next = { handle: jest.fn(() => of({ saved: true })) };

    const outcome = await outcomeOf(
      interceptor,
      makeContext(makeReq(body), res),
      next,
    );

    expect(outcome).toEqual({ saved: true });
    expect(next.handle).toHaveBeenCalledTimes(1);
    expect(prisma.idempotencyRecord.create).toHaveBeenCalledTimes(1);
    expect(prisma.idempotencyRecord.update).toHaveBeenCalledTimes(1);
    const updateCalls = prisma.idempotencyRecord.update.mock.calls as [
      [{ data?: { status?: string } }],
    ];
    expect(updateCalls[0][0]?.data?.status).toBe('completed');
    // Nothing was written by the interceptor — Nest sends the handler result.
    expect(res.json).not.toHaveBeenCalled();
    expect(res.end).not.toHaveBeenCalled();
  });

  it('rejects the same key with a different body via ConflictException', async () => {
    const body = { payrollId: 'grp1' };
    const res = makeRes();
    const prisma = makePrisma({
      id: 'rec1',
      status: 'completed',
      requestHash: requestHash('POST', '/hrm/payrolls/grp1/pay', {
        other: true,
      }),
      responseStatus: 201,
      responseBody: {},
      expiresAt: new Date(Date.now() + 60_000),
    });
    const interceptor = new IdempotencyInterceptor(prisma);
    const next = { handle: jest.fn(() => of({ saved: true })) };

    const outcome = await outcomeOf(
      interceptor,
      makeContext(makeReq(body), res),
      next,
    );

    const error = (outcome as { capturedError: unknown }).capturedError;
    expect(error).toBeInstanceOf(ConflictException);
    expect(next.handle).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
  });
});
