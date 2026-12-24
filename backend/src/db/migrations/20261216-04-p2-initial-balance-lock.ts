import type { MigrationScript } from './types'

/**
 * P2 收尾（IB-02）：期初余额锁定
 *
 * 首次结账后，该会计年度的期初余额必须冻结——否则期末结账、年初数比对都建立在
 * 一份还能被随意改动的期初之上。三列只做「标记」，不改金额：
 *
 * - locked：0/1，1 表示该年度期初已锁定，save/batchSave/remove/clearYear 一律拒绝；
 * - locked_at：锁定时间（自动锁定取首次结账时刻，手工解锁不清空，保留最后一次锁定时点）；
 * - locked_by：锁定操作人 ID，自动锁定写结账人，手工解锁写解锁人。
 *
 * 存量库默认 0（未锁定）：升级后既有账套的期初仍可编辑，首次结账时才锁定，
 * 与改造前行为一致，不会让老用户一升级就改不了期初。
 */
export const migration20261216P2InitialBalanceLock: MigrationScript = {
  version: '20261216-04-p2-initial-balance-lock',
  description: 'P2 收尾（IB-02）：fin_initial_balance 增加期初锁定 locked/locked_at/locked_by',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_initial_balance'))) return
    await ctx.addColumn('fin_initial_balance', 'locked', 'boolean NOT NULL DEFAULT 0')
    await ctx.addColumn('fin_initial_balance', 'locked_at', 'datetime')
    await ctx.addColumn('fin_initial_balance', 'locked_by', 'varchar(36)')
  },
}
