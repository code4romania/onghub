import { TFunction } from 'i18next';

const KNOWN = ['AUTH_004', 'AUTH_005', 'AUTH_006', 'AUTH_010'];

/** Maps the backend's `code` (AUTH_00x) to a message; anything else is generic. */
export const authErrorMessage = (error: unknown, t: TFunction): string => {
  const code = (error as { response?: { data?: { code?: string } } })?.response?.data?.code;
  return code && KNOWN.includes(code) ? t(`errors.${code}`) : t('errors.generic');
};

/** "45s" up to a minute, "24:05" above: the wait shown while it counts down. */
export const formatWait = (seconds: number): string => {
  if (seconds <= 60) return `${seconds}s`;
  const rest = seconds % 60;
  return `${Math.floor(seconds / 60)}:${rest < 10 ? '0' : ''}${rest}`;
};

/** For AUTH_010 (too many codes asked for this address): seconds until the next one is allowed. */
export const retryAfterSeconds = (error: unknown): number | undefined => {
  const value = (error as { response?: { data?: { retryAfterSeconds?: unknown } } })?.response?.data
    ?.retryAfterSeconds;
  return typeof value === 'number' && value > 0 ? value : undefined;
};
