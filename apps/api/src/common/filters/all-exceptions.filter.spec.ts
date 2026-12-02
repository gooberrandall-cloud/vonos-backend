import { ArgumentsHost, HttpException, HttpStatus } from '@nestjs/common';
import { AllExceptionsFilter } from './all-exceptions.filter';
import { IdempotencyReplaySentError } from '../idempotency/idempotency-replay-sent.error';

type MockResponse = {
  headersSent: boolean;
  status: jest.Mock;
  json: jest.Mock;
};

function makeResponse(headersSent: boolean): MockResponse {
  return {
    headersSent,
    status: jest.fn().mockReturnThis(),
    json: jest.fn().mockReturnThis(),
  };
}

function makeHost(response: MockResponse): ArgumentsHost {
  return {
    switchToHttp: () => ({
      getResponse: () => response,
      getRequest: () => ({}),
    }),
  } as unknown as ArgumentsHost;
}

describe('AllExceptionsFilter', () => {
  it('sends a normal error response when headers are not sent', () => {
    const res = makeResponse(false);
    const filter = new AllExceptionsFilter();

    filter.catch(
      new HttpException('Still processing', HttpStatus.CONFLICT),
      makeHost(res),
    );

    expect(res.status).toHaveBeenCalledWith(409);
    expect(res.json).toHaveBeenCalledWith(
      expect.objectContaining({ statusCode: 409, message: 'Still processing' }),
    );
  });

  it('never touches a response that was already sent (no ERR_HTTP_HEADERS_SENT)', () => {
    const res = makeResponse(true);
    const filter = new AllExceptionsFilter();
    const warn = jest.spyOn(
      (filter as unknown as { logger: { warn: jest.Mock } }).logger,
      'warn',
    );

    expect(() => filter.catch(new Error('boom'), makeHost(res))).not.toThrow();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    // Unexpected post-send errors are still surfaced, just not sent.
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('silently swallows the idempotency replay marker', () => {
    const res = makeResponse(true);
    const filter = new AllExceptionsFilter();
    const warn = jest.spyOn(
      (filter as unknown as { logger: { warn: jest.Mock } }).logger,
      'warn',
    );

    expect(() =>
      filter.catch(new IdempotencyReplaySentError(), makeHost(res)),
    ).not.toThrow();
    expect(res.status).not.toHaveBeenCalled();
    expect(res.json).not.toHaveBeenCalled();
    expect(warn).not.toHaveBeenCalled();
  });
});
