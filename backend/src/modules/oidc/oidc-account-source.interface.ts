export interface OidcAccount {
  id: number;
  email: string;
  name: string;
  emailVerified: boolean;
  phone?: string | null;
}

/**
 * Returns the account only when NGO Hub allows it to sign in to client apps:
 * user ACTIVE, has an organization, organization ACTIVE; for a client linked to
 * an application, also that application's access rules (decision 5, revised:
 * the rules of the old hasAccess, on NGO Hub ids). `undefined` otherwise.
 */
/** The `organization` claim (plan 3.2), read live on every call. */
export interface OrganizationClaim {
  id: number;
  cui: string;
  name: string;
  role: string;
  email: string;
  phone: string;
  address: string | null;
  county: { id: number; name: string } | null;
  city: { id: number; name: string } | null;
  short_description: string | null;
  website: string | null;
  logo_url: string | null;
  logo_url_expires_at: string | null;
}

export interface OidcAccountSource {
  /**
   * With an applicationId (the client belongs to an NGO Hub application), the
   * app's access rules apply too: active app, added by the organization,
   * given to the user if an employee.
   */
  findActive(
    accountId: string,
    applicationId?: number | null,
  ): Promise<OidcAccount | undefined>;
  /** Why findActive refuses, for the interaction page; `null` when it does not. */
  denialReason?(
    accountId: string,
    applicationId?: number | null,
  ): Promise<string | null>;
  /** Only computed when the `organization` scope was granted. */
  organizationClaim?(accountId: string): Promise<OrganizationClaim | undefined>;
}
