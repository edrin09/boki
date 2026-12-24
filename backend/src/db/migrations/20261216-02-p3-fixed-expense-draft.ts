import type { MigrationScript } from './types'

/**
 * P3 内控（续）：存量固定费用模板一律回到「只生成草稿」
 *
 * VO-03 要求系统单据必须走独立审核，不能自我入账。固定费用模板历史上默认
 * auto_approve=1（生成即审核），存量账套里这些模板会在无人复核的情况下自动
 * 产生已审核凭证。本次把存量模板统一置 0：升级后照常按周期生成凭证，但凭证
 * 进待审队列；确实需要自动审核的账套，由用户在「固定费用」里逐个重新打开开关。
 *
 * 幂等：只对 auto_approve=1 的行做一次 UPDATE，重复执行无副作用。
 */
export const migration20261216P3FixedExpenseDraft: MigrationScript = {
  version: '20261216-02-p3-fixed-expense-draft',
  description: 'P3 内控：存量固定费用模板 auto_approve 由 1 改为 0（只生成草稿凭证）',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_fixed_expense'))) return
    await ctx.execute('UPDATE "fin_fixed_expense" SET "auto_approve" = 0 WHERE "auto_approve" = 1')
  },
}
