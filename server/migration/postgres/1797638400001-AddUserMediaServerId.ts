import type { MigrationInterface, QueryRunner } from 'typeorm';

export class AddUserMediaServerId1797638400001 implements MigrationInterface {
  name = 'AddUserMediaServerId1797638400001';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(
      `ALTER TABLE "user" ADD "mediaServerId" character varying`
    );
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE "user" DROP COLUMN "mediaServerId"`);
  }
}
