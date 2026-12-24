import type { MigrationScript } from './types'

/**
 * P2 收尾（CL-04）：把历史「年末自动结转」生成的期初余额补上来源标记
 *
 * CL-04 之前 carryForwardNextYear 只写 remark（`YYYY 年末自动结转`），
 * source_type 落在列默认值 manual 上。新逻辑按 source_type='carried_forward'
 * 识别「系统生成的」以便覆盖式重跑；历史行若仍算 manual，会被当成人工数据
 * 保留，重跑时同键撞唯一索引 uk_initial_balance 直接报错。
 *
 * 因此按摘要特征回填：remark 形如 `YYYY 年末自动结转` 且 source_type 仍为
 * manual 的行，改为 carried_forward，并从摘要前缀解析 carried_from_year。
 * 用户手工录入的期初摘要不会是这一串，不会被误判。
 *
 * 幂等：只对 source_type='manual' 的行做一次 UPDATE，重复执行无副作用。
 */
export const migration20261216P2CarryForwardSource: MigrationScript = {
  version: '20261216-03-p2-carry-forward-source',
  description: 'P2 收尾（CL-04）：历史年末自动结转的期初余额回填 source_type=carried_forward',
  async up(ctx) {
    if (!(await ctx.hasTable('fin_initial_balance'))) return
    if (!(await ctx.hasColumn('fin_initial_balance', 'source_type'))) return
    await ctx.execute(
      `UPDATE "fin_initial_balance"
          SET "source_type" = 'carried_forward',
              "carried_from_year" = CAST(substr("remark", 1, 4) AS INTEGER)
        WHERE "source_type" = 'manual'
          AND "remark" GLOB '[0-9][0-9][0-9][0-9] 年末自动结转'`,
    )
  },
}
