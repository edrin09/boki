import { randomUUID } from 'node:crypto'
import type { MigrationScript } from './types'

/**
 * P3 第五批-2：
 * 1) VO-12 凭证号段表 fin_voucher_seq（建表 + 按现有凭证回填 next_no = MAX(voucher_no)+1，含软删）；
 * 2) VO-16 fin_voucher.source_id 回填非空 + 索引 idx_voucher_source + INSERT/UPDATE 触发器禁止空串。
 */
export const migration20261218P3VoucherSeqSource: MigrationScript = {
  version: '20261218-04-p3-voucher-seq-source',
  description: 'P3 第五批-2：凭证号段表 fin_voucher_seq + 来源单据 source_id 非空回填/索引/触发器',
  async up(ctx) {
    // 1. 实体对账：缺表/缺索引在此补齐（空库与存量库都走同一路径）
    await ctx.reconcileEntitySchema()

    // 2. 号段回填：每个 (company_id, period, word) 组取 MAX(voucher_no)+1（含软删行）
    if (await ctx.hasTable('fin_voucher') && await ctx.hasTable('fin_voucher_seq')) {
      const groups: Array<{ company_id: string; period: number; word: string; max_no: number | null }> =
        await ctx.queryRunner.query(
          `SELECT company_id, period, word, MAX(voucher_no) AS max_no FROM fin_voucher GROUP BY company_id, period, word`,
        )
      for (const g of groups ?? []) {
        const exists = await ctx.queryRunner.query(
          `SELECT 1 AS ok FROM fin_voucher_seq WHERE company_id = ? AND period = ? AND word = ? LIMIT 1`,
          [g.company_id, g.period, g.word],
        )
        if (exists && exists.length > 0) continue
        await ctx.queryRunner.query(
          `INSERT INTO fin_voucher_seq (id, company_id, period, word, next_no, created_at, updated_at) VALUES (?, ?, ?, ?, ?, datetime('now'), datetime('now'))`,
          [randomUUID(), g.company_id, g.period, g.word, Number(g.max_no ?? 0) + 1],
        )
      }
    }

    // 3. VO-16：source_id 回填（手工/空来源归 MANUAL，其他系统来源归 UNKNOWN）
    if (await ctx.hasTable('fin_voucher')) {
      // 旧版实体未指定列名，实际列名为 sourceType（兼容极少数历史库的 source_type）
      const sourceTypeCol = (await ctx.hasColumn('fin_voucher', 'sourceType'))
        ? 'sourceType'
        : (await ctx.hasColumn('fin_voucher', 'source_type'))
          ? 'source_type'
          : null
      const srcTypeExpr = sourceTypeCol ? `"${sourceTypeCol}"` : null
      const setClause = srcTypeExpr
        ? `source_id = CASE WHEN ${srcTypeExpr} IS NULL OR TRIM(${srcTypeExpr}) = '' OR ${srcTypeExpr} = 'manual' THEN 'MANUAL' ELSE 'UNKNOWN' END`
        : `source_id = 'MANUAL'`
      await ctx.execute(
        `UPDATE fin_voucher SET ${setClause} WHERE source_id IS NULL OR TRIM(source_id) = ''`,
      )
      if (sourceTypeCol) {
        await ctx.execute(
          `CREATE INDEX IF NOT EXISTS idx_voucher_source ON fin_voucher (company_id, "${sourceTypeCol}", source_id)`,
        )
      }
      // 4. 触发器：旧库列声明仍可空，由触发器兜底阻止空串插入/更新
      await ctx.execute(
        `CREATE TRIGGER IF NOT EXISTS trg_fin_voucher_source_insert BEFORE INSERT ON fin_voucher FOR EACH ROW WHEN NEW.source_id IS NULL OR TRIM(NEW.source_id) = '' BEGIN SELECT RAISE(ABORT, 'fin_voucher.source_id 不能为空'); END`,
      )
      await ctx.execute(
        `CREATE TRIGGER IF NOT EXISTS trg_fin_voucher_source_update BEFORE UPDATE OF source_id ON fin_voucher FOR EACH ROW WHEN NEW.source_id IS NULL OR TRIM(NEW.source_id) = '' BEGIN SELECT RAISE(ABORT, 'fin_voucher.source_id 不能为空'); END`,
      )
    }
  },
}
