import type { MigrationScript } from './types'

/** 为 fin_project 增加 auto_ended 标记列（默认 0；1 表示收款满额自动结束、回落可自动恢复，0 表示手动结束不自动恢复），ALTER TABLE ADD COLUMN 幂等追加 */
export const migration20261225ProjectStatusAutoEnd: MigrationScript = {
  version: '20261225-02-project-status-auto-end',
  description: '为 fin_project 增加 auto_ended 标记列（1 自动结束可自动恢复，0 手动结束不自动恢复）',
  async up(ctx) {
    if (await ctx.hasTable('fin_project')) {
      if (!(await ctx.hasColumn('fin_project', 'auto_ended'))) {
        await ctx.addColumn('fin_project', 'auto_ended', 'int NOT NULL DEFAULT 0')
      }
    }
    await ctx.reconcileEntitySchema()
  },
}
