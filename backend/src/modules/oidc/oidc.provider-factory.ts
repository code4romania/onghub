import type {
  Configuration,
  KoaContextWithOIDC,
  Provider,
  interactionPolicy as InteractionPolicyNs,
} from 'oidc-provider';
import { loadOidcProvider, toProviderRealm } from './oidc-provider.loader';
import { OidcOptions } from './oidc.options';
import { OidcAccountSource } from './oidc-account-source.interface';
import { OIDC_ROUTES } from './oidc.constants';

const MINUTE = 60;

/** Minimal static page (no scripts, no external resources). */
const page = (title: string, body: string) =>
  `<!DOCTYPE html><html lang="ro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title>` +
  '<style>body{font-family:system-ui,sans-serif;max-width:28rem;margin:4rem auto;padding:0 1rem}button{display:block;width:100%;margin:.5rem 0;padding:.6rem;font-size:1rem}</style>' +
  `</head><body><h1>${title}</h1>${body}</body></html>`;
const DAY = 24 * 60 * MINUTE;

/** The NGO Hub application a provider client belongs to, if any. */
export function applicationIdOf(client: unknown): number | null {
  const id = (client as Record<string, unknown> | undefined)?.application_id;
  return Number.isInteger(id) ? (id as number) : null;
}

/** Scopes a client may ever get. */
export const SUPPORTED_SCOPES = [
  'openid',
  'email',
  'profile',
  'phone',
  'organization',
];

/**
 * Library default policy + two checks on the login prompt:
 *
 * - account_unavailable: the library only re-prompts login when the session
 *   has no accountId. When findAccount rejects the session's account
 *   (user/organization no longer ACTIVE) we must ask for login again too,
 *   otherwise the next /oidc/auth crashes in the consent prompt.
 * - ngohub_session (N6): the issuer's `_session` cookie outlives the NGO Hub
 *   login it came from (an expired refresh, cleared storage, another person
 *   logging in without the logout call). Trusting it alone gave the next
 *   person in that browser the previous account. So every authorization
 *   request goes through the interaction page, which finishes on its own with
 *   whoever is logged in to NGO Hub now (POST /interaction/:uid/login, Bearer
 *   wins): one automatic redirect instead of silent SSO. Not asked again when
 *   the interaction has just answered (`result.login`), like max_age.
 *   prompt=none therefore answers login_required.
 */
export function buildInteractionPolicy(policyNs: typeof InteractionPolicyNs) {
  const { base, Check } = policyNs;
  const policy = base();
  policy
    .get('login')
    .checks.add(
      new Check(
        'account_unavailable',
        'the account can no longer sign in to client applications',
        (ctx) =>
          ctx.oidc.session.accountId && !ctx.oidc.account
            ? Check.REQUEST_PROMPT
            : Check.NO_NEED_TO_PROMPT,
      ),
    );
  policy
    .get('login')
    .checks.add(
      new Check(
        'ngohub_session',
        'the NGO Hub login in this browser decides who signs in',
        (ctx) =>
          ctx.oidc.result?.login
            ? Check.NO_NEED_TO_PROMPT
            : Check.REQUEST_PROMPT,
      ),
    );
  return policy;
}

