// OIDC settings must be in the environment before AppModule is compiled.
process.env.OIDC_ISSUER = 'http://localhost:3001';
process.env.OIDC_INTERACTION_URL = 'https://app.ngohub.test/interaction';

import { createTestApp, TestApp } from './utils/test-app';
import { createHash, randomBytes } from 'crypto';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { OidcClientService } from 'src/modules/oidc/services/oidc-client.service';
import { UserService } from 'src/modules/user/services/user.service';
import { OidcCleanupService } from 'src/modules/oidc/services/oidc-cleanup.service';
import { truncate } from './utils/test-data-source';
import { exportOrganizations } from 'src/commands/oidc-export-orgs';

type Agent = ReturnType<typeof request.agent>;
const REDIRECT = 'https://vic.test/login/ngohub/callback';
const b64url = (b: Buffer) => b.toString('base64url');
const pathOf = (url: string) => {
  const u = new URL(url, 'http://localhost:3001');
  return u.pathname + u.search;
};
const linkFrom = (email: any): string =>
  new URL(email.context.cta.link).searchParams.get('token');

describe('SSO with NGO Hub: own login + OIDC provider on Postgres (O10)', () => {
  let testApp: TestApp;
  let ds: DataSource;
  let clientSecret: string;
  let counter = 0;
  const ip = () => `10.3.${Math.floor(++counter / 250) % 250}.${counter % 250}`;

  const seedUser = async (email: string) => {
    const [{ id: orgId }] = await ds.query(
      `INSERT INTO organization (status) VALUES ('active') RETURNING id`,
    );
    const [{ id }] = await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id) VALUES ('Ana Pop', $1, '+40700000000', 'admin', 'active', $2) RETURNING id`,
      [email, orgId],
    );
    return id as number;
  };

  /** One browser: authorize, log into NGO Hub, finish the interaction. */
  const authorize = async (
    email: string,
    clientId = 'vic',
    redirectUri = REDIRECT,
    scope = 'openid email profile',
    extra: Record<string, string> = {},
  ) => {
    const agent = request.agent(testApp.app.getHttpServer());
    const verifier = b64url(randomBytes(32));
    const auth = await agent
      .get('/oidc/auth')
      .set('X-Forwarded-For', ip())
      .query({
        client_id: clientId,
        redirect_uri: redirectUri,
        response_type: 'code',
        scope,
        state: 'st',
        nonce: 'nn',
        code_challenge: b64url(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        ...extra,
      });
    return { agent, verifier, auth };
  };

  const loginAndConsent = async (agent: Agent, uid: string, email: string) => {
    await agent
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email })
      .expect(200);
    const { body } = await agent
      .post('/auth/login-link')
      .set('X-Forwarded-For', ip())
      .send({ token: linkFrom(testApp.mailbox.last(email)) })
      .expect(200);
    const login = await agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${body.accessToken}`)
      .expect(200);
    return agent
      .get(pathOf(login.body.redirectTo))
      .set('X-Forwarded-For', ip());
  };

  /** This browser's NGO Hub access token, as the SPA gets it (refresh cookie). */
  const bearerOf = async (agent: Agent) =>
    (
      await agent
        .post('/auth/web/refresh')
        .set('X-Forwarded-For', ip())
        .expect(200)
    ).body.accessToken as string;

  /**
   * N6: every authorization request goes through the interaction page, which
   * the SPA finishes on its own with the browser's NGO Hub session. Follows
   * those steps (login, then consent if asked) back to the client.
   */
  const finishAs = async (
    agent: Agent,
    res: request.Response,
    token: string,
  ) => {
    let current = res;
    for (
      let step = 0;
      step < 3 && /\/interaction\//.test(current.headers.location ?? '');
      step++
    ) {
      const uid = new URL(current.headers.location).pathname.split('/').pop();
      const done = await agent
        .post(`/interaction/${uid}/login`)
        .set('X-Forwarded-For', ip())
        .set('Authorization', `Bearer ${token}`)
        .expect(200);
      current = await agent
        .get(pathOf(done.body.redirectTo))
        .set('X-Forwarded-For', ip());
    }
    return current;
  };

  const exchange = (
    agent: Agent,
    code: string,
    verifier: string,
    secret = clientSecret,
  ) =>
    agent
      .post('/oidc/token')
      .set('X-Forwarded-For', ip())
      .auth('vic', secret)
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      });

  beforeAll(async () => {
    testApp = await createTestApp();
    ds = testApp.dataSource;
  });

  afterAll(() => testApp?.close());

  beforeEach(async () => {
    testApp.mailbox.clear();
    await testApp.flushRedis();
    await truncate(ds, [
      'auth_identity',
      'oidc_payload',
      'oidc_client',
      'user',
      'organization',
      'organization_general',
      'auth_event',
    ]);
    ({ clientSecret } = await testApp.app.get(OidcClientService).create({
      clientId: 'vic',
      redirectUris: [REDIRECT, 'http://localhost:5173/login/ngohub/callback'],
      firstParty: true,
      scopes: ['openid', 'email', 'profile', 'organization'],
    }));
  });

  it('the login email names the client app, read from the interaction on the server (5.2)', async () => {
    await seedUser('ana@ong.ro');
    const { agent, auth } = await authorize('ana@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const ask = (body: Record<string, string>) =>
      agent
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email: 'ana@ong.ro', ...body });

    // The client has no application here, so its name is its client_id.
    await ask({ interaction: uid }).expect(200);
    expect(testApp.mailbox.last('ana@ong.ro').context.title).toBe(
      'Autentificare în vic prin NGO Hub',
    );

    // Named from the command line (--rename "VIC"): the email says VIC.
    await testApp.app.get(OidcClientService).rename('vic', 'VIC');
    await testApp.flushRedis(); // the per-email limit (1/min)
    const again = await authorize('ana@ong.ro');
    const uid2 = new URL(again.auth.headers.location).pathname.split('/').pop();
    await again.agent
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email: 'ana@ong.ro', interaction: uid2 })
      .expect(200);
    expect(testApp.mailbox.last('ana@ong.ro').context.title).toBe(
      'Autentificare în VIC prin NGO Hub',
    );

    // An interaction that does not exist names nothing; a malformed one is refused.
    await testApp.flushRedis(); // the per-email limit (1/min)
    await ask({ interaction: 'no-such-interaction' }).expect(200);
    expect(testApp.mailbox.last('ana@ong.ro').context.title).toBe(
      'Autentificare în NGO Hub',
    );
    await ask({ interaction: '<b>Bank</b>' }).expect(400);
  });

  it('full flow: code + PKCE + secret, state in Postgres, userinfo with verified email', async () => {
    const userId = await seedUser('ana@ong.ro');
    const { agent, verifier, auth } = await authorize('ana@ong.ro');
    expect(auth.status).toBe(303);
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    expect(auth.headers.location).toBe(
      `https://app.ngohub.test/interaction/${uid}`,
    );

    const resumed = await loginAndConsent(agent, uid, 'ana@ong.ro');
    expect(resumed.status).toBe(303);
    const cb = new URL(resumed.headers.location);
    expect(cb.origin + cb.pathname).toBe(REDIRECT);
    const code = cb.searchParams.get('code');

    const token = await exchange(agent, code, verifier).expect(200);
    expect(token.body.refresh_token).toBeUndefined();

    const me = await request(testApp.app.getHttpServer())
      .get('/oidc/me')
      .set('Authorization', `Bearer ${token.body.access_token}`)
      .expect(200);
    expect(me.body).toEqual({
      sub: String(userId),
      email: 'ana@ong.ro',
      email_verified: true,
      name: 'Ana Pop',
    });

    const kinds = await ds.query(
      `SELECT DISTINCT kind FROM oidc_payload WHERE account_id = $1 ORDER BY kind`,
      [String(userId)],
    );
    expect(kinds.map((k) => k.kind)).toEqual(
      expect.arrayContaining(['AccessToken', 'Grant', 'Session']),
    );

    // Replay: refused, and the first exchange's token is revoked with the grant.
    const replay = await exchange(agent, code, verifier).expect(400);
    expect(replay.body.error).toBe('invalid_grant');
    await request(testApp.app.getHttpServer())
      .get('/oidc/me')
      .set('Authorization', `Bearer ${token.body.access_token}`)
      .expect(401);
  });

  it('prompt=login: a session from before the request is refused, a fresh login finishes it', async () => {
    await seedUser('ana@ong.ro');
    const login = async (agent: ReturnType<typeof request.agent>) => {
      await agent
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email: 'ana@ong.ro' })
        .expect(200);
      const { body } = await agent
        .post('/auth/login-link')
        .set('X-Forwarded-For', ip())
        .send({ token: linkFrom(testApp.mailbox.last('ana@ong.ro')) })
        .expect(200);
      return body.accessToken as string;
    };
    const earlier = await login(request.agent(testApp.app.getHttpServer()));
    // JWT iat is in seconds: the request must start in a later second.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const { agent, auth } = await authorize(
      'ana@ong.ro',
      'vic',
      REDIRECT,
      'openid email profile',
      { prompt: 'login' },
    );
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const details = await agent.get(`/interaction/${uid}`).expect(200);
    expect(details.body.freshLogin).toBe(true);

    const stale = await agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${earlier}`)
      .expect(403);
    expect(stale.body.code).toBe('FRESH_LOGIN_REQUIRED');

    testApp.mailbox.clear();
    await testApp.flushRedis();
    const fresh = await login(agent);
    const done = await agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${fresh}`)
      .expect(200);
    expect(done.body.redirectTo).toContain(`/oidc/auth/${uid}`);

    // Without prompt=login the same earlier session is enough.
    const plain = await authorize('ana@ong.ro');
    const plainUid = new URL(plain.auth.headers.location).pathname
      .split('/')
      .pop();
    expect(
      (await plain.agent.get(`/interaction/${plainUid}`)).body.freshLogin,
    ).toBe(false);
  });

  it("prompt=login in a browser with another account's OIDC session: the new account gets the code", async () => {
    await seedUser('ana@ong.ro');
    const { agent, auth } = await authorize('ana@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const first = await loginAndConsent(agent, uid, 'ana@ong.ro');
    expect(first.status).toBe(303);
    expect(
      new URL(first.headers.location).searchParams.get('code'),
    ).toBeTruthy();

    // Same browser (agent keeps the OIDC session cookie), another person, prompt=login.
    const orgId = (
      await ds.query(
        `SELECT organization_id FROM "user" WHERE email = 'ana@ong.ro'`,
      )
    )[0].organization_id;
    await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id) VALUES ('Ion', 'ion@ong.ro', '+40700000001', 'employee', 'active', $1)`,
      [orgId],
    );
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const verifier = b64url(randomBytes(32));
    const again = await agent
      .get('/oidc/auth')
      .set('X-Forwarded-For', ip())
      .query({
        client_id: 'vic',
        redirect_uri: REDIRECT,
        response_type: 'code',
        scope: 'openid email profile',
        state: 'st2',
        nonce: 'nn2',
        code_challenge: b64url(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        prompt: 'login',
      });
    expect(again.status).toBe(303);
    const uid2 = new URL(again.headers.location).pathname.split('/').pop();
    testApp.mailbox.clear();
    await testApp.flushRedis();
    const resumed = await loginAndConsent(agent, uid2, 'ion@ong.ro');
    let step = resumed;
    const trail: string[] = [];
    for (
      let i = 0;
      i < 6 &&
      !(step.status === 303 && step.headers.location?.startsWith(REDIRECT));
      i++
    ) {
      if (step.status === 200 && /<form method="post"/.test(step.text)) {
        const action = step.text.match(/action="([^"]+)"/)[1];
        const fields = Object.fromEntries(
          [...step.text.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(
            (m) => [m[1], m[2]],
          ),
        );
        trail.push(`POST ${pathOf(action)}`);
        step = await agent
          .post(pathOf(action))
          .set('X-Forwarded-For', ip())
          .type('form')
          .send(fields);
      } else if ([302, 303].includes(step.status)) {
        trail.push(`GET ${pathOf(step.headers.location)}`);
        step = await agent
          .get(pathOf(step.headers.location))
          .set('X-Forwarded-For', ip());
      } else break;
    }
    expect(trail).toEqual([
      'POST /oidc/session/end/confirm',
      `GET /oidc/auth/${uid2}`,
    ]);
    expect(step.status).toBe(303);
    expect(
      new URL(step.headers.location).searchParams.get('code'),
    ).toBeTruthy();
  });

  it('restricting the user cuts off /oidc/me at once and removes OIDC state', async () => {
    const userId = await seedUser('rita@ong.ro');
    const { agent, verifier, auth } = await authorize('rita@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const resumed = await loginAndConsent(agent, uid, 'rita@ong.ro');
    const code = new URL(resumed.headers.location).searchParams.get('code');
    const token = await exchange(agent, code, verifier).expect(200);

    await testApp.app.get(UserService).restrictAccess([userId]);

    await request(testApp.app.getHttpServer())
      .get('/oidc/me')
      .set('Authorization', `Bearer ${token.body.access_token}`)
      .expect(401);
    const [{ count }] = await ds.query(
      `SELECT count(*)::int AS count FROM oidc_payload WHERE account_id = $1`,
      [String(userId)],
    );
    expect(count).toBe(0);
  });

  it('organization scope: the claim at /oidc/me, read live; absent without the scope', async () => {
    const userId = await seedUser('org@ong.ro');
    const [{ id: generalId }] = await ds.query(
      `INSERT INTO organization_general (name, alias, type, email, phone, year_created, cui, contact_person, address, city_id, county_id, short_description, website)
       VALUES ('Asociația Test', 'AT', 'association', 'contact@at.ro', '+40711111111', 2001, '12345678', '{}', 'Str. Lungă 1', 1, 53, 'Pe scurt', 'https://at.ro') RETURNING id`,
    );
    await ds.query(
      `UPDATE organization SET organization_general_id = $1 WHERE id = (SELECT organization_id FROM "user" WHERE id = $2)`,
      [generalId, userId],
    );
    const [{ organization_id: orgId }] = await ds.query(
      `SELECT organization_id FROM "user" WHERE id = $1`,
      [userId],
    );

    const userinfo = async (scope: string) => {
      testApp.mailbox.clear();
      await testApp.flushRedis();
      const { agent, verifier, auth } = await authorize(
        'org@ong.ro',
        'vic',
        REDIRECT,
        scope,
      );
      const uid = new URL(auth.headers.location).pathname.split('/').pop();
      const resumed = await loginAndConsent(agent, uid, 'org@ong.ro');
      const code = new URL(resumed.headers.location).searchParams.get('code');
      const token = await exchange(agent, code, verifier).expect(200);
      return (accessToken = token.body.access_token) =>
        request(testApp.app.getHttpServer())
          .get('/oidc/me')
          .set('Authorization', `Bearer ${accessToken}`)
          .expect(200)
          .then((r) => r.body);
    };

    const me = await userinfo('openid email profile organization');
    expect((await me()).organization).toEqual({
      id: orgId,
      cui: '12345678',
      name: 'Asociația Test',
      role: 'admin',
      email: 'contact@at.ro',
      phone: '+40711111111',
      address: 'Str. Lungă 1',
      county: { id: 53, name: 'Vaslui' },
      city: { id: 1, name: '1 Decembrie' },
      short_description: 'Pe scurt',
      website: 'https://at.ro',
      logo_url: null,
      logo_url_expires_at: null,
    });

    // Live: a change in NGO Hub shows on the next call.
    await ds.query(
      `UPDATE organization_general SET website = 'https://nou.at.ro' WHERE id = $1`,
      [generalId],
    );
    expect((await me()).organization.website).toBe('https://nou.at.ro');

    const without = await userinfo('openid email');
    expect(await without()).toEqual({
      sub: String(userId),
      email: 'org@ong.ro',
      email_verified: true,
    });
    // `phone`: the user's own phone, only for a client allowed the scope. A
    // client asking for it without that is refused (invalid_scope): allow it
    // on the client before the app asks (VIC: NGOHUB_REQUEST_PHONE).
    const refused = await authorize(
      'org@ong.ro',
      'vic',
      REDIRECT,
      'openid phone',
    );
    expect(
      new URL(refused.auth.headers.location).searchParams.get('error'),
    ).toBe('invalid_scope');
    await expect(
      testApp.app.get(OidcClientService).setScopes('vic', ['email', 'phone']),
    ).rejects.toThrow(/openid is required/);
    await testApp.app
      .get(OidcClientService)
      .setScopes('vic', [
        'openid',
        'email',
        'profile',
        'phone',
        'organization',
      ]);
    const phone = await userinfo('openid phone');
    expect(await phone()).toEqual({
      sub: String(userId),
      phone_number: '+40700000000',
    });
  });

  it('SSO for the same browser: the interaction is finished by the NGO Hub session, no new login; logout closes the OIDC session (O13, N6)', async () => {
    await seedUser('sso@ong.ro');
    const { agent, auth } = await authorize('sso@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    await loginAndConsent(agent, uid, 'sso@ong.ro');

    const again = () =>
      agent
        .get('/oidc/auth')
        .set('X-Forwarded-For', ip())
        .query({
          client_id: 'vic',
          redirect_uri: REDIRECT,
          response_type: 'code',
          scope: 'openid',
          state: 's2',
          code_challenge: b64url(
            createHash('sha256').update('v'.repeat(43)).digest(),
          ),
          code_challenge_method: 'S256',
        });
    const mails = testApp.mailbox.sent.length;
    const sso = await again();
    // Never straight back on the OIDC session alone (N6): the interaction page decides.
    expect(sso.headers.location).toMatch(
      /^https:\/\/app\.ngohub\.test\/interaction\//,
    );
    const resumed = await finishAs(agent, sso, await bearerOf(agent));
    expect(
      new URL(resumed.headers.location).searchParams.get('code'),
    ).toBeTruthy();
    expect(testApp.mailbox.sent.length).toBe(mails);

    // JSON only (a cross-site form cannot end the session).
    await agent
      .post('/interaction/session/end')
      .set('X-Forwarded-For', ip())
      .type('form')
      .send('a=b')
      .expect(400);
    await agent
      .post('/interaction/session/end')
      .set('X-Forwarded-For', ip())
      .send({})
      .expect(204);

    expect((await again()).headers.location).toMatch(
      /^https:\/\/app\.ngohub\.test\/interaction\//,
    );
  });

  it('SSO survives a revoked grant and asks for no consent when more scopes are requested', async () => {
    await seedUser('grant@ong.ro');
    const { agent, verifier, auth } = await authorize(
      'grant@ong.ro',
      'vic',
      REDIRECT,
      'openid',
    );
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const resumed = await loginAndConsent(agent, uid, 'grant@ong.ro');
    const code = new URL(resumed.headers.location).searchParams.get('code');
    await exchange(agent, code, verifier).expect(200);
    // Replaying the code revokes the grant; the OIDC session still remembers its id.
    await exchange(agent, code, verifier).expect(400);

    const again = async (scope: string) => {
      const v = b64url(randomBytes(32));
      const res = await agent
        .get('/oidc/auth')
        .set('X-Forwarded-For', ip())
        .query({
          client_id: 'vic',
          redirect_uri: REDIRECT,
          response_type: 'code',
          scope,
          state: 's3',
          nonce: 'n3',
          code_challenge: b64url(createHash('sha256').update(v).digest()),
          code_challenge_method: 'S256',
        })
        .then(async (first) => finishAs(agent, first, await bearerOf(agent)));
      // A first-party client never lands on a consent step NGO Hub cannot show.
      expect(res.headers.location).toMatch(
        /^https:\/\/vic\.test\/login\/ngohub\/callback\?/,
      );
      return {
        code: new URL(res.headers.location).searchParams.get('code'),
        v,
      };
    };

    await again('openid');
    const wider = await again('openid email organization');
    const token = await exchange(agent, wider.code, wider.v).expect(200);
    const me = await request(testApp.app.getHttpServer())
      .get('/oidc/me')
      .set('Authorization', `Bearer ${token.body.access_token}`)
      .expect(200);
    expect(me.body.email).toBe('grant@ong.ro');
  });

  it('prompt=consent from a first-party client: login, then consent, both finished by the NGO Hub user; consent only by the session owner', async () => {
    await seedUser('consent@ong.ro');
    await seedUser('other@ong.ro');
    const first = await authorize('consent@ong.ro');
    const firstUid = new URL(first.auth.headers.location).pathname
      .split('/')
      .pop();
    await loginAndConsent(first.agent, firstUid, 'consent@ong.ro');
    const agent = first.agent;

    const auth = await agent
      .get('/oidc/auth')
      .set('X-Forwarded-For', ip())
      .query({
        client_id: 'vic',
        redirect_uri: REDIRECT,
        response_type: 'code',
        scope: 'openid email',
        state: 's4',
        prompt: 'consent',
        code_challenge: b64url(
          createHash('sha256').update('w'.repeat(43)).digest(),
        ),
        code_challenge_method: 'S256',
      });
    // N6: the login step comes first, finished by this browser's NGO Hub session.
    const loginUid = new URL(auth.headers.location).pathname.split('/').pop();
    expect(
      (await agent.get(`/interaction/${loginUid}`).expect(200)).body.prompt,
    ).toBe('login');
    const own = await bearerOf(agent);
    const loggedIn = await agent
      .post(`/interaction/${loginUid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${own}`)
      .expect(200);
    const toConsent = await agent
      .get(pathOf(loggedIn.body.redirectTo))
      .set('X-Forwarded-For', ip());
    const uid = new URL(toConsent.headers.location).pathname.split('/').pop();
    const details = await agent.get(`/interaction/${uid}`).expect(200);
    expect(details.body.prompt).toBe('consent');

    const bearerFor = async (email: string) => {
      const other = request.agent(testApp.app.getHttpServer());
      await other
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email })
        .expect(200);
      const { body } = await other
        .post('/auth/login-link')
        .set('X-Forwarded-For', ip())
        .send({ token: linkFrom(testApp.mailbox.last(email)) })
        .expect(200);
      return body.accessToken as string;
    };

    // Another NGO Hub account cannot finish the consent of this browser's OIDC session.
    await agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${await bearerFor('other@ong.ro')}`)
      .expect(403);

    // The session's own user, from this browser's NGO Hub session.
    const done = await agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${own}`)
      .expect(200);
    const resumed = await agent
      .get(pathOf(done.body.redirectTo))
      .set('X-Forwarded-For', ip());
    expect(
      new URL(resumed.headers.location).searchParams.get('code'),
    ).toBeTruthy();
  });

  it('client-initiated logout: our confirm page with a session; CSP-allowed auto-submit without', async () => {
    await seedUser('out@ong.ro');
    const { agent, auth } = await authorize('out@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    await loginAndConsent(agent, uid, 'out@ong.ro');

    const withSession = await agent
      .get('/oidc/session/end')
      .set('X-Forwarded-For', ip())
      .query({ client_id: 'vic' })
      .expect(200);
    expect(withSession.text).toContain('Vrei să te deconectezi din NGO Hub?');
    expect(withSession.text).not.toMatch(/<script/i);

    // No session: the library confirms by itself with an inline script whose
    // hash it adds to helmet's CSP header, so the browser runs it.
    const noSession = await request(testApp.app.getHttpServer())
      .get('/oidc/session/end')
      .set('X-Forwarded-For', ip())
      .query({ client_id: 'vic' })
      .expect(200);
    expect(noSession.headers['content-security-policy']).toMatch(/'sha256-/);
    // The redirect after an auto-submitted form goes to the client: no form-action limit here.
    expect(noSession.headers['content-security-policy']).not.toMatch(
      /form-action/,
    );
  });

  it('oidc:export-orgs lists active organizations with id, CUI, name and contacts', async () => {
    const general = async (name: string, cui: string) =>
      (
        await ds.query(
          `INSERT INTO organization_general (name, alias, type, email, phone, year_created, cui, contact_person, address, city_id, county_id)
           VALUES ($1, $1, 'association', $2, $3, 2010, $4, '{}', 'Str. 1', 1, 53) RETURNING id`,
          [name, `${cui}@ong.ro`, `+4070${cui}`, cui],
        )
      )[0].id;
    const [active] = await ds.query(
      `INSERT INTO organization (status, organization_general_id) VALUES ('active', $1) RETURNING id`,
      [await general('Activa', '1111111')],
    );
    await ds.query(
      `INSERT INTO organization (status, organization_general_id) VALUES ('restricted', $1)`,
      [await general('Restrictionata', '2222222')],
    );

    expect(await exportOrganizations(ds)).toEqual([
      {
        id: active.id,
        cui: '1111111',
        name: 'Activa',
        email: '1111111@ong.ro',
        phone: '+40701111111',
      },
    ]);
  });

  describe('super admin: the OIDC client of an application (O15)', () => {
    const tokenFor = async (email: string, role: string): Promise<string> => {
      await ds.query(
        `INSERT INTO "user" (name, email, phone, role, status) VALUES ('Super', $1, '+40700000099', $2, 'active')`,
        [email, role],
      );
      const agent = request.agent(testApp.app.getHttpServer());
      await agent
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email })
        .expect(200);
      const { body } = await agent
        .post('/auth/login-link')
        .set('X-Forwarded-For', ip())
        .send({ token: linkFrom(testApp.mailbox.last(email)) })
        .expect(200);
      return body.accessToken;
    };
    const application = async (): Promise<number> =>
      (
        await ds.query(
          `INSERT INTO application (name, type, short_description, description, website)
           VALUES ('VIC', 'simple', 'scurt', 'lung', 'https://vic.test') RETURNING id`,
        )
      )[0].id;
    const api = (token: string) => {
      const server = testApp.app.getHttpServer();
      return {
        get: (url: string) =>
          request(server)
            .get(url)
            .set('X-Forwarded-For', ip())
            .set('Authorization', `Bearer ${token}`),
        post: (url: string) =>
          request(server)
            .post(url)
            .set('X-Forwarded-For', ip())
            .set('Authorization', `Bearer ${token}`),
      };
    };
    const body = {
      clientId: 'vic-app',
      redirectUris: [REDIRECT],
      scopes: ['openid', 'email', 'profile', 'organization'],
      firstParty: true,
    };

    beforeEach(async () => {
      await truncate(ds, ['application']);
    });

    it('creates the client once and shows its secret once; the secret works; rotating replaces it', async () => {
      const id = await application();
      const sa = api(await tokenFor('super@ngohub.ro', 'super-admin'));

      expect(
        (await sa.get(`/application/${id}/oidc-client`).expect(200)).body,
      ).toEqual({ client: null });

      const created = await sa
        .post(`/application/${id}/oidc-client`)
        .send(body)
        .expect(201);
      expect(created.body.clientId).toBe('vic-app');
      expect(created.body.clientSecret).toMatch(/^[\w-]{43}$/);

      const shown = await sa.get(`/application/${id}/oidc-client`).expect(200);
      expect(shown.body.client).toMatchObject({
        clientId: 'vic-app',
        redirectUris: [REDIRECT],
        scopes: body.scopes,
        firstParty: true,
        status: 'active',
      });
      expect(JSON.stringify(shown.body)).not.toContain(
        created.body.clientSecret,
      );

      await sa.post(`/application/${id}/oidc-client`).send(body).expect(409);

      const rotated = await sa
        .post(`/application/${id}/oidc-client/rotate-secret`)
        .expect(201);
      expect(rotated.body.clientSecret).not.toBe(created.body.clientSecret);

      // The new secret is the one the token endpoint accepts. The client
      // belongs to the application, so Ana's organization must have added it.
      const anaId = await seedUser('ana@ong.ro');
      await ds.query(
        `INSERT INTO ong_application (organization_id, application_id, status)
         SELECT organization_id, $2, 'active' FROM "user" WHERE id = $1`,
        [anaId, id],
      );
      const flow = await authorize('ana@ong.ro', 'vic-app');
      const uid = new URL(flow.auth.headers.location).pathname.split('/').pop();
      const back = await loginAndConsent(flow.agent, uid, 'ana@ong.ro');
      const code = new URL(back.headers.location).searchParams.get('code');
      await exchange(flow.agent, code, flow.verifier, created.body.clientSecret)
        .auth('vic-app', created.body.clientSecret)
        .expect(401);
      testApp.mailbox.clear();
      await testApp.flushRedis();
      const flow2 = await authorize('ana@ong.ro', 'vic-app');
      const uid2 = new URL(flow2.auth.headers.location).pathname
        .split('/')
        .pop();
      const back2 = await loginAndConsent(flow2.agent, uid2, 'ana@ong.ro');
      const code2 = new URL(back2.headers.location).searchParams.get('code');
      await exchange(flow2.agent, code2, flow2.verifier)
        .auth('vic-app', rotated.body.clientSecret)
        .expect(200);
    });

    it('refuses invalid redirect URIs, unknown scopes, missing applications and non super admins', async () => {
      const id = await application();
      const sa = api(await tokenFor('super@ngohub.ro', 'super-admin'));

      for (const uri of [
        'http://vic.test/cb',
        'https://vic.test/cb#x',
        'not a url',
      ]) {
        await sa
          .post(`/application/${id}/oidc-client`)
          .send({ ...body, redirectUris: [uri] })
          .expect(400);
      }
      await sa
        .post(`/application/${id}/oidc-client`)
        .send({ ...body, scopes: ['openid', 'offline_access'] })
        .expect(400);
      await sa.get(`/application/999999/oidc-client`).expect(404);

      const admin = api(await tokenFor('admin@ong.ro', 'admin'));
      await admin.get(`/application/${id}/oidc-client`).expect(403);
      await admin.post(`/application/${id}/oidc-client`).send(body).expect(403);
    });
  });

  it('cleanup removes expired OIDC rows and old ended tokens, keeps live ones', async () => {
    await ds.query(
      `INSERT INTO oidc_payload (kind, id, payload, expires_at) VALUES
       ('Interaction', 'old', '{}', now() - interval '1 minute'),
       ('Interaction', 'live', '{}', now() + interval '5 minutes')`,
    );
    const result = await testApp.app.get(OidcCleanupService).run();
    expect(result.oidc).toBe(1);
    const rows = await ds.query(`SELECT id FROM oidc_payload`);
    expect(rows.map((r) => r.id)).toEqual(['live']);
  });

  it('CORS: the app origin with credentials, no other origin', async () => {
    const server = testApp.app.getHttpServer();
    const ok = await request(server)
      .options('/interaction/x/login')
      .set('Origin', 'https://app.ngohub.test')
      .set('Access-Control-Request-Method', 'POST');
    expect(ok.headers['access-control-allow-origin']).toBe(
      'https://app.ngohub.test',
    );
    expect(ok.headers['access-control-allow-credentials']).toBe('true');

    const evil = await request(server)
      .options('/interaction/x/login')
      .set('Origin', 'https://evil.test')
      .set('Access-Control-Request-Method', 'POST');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('auth_event journals logins, failures and provider events, without emails or secrets (O14)', async () => {
    const userId = await seedUser('log@ong.ro');
    const { agent, verifier, auth } = await authorize('log@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const resumed = await loginAndConsent(agent, uid, 'log@ong.ro');
    const code = new URL(resumed.headers.location).searchParams.get('code');
    await exchange(agent, code, verifier).expect(200);
    await exchange(agent, code, verifier).expect(400); // replay
    await request(testApp.app.getHttpServer())
      .post('/auth/login-link')
      .set('X-Forwarded-For', ip())
      .send({ token: 'x'.repeat(43) })
      .expect(400);
    await new Promise((r) => setTimeout(r, 100)); // provider events are fire-and-forget

    const rows = await ds.query(
      `SELECT type, user_id, client_id, reason FROM auth_event ORDER BY id`,
    );
    const types = rows.map((r) => r.type);
    expect(types).toEqual(
      expect.arrayContaining([
        'login.requested',
        'login.succeeded',
        'oidc.interaction.ended',
        'oidc.grant.succeeded',
        'oidc.grant.failed',
        'login.failed',
      ]),
    );
    expect(rows.find((r) => r.type === 'login.succeeded')).toMatchObject({
      user_id: userId,
      reason: 'link:login',
    });
    expect(rows.find((r) => r.type === 'oidc.grant.succeeded')).toMatchObject({
      user_id: userId,
      client_id: 'vic',
    });
    expect(rows.find((r) => r.type === 'oidc.grant.failed')).toMatchObject({
      client_id: 'vic',
      reason: 'invalid_grant',
    });
    expect(rows.find((r) => r.type === 'login.failed')).toMatchObject({
      user_id: null,
      reason: 'link:AUTH_005',
    });

    const dump = JSON.stringify(await ds.query(`SELECT * FROM auth_event`));
    expect(dump).not.toContain('@');
    expect(dump).not.toContain(code);
    expect(dump).not.toContain(clientSecret);
  });

  it('wrong client secret is refused', async () => {
    await seedUser('bob@ong.ro');
    const { agent, verifier, auth } = await authorize('bob@ong.ro');
    const uid = new URL(auth.headers.location).pathname.split('/').pop();
    const resumed = await loginAndConsent(agent, uid, 'bob@ong.ro');
    const code = new URL(resumed.headers.location).searchParams.get('code');
    const res = await exchange(agent, code, verifier, 'wrong-secret').expect(
      401,
    );
    expect(res.body.error).toBe('invalid_client');
  });

  it('localhost redirect URIs are ignored unless OIDC_ALLOW_LOCALHOST_REDIRECTS=true', async () => {
    const { auth } = await authorize(
      'x@ong.ro',
      'vic',
      'http://localhost:5173/login/ngohub/callback',
    );
    expect(auth.status).toBe(400);
    // A page for the person in the browser: the code, never the request's parameters.
    expect(auth.headers['content-type']).toMatch(/text\/html/);
    expect(auth.text).toContain('<code>invalid_redirect_uri</code>');
    expect(auth.text).not.toContain('localhost:5173');
  });

  it('unknown or disabled clients are refused', async () => {
    const unknown = (await authorize('x@ong.ro', 'nope')).auth;
    expect(unknown.status).toBe(400);
    expect(unknown.text).toContain('<code>invalid_client</code>');
    expect(unknown.text).not.toContain('nope');
    await ds.query(`UPDATE oidc_client SET status = 'disabled'`);
    expect((await authorize('x@ong.ro')).auth.text).toContain(
      '<code>invalid_client</code>',
    );
  });

  it('the client secret is stored sealed, never in clear', async () => {
    const [{ client_secret_enc }] = await ds.query(
      `SELECT client_secret_enc FROM oidc_client`,
    );
    expect(client_secret_enc).toMatch(/^v1\./);
    expect(client_secret_enc).not.toContain(clientSecret);
  });

  it('rate limits the provider per IP', async () => {
    const server = testApp.app.getHttpServer();
    const statuses = [];
    for (let i = 0; i < 125; i++) {
      statuses.push(
        (
          await request(server)
            .get('/.well-known/openid-configuration')
            .set('X-Forwarded-For', '10.9.9.9')
        ).status,
      );
    }
    expect(statuses.slice(0, 120).every((s) => s === 200)).toBe(true);
    expect(statuses.slice(120)).toEqual([429, 429, 429, 429, 429]);
  });
});
