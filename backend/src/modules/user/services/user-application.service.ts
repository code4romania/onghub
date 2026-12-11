import {
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { DataSource } from 'typeorm';
import { Application } from 'src/modules/application/entities/application.entity';
import { OngApplication } from 'src/modules/application/entities/ong-application.entity';
import { UserOngApplication } from 'src/modules/application/entities/user-ong-application.entity';
import {
  APPLICATION_ERRORS,
  ONG_APPLICATION_ERRORS,
  USER_ONG_APPLICATION_ERRORS,
} from 'src/modules/application/constants/application-error.constants';
import { ApplicationStatus } from 'src/modules/application/enums/application-status.enum';
import { ApplicationTypeEnum } from 'src/modules/application/enums/ApplicationType.enum';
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
  /** A super admin: no organization, so no apps. */
  NO_ORGANIZATION = 'no_organization',
  /** The app was deleted or disabled by a super admin, or has no NGO Hub login (independent). */
  APPLICATION_UNAVAILABLE = 'application_unavailable',
  /** The organization never added the app, or asked to remove it. */
  APPLICATION_NOT_ADDED = 'application_not_added',
  /** A standalone app the organization asked for, not approved yet. */
  APPLICATION_PENDING = 'application_pending',
  /** A super admin restricted the app for this organization. */
  APPLICATION_RESTRICTED = 'application_restricted',
  /** An employee the organization's admin has not given this app. */
  APPLICATION_NOT_GRANTED = 'application_not_granted',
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
    private readonly dataSource: DataSource,
  ) {}

  /**
   * The rules of hasAccess (below) on NGO Hub's own ids, for the OIDC login:
   * no Cognito id is involved, so users created after the switch are checked
   * like everyone else, and the check outlives Cognito. `null` = allowed.
   *
   * `user` with its organization loaded (soft-deleted rows are absent).
   * Without an applicationId (a client not linked to an application, e.g. VIC
   * today) only the account rules apply.
   */
  public async accessDenial(
    user: User | null | undefined,
    applicationId?: number | null,
  ): Promise<AppAccessDenial | null> {
    // 1. The user, active
    if (!user || user.status !== UserStatus.ACTIVE) {
      return AppAccessDenial.ACCOUNT_INACTIVE;
    }
    // 2. Super admins have no organization and no apps
    if (!user.organizationId) return AppAccessDenial.NO_ORGANIZATION;
    // 3. The organization, active (absent when deleted)
    if (user.organization?.status !== OrganizationStatus.ACTIVE) {
      return AppAccessDenial.ACCOUNT_INACTIVE;
    }
    if (!applicationId) return null;

    // 4. The application exists, is active and logs in with NGO Hub (an
    // independent one does not: organizations never add it)
    const application = await this.dataSource
      .getRepository(Application)
      .findOne({ where: { id: applicationId } });
    if (
      !application ||
      application.status !== ApplicationStatus.ACTIVE ||
      application.type === ApplicationTypeEnum.INDEPENDENT
    ) {
      return AppAccessDenial.APPLICATION_UNAVAILABLE;
    }

    // 5. The organization added it and may use it
    const ongApplication = await this.dataSource
      .getRepository(OngApplication)
      .findOne({
        where: { applicationId, organizationId: user.organizationId },
      });
    switch (ongApplication?.status) {
      case OngApplicationStatus.ACTIVE:
        break;
      case OngApplicationStatus.PENDING:
        return AppAccessDenial.APPLICATION_PENDING;
      case OngApplicationStatus.RESTRICTED:
        return AppAccessDenial.APPLICATION_RESTRICTED;
      default: // never added, removed, or removal asked for
        return AppAccessDenial.APPLICATION_NOT_ADDED;
    }

    // 6. Employees need the app from their admin; admins have all the organization's apps
    if (user.role !== Role.ADMIN) {
      const grant = await this.dataSource
        .getRepository(UserOngApplication)
        .findOne({
          where: { userId: user.id, ongApplicationId: ongApplication.id },
        });
      if (grant?.status !== UserOngApplicationStatus.ACTIVE) {
        return AppAccessDenial.APPLICATION_NOT_GRANTED;
      }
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
    const application = await this.applicationService.findOneByCognitoId(
      cognitoApplicationId,
    );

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
