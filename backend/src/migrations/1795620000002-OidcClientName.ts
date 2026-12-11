import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A display name for a client registered without an application (VIC's, from
 * the command line): the login email and page say "în VIC prin NGO Hub", not
 * the client id. A linked application's name still wins.
 */
export class OidcClientName1795620000002 implements MigrationInterface {
  name = 'OidcClientName1795620000002';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "oidc_client" ADD "name" text`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "oidc_client" DROP COLUMN "name"`);
  }
}
