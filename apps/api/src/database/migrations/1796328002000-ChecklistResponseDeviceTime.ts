import type { MigrationInterface, QueryRunner } from 'typeorm';

export class ChecklistResponseDeviceTime1796328002000 implements MigrationInterface {
  name = 'ChecklistResponseDeviceTime1796328002000';

  async up(query: QueryRunner) {
    await query.query('ALTER TABLE checklist_responses ADD COLUMN responded_at_device timestamptz');
  }

  async down(query: QueryRunner) {
    await query.query('ALTER TABLE checklist_responses DROP COLUMN responded_at_device');
  }
}
