import { Application } from 'src/modules/application/entities/application.entity';
import { OngApplication } from 'src/modules/application/entities/ong-application.entity';
import { UserOngApplication } from 'src/modules/application/entities/user-ong-application.entity';
import {
  AppAccessDenial,
  UserApplicationService,
} from './user-application.service';

// The OIDC login's access rules, on NGO Hub ids (no Cognito id is read).
describe('UserApplicationService.accessDenial', () => {
  const rows = (found: Map<unknown, unknown>) => ({
    getRepository: (entity: unknown) => ({
      findOne: jest.fn().mockResolvedValue(found.get(entity) ?? null),
    }),
  });
  const service = (found = new Map<unknown, unknown>()) =>
    new UserApplicationService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      rows(found) as any,
    );
  const user = (over: Record<string, unknown> = {}) =>
    ({
      id: 3,
      role: 'admin',
      status: 'active',
      organizationId: 7,
      organization: { id: 7, status: 'active' },
      cognitoId: null,
      ...over,
    }) as any;
  const allowed = () =>
    new Map<unknown, unknown>([
      [Application, { id: 1, status: 'active' }],
      [OngApplication, { id: 9, status: 'active' }],
      [UserOngApplication, { status: 'active' }],
    ]);

  it('no user (deleted), or an id that matched nothing: account_inactive', async () => {
    expect(await service().accessDenial(null, 1)).toBe(
      AppAccessDenial.ACCOUNT_INACTIVE,
    );
  });

  it('an organization id whose organization is gone (soft-deleted): account_inactive, not no_organization', async () => {
    expect(await service().accessDenial(user({ organization: null }), 1)).toBe(
      AppAccessDenial.ACCOUNT_INACTIVE,
    );
  });

  it('a client without an application: only the account rules, nothing else is read', async () => {
    const found = new Map();
    const s = service(found);
    expect(await s.accessDenial(user(), null)).toBeNull();
    expect(await s.accessDenial(user(), undefined)).toBeNull();
  });

  it('allowed without a Cognito id', async () => {
    expect(await service(allowed()).accessDenial(user(), 1)).toBeNull();
    expect(
      await service(allowed()).accessDenial(user({ role: 'employee' }), 1),
    ).toBeNull();
  });

  it('a role other than admin needs the grant: an unknown future role is refused, not let in', async () => {
    const noGrant = allowed();
    noGrant.delete(UserOngApplication);
    expect(
      await service(noGrant).accessDenial(user({ role: 'volunteer' }), 1),
    ).toBe(AppAccessDenial.APPLICATION_NOT_GRANTED);
  });
});

// The old public check (Cognito ids), kept until Cognito goes.
describe('UserApplicationService.hasAccess', () => {
  it('an organization that never added the app: 403 ONG_APP_006, not 404 "application not found"', async () => {
    const { NotFoundException } = jest.requireActual('@nestjs/common');
    const service = new UserApplicationService(
      {
        findByCognitoId: jest.fn().mockResolvedValue({
          id: 3,
          role: 'admin',
          status: 'active',
          organizationId: 7,
        }),
      } as any,
      { find: jest.fn().mockResolvedValue({ id: 7, status: 'active' }) } as any,
      {
        findOneByCognitoId: jest
          .fn()
          .mockResolvedValue({ id: 1, status: 'active' }),
      } as any,
      {
        findOne: jest.fn().mockRejectedValue(new NotFoundException('x')),
      } as any,
      {} as any,
      {} as any,
    );
    await expect(service.hasAccess('app', 'user')).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({ errorCode: 'ONG_APP_006' }),
    });
  });
});
