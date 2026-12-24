import type { MigrationScript } from './types'
import { computeLogHash, SYS_LOG_RAW_SELECT } from '../../common/utils/log-hash.util'

/**
 * P3 第五批-1（AU-03 / AU-04 / AU-05 / AU-06）schema：
 * - sys_log 增列 entity_type / record_id / before_value / after_value / seq / prev_hash / hash
 * - 新表 sys_login_log（登录日志）
 * - 新表 fin_voucher_status_log（凭证状态流转历史）
 * - 对存量 sys_log 按插入顺序（rowid）回填 seq 与哈希链；已有 hash 行则跳过回填（幂等）
 */
export const migration20261218P3AuditLogSchema: MigrationScript = {
  version: '20261218-02-p3-audit-log-schema',
  description: 'P3 第五批-1：审计日志结构化字段/哈希链、登录日志表、凭证状态流转表',
  async up(ctx) {
    if (await ctx.hasTable('sys_log')) {
      await ctx.addColumn('sys_log', 'entity_type', 'varchar(50)')
      await ctx.addColumn('sys_log', 'record_id', 'varchar(64)')
      await ctx.addColumn('sys_log', 'before_value', 'text')
      await ctx.addColumn('sys_log', 'after_value', 'text')
      await ctx.addColumn('sys_log', 'seq', 'integer')
      await ctx.addColumn('sys_log', 'prev_hash', 'varchar(64)')
      await ctx.addColumn('sys_log', 'hash', 'varchar(64)')
    }
    // 建新表（sys_login_log / fin_voucher_status_log）与缺失索引（含 sys_log 新列索引）
    await ctx.reconcileEntitySchema()

    if (!(await ctx.hasTable('sys_log'))) return
    const existingHashed: Array<{ c: number }> = await ctx.queryRunner.query(
      'SELECT COUNT(*) AS c FROM sys_log WHERE hash IS NOT NULL',
    )
    if (Number(existingHashed[0]?.c ?? 0) > 0) return

    const rows: Record<string, any>[] = await ctx.queryRunner.query(
      `SELECT ${SYS_LOG_RAW_SELECT} FROM sys_log ORDER BY rowid ASC`,
    )
    let prevHash: string | null = null
    let seq = 0
    for (const row of rows) {
      seq += 1
      const withSeq = { ...row, seq }
      const hash = computeLogHash(prevHash, withSeq)
      await ctx.execute('UPDATE sys_log SET seq = ?, prev_hash = ?, hash = ? WHERE id = ?', [
        seq,
        prevHash,
        hash,
        row.id,
      ])
      prevHash = hash
    }
  },
}
