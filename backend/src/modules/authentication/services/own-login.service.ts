import { Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { UserStatus } from 'src/modules/user/enums/user-status.enum';
import { User } from 'src/modules/user/entities/user.entity';
import { Role } from 'src/modules/user/enums/role.enum';
import { AuthTokenType } from '../enums/auth.enums';
import { AuthErrorCode, AuthException } from '../exceptions/auth.exception';
import { LoginState } from '../models/auth-identity.model';
import { IAuthTokenModel } from '../models/auth-token.model';
import { AuthIdentityFacade } from './auth-identity.facade';
import { AuthMailerService } from './auth-mailer.service';
import { AuthRateLimitService } from './auth-rate-limit.service';
import { OneTimeTokenService } from './one-time-token.service';
import { AuthEventService, AuthEventType } from './auth-event.service';
import {
  canHoldSession,
  SessionClient,
  SessionService,
  SessionTokens,
} from './session.service';

export interface RequestLoginResult {
  maskedEmail: string;
}

export interface TokenInfo {
  type: AuthTokenType;
  maskedEmail: string;
}

const LOGIN_LINK_TYPES = [AuthTokenType.LOGIN, AuthTokenType.INVITE];

/**
 * Runs fn, ignoring only a rate-limit refusal: the caller answers the same
 * either way. Says whether the limit refused it.
 */
async function swallowRateLimit(fn: () => Promise<void>): Promise<boolean> {
  try {
    await fn();
    return false;
  } catch (error) {
    if (error instanceof AuthException && error.code === AuthErrorCode.AUTH_010)
      return true;
    throw error;
  }
}

/**
 * NGO Hub's passwordless login (O6), the use cases of VIC 2.0's web realm in
 * one service. Requests always answer the same, so the API cannot tell who
 * has an account; the per-address rate limit counts every address alike, so
 * its refusal is shown.
 */
@Injectable()
export class OwnLoginService {
  constructor(
    private readonly facade: AuthIdentityFacade,
    private readonly tokens: OneTimeTokenService,
    private readonly sessions: SessionService,
    private readonly rateLimit: AuthRateLimitService,
    private readonly mailer: AuthMailerService,
    private readonly dataSource: DataSource,
    private readonly events: AuthEventService,
  ) {}

  /**
   * Emails a link and a code (15 minutes) to an existing, non-restricted user.
   * Users created before the migration get their identity on the fly.
   * `browserNonce` comes from an httpOnly cookie the controller sets; the code
   * only works from that browser.
   */
  async requestLogin(
    email: string,
    browserNonce: string,
    clientName?: string,
    ip?: string,
  ): Promise<RequestLoginResult> {
    const maskedEmail = this.tokens.maskEmail(email);

    // Before the lookup, so known and unknown addresses are limited alike: the refusal (AUTH_010,
    // with retryAfterSeconds) is shown to the person and tells nothing about who has an account.
    try {
      await this.rateLimit.assertCanIssueLogin(email);
    } catch (error) {
      if (
        error instanceof AuthException &&
        error.code === AuthErrorCode.AUTH_010
      )
        await this.journalLimited(email, ip);
      throw error;
    }
    await swallowRateLimit(async () => {
      const state = await this.findOrCreateState(email);
      // userId stays null for unknown addresses; the email is never stored.
      await this.events.record({
        type: AuthEventType.LOGIN_REQUESTED,
        userId: state?.userId,
        reason: state && !canHoldSession(state) ? 'restricted' : null,
        ip,
      });
      if (!canHoldSession(state)) return;

      const issued = await this.tokens.issueLinkAndCode({
        identity: state.identity,
        type: AuthTokenType.LOGIN,
        sentTo: state.email,
        browserNonce,
      });
      await this.mailer.sendLogin({
        to: state.email,
        link: issued.link,
        code: issued.code,
        clientName,
      });
    });

    return { maskedEmail };
  }

  /**
   * A login request refused by the rate limit: the page answers as usual (no
   * one learns whether the address exists), the journal says why no email
   * left. Read only: no login is created for it. Unknown address: userId null.
   */
  private async journalLimited(email: string, ip?: string): Promise<void> {
    const user = await this.dataSource
      .getRepository(User)
      .createQueryBuilder('user')
      .select(['user.id'])
      .where('lower(user.email) = :email', {
        email: (email ?? '').trim().toLowerCase(),
      })
      .getOne();
    await this.events.record({
      type: AuthEventType.LOGIN_REQUESTED,
      userId: user?.id ?? null,
      reason: 'rate_limited',
      ip,
    });
  }

  /** The /login/link page: a login link or an invite. Consumes it and starts a session. */
  async loginWithLink(
    secret: string,
    client: SessionClient = {},
    ip?: string,
  ): Promise<SessionTokens> {
    return this.journal('link', ip, async () => {
      await this.rateLimit.assertCanVerify(ip);
      const token = await this.tokens.peekLink(secret);
      if (!token || !LOGIN_LINK_TYPES.includes(token.type)) {
        throw new AuthException(AuthErrorCode.AUTH_005);
      }
      return this.complete(token, client, 'link');
    });
  }

  /** Email + the 6-digit code, from the browser that asked for it. */
  async loginWithCode(
    email: string,
    code: string,
    browserNonce: string,
    client: SessionClient = {},
    ip?: string,
  ): Promise<SessionTokens> {
    return this.journal('code', ip, () =>
      this.verifyAndComplete(email, code, browserNonce, client),
    );
  }

  private async verifyAndComplete(
    email: string,
    code: string,
    browserNonce: string,
    client: SessionClient,
  ): Promise<SessionTokens> {
    await this.rateLimit.assertCanVerify(client.ip);
    const identity = await this.facade.findIdentity({ email });
    if (!identity) throw new AuthException(AuthErrorCode.AUTH_005);

    let token: IAuthTokenModel;
    try {
      token = await this.tokens.verifyCode(
        identity,
        AuthTokenType.LOGIN,
        code,
        browserNonce,
      );
    } catch (error) {
      // Anonymous callers must not learn whether this email has a live code.
      if (
        error instanceof AuthException &&
        error.code === AuthErrorCode.AUTH_015
      ) {
        throw new AuthException(AuthErrorCode.AUTH_005);
      }
      throw error;
    }
    return this.complete(token, client, 'code');
  }

  /** Records a failed login with its error code (never the input) and rethrows. */
  private async journal<T>(
    method: string,
    ip: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      await this.events.record({
        type: AuthEventType.LOGIN_FAILED,
        reason: `${method}:${error instanceof AuthException ? error.code : error?.name ?? 'error'}`,
        ip,
      });
      throw error;
    }
  }

  /** What the link page shows before anything is clicked. Never consumes. */
  async tokenInfo(secret: string): Promise<TokenInfo> {
    const token = await this.tokens.peekLink(secret);
    if (!token) throw new AuthException(AuthErrorCode.AUTH_005);
    const state = await this.facade.findLoginState(token.identityId);
    if (!state) throw new AuthException(AuthErrorCode.AUTH_005);
    return {
      type: token.type,
      maskedEmail: this.tokens.maskEmail(state.email),
    };
  }

  /** "Send me a new link" from an expired or used link page. Always silent. */
  async resend(secret: string): Promise<void> {
    const old = await this.tokens.findAnyByLink(secret);
    if (!old || !LOGIN_LINK_TYPES.includes(old.type)) return;
    const state = await this.facade.findLoginState(old.identityId);
    if (!canHoldSession(state)) return;

    // An invite is done once the person has logged in: send a login instead.
    const type =
      old.type === AuthTokenType.INVITE &&
      state.userStatus === UserStatus.PENDING
        ? AuthTokenType.INVITE
        : AuthTokenType.LOGIN;

    await swallowRateLimit(async () => {
      await this.rateLimit.assertCanIssueLogin(state.email);
      const issued = await this.tokens.issueLinkAndCode({
        identity: state.identity,
        type,
        sentTo: state.email,
        sentById: old.sentById,
      });
      if (type === AuthTokenType.INVITE) {
        await this.mailer.sendInvite(state.email, issued.link);
      } else {
        await this.mailer.sendLogin({
          to: state.email,
          link: issued.link,
          code: issued.code,
        });
      }
    });
  }

  async refresh(refreshToken: string): Promise<SessionTokens> {
    return this.sessions.rotate(refreshToken);
  }

  async logout(refreshToken: string, ip?: string): Promise<void> {
    if (await this.sessions.revokeByRefreshToken(refreshToken)) {
      await this.events.record({
        type: AuthEventType.SESSION_REVOKED,
        reason: 'logout',
        ip,
      });
    }
  }

  /**
   * In one transaction: uses the token (the email is now proven), marks the
   * email verified, turns a PENDING user ACTIVE (moved here from the JWT
   * strategy), and starts the session. Restricted users/organizations stop
   * before anything is used (AUTH_004).
   */
  private async complete(
    token: IAuthTokenModel,
    client: SessionClient,
    method: string,
  ): Promise<SessionTokens> {
    const state = await this.facade.findLoginState(token.identityId);
    if (!state) throw new AuthException(AuthErrorCode.AUTH_005);
    if (!canHoldSession(state)) throw new AuthException(AuthErrorCode.AUTH_004);

    return this.dataSource.transaction(async (manager) => {
      await this.tokens.consume(token, manager);
      await this.facade.updateIdentity(
        state.identity.id,
        { emailVerifiedAt: state.identity.emailVerifiedAt ?? new Date() },
        manager,
      );
      if (state.userStatus === UserStatus.PENDING) {
        // Load + save (not update()): the user-history subscriber needs the entity.
        const users = manager.getRepository(User);
        const user = await users.findOneBy({ id: state.userId });
        user.status = UserStatus.ACTIVE;
        await users.save(user);
      }
      const session = await this.sessions.createSession(
        state.identity,
        client,
        manager,
        { superAdmin: state.role === Role.SUPER_ADMIN },
      );
      await this.events.record({
        type: AuthEventType.LOGIN_SUCCEEDED,
        userId: state.userId,
        reason: `${method}:${token.type}`,
        ip: client.ip,
      });
      return session;
    });
  }

  private async findOrCreateState(email: string): Promise<LoginState | null> {
    const identity = await this.facade.findIdentity({ email });
    if (identity) return this.facade.findLoginState(identity.id);

    const user = await this.dataSource
      .getRepository(User)
      .createQueryBuilder('user')
      .where('lower(user.email) = :email', {
        email: (email ?? '').trim().toLowerCase(),
      })
      .getOne();
    if (!user?.id) return null;

    const { identity: created } = await this.facade.upsertIdentity({
      userId: user.id,
      legacyCognitoUsername: user.cognitoId ?? undefined,
    });
    return this.facade.findLoginState(created.id);
  }
}
