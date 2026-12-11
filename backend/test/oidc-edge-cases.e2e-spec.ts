// OIDC settings must be in the environment before AppModule is compiled.
process.env.OIDC_ISSUER = 'http://localhost:3001';
process.env.OIDC_INTERACTION_URL = 'https://app.ngohub.test/interaction';

import { createTestApp, TestApp } from './utils/test-app';
import { createHash, randomBytes } from 'crypto';
import { getQueueToken } from '@nestjs/bull';
import { Queue } from 'bull';
import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { QUEUES } from 'src/common/constants/queues.constants';
import { OidcClientService } from 'src/modules/oidc/services/oidc-client.service';
import { UserService } from 'src/modules/user/services/user.service';
import { OrganizationService } from 'src/modules/organization/services/organization.service';
import { AuthMigrationService } from 'src/modules/authentication/services/auth-migration.service';
import { UserEmailLowerUnique1795620000001 } from 'src/migrations/1795620000001-UserEmailLowerUnique';
import { truncate } from './utils/test-data-source';

/**
 * Edge cases of NGO Hub's own login as an OIDC provider (Part 2 of the
 * NGO Hub SSO edge-case test list, N1–N11). Helpers copied from oidc-sso.e2e-spec.ts.
 * Cases already covered elsewhere are not repeated; see the comments.
 */

type Agent = ReturnType<typeof request.agent>;
const REDIRECT = 'https://vic.test/login/ngohub/callback';
const b64url = (b: Buffer) => b.toString('base64url');
const pathOf = (url: string) => {
  const u = new URL(url, 'http://localhost:3001');
  return u.pathname + u.search;
};
const linkFrom = (email: any): string =>
  new URL(email.context.cta.link).searchParams.get('token');
const uidOf = (res: request.Response) =>
  new URL(res.headers.location).pathname.split('/').pop();
const waitFor = async (check: () => boolean | Promise<boolean>, ms = 5000) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error('timed out');
};

