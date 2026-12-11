import {
  BadRequestException,
  ConflictException,
  Injectable,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { randomBytes } from 'crypto';
import { DataSource } from 'typeorm';
import { QueryDeepPartialEntity } from 'typeorm/query-builder/QueryPartialEntity';
import { AuthConfigService } from 'src/common/config/auth.config';
import { OidcClientEntity } from 'src/modules/authentication/entities/oidc-client.entity';
import { OidcClientStatus } from 'src/modules/authentication/enums/auth.enums';
import {
  openSecretWithAny,
  sealSecret,
} from 'src/modules/authentication/services/secret-box';
import { SUPPORTED_SCOPES } from '../oidc.provider-factory';
import { Application } from 'src/modules/application/entities/application.entity';
import { ApplicationTypeEnum } from 'src/modules/application/enums/ApplicationType.enum';
import {
  AuthEventService,
  AuthEventType,
} from 'src/modules/authentication/services/auth-event.service';

/** HKDF purpose for client secrets: separate from every other sealed value. */
const SECRET_PURPOSE = 'oidc-client-secret';
const LOCALHOST = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//;

export interface CreateOidcClientInput {
  clientId: string;
  redirectUris: string[];
  postLogoutRedirectUris?: string[];
  scopes?: string[];
  firstParty?: boolean;
  applicationId?: number;
  /** Display name when no application is linked. */
  name?: string;
  createdById?: number;
}

export interface OidcClientSummary {
  clientId: string;
  redirectUris: string[];
  postLogoutRedirectUris: string[];
  scopes: string[];
  firstParty: boolean;
  status: OidcClientStatus;
  createdOn: Date;
  updatedOn: Date;
}

/** Client metadata as oidc-provider expects it (snake_case). */
export type ProviderClientMetadata = Record<string, unknown>;

@Injectable()
export class OidcClientService {
  constructor(
    private readonly dataSource: DataSource,
    private readonly authConfig: AuthConfigService,
    private readonly config: ConfigService,
    private readonly events: AuthEventService,
  ) {}

  /** localhost redirect URIs are honoured only when this is explicitly on (never in production). */
  get allowLocalhostRedirects(): boolean {
    return this.config.get('OIDC_ALLOW_LOCALHOST_REDIRECTS') === 'true';
  }

  /**
   * Metadata for the provider's Client lookup, or undefined for unknown or
   * disabled clients. The secret is opened with the current key, then the
   * previous one (AUTH_TOKEN_KEY rotation).
   */
  async findMetadata(
    clientId: string,
  ): Promise<ProviderClientMetadata | undefined> {
    if (!clientId || typeof clientId !== 'string') return undefined;
    const client = await this.repository()
      .createQueryBuilder('client')
      .addSelect('client.clientSecretEnc')
      .leftJoinAndSelect('client.application', 'application')
      .where('client.client_id = :clientId', { clientId })
      .andWhere('client.status = :status', { status: OidcClientStatus.ACTIVE })
      .getOne();
    if (!client) return undefined;

    const secret = client.clientSecretEnc
      ? openSecretWithAny(
          this.secretKeys(),
          SECRET_PURPOSE,
          client.clientSecretEnc,
        )
      : null;
    if (client.tokenEndpointAuthMethod !== 'none' && !secret) return undefined;

    const keepRedirect = (uri: string) =>
      this.allowLocalhostRedirects || !LOCALHOST.test(uri);

    return {
      client_id: client.clientId,
      ...(secret ? { client_secret: secret } : {}),
      client_name: client.application?.name ?? client.name ?? client.clientId,
      redirect_uris: client.redirectUris.filter(keepRedirect),
      post_logout_redirect_uris:
        client.postLogoutRedirectUris.filter(keepRedirect),
      scope: client.allowedScopes.join(' '),
      token_endpoint_auth_method: client.tokenEndpointAuthMethod,
      grant_types: ['authorization_code'],
      response_types: ['code'],
      first_party: client.firstParty,
      application_id: client.applicationId ?? null,
    };
  }

  /** The client of an application, for the super-admin page; never the secret. */
  async findByApplication(
    applicationId: number,
  ): Promise<OidcClientSummary | null> {
    const client = await this.repository().findOne({
      where: { applicationId },
    });
    if (!client) return null;
    return {
      clientId: client.clientId,
      redirectUris: client.redirectUris,
      postLogoutRedirectUris: client.postLogoutRedirectUris,
      scopes: client.allowedScopes,
      firstParty: client.firstParty,
      status: client.status,
      createdOn: client.createdOn,
      updatedOn: client.updatedOn,
    };
  }

  /** Creates a confidential client; returns the secret, which is shown only this once. */
  async create(
    input: CreateOidcClientInput,
  ): Promise<{ clientId: string; clientSecret: string }> {
    const scopes = input.scopes?.length
      ? input.scopes
      : ['openid', 'email', 'profile'];
    this.assertScopes(scopes);
    for (const uri of [
      ...input.redirectUris,
      ...(input.postLogoutRedirectUris ?? []),
    ]) {
      this.assertRedirectUri(uri);
    }
    if (!input.redirectUris.length) {
      throw new BadRequestException({
        message: 'At least one redirect URI is required',
        errorCode: 'OIDC_CLIENT_REDIRECT_REQUIRED',
      });
    }

    // Both are unique in the table: say which, instead of the database's error.
    if (
      await this.repository().exist({ where: { clientId: input.clientId } })
    ) {
      throw new ConflictException({
        message: 'This client ID is already in use',
        errorCode: 'OIDC_CLIENT_ID_TAKEN',
      });
    }
    if (
      input.applicationId &&
      (await this.repository().exist({
        where: { applicationId: input.applicationId },
      }))
    ) {
      throw new ConflictException({
        message: 'This application already has a client',
        errorCode: 'OIDC_CLIENT_EXISTS',
      });
    }
    // An independent application has no NGO Hub login: organizations never add
    // it, so the access rules would refuse everyone.
    if (input.applicationId) {
      const application = await this.dataSource
        .getRepository(Application)
        .findOne({ where: { id: input.applicationId } });
      if (application?.type === ApplicationTypeEnum.INDEPENDENT) {
        throw new BadRequestException({
          message:
            'An independent application has no NGO Hub login: make it simple or standalone first',
          errorCode: 'OIDC_CLIENT_INDEPENDENT_APP',
        });
      }
    }

    const clientSecret = this.newSecret();
    await this.insertClient({
      clientId: input.clientId,
      applicationId: input.applicationId ?? null,
      clientSecretEnc: sealSecret(
        this.authConfig.authTokenKey,
        SECRET_PURPOSE,
        clientSecret,
      ),
      redirectUris: input.redirectUris,
      postLogoutRedirectUris: input.postLogoutRedirectUris ?? [],
      allowedScopes: scopes,
      tokenEndpointAuthMethod: 'client_secret_basic',
      firstParty: !!input.firstParty,
      name: input.name?.trim() || null,
      createdById: input.createdById ?? null,
    });
    await this.events.record({
      type: AuthEventType.OIDC_CLIENT_CREATED,
      clientId: input.clientId,
      userId: input.createdById,
    });
    return { clientId: input.clientId, clientSecret };
  }

  /** A concurrent create that passed the checks above gets the same answer. */
  private async insertClient(
    values: QueryDeepPartialEntity<OidcClientEntity>,
  ): Promise<void> {
    try {
      await this.repository().insert(values);
    } catch (error) {
      if (error?.driverError?.code === '23505' || error?.code === '23505') {
        throw new ConflictException({
          message:
            'This client ID is already in use, or the application has a client',
          errorCode: 'OIDC_CLIENT_ID_TAKEN',
        });
      }
      throw error;
    }
  }

  /**
   * The scopes a client may ask for. Allow a new one here BEFORE the app asks
   * for it: a scope NGO Hub knows but the client is not allowed is refused
   * (invalid_scope), which fails the login.
   */
  async setScopes(clientId: string, scopes: string[]): Promise<void> {
    this.assertScopes(scopes);
    const result = await this.repository().update(
      { clientId },
      { allowedScopes: scopes },
    );
    if (!result.affected)
      throw new BadRequestException({
        message: 'Unknown client',
        errorCode: 'OIDC_CLIENT_NOT_FOUND',
      });
  }

  private assertScopes(scopes: string[]): void {
    const unsupported = scopes.filter((s) => !SUPPORTED_SCOPES.includes(s));
    if (!scopes.includes('openid') || unsupported.length) {
      throw new BadRequestException({
        message: `Invalid scopes: ${unsupported.join(', ') || 'openid is required'}`,
        errorCode: 'OIDC_CLIENT_INVALID_SCOPES',
      });
    }
  }

  /** The display name of a client with no application (an empty name clears it). */
  async rename(clientId: string, name: string): Promise<void> {
    const result = await this.repository().update(
      { clientId },
      { name: name.trim() || null },
    );
    if (!result.affected)
      throw new BadRequestException({
        message: 'Unknown client',
        errorCode: 'OIDC_CLIENT_NOT_FOUND',
      });
  }

  /** A coordinated change: the client app must get the new secret at the same time. */
  async rotateSecret(clientId: string, updatedById?: number): Promise<string> {
    const clientSecret = this.newSecret();
    const result = await this.repository().update(
      { clientId },
      {
        clientSecretEnc: sealSecret(
          this.authConfig.authTokenKey,
          SECRET_PURPOSE,
          clientSecret,
        ),
        updatedById: updatedById ?? null,
      },
    );
    if (!result.affected)
      throw new BadRequestException({
        message: 'Unknown client',
        errorCode: 'OIDC_CLIENT_NOT_FOUND',
      });
    await this.events.record({
      type: AuthEventType.OIDC_CLIENT_SECRET_ROTATED,
      clientId,
      userId: updatedById,
    });
    return clientSecret;
  }

  private assertRedirectUri(uri: string): void {
    let url: URL;
    try {
      url = new URL(uri);
    } catch {
      throw new BadRequestException({
        message: `Invalid redirect URI: ${uri}`,
        errorCode: 'OIDC_CLIENT_INVALID_REDIRECT',
      });
    }
    const ok = url.protocol === 'https:' || LOCALHOST.test(uri);
    if (!ok || url.hash || url.username || url.password) {
      throw new BadRequestException({
        message: `Redirect URIs must be exact https URLs (or http://localhost): ${uri}`,
        errorCode: 'OIDC_CLIENT_INVALID_REDIRECT',
      });
    }
  }

  /** >= 256 bits. */
  private newSecret(): string {
    return randomBytes(32).toString('base64url');
  }

  private secretKeys(): Buffer[] {
    const keys = [this.authConfig.authTokenKey];
    const previous = this.config.get<string>('AUTH_TOKEN_KEY_PREVIOUS');
    if (previous) keys.push(Buffer.from(previous, 'base64'));
    return keys;
  }

  private repository() {
    return this.dataSource.getRepository(OidcClientEntity);
  }
}
