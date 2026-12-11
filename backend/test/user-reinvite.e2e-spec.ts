import * as request from 'supertest';
import { DataSource } from 'typeorm';
import { AuthMigrationService } from 'src/modules/authentication/services/auth-migration.service';
import { OrganizationService } from 'src/modules/organization/services/organization.service';
import { UserService } from 'src/modules/user/services/user.service';
import { createTestApp, TestApp } from './utils/test-app';
import { truncate } from './utils/test-data-source';

/**
 * Inviting an email again. A deleted user (hard-deleted today, soft-deleted by
 * older code) no longer holds its email: the invite makes a new user, with a
 * new id. A user not deleted holds it in any letter case: USR_008, not a 500.
 */
describe('re-inviting an email', () => {
  let testApp: TestApp;
  let ds: DataSource;
  let adminToken: string;
  let orgId: number;
  const server = () => testApp.app.getHttpServer();
  const linkFrom = (email: any): string =>
    new URL(email.context.cta.link).searchParams.get('token');

  const usersWith = (email: string) =>
    ds.query(
      `SELECT id, deleted_on FROM "user" WHERE lower(email) = lower($1) ORDER BY id`,
      [email],
    ) as Promise<{ id: number; deleted_on: Date | null }[]>;

  const invite = (email: string) =>
    request(server())
      .post('/user')
      .set('Authorization', `Bearer ${adminToken}`)
      .send({
        name: 'Ion Popescu',
        email,
        organizationId: orgId,
        applicationAccess: [],
      });

  beforeAll(async () => {
    testApp = await createTestApp();
    ds = testApp.dataSource;
    // The organization only has to exist: its full profile (general, legal...)
    // is not seeded here.
    jest
      .spyOn(testApp.app.get(OrganizationService), 'findWithRelations')
      .mockImplementation(async (id: number) => ({ id }) as any);
  });

  afterAll(async () => {
    await testApp?.app.get(AuthMigrationService).drop();
    await testApp?.close();
  });

  beforeEach(async () => {
    testApp.mailbox.clear();
    await testApp.flushRedis();
    await truncate(ds, ['auth_identity', 'auth_event', 'user', 'organization']);
    [{ id: orgId }] = await ds.query(
      `INSERT INTO organization (status) VALUES ('active') RETURNING id`,
    );
    await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id)
       VALUES ('Ana Pop', 'admin@ong.ro', '+40700000000', 'admin', 'active', $1)`,
      [orgId],
    );
    const agent = request.agent(server());
    await agent
      .post('/auth/web/login/request')
      .send({ email: 'admin@ong.ro' })
      .expect(200);
    const { body } = await agent
      .post('/auth/login-link')
      .send({ token: linkFrom(testApp.mailbox.last('admin@ong.ro')) })
      .expect(200);
    adminToken = body.accessToken;
    testApp.mailbox.clear();
  });

  it('deleted, then invited again: a new user with a new id, and a new invitation', async () => {
    const { body: first } = await invite('ion@ong.ro').expect(201);
    await request(server())
      .delete(`/user/${first.id}`)
      .set('Authorization', `Bearer ${adminToken}`)
      .expect(200);
    testApp.mailbox.clear();

    const { body: second } = await invite('ion@ong.ro').expect(201);
    expect(second.id).not.toBe(first.id);
    expect(await usersWith('ion@ong.ro')).toEqual([
      { id: second.id, deleted_on: null },
    ]);
    expect(testApp.mailbox.sent.map((m) => m.to)).toEqual(['ion@ong.ro']);
  });

  it('an email held by a soft-deleted user (older code): invited, as a new user; the old row stays deleted', async () => {
    const [{ id: oldId }] = await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id, deleted_on)
       VALUES ('Ion Vechi', 'Ion@ong.ro', '+40700000001', 'employee', 'active', $1, now())
       RETURNING id`,
      [orgId],
    );

    const { body } = await invite('ion@ong.ro').expect(201);
    expect(body.id).not.toBe(oldId);
    const rows = await usersWith('ion@ong.ro');
    expect(rows.map((r) => [r.id, r.deleted_on !== null])).toEqual([
      [oldId, true],
      [body.id, false],
    ]);
    expect(testApp.mailbox.sent.map((m) => m.to)).toEqual(['ion@ong.ro']);
  });

  it('an email a user not deleted has, in another case: 400 USR_008, nothing created', async () => {
    await invite('ion@ong.ro').expect(201);
    testApp.mailbox.clear();

    const { body } = await invite('ION@Ong.ro').expect(400);
    expect(body.code).toBe('USR_008');
    expect(await usersWith('ion@ong.ro')).toHaveLength(1);
    expect(testApp.mailbox.sent).toEqual([]);
  });

  it('findByEmail (also the organization request check): any case, deleted users ignored', async () => {
    await ds.query(
      `INSERT INTO "user" (name, email, phone, role, status, organization_id, deleted_on)
       VALUES ('Ion Vechi', 'ion@ong.ro', '+40700000001', 'employee', 'active', $1, now())`,
      [orgId],
    );
    const users = testApp.app.get(UserService);
    expect(await users.findByEmail('ion@ong.ro')).toBeNull();
    expect((await users.findByEmail(' ADMIN@ong.RO '))?.email).toBe(
      'admin@ong.ro',
    );
  });
});
