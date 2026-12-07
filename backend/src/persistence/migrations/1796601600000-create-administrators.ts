import { MigrationInterface, QueryRunner, Table } from 'typeorm';

export class CreateAdministrators1796601600000 implements MigrationInterface {
  async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.createTable(new Table({
      name: 'administrators',
      engine: 'InnoDB',
      columns: [
        { name: 'id', type: 'int', unsigned: true, isPrimary: true },
        { name: 'username', type: 'varchar', length: '64', charset: 'utf8mb4' },
        { name: 'password_hash', type: 'varchar', length: '255' },
        { name: 'created_at', type: 'datetime', precision: 6, default: 'CURRENT_TIMESTAMP(6)' },
      ],
    }), true);
  }

  async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.dropTable('administrators');
  }
}
