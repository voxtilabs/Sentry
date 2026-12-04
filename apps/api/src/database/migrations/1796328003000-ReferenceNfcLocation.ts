import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ReferenceNfcLocation1796328003000 implements MigrationInterface {
  name = 'ReferenceNfcLocation1796328003000';

  async up(query: QueryRunner) {
    await query.query('ALTER TABLE checkpoints ADD COLUMN reference_initial_fix jsonb');
    await query.query('ALTER TABLE reference_scans ADD COLUMN gps_fix jsonb');
  }

  async down(query: QueryRunner) {
    await query.query('ALTER TABLE reference_scans DROP COLUMN gps_fix');
    await query.query('ALTER TABLE checkpoints DROP COLUMN reference_initial_fix');
  }
}
