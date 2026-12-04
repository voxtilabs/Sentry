import type { MigrationInterface, QueryRunner } from 'typeorm';

const dependencies = [
  { table: 'reference_walks', column: 'route_id', parent: 'routes' },
  { table: 'reference_samples', column: 'walk_id', parent: 'reference_walks' },
  { table: 'reference_scans', column: 'walk_id', parent: 'reference_walks' },
] as const;

/** A reference walk belongs to route configuration, even after recording. */
export class ReferenceSetupDeletion1796328004000 implements MigrationInterface {
  name = 'ReferenceSetupDeletion1796328004000';

  async up(runner: QueryRunner) {
    await this.replaceConstraints(runner, 'CASCADE');
  }

  async down(runner: QueryRunner) {
    await this.replaceConstraints(runner, 'NO ACTION');
  }

  private async replaceConstraints(runner: QueryRunner, action: 'CASCADE' | 'NO ACTION') {
    for (const { table, column, parent } of dependencies) {
      const constraint = `${table}_tenant_id_${column}_fkey`;
      await runner.query(`ALTER TABLE ${table} DROP CONSTRAINT ${constraint},
        ADD CONSTRAINT ${constraint} FOREIGN KEY (tenant_id, ${column})
        REFERENCES ${parent}(tenant_id, id) ON DELETE ${action}`);
    }
  }
}
