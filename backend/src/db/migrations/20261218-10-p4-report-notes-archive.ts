import type { MigrationScript } from './types'

/**
 * P4 收尾（GAP-16/RP-07/GAP-10/AU-08）：
 * - 新表 fin_report_note（报表附注）、fin_year_archive（年度归档记录），由 reconcile 按实体创建，幂等。
 */
export const migration20261218P4ReportNotesArchive: MigrationScript = {
  version: '20261218-10-p4-report-notes-archive',
  description: 'P4 收尾：报表附注表 fin_report_note 与年度归档表 fin_year_archive',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
  },
}
