import type { MigrationScript } from './types'

const SEED: Array<[string, string, string, string, number]> = [
  ['core-partner', 'partner', '往来单位', 'partner', 10],
  ['core-department', 'department', '部门', 'department', 20],
  ['core-project', 'project', '项目', 'project', 30],
  ['core-employee', 'employee', '员工', 'employee', 40],
]

/** P7 PL-04 2A：辅助核算维度注册表 + 分录/期初维度纵表（幂等，兼容 DB_SYNCHRONIZE=false） */
export const migration20261219P7AuxDimension: MigrationScript = {
  version: '20261219-06-p7-aux-dimension',
  description: 'P7 PL-04 2A：fin_aux_dimension / fin_voucher_entry_aux / fin_initial_balance_aux 与四维种子、旧列回填',
  async up(ctx) {
    // 新表与索引由实体定义经 reconcile 补齐（只补缺表/缺索引，不重建已有表）
    await ctx.reconcileEntitySchema()

    for (const [id, code, name, entityType, sort] of SEED) {
      await ctx.execute(
        `INSERT OR IGNORE INTO fin_aux_dimension (id, created_at, updated_at, code, name, entity_type, enabled, sort, source)
         VALUES (?, datetime('now'), datetime('now'), ?, ?, ?, 1, ?, 'core')`,
        [id, code, name, entityType, sort],
      )
    }

    const entryDims: Array<[string, string, string, string]> = [
      ['partner', 'partner_id', 'fin_partner', 'name'],
      ['department', 'department_id', 'fin_department', 'name'],
      ['project', 'project_id', 'fin_project', 'name'],
      ['employee', 'employee_id', 'fin_employee', 'name'],
    ]
    if (await ctx.hasTable('fin_voucher_entry')) {
      for (const [code, col, refTable, refName] of entryDims) {
        const hasRef = await ctx.hasTable(refTable)
        const nameExpr =
          code === 'employee' && hasRef
            ? `COALESCE(e.employee_name, (SELECT r.${refName} FROM ${refTable} r WHERE r.id = e.${col}))`
            : hasRef
              ? `(SELECT r.${refName} FROM ${refTable} r WHERE r.id = e.${col})`
              : code === 'employee' ? 'e.employee_name' : 'NULL'
        await ctx.execute(
          `INSERT OR IGNORE INTO fin_voucher_entry_aux
             (id, created_at, updated_at, company_id, entry_id, voucher_id, dimension_code, value_id, value_name)
           SELECT lower(hex(randomblob(16))), datetime('now'), datetime('now'),
                  e.company_id, e.id, e.voucher_id, '${code}', e.${col}, ${nameExpr}
           FROM fin_voucher_entry e
           WHERE e.${col} IS NOT NULL AND TRIM(e.${col}) <> ''
             AND NOT EXISTS (SELECT 1 FROM fin_voucher_entry_aux a
                             WHERE a.entry_id = e.id AND a.dimension_code = '${code}')`,
        )
      }
    }

    if (await ctx.hasTable('fin_initial_balance')) {
      for (const [code, col, refTable, refName] of entryDims) {
        const hasRef = await ctx.hasTable(refTable)
        const nameExpr = hasRef
          ? `(SELECT r.${refName} FROM ${refTable} r WHERE r.id = b.${col})`
          : 'NULL'
        await ctx.execute(
          `INSERT OR IGNORE INTO fin_initial_balance_aux
             (id, created_at, updated_at, company_id, initial_balance_id, fiscal_year, account_id, dimension_code, value_id, value_name)
           SELECT lower(hex(randomblob(16))), datetime('now'), datetime('now'),
                  b.company_id, b.id, b.fiscal_year, b.account_id, '${code}', b.${col}, ${nameExpr}
           FROM fin_initial_balance b
           WHERE b.${col} IS NOT NULL AND TRIM(b.${col}) <> ''
             AND NOT EXISTS (SELECT 1 FROM fin_initial_balance_aux a
                             WHERE a.initial_balance_id = b.id AND a.dimension_code = '${code}')`,
        )
      }
    }
  },
}
