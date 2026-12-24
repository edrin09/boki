import type { MigrationScript } from './types'

/**
 * P3 第五批-3A（IC-09 / GAP-12）：审批矩阵表 fin_approval_rule / fin_approval_record（由 reconcile 按实体创建），
 * 并给 fin_expense_claim、fin_loan 补审批快照列 approval_steps / approval_step。
 */
export const migration20261218P3ApprovalMatrix: MigrationScript = {
  version: '20261218-07-p3-approval-matrix',
  description: 'P3 第五批-3A：审批矩阵规则/记录表与报销单、借款单审批快照列',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
    for (const table of ['fin_expense_claim', 'fin_loan']) {
      if (!(await ctx.hasTable(table))) continue
      const info = (await ctx.queryRunner.query(`PRAGMA table_info("${table}")`)) as Array<{ name: string }>
      const cols = new Set(info.map((c) => c.name))
      if (!cols.has('approval_steps')) await ctx.addColumn(table, 'approval_steps', 'TEXT NULL')
      if (!cols.has('approval_step')) await ctx.addColumn(table, 'approval_step', 'INT NOT NULL DEFAULT 0')
    }
  },
}