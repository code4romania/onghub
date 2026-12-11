import { Request } from 'express';

interface IResponseError {
  statusCode: number;
  message: string;
  code: string;
  timestamp: string;
  path: string;
  method: string;
  stack: any;
  /** Rate-limited requests (AUTH_010): seconds until the next one is allowed. */
  retryAfterSeconds?: number;
}

export const GlobalResponseError: (
  statusCode: number,
  message: string,
  code: string,
  request: Request,
  stack: any,
) => IResponseError = (
  statusCode: number,
  message: string,
  code: string,
  request: Request,
  stack: any,
): IResponseError => {
  return {
    statusCode: statusCode,
    message,
    code,
    timestamp: new Date().toISOString(),
    path: request.url,
    method: request.method,
    stack: stack,
  };
};
