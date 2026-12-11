import { BadRequestException, HttpException, Logger } from '@nestjs/common';
import { QueryFailedError } from 'typeorm';
import { GlobalExceptionFilter } from './global-exception.filter';

// Log levels: a refusal (4xx) is a warning; a server or database error is an error.
describe('GlobalExceptionFilter log level', () => {
  const host = () => {
    const response = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const request = { method: 'POST', url: '/auth/login-link?token=secret' };
    return {
      switchToHttp: () => ({
        getResponse: () => response,
        getRequest: () => request,
      }),
    } as any;
  };
  let error: jest.SpyInstance;
  let warn: jest.SpyInstance;
  beforeEach(() => {
    error = jest.spyOn(Logger, 'error').mockImplementation();
    warn = jest.spyOn(Logger, 'warn').mockImplementation();
  });
  afterEach(() => jest.restoreAllMocks());

  it('a 4xx (a wrong code, a rate limit) is a warning, with the URL scrubbed', () => {
    new GlobalExceptionFilter().catch(
      new BadRequestException({ message: 'Wrong code', errorCode: 'AUTH_005' }),
      host(),
    );
    new GlobalExceptionFilter().catch(
      new HttpException('Too many requests', 429),
      host(),
    );
    expect(error).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(warn.mock.calls)).not.toContain('secret');
  });

  it('a 5xx and an unknown exception are errors', () => {
    new GlobalExceptionFilter().catch(new HttpException('boom', 503), host());
    new GlobalExceptionFilter().catch(new Error('crash'), host());
    expect(error).toHaveBeenCalledTimes(2);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a database error is an error, though it is answered 422', () => {
    const h = host();
    new GlobalExceptionFilter().catch(
      new QueryFailedError('SELECT 1', [], new Error('duplicate key')),
      h,
    );
    expect(h.switchToHttp().getResponse().status).toHaveBeenCalledWith(422);
    expect(error).toHaveBeenCalledTimes(1);
    expect(warn).not.toHaveBeenCalled();
  });
});
