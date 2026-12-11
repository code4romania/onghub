import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common';
import { Request, Response } from 'express';
import { TypeORMError, QueryFailedError } from 'typeorm';
import { scrubUrl } from '../../helpers/sentry-scrub';
import { GlobalResponseError } from '../models/global-reponse-error';

@Catch()
export class GlobalExceptionFilter implements ExceptionFilter {
  catch(
    exception: HttpException | TypeORMError | unknown,
    host: ArgumentsHost,
  ) {
    const ctx = host.switchToHttp();
    const response = ctx.getResponse<Response>();
    const request = ctx.getRequest<Request>();
    let message = (exception as any).message;
    let code = 'HttpException';
    let stack = {};

    let status = HttpStatus.INTERNAL_SERVER_ERROR;

    if (exception instanceof HttpException) {
      status = (exception as HttpException).getStatus();
      message = (exception as HttpException).getResponse()['message'];
      code = (exception as HttpException).getResponse()['errorCode'];
      stack = (exception as HttpException).getResponse();
    } else if (exception instanceof TypeORMError) {
      status = HttpStatus.UNPROCESSABLE_ENTITY;
      message = (exception as TypeORMError).message;
      code = (exception as any).code;
    } else {
      status = HttpStatus.INTERNAL_SERVER_ERROR;
    }

    // 4xx is the client's mistake or a refusal (a wrong code, a used link, a
    // rate limit): a warning, not an error that pages someone. 5xx and database
    // errors (answered 422, but usually a bug) stay errors.
    const context = `${request.method} ${scrubUrl(request.url)}`;
    if (status >= 500 || exception instanceof TypeORMError) {
      Logger.error(message, (exception as any).stack, context);
    } else {
      Logger.warn(message, context);
    }

    const responseToUser = GlobalResponseError(
      status,
      message,
      code,
      request,
      stack,
    );

    const retryAfterSeconds =
      exception instanceof HttpException
        ? (exception.getResponse() as Record<string, unknown>)?.[
            'retryAfterSeconds'
          ]
        : undefined;
    if (typeof retryAfterSeconds === 'number') {
      responseToUser.retryAfterSeconds = retryAfterSeconds;
      response.setHeader('Retry-After', String(retryAfterSeconds));
    }

    response.status(status).json(responseToUser);
  }
}