export function buildOidcConfiguration(
  options: OidcOptions,
  accounts: OidcAccountSource,
  policy: ReturnType<typeof buildInteractionPolicy>,
  adapter?: Configuration['adapter'],
): Configuration {
  const secureCookies = options.issuer.startsWith('https://');

  return {
    clients: options.clients ?? [],
    ...(adapter ? { adapter } : {}),
    jwks: options.jwks,

    // Our own SPA handles login. Never the library's dev screen.
    interactions: {
      policy,
      url: (_ctx, interaction) =>
        `${options.interactionUrl}/${interaction.uid}`,
    },

    features: {
      devInteractions: { enabled: false },
      registration: { enabled: false },
      introspection: { enabled: false },
      revocation: { enabled: false },
      deviceFlow: { enabled: false },
      clientCredentials: { enabled: false },
      claimsParameter: { enabled: false },
      resourceIndicators: { enabled: false },
      userinfo: { enabled: true },
      rpInitiatedLogout: {
        enabled: true,
        // The library's pages rely on an inline script our CSP blocks, and
        // show its own wording: a plain form with a button instead.
        async logoutSource(ctx, form) {
          ctx.type = 'html';
          ctx.body = page(
            'Deconectare',
            `<p>Vrei să te deconectezi din NGO Hub?</p>${form}` +
              '<button autofocus type="submit" form="op.logoutForm" value="yes" name="logout">Da, deconectează-mă</button>' +
              '<button type="submit" form="op.logoutForm">Nu</button>',
          );
        },
        async postLogoutSuccessSource(ctx) {
          ctx.type = 'html';
          ctx.body = page(
            'Deconectat',
            '<p>Te-ai deconectat din NGO Hub. Poți închide această pagină.</p>',
          );
        },
      },
    },

    routes: OIDC_ROUTES,

    responseTypes: ['code'],
    pkce: { required: () => true }, // v9 only supports S256
    issueRefreshToken: async () => false,
    allowOmittingSingleRegisteredRedirectUri: false,
    clientBasedCORS: () => false, // VIC exchanges the code server-side

    clientDefaults: {
      grant_types: ['authorization_code'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      id_token_signed_response_alg: 'RS256',
    },
    enabledJWA: {
      // Never HS*: the client secret would become a signing key.
      idTokenSigningAlgValues: ['RS256'],
      userinfoSigningAlgValues: ['RS256'],
    },
    extraClientMetadata: {
      // application_id: the NGO Hub application the client belongs to; when
      // set, a login also needs the app's access rules (see findAccount).
      properties: ['first_party', 'application_id'],
      validator(_ctx, key, value) {
        if (
          key === 'first_party' &&
          value !== undefined &&
          typeof value !== 'boolean'
        ) {
          throw new Error('first_party must be a boolean');
        }
        if (
          key === 'application_id' &&
          value !== undefined &&
          value !== null &&
          !Number.isInteger(value)
        ) {
          throw new Error('application_id must be an integer');
        }
      },
    },

    scopes: SUPPORTED_SCOPES,
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name'],
      phone: ['phone_number'],
      organization: ['organization'],
    },
    conformIdTokenClaims: true, // ID token carries only `sub`; the rest via /oidc/me

    ttl: {
      Interaction: 10 * MINUTE,
      AuthorizationCode: 60,
      IdToken: 10 * MINUTE,
      AccessToken: 10 * MINUTE,
      Session: 7 * DAY,
      Grant: 7 * DAY,
    },

    cookies: {
      keys: options.cookieKeys,
      long: {
        httpOnly: true,
        sameSite: 'lax',
        secure: secureCookies,
        signed: true,
      },
      short: {
        httpOnly: true,
        sameSite: 'lax',
        secure: secureCookies,
        signed: true,
      },
    },

    // Runs on every /oidc/auth (incl. existing sessions) and on /oidc/me:
    // a restricted user or organization, or an app the user may no longer use,
    // is cut off on the next request. Same check as the interaction login
    // (otherwise one would accept what the other refuses: a redirect loop).
    async findAccount(ctx, sub) {
      const account = await accounts.findActive(
        sub,
        applicationIdOf(ctx?.oidc?.client),
      );
      if (!account) return undefined;
      return {
        accountId: String(account.id),
        // Read live, no cache. The library filters by granted scope; the
        // organization (with a presigned logo URL) is only built when granted.
        async claims(_use: string, scope: string) {
          const withOrganization = scope?.split(' ').includes('organization');
          const organization =
            withOrganization && accounts.organizationClaim
              ? await accounts.organizationClaim(String(account.id))
              : undefined;
          return {
            sub: String(account.id),
            email: account.email,
            email_verified: account.emailVerified,
            name: account.name,
            // The NGO Hub user's own phone (E.164); the library sends it only
            // with the `phone` scope.
            phone_number: account.phone ?? null,
            ...(organization ? { organization } : {}),
          };
        },
      };
    },

    // First-party clients skip consent: grant exactly the requested scopes
    // (the library already dropped those not in the client's `scope`). The
    // grant the session remembers may be gone (revoked by a code replay or a
    // client logout), belong to another account, or lack scopes asked for now:
    // NGO Hub has no consent screen, so it is replaced or widened, never
    // turned into a consent prompt (found by the OpenID conformance suite).
    async loadExistingGrant(ctx: KoaContextWithOIDC) {
      const { client, session, provider } = ctx.oidc;
      const grantId =
        ctx.oidc.result?.consent?.grantId ||
        session.grantIdFor(client.clientId);
      const existing = grantId ? await provider.Grant.find(grantId) : undefined;
      if (!client['first_party']) {
        return existing;
      }
      const grant =
        existing &&
        existing.accountId === session.accountId &&
        existing.clientId === client.clientId
          ? existing
          : new provider.Grant({
              clientId: client.clientId,
              accountId: session.accountId,
            });
      const requested = [...ctx.oidc.requestParamScopes];
      const granted = new Set((grant.getOIDCScope() || '').split(' '));
      if (grant !== existing || requested.some((s) => !granted.has(s))) {
        grant.addOIDCScope(requested.join(' '));
        await grant.save();
      }
      return grant;
    },

    // Errors a person sees in the browser (a bad redirect_uri, an unknown
    // client): fixed text and the error code only, never request parameters.
    async renderError(ctx, out) {
      const code = String(out.error ?? 'server_error').replace(/[^a-z_]/gi, '');
      ctx.type = 'html';
      ctx.body =
        '<!doctype html><html lang="ro"><head><meta charset="utf-8">' +
        '<meta name="viewport" content="width=device-width, initial-scale=1">' +
        '<title>NGO Hub</title></head><body>' +
        '<h1>Cererea de autentificare nu poate fi procesată</h1>' +
        '<p>Aplicația care v-a trimis aici a făcut o cerere greșită. Reveniți în aplicație și ' +
        'încercați din nou; dacă problema continuă, contactați echipa aplicației.</p>' +
        `<p>Cod: <code>${code}</code></p></body></html>`;
    },
  };
}

