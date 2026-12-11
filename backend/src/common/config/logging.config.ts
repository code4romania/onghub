import * as dotenv from 'dotenv';
import { Params as PinoLoggerParams } from 'nestjs-pino';
import { scrubLoggedRequest } from '../helpers/sentry-scrub';
dotenv.config();

// Possible loggin levels, from quiet to verbose
export type LOGGING_LEVEL =
  | 'fatal'
  | 'error'
  | 'warn'
  | 'info'
  | 'debug'
  | 'trace';

export const PinoLoggerConfig: PinoLoggerParams = {
  pinoHttp: {
    level: process.env.LOGGING_LEVEL || 'trace',
    // Login secrets (link tokens, OIDC codes, bearer tokens, cookies) never reach the logs.
    redact: { paths: ['res.headers["set-cookie"]'], censor: '[redacted]' },
    serializers: { req: scrubLoggedRequest },
  },
};
