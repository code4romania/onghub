export interface OidcAccount {
  id: number;
  email: string;
  name: string;
  emailVerified: boolean;
  phone?: string | null;
}

/**
 * Returns the account only when NGO Hub allows it to sign in to client apps:
 * user ACTIVE, has an organization, organization ACTIVE, for every client
 * (decision of 14 December 2026: no application rules). `undefined` otherwise.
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
   * `applicationId` (the client's NGO Hub application) is accepted but no
   * longer restricts the login: the account rules alone decide.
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
