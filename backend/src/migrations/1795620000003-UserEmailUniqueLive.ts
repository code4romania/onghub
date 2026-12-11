import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * A deleted user no longer holds its email. Users were soft-deleted before
 * they were hard-deleted (commit e296b0b3), and such rows kept the email
 * taken: re-inviting it failed with a 500 (USR_001). The email stays unique
 * case-insensitively, among users that are not deleted.
 */
export class UserEmailUniqueLive1795620000003 implements MigrationInterface {
  name = 'UserEmailUniqueLive1795620000003';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "user" DROP CONSTRAINT "UQ_e12875dfb3b1d92d7d7c5377e22"`,
    );
    await queryRunner.query(`DROP INDEX "user_email_lower_unique"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "user_email_lower_unique" ON "user" (lower("email")) WHERE "deleted_on" IS NULL`,
    );
  }

  /** Refuses (instead of picking a row) once a deleted user's email was reused. */
  public async down(queryRunner: QueryRunner): Promise<void> {
    const duplicates: { email: string }[] = await queryRunner.query(`
      SELECT lower("email") AS email FROM "user"
      GROUP BY lower("email") HAVING count(*) > 1`);
    if (duplicates.length) {
      throw new Error(
        `user.email is reused by ${duplicates.length} deleted user(s); ` +
          'the old unique constraint cannot come back.',
      );
    }
    await queryRunner.query(`DROP INDEX "user_email_lower_unique"`);
    await queryRunner.query(
      `CREATE UNIQUE INDEX "user_email_lower_unique" ON "user" (lower("email"))`,
    );
    await queryRunner.query(
      `ALTER TABLE "user" ADD CONSTRAINT "UQ_e12875dfb3b1d92d7d7c5377e22" UNIQUE ("email")`,
    );
  }
}
