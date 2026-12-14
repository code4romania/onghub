import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import {
  APPLICATION_ERRORS,
  ONG_APPLICATION_ERRORS,
  USER_ONG_APPLICATION_ERRORS,
} from 'src/modules/application/constants/application-error.constants';
import { ApplicationStatus } from 'src/modules/application/enums/application-status.enum';
import { OngApplicationStatus } from 'src/modules/application/enums/ong-application-status.enum';
import { UserOngApplicationStatus } from 'src/modules/application/enums/user-ong-application-status.enum';
import { ApplicationService } from 'src/modules/application/services/application.service';
import { OngApplicationService } from 'src/modules/application/services/ong-application.service';
import { UserOngApplicationService } from 'src/modules/application/services/user-ong-application.service';
import { ORGANIZATION_ERRORS } from 'src/modules/organization/constants/errors.constants';
import { OrganizationStatus } from 'src/modules/organization/enums/organization-status.enum';
import { OrganizationService } from 'src/modules/organization/services';
import { USER_ERRORS } from '../constants/user-error.constants';
import { User } from '../entities/user.entity';
import { Role } from '../enums/role.enum';
import { UserStatus } from '../enums/user-status.enum';
import { UserService } from './user.service';

/**
 * Why NGO Hub refuses a login to an app (OIDC), shown on the interaction page.
 * The values are stable: the SPA translates them and the journal stores them.
 */
export enum AppAccessDenial {
  /** User or organization not active, or the user is gone. */
  ACCOUNT_INACTIVE = 'account_inactive',
  /** A super admin: no organization. */
  NO_ORGANIZATION = 'no_organization',
}

@Injectable()
export class UserApplicationService {
  private readonly logger = new Logger(UserApplicationService.name);
  constructor(
    private readonly userService: UserService,
    private readonly organizationService: OrganizationService,
    private readonly applicationService: ApplicationService,
    private readonly ongApplicationService: OngApplicationService,
    private readonly userOngApplicationService: UserOngApplicationService,
  ) {}

  /**
   * Who may log in to a client app through NGO Hub (OIDC): any active user of
   * an active organization (decision of 14 December 2026). The application
   * rules of the old hasAccess (app added by the organization, given to the
   * employee) no longer apply to OIDC logins, whatever application the client
   * is linked to; `hasAccess` below keeps them for Cognito apps. `null` = allowed.
   *
   * `user` with its organization loaded (soft-deleted rows are absent).
   */
  public async accessDenial(
    user: User | null | undefined,
  ): Promise<AppAccessDenial | null> {
    // 1. The user, active
    if (!user || user.status !== UserStatus.ACTIVE) {
      return AppAccessDenial.ACCOUNT_INACTIVE;
    }
    // 2. Super admins have no organization
    if (!user.organizationId) return AppAccessDenial.NO_ORGANIZATION;
    // 3. The organization, active (absent when deleted)
    if (user.organization?.status !== OrganizationStatus.ACTIVE) {
      return AppAccessDenial.ACCOUNT_INACTIVE;
    }
    return null;
  }

  /**
   *
   * @param cognitoApplicationId
   * @param cognitoUserId
   * @returns TODO document errors
   */
  public async hasAccess(
    cognitoApplicationId: string,
    cognitoUserId: string,
  ): Promise<boolean> {
    // 1. Find the user who is requesting the access and check the status
    const user: User = await this.userService.findByCognitoId(cognitoUserId);

    // 1.1. Rare case where we don't have the user in evidence (only if was created somewhere else / in cognito directly maybe)
    if (!user) {
      throw new ForbiddenException(USER_ERRORS.GET);
    }

    // 1.2. The user is restricted, stop here
    if (user.status !== UserStatus.ACTIVE) {
      throw new ForbiddenException(USER_ERRORS.RESTRICTED);
    }

    // 2. Find the organization of the user

    // 2.1. SuperAdmins have no organization, are not allowed to access apps
    if (!user.organizationId) {
      throw new ForbiddenException(USER_ERRORS.MISSING_ORGANIZATION);
    }

    const organization = await this.organizationService.find(
      user?.organizationId,
    );

    // 2.2. The organization is not ACTIVE, stop here
    if (organization.status !== OrganizationStatus.ACTIVE) {
      throw new ForbiddenException(ORGANIZATION_ERRORS.RESTRICTED);
    }

    // 3. Check if the application exists and it's ACTIVE
    const application =
      await this.applicationService.findOneByCognitoId(cognitoApplicationId);

    // 3.1. The application requested does not exist
    if (!application) {
      throw new ForbiddenException(APPLICATION_ERRORS.GET);
    }

    // 3.2. The application is inactive
    if (application.status !== ApplicationStatus.ACTIVE) {
      throw new ForbiddenException(APPLICATION_ERRORS.INACTIVE);
    }

    // 4. Check if the NGO and the user has access to the application
    // 4.1. Find the relation between the NGO (of the requester) and the Application
    // 4.1.0. Never added: say so (403), not "application not found" (404)
    const ongApplication = await this.ongApplicationService
      .findOne(application.id, user.organizationId)
      .catch((error) => {
        if (error instanceof NotFoundException) {
          throw new ForbiddenException(ONG_APPLICATION_ERRORS.RELATION_MISSING);
        }
        throw error;
      });

    // 4.1.1. The relation exists but is not active (is restricted)
    if (ongApplication.status !== OngApplicationStatus.ACTIVE) {
      throw new ForbiddenException(ONG_APPLICATION_ERRORS.RELATION_RESTRICTED);
    }

    // 4.2. If the user is an employee check the relation between user and application
    if (user.role === Role.EMPLOYEE) {
      // 4.2.1 Find the relation between the USER and the Application (the relation of the NGO)
      const userOngApplication = await this.userOngApplicationService.findOne({
        where: {
          userId: user.id,
          ongApplicationId: ongApplication.id,
        },
      });

      // 4.2.2. The relation may not exist or is restricted, access denied
      if (
        !userOngApplication ||
        userOngApplication.status !== UserOngApplicationStatus.ACTIVE
      ) {
        throw new ForbiddenException(
          USER_ONG_APPLICATION_ERRORS.MISSING_PERMISSION,
        );
      }
    }

    return true;
  }
}
