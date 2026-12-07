import type { MigrationInterface, QueryRunner } from 'typeorm';

type AccountTable = 'administrators' | 'users';

export class RenameAdministratorsToUsers1796688000000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await renameAccountTable(queryRunner, 'administrators', 'users');
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await renameAccountTable(queryRunner, 'users', 'administrators');
  }
}

async function renameAccountTable(
  queryRunner: QueryRunner,
  source: AccountTable,
  target: AccountTable,
): Promise<void> {
  if (await queryRunner.hasTable(source)) {
    await queryRunner.query(`RENAME TABLE \`${source}\` TO \`${target}\``);
    return;
  }

  // MySQL can commit the rename before TypeORM records the migration.
  const renamedTable = await queryRunner.getTable(target);
  if (
    !renamedTable?.columns.some((column) => column.name === 'id' && column.isPrimary) ||
    !['username', 'password_hash', 'created_at'].every((name) => renamedTable.columns.some((column) => column.name === name))
  ) {
    throw new Error(`Cannot verify migration of account table ${source} to ${target}`);
  }
}
