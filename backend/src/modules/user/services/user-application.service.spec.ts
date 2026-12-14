import { Application } from 'src/modules/application/entities/application.entity';
import { OngApplication } from 'src/modules/application/entities/ong-application.entity';
import {
  AppAccessDenial,
  UserApplicationService,
} from './user-application.service';

// The OIDC login's access rules (decision of 14 December 2026): any active
// user of an active organization, whatever the client's application.
describe('UserApplicationService.accessDenial', () => {
  const service = () =>
    new UserApplicationService(
      {} as any,
      {} as any,
      {} as any,
      {} as any,
      {} as any,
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

  it('no user (deleted), or an id that matched nothing: account_inactive', async () => {
    expect(await service().accessDenial(null)).toBe(
      AppAccessDenial.ACCOUNT_INACTIVE,
    );
  });

  it('an inactive user, or an inactive or deleted organization: account_inactive', async () => {
    for (const over of [
      { status: 'restricted' },
      { organization: { id: 7, status: 'restricted' } },
      { organization: null },
    ]) {
      expect(await service().accessDenial(user(over))).toBe(
        AppAccessDenial.ACCOUNT_INACTIVE,
      );
    }
  });

  it('a super admin: no_organization', async () => {
    expect(
      await service().accessDenial(
        user({ role: 'super-admin', organizationId: null, organization: null }),
      ),
    ).toBe(AppAccessDenial.NO_ORGANIZATION);
  });

  it('an admin or an employee of an active organization: allowed, without any application', async () => {
    expect(await service().accessDenial(user())).toBeNull();
    expect(await service().accessDenial(user({ role: 'employee' }))).toBeNull();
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
    );
    await expect(service.hasAccess('app', 'user')).rejects.toMatchObject({
      status: 403,
      response: expect.objectContaining({ errorCode: 'ONG_APP_006' }),
    });
  });
});