export function createOidcProvider(
  options: OidcOptions,
  accounts: OidcAccountSource,
  adapter?: Configuration['adapter'],
): Provider {
  const { Provider, interactionPolicy } = loadOidcProvider();
  const policy = buildInteractionPolicy(interactionPolicy);
  const provider = new Provider(
    options.issuer,
    toProviderRealm(buildOidcConfiguration(options, accounts, policy, adapter)),
  );
  // Behind ALB (+ maybe CloudFront): trust X-Forwarded-*. Hop count confirmed in T0.
  provider.proxy = true;
  provider.use(withoutFormActionLimit);
  return provider;
}

/**
 * helmet's `form-action 'self'` also limits where a form POST may be
 * redirected (Chrome enforces it), and the library's auto-submitted forms
 * (ending another account's session when someone else logs in, the
 * no-session logout) are followed by redirects to the client's registered
 * redirect URI. On the provider's own responses only, that directive goes;
 * the rest of the policy (script hashes included) stays.
 */
export async function withoutFormActionLimit(
  ctx: {
    response: { get(name: string): string };
    set(name: string, value: string): void;
  },
  next: () => Promise<unknown>,
): Promise<void> {
  await next();
  const csp = ctx.response.get('Content-Security-Policy');
  if (csp && /form-action/i.test(csp)) {
    ctx.set(
      'Content-Security-Policy',
      csp
        .split(';')
        .filter((directive) => !/^\s*form-action\b/i.test(directive))
        .join(';'),
    );
  }
}