describe('OIDC edge cases (N1–N11)', () => {
  let testApp: TestApp;
  let ds: DataSource;
  let clientSecret: string;
  let counter = 0;
  const ip = () => `10.4.${Math.floor(++counter / 250) % 250}.${counter % 250}`;
  const server = () => testApp.app.getHttpServer();

  const seedOrg = async (status = 'active') => {
    const [{ id }] = await ds.query(
      `INSERT INTO organization (status) VALUES ($1) RETURNING id`,
      [status],
    );
    return id as number;
  };

  const seedUser = async (
    email: string,
    opts: {
      status?: string;
      role?: string;
      orgId?: number | null;
      cognitoId?: string;
    } = {},
  ) => {
    const orgId =
      opts.orgId === undefined ? await seedOrg() : opts.orgId ?? null;
    const [{ id }] = await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id, cognito_id)
       VALUES ('Ana Pop', $1, '+40700000000', $2, $3, $4, $5) RETURNING id`,
      [
        email,
        opts.role ?? 'admin',
        opts.status ?? 'active',
        orgId,
        opts.cognitoId ?? null,
      ],
    );
    return { userId: id as number, orgId };
  };

  /** Starts an authorization request in `agent` (a new browser by default). */
  const authorize = async (
    agent: Agent = request.agent(server()),
    extra: Record<string, string> = {},
  ) => {
    const verifier = b64url(randomBytes(32));
    const auth = await agent
      .get('/oidc/auth')
      .set('X-Forwarded-For', ip())
      .query({
        client_id: 'vic',
        redirect_uri: REDIRECT,
        response_type: 'code',
        scope: 'openid email profile',
        state: 'st',
        nonce: 'nn',
        code_challenge: b64url(createHash('sha256').update(verifier).digest()),
        code_challenge_method: 'S256',
        ...extra,
      });
    return { agent, verifier, auth };
  };

  /** NGO Hub login with the emailed link in `agent`; returns the access token. */
  const loginByLink = async (
    agent: Agent,
    email: string,
    body: Record<string, string> = {},
  ) => {
    await agent
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email, ...body })
      .expect(200);
    const { body: session } = await agent
      .post('/auth/login-link')
      .set('X-Forwarded-For', ip())
      .send({ token: linkFrom(testApp.mailbox.last(email)) })
      .expect(200);
    return session.accessToken as string;
  };

  const finishInteraction = (agent: Agent, uid: string, accessToken: string) =>
    agent
      .post(`/interaction/${uid}/login`)
      .set('X-Forwarded-For', ip())
      .set('Authorization', `Bearer ${accessToken}`);

  const resume = (agent: Agent, redirectTo: string) =>
    agent.get(pathOf(redirectTo)).set('X-Forwarded-For', ip());

  const exchange = (agent: Agent, code: string, verifier: string) =>
    agent
      .post('/oidc/token')
      .set('X-Forwarded-For', ip())
      .auth('vic', clientSecret)
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        redirect_uri: REDIRECT,
        code_verifier: verifier,
      });

  const me = (accessToken: string) =>
    request(server())
      .get('/oidc/me')
      .set('Authorization', `Bearer ${accessToken}`);

  /** A full SSO flow for `email` in `agent`: login by link, finish, exchange, /oidc/me. */
  const sso = async (agent: Agent, email: string) => {
    const { verifier, auth } = await authorize(agent);
    const uid = uidOf(auth);
    const token = await loginByLink(agent, email);
    const login = await finishInteraction(agent, uid, token).expect(200);
    const back = await resume(agent, login.body.redirectTo);
    const code = new URL(back.headers.location).searchParams.get('code');
    const tokens = await exchange(agent, code, verifier).expect(200);
    return (await me(tokens.body.access_token).expect(200)).body;
  };

  const oidcRows = async (accountId: number) =>
    (
      await ds.query(
        `SELECT count(*)::int AS count FROM oidc_payload WHERE account_id = $1`,
        [String(accountId)],
      )
    )[0].count as number;

  beforeAll(async () => {
    testApp = await createTestApp();
    ds = testApp.dataSource;
  });

  afterAll(async () => {
    await testApp?.app.get(AuthMigrationService).drop();
    await testApp?.close();
  });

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
      'application',
    ]);
    ({ clientSecret } = await testApp.app.get(OidcClientService).create({
      clientId: 'vic',
      redirectUris: [REDIRECT],
      firstParty: true,
      scopes: ['openid', 'email', 'profile', 'organization'],
    }));
  });

  // ---------------------------------------------------------------- N6 (fixed)
  it("N6: another person's OIDC session left in the browser: the interaction is shown, and B's NGO Hub login decides", async () => {
    const { userId: aId } = await seedUser('a@ong.ro');
    const { userId: bId } = await seedUser('b@ong.ro');
    const jar = request.agent(server());

    expect((await sso(jar, 'a@ong.ro')).sub).toBe(String(aId));

    // A's NGO Hub login ends without the logout call (/interaction/session/end):
    // A's refresh cookie is dropped, the issuer cookies (_session) stay.
    jar.jar.setCookie('ngohub_refresh=; Path=/auth/web; Max-Age=0');
    testApp.mailbox.clear();
    await testApp.flushRedis();
    const bToken = await loginByLink(jar, 'b@ong.ro');
    const bSession = await request(server())
      .get('/profile')
      .set('Authorization', `Bearer ${bToken}`)
      .expect(200);
    expect(bSession.body.id).toBe(bId); // B is the one logged in to NGO Hub

    // New authorization request, no prompt=login: A's leftover OIDC session is not enough on its own
    // (oidc.provider-factory.ts, ngohub_session check), the interaction page is shown.
    const { verifier, auth } = await authorize(jar);
    expect(auth.status).toBe(303);
    expect(auth.headers.location).toMatch(
      /^https:\/\/app\.ngohub\.test\/interaction\//,
    );
    // The SPA finishes it with the browser's NGO Hub session: B. The library first ends A's OIDC
    // session with its auto-submitted form, then goes on (a browser follows both on its own).
    const login = await finishInteraction(jar, uidOf(auth), bToken).expect(200);
    let back = await resume(jar, login.body.redirectTo);
    const trail: string[] = [];
    for (
      let i = 0;
      i < 6 &&
      !(back.status === 303 && back.headers.location?.startsWith(REDIRECT));
      i++
    ) {
      if (back.status === 200 && /<form method="post"/.test(back.text)) {
        const action = back.text.match(/action="([^"]+)"/)[1];
        const fields = Object.fromEntries(
          [...back.text.matchAll(/name="([^"]+)" value="([^"]*)"/g)].map(
            (m) => [m[1], m[2]],
          ),
        );
        trail.push(`POST ${new URL(action, 'https://x').pathname}`);
        back = await jar
          .post(new URL(action, 'https://x').pathname)
          .set('X-Forwarded-For', ip())
          .type('form')
          .send(fields);
      } else if ([302, 303].includes(back.status)) {
        trail.push(
          `GET ${new URL(back.headers.location, 'https://x').pathname}`,
        );
        back = await resume(jar, back.headers.location);
      } else break;
    }
    expect(trail[0]).toBe('POST /oidc/session/end/confirm');
    const tokens = await exchange(
      jar,
      new URL(back.headers.location).searchParams.get('code'),
      verifier,
    ).expect(200);
    const claims = (await me(tokens.body.access_token).expect(200)).body;
    expect(claims.sub).toBe(String(bId));
    expect(claims.email).toBe('b@ong.ro');
  });

  // ---------------------------------------------------------------- N1
  it('N1: an invited (pending) user whose first login happens inside the VIC flow, with the code', async () => {
    const { userId } = await seedUser('nou@ong.ro', { status: 'pending' });
    const { agent, verifier, auth } = await authorize();
    const uid = uidOf(auth);

    await agent
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email: 'nou@ong.ro', interaction: uid })
      .expect(200);
    const code = testApp.mailbox.last('nou@ong.ro').context.code;
    expect(code).toMatch(/^\d{6}$/);
    const { body: session } = await agent
      .post('/auth/login-code')
      .set('X-Forwarded-For', ip())
      .send({ email: 'nou@ong.ro', code })
      .expect(200);

    const login = await finishInteraction(
      agent,
      uid,
      session.accessToken,
    ).expect(200);
    expect(login.body.denied).toBeUndefined();
    const back = await resume(agent, login.body.redirectTo).expect(303);
    const tokens = await exchange(
      agent,
      new URL(back.headers.location).searchParams.get('code'),
      verifier,
    ).expect(200);
    expect((await me(tokens.body.access_token).expect(200)).body).toEqual({
      sub: String(userId),
      email: 'nou@ong.ro',
      email_verified: true,
      name: 'Ana Pop',
    });
    const [{ status }] = await ds.query(
      `SELECT status FROM "user" WHERE id = $1`,
      [userId],
    );
    expect(status).toBe('active');
  });

  // ---------------------------------------------------------------- N2
  it('N2: a Cognito-era user without a login record: the flow completes, an identity appears with the legacy username', async () => {
    const { userId } = await seedUser('vechi@ong.ro', {
      cognitoId: 'cog-vechi',
    });
    const claims = await sso(request.agent(server()), 'vechi@ong.ro');
    expect(claims).toMatchObject({
      sub: String(userId),
      email_verified: true,
    });
    const rows = await ds.query(
      `SELECT legacy_cognito_username, email_verified_at FROM auth_identity WHERE user_id = $1`,
      [userId],
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].legacy_cognito_username).toBe('cog-vechi');
    expect(rows[0].email_verified_at).toBeTruthy();
  });

  // ---------------------------------------------------------------- N3
  it('N3: a super admin (no organization) logs in to NGO Hub but is denied by the interaction', async () => {
    await seedUser('super@ngohub.ro', { role: 'super-admin', orgId: null });
    const { agent, auth } = await authorize();
    const uid = uidOf(auth);
    const token = await loginByLink(agent, 'super@ngohub.ro');
    const login = await finishInteraction(agent, uid, token).expect(200);
    // its own reason, not "user or organization inactive"
    expect(login.body.denied).toBe('no_organization');
    const back = await resume(agent, login.body.redirectTo).expect(303);
    const cb = new URL(back.headers.location);
    expect(cb.origin + cb.pathname).toBe(REDIRECT);
    expect(cb.searchParams.get('error')).toBe('access_denied');
    expect(cb.searchParams.get('code')).toBeNull();
  });

  // ---------------------------------------------------------------- N4
  // own-auth.e2e-spec.ts "restricted user: no email on request ..." covers the
  // plain request; this adds the interaction and the restricted-organization variant.
  it('N4: a restricted user, or a user of a restricted organization, asking from an interaction: same answer, no email', async () => {
    await seedUser('ok@ong.ro');
    await seedUser('rest@ong.ro', { status: 'restricted' });
    await seedUser('orgrest@ong.ro', { orgId: await seedOrg('restricted') });
    const { agent, auth } = await authorize();
    const uid = uidOf(auth);
    const ask = (email: string) =>
      agent
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email, interaction: uid })
        .expect(200);

    const ok = await ask('ok@ong.ro');
    const restricted = await ask('rest@ong.ro');
    const orgRestricted = await ask('orgrest@ong.ro');
    expect(Object.keys(restricted.body)).toEqual(Object.keys(ok.body));
    expect(Object.keys(orgRestricted.body)).toEqual(Object.keys(ok.body));
    expect(testApp.mailbox.sent.map((m) => m.to)).toEqual(['ok@ong.ro']);
  });

  // ---------------------------------------------------------------- N5
  it('N5: delete and re-create with the same email gives a new subject; no OIDC rows left for the old one', async () => {
    const { orgId } = await seedUser('admin@ong.ro');
    const { userId: oldId } = await seedUser('ion@ong.ro', {
      role: 'employee',
      orgId,
    });
    const first = await sso(request.agent(server()), 'ion@ong.ro');
    expect(first.sub).toBe(String(oldId));
    expect(await oidcRows(oldId)).toBeGreaterThan(0);

    testApp.mailbox.clear();
    await testApp.flushRedis();
    const adminToken = await loginByLink(
      request.agent(server()),
      'admin@ong.ro',
    );
    await request(server())
      .delete(`/user/${oldId}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    expect(await oidcRows(oldId)).toBe(0);

    const { userId: newId } = await seedUser('ion@ong.ro', {
      role: 'employee',
      orgId,
    });
    testApp.mailbox.clear();
    await testApp.flushRedis();
    const second = await sso(request.agent(server()), 'ion@ong.ro');
    expect(second.sub).toBe(String(newId));
    expect(second.sub).not.toBe(first.sub);
    expect(await oidcRows(oldId)).toBe(0);
  });

  // ---------------------------------------------------------------- N7
  it('N7: organization restricted: the next request asks for a login, which is refused; restored, SSO works again', async () => {
    const { userId, orgId } = await seedUser('org@ong.ro');
    const jar = request.agent(server());
    await sso(jar, 'org@ong.ro');
    testApp.mailbox.clear();
    await testApp.flushRedis(); // the per-email limit (1/min)
    const oldToken = await loginByLink(jar, 'org@ong.ro');
    testApp.mailbox.clear();
    await testApp.flushRedis();

    await testApp.app.get(OrganizationService).restrict(orgId);
    await waitFor(async () => (await oidcRows(userId)) === 0); // async listener

    const { auth } = await authorize(jar);
    expect(auth.headers.location).toMatch(
      /^https:\/\/app\.ngohub\.test\/interaction\//,
    );
    const uid = uidOf(auth);
    // No email for a restricted organization, so no new login is possible...
    await jar
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email: 'org@ong.ro', interaction: uid })
      .expect(200);
    expect(testApp.mailbox.sent).toHaveLength(0);
    // ...and the NGO Hub refresh no longer works.
    await jar
      .post('/auth/web/refresh')
      .set('X-Forwarded-For', ip())
      .expect(401);
    // An access token from before the restriction cannot finish the interaction.
    const late = await finishInteraction(jar, uid, oldToken);
    // Stopped by the API guard before the controller: 403 ORG_020.
    expect(late.status).toBe(403);
    expect(late.body.code).toBe('ORG_020');

    // Restored (super admin: PATCH /organization/:id/activate → activate()).
    await testApp.app.get(OrganizationService).activate(orgId);
    await testApp.flushRedis(); // the per-email limit counted the refused request
    const claims = await sso(request.agent(server()), 'org@ong.ro');
    expect(claims.sub).toBe(String(userId));
  });

  // ---------------------------------------------------------------- N8
  it('N8: a restricted user restored: the login email is sent again and works; nothing tells them', async () => {
    const { userId } = await seedUser('rita@ong.ro');
    const users = testApp.app.get(UserService);
    await users.restrictAccess([userId]);
    await request(server())
      .post('/auth/web/login/request')
      .set('X-Forwarded-For', ip())
      .send({ email: 'rita@ong.ro' })
      .expect(200);
    expect(testApp.mailbox.sent).toHaveLength(0);

    await testApp.flushRedis();
    await users.restoreAccess([userId]);
    expect(testApp.mailbox.sent).toHaveLength(0); // no "you were restored" email

    const claims = await sso(request.agent(server()), 'rita@ong.ro');
    expect(claims.sub).toBe(String(userId));
  });

  // ---------------------------------------------------------------- N9
  describe('N9: migration', () => {
    // Covered elsewhere, not repeated:
    // - identity at the first request for a user created after auth:migrate:
    //   own-auth.e2e-spec.ts (every seed there has no identity; "login with the
    //   link: ... PENDING → ACTIVE") and N2 above;
    // - pending Cognito invitee: auth-migrate.e2e-spec.ts "release sends one
    //   transition email per user, whose link logs in (and activates PENDING)";
    // - restricted between migration and release: auth-migrate.e2e-spec.ts
    //   "restricted users, and users of restricted NGOs, get an identity but no transition email".
    let migration: AuthMigrationService;
    let queue: Queue;

    beforeAll(() => {
      migration = testApp.app.get(AuthMigrationService);
      queue = testApp.app.get<Queue>(getQueueToken(QUEUES.AUTH_TRANSITION));
    });
    beforeEach(() => migration.drop());

    const expireTokensOf = (userId: number) =>
      ds.query(
        `UPDATE auth_token SET expires_at = now() - interval '1 minute'
         WHERE identity_id = (SELECT id FROM auth_identity WHERE user_id = $1)`,
        [userId],
      );

    it('"send me a new link" from an expired transition link: an invite while pending, a login once logged in', async () => {
      const orgId = await seedOrg();
      const { userId: pendingId } = await seedUser('p@ong.ro', {
        status: 'pending',
        orgId,
        cognitoId: 'cog-p',
      });
      const { userId: activeId } = await seedUser('a@ong.ro', {
        orgId,
        cognitoId: 'cog-a',
      });
      await migration.migrate({ dryRun: false });
      await migration.release();
      await waitFor(() => testApp.mailbox.sent.length === 2);
      const pendingLink = linkFrom(testApp.mailbox.last('p@ong.ro'));
      const activeLink = linkFrom(testApp.mailbox.last('a@ong.ro'));
      // a@ong.ro has logged in since (another way), p@ong.ro has not.
      await loginByLink(request.agent(server()), 'a@ong.ro');
      await expireTokensOf(pendingId);
      await expireTokensOf(activeId);
      testApp.mailbox.clear();
      await testApp.flushRedis();

      await request(server())
        .post('/auth/login-link')
        .send({ token: pendingLink })
        .expect(400);
      await request(server())
        .post(`/auth/token/${pendingLink}/resend`)
        .expect(204);
      await request(server())
        .post(`/auth/token/${activeLink}/resend`)
        .expect(204);

      expect(testApp.mailbox.last('p@ong.ro').subject).toBe(
        'Invitație în NGO Hub',
      );
      const login = testApp.mailbox.last('a@ong.ro');
      expect(login.subject).not.toBe('Invitație în NGO Hub');
      expect(login.context.code).toMatch(/^\d{6}$/);
      // The new invite logs the pending user in and activates them.
      await request(server())
        .post('/auth/login-link')
        .send({ token: linkFrom(testApp.mailbox.last('p@ong.ro')) })
        .expect(200);
      const [{ status }] = await ds.query(
        `SELECT status FROM "user" WHERE id = $1`,
        [pendingId],
      );
      expect(status).toBe('active');
    });

    it('a user deleted between the migration and the release gets no email', async () => {
      const orgId = await seedOrg();
      await seedUser('ramane@ong.ro', { orgId, cognitoId: 'cog-r' });
      const { userId: goneId } = await seedUser('sters@ong.ro', {
        orgId,
        cognitoId: 'cog-s',
      });
      await migration.migrate({ dryRun: false });
      await ds.query(`DELETE FROM "user" WHERE id = $1`, [goneId]);
      await migration.release();
      await waitFor(() => testApp.mailbox.sent.length === 1);
      await waitFor(async () => (await queue.getWaitingCount()) === 0);
      await new Promise((r) => setTimeout(r, 300));
      expect(testApp.mailbox.sent.map((m) => m.to)).toEqual(['ramane@ong.ro']);
    });

    it('two emails that differ only by case: the UserEmailLowerUnique migration refuses to run (and the index refuses the second)', async () => {
      const orgId = await seedOrg();
      await seedUser('Dup@ong.ro', { orgId });
      // The index the migration created refuses a case-variant today...
      await expect(seedUser('dup@ong.ro', { orgId })).rejects.toThrow(
        /user_email_lower_unique/,
      );

      // ...and the migration itself refuses to run while one exists. In a
      // transaction rolled back at the end, so the shared test schema is unchanged.
      const runner = ds.createQueryRunner();
      await runner.startTransaction();
      try {
        await runner.query(`DROP INDEX "user_email_lower_unique"`);
        await runner.query(
          `INSERT INTO "user" (name, email, phone, role, status, organization_id)
           VALUES ('Dup', 'dup@ong.ro', '+40700000009', 'admin', 'active', $1)`,
          [orgId],
        );
        await expect(
          new UserEmailLowerUnique1795620000001().up(runner),
        ).rejects.toThrow(/case-insensitive duplicate/);
      } finally {
        await runner.rollbackTransaction();
        await runner.release();
      }
      const [{ count }] = await ds.query(
        `SELECT count(*)::int AS count FROM pg_indexes WHERE indexname = 'user_email_lower_unique'`,
      );
      expect(count).toBe(1);
    });
  });

  // ---------------------------------------------------------------- N10
  it('N10: an expired interaction answers 404', async () => {
    const { agent, auth } = await authorize();
    const uid = uidOf(auth);
    await agent.get(`/interaction/${uid}`).expect(200);
    const updated = await ds.query(
      `UPDATE oidc_payload SET expires_at = now() - interval '1 second'
       WHERE kind = 'Interaction' AND id = $1 RETURNING id`,
      [uid],
    );
    expect(updated[0]).toHaveLength(1);
    await agent.get(`/interaction/${uid}`).expect(404);
  });

  // ---------------------------------------------------------------- N11
  it('N11: prompt=login finished with the emailed link (not the code): the login is newer than the interaction', async () => {
    const { userId } = await seedUser('link@ong.ro');
    const { agent, verifier, auth } = await authorize(undefined, {
      prompt: 'login',
    });
    const uid = uidOf(auth);
    expect((await agent.get(`/interaction/${uid}`)).body.freshLogin).toBe(true);
    const token = await loginByLink(agent, 'link@ong.ro', { interaction: uid });
    const login = await finishInteraction(agent, uid, token).expect(200);
    const back = await resume(agent, login.body.redirectTo).expect(303);
    const tokens = await exchange(
      agent,
      new URL(back.headers.location).searchParams.get('code'),
      verifier,
    ).expect(200);
    expect((await me(tokens.body.access_token).expect(200)).body.sub).toBe(
      String(userId),
    );
  });

  it('O15: a taken client ID is refused with a clear message, not the database error', async () => {
    const clients = testApp.app.get(OidcClientService);
    await expect(
      clients.create({ clientId: 'vic', redirectUris: [REDIRECT] }),
    ).rejects.toThrow('This client ID is already in use');
  });
  it('the NGO Hub logout (session/end from the SPA) is journaled as oidc.session.ended; nothing when there was no session', async () => {
    const { userId } = await seedUser('ana@ong.ro');
    const jar = request.agent(server());
    await sso(jar, 'ana@ong.ro');
    const end = () =>
      jar
        .post('/interaction/session/end')
        .set('X-Forwarded-For', ip())
        .set('Content-Type', 'application/json')
        .send({});
    await end().expect(204);
    await end().expect(204); // no session left: nothing more to record
    const rows = await ds.query(
      `SELECT user_id, reason FROM auth_event WHERE type = 'oidc.session.ended'`,
    );
    expect(rows).toEqual([{ user_id: userId, reason: 'ngohub_logout' }]);
  });

  it('a login request refused by the rate limit says so (alike for known and unknown emails), sends nothing, and is journaled for support', async () => {
    const { userId } = await seedUser('ana@ong.ro');
    const ask = (email: string) =>
      request(server())
        .post('/auth/web/login/request')
        .set('X-Forwarded-For', ip())
        .send({ email });
    await ask('ana@ong.ro').expect(200);
    const known = await ask('ana@ong.ro').expect(429); // 1 a minute
    expect(testApp.mailbox.sent).toHaveLength(1);
    await ask('nimeni@ong.ro').expect(200);
    const unknown = await ask('nimeni@ong.ro').expect(429);
    expect(known.body.code).toBe('AUTH_010');
    expect(unknown.body.code).toBe('AUTH_010');

    const rows = await ds.query(
      `SELECT user_id, reason FROM auth_event
        WHERE type = 'login.requested' AND reason = 'rate_limited' ORDER BY id`,
    );
    expect(rows).toEqual([
      { user_id: userId, reason: 'rate_limited' },
      { user_id: null, reason: 'rate_limited' },
    ]);
    // read only: only Ana's own request created a login record
    const [{ count }] = await ds.query(
      `SELECT count(*)::int AS count FROM auth_identity`,
    );
    expect(count).toBe(1);
  });

  // ------------------------------------------------- O16: app access rules
  // A client linked to an NGO Hub application gets that app's access rules
  // (the old hasAccess, on NGO Hub ids): active app, added by the organization,
  // given to employees. A client not linked (VIC today) keeps the account rules.
  describe('O16: access to a linked application', () => {
    const linkApp = async (status = 'active') => {
      const [{ id }] = await ds.query(
        `INSERT INTO application (name, type, short_description, description, website, status)
         VALUES ('Aplicatia', 'simple', 'scurt', 'lung', 'https://app.test', $1) RETURNING id`,
        [status],
      );
      await ds.query(
        `UPDATE oidc_client SET application_id = $1 WHERE client_id = 'vic'`,
        [id],
      );
      return id as number;
    };
    const addApp = async (orgId: number, appId: number, status = 'active') =>
      (
        await ds.query(
          `INSERT INTO ong_application (organization_id, application_id, status)
           VALUES ($1, $2, $3) RETURNING id`,
          [orgId, appId, status],
        )
      )[0].id as number;
    const give = (userId: number, ongAppId: number, status = 'active') =>
      ds.query(
        `INSERT INTO user_ong_application (user_id, ong_application_id, status)
         VALUES ($1, $2, $3)`,
        [userId, ongAppId, status],
      );

    /** Login by link and finish the interaction: the reason, or 'ok' and the redirect. */
    const attempt = async (email: string, agent = request.agent(server())) => {
      await testApp.flushRedis(); // the per-email limit (1/min)
      testApp.mailbox.clear();
      const { auth } = await authorize(agent);
      const token = await loginByLink(agent, email);
      const login = await finishInteraction(agent, uidOf(auth), token).expect(
        200,
      );
      return {
        result: (login.body.denied as string) ?? 'ok',
        redirectTo: login.body.redirectTo as string,
        agent,
      };
    };

    it('a client not linked to an application keeps the account rules only (VIC today)', async () => {
      await seedUser('ana@ong.ro');
      expect((await attempt('ana@ong.ro')).result).toBe('ok');
    });

    it('an app the organization never added: refused with the reason, journaled; the client only gets access_denied', async () => {
      const appId = await linkApp();
      const { userId } = await seedUser('ana@ong.ro');
      const { orgId: other } = await seedUser('alt@ong.ro');
      await addApp(other, appId); // another organization added it: no matter

      const { result, redirectTo, agent } = await attempt('ana@ong.ro');
      expect(result).toBe('application_not_added');
      const back = await resume(agent, redirectTo);
      const sent = new URL(back.headers.location);
      expect(sent.searchParams.get('error')).toBe('access_denied');
      expect(sent.searchParams.get('code')).toBeNull();
      const [event] = await ds.query(
        `SELECT reason, client_id FROM auth_event WHERE user_id = $1 AND type = 'oidc.interaction.denied'`,
        [userId],
      );
      expect(event).toEqual({
        reason: 'application_not_added',
        client_id: 'vic',
      });
    });

    it('added: an admin gets in; an employee needs the app from the admin; a restricted grant refuses', async () => {
      const appId = await linkApp();
      const { orgId } = await seedUser('admin@ong.ro');
      const ongAppId = await addApp(orgId, appId);
      // created after the switch: no Cognito id, checked by NGO Hub id
      const { userId: emp } = await seedUser('emp@ong.ro', {
        role: 'employee',
        orgId,
      });

      expect((await attempt('admin@ong.ro')).result).toBe('ok');
      expect((await attempt('emp@ong.ro')).result).toBe(
        'application_not_granted',
      );
      await give(emp, ongAppId);
      expect((await attempt('emp@ong.ro')).result).toBe('ok');
      await ds.query(
        `UPDATE user_ong_application SET status = 'restricted' WHERE user_id = $1`,
        [emp],
      );
      expect((await attempt('emp@ong.ro')).result).toBe(
        'application_not_granted',
      );
    });

    it("the organization's link: pending, restricted and pending-removal each refuse with their reason", async () => {
      const appId = await linkApp();
      const { orgId } = await seedUser('ana@ong.ro');
      const ongAppId = await addApp(orgId, appId, 'pending');
      expect((await attempt('ana@ong.ro')).result).toBe('application_pending');
      for (const [status, reason] of [
        ['restricted', 'application_restricted'],
        ['pending-removal', 'application_not_added'],
        ['active', 'ok'],
      ]) {
        await ds.query(`UPDATE ong_application SET status = $1 WHERE id = $2`, [
          status,
          ongAppId,
        ]);
        expect((await attempt('ana@ong.ro')).result).toBe(reason);
      }
    });

    it('the app disabled, or deleted (soft), by a super admin: refused as unavailable', async () => {
      const appId = await linkApp();
      const { orgId } = await seedUser('ana@ong.ro');
      await addApp(orgId, appId);
      await ds.query(
        `UPDATE application SET status = 'disabled' WHERE id = $1`,
        [appId],
      );
      expect((await attempt('ana@ong.ro')).result).toBe(
        'application_unavailable',
      );
      await ds.query(
        `UPDATE application SET status = 'active', deleted_on = now() WHERE id = $1`,
        [appId],
      );
      expect((await attempt('ana@ong.ro')).result).toBe(
        'application_unavailable',
      );
    });

    it('an independent application has no NGO Hub login: no client is created for one, and an app switched to it refuses', async () => {
      const [{ id: independent }] = await ds.query(
        `INSERT INTO application (name, type, short_description, description, website)
         VALUES ('Link', 'independent', 'scurt', 'lung', 'https://link.test') RETURNING id`,
      );
      await expect(
        testApp.app.get(OidcClientService).create({
          clientId: 'link-app',
          redirectUris: ['https://link.test/cb'],
          applicationId: independent,
        }),
      ).rejects.toThrow(/independent application has no NGO Hub login/);

      const appId = await linkApp();
      const { orgId } = await seedUser('ana@ong.ro');
      await addApp(orgId, appId);
      expect((await attempt('ana@ong.ro')).result).toBe('ok');
      await ds.query(
        `UPDATE application SET type = 'independent' WHERE id = $1`,
        [appId],
      );
      expect((await attempt('ana@ong.ro')).result).toBe(
        'application_unavailable',
      );
    });

    it('a super admin: refused as having no organization', async () => {
      await linkApp();
      await seedUser('super@ngohub.ro', { role: 'super-admin', orgId: null });
      expect((await attempt('super@ngohub.ro')).result).toBe('no_organization');
    });

    it('access withdrawn after an SSO: the next authorization is refused, the old access token stops working, no redirect loop', async () => {
      const appId = await linkApp();
      const { orgId } = await seedUser('ana@ong.ro');
      const ongAppId = await addApp(orgId, appId);
      const jar = request.agent(server());
      const { verifier, auth } = await authorize(jar);
      const token = await loginByLink(jar, 'ana@ong.ro');
      const login = await finishInteraction(jar, uidOf(auth), token).expect(
        200,
      );
      const back = await resume(jar, login.body.redirectTo);
      const code = new URL(back.headers.location).searchParams.get('code');
      const tokens = await exchange(jar, code, verifier).expect(200);
      await me(tokens.body.access_token).expect(200);

      await ds.query(
        `UPDATE ong_application SET status = 'restricted' WHERE id = $1`,
        [ongAppId],
      );
      // userinfo runs the same check
      expect((await me(tokens.body.access_token)).status).not.toBe(200);
      // the same browser, NGO Hub session still alive: one interaction, refused
      const again = await attempt('ana@ong.ro', jar);
      expect(again.result).toBe('application_restricted');
      const end = await resume(jar, again.redirectTo);
      expect(end.status).toBe(303);
      expect(new URL(end.headers.location).searchParams.get('error')).toBe(
        'access_denied',
      );
    });
  });
});
