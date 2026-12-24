import { randomUUID } from 'node:crypto'
import type { MigrationScript } from './types'
import { ACCOUNT_SEED, CATEGORY_LABELS, NEW_STANDARD_ACCOUNT_CODES, inferCategory, type SeedAccountNode } from '../seeds/account.seed'
import { seedDefaultReportItemMaps } from '../../common/report/report-item-map.catalog'

function collectNewNodes(nodes: SeedAccountNode[], out: SeedAccountNode[]): void {
  for (const n of nodes) {
    if ((NEW_STANDARD_ACCOUNT_CODES as readonly string[]).includes(n.code)) out.push(n)
    if (n.children?.length) collectNewNodes(n.children, out)
  }
}

/**
 * P4 报表与档案（RP-03/RP-04/AU-07）：
 * - 新表 fin_report_item_map（报表项目↔科目映射）、fin_report_issue（出表登记）、fin_voucher_print_log（凭证打印日志），由 reconcile 按实体创建；
 * - 为已有公司补齐新准则一级科目（4002/6115/6117/6702/6703）；
 * - 为已有公司补齐利润表/现金流量表默认映射。幂等。
 */
export const migration20261218P4ReportVoucherAudit: MigrationScript = {
  version: '20261218-09-p4-report-voucher-audit',
  description: 'P4：报表项目映射/出表登记/凭证打印日志表，新准则科目与默认映射补种',
  async up(ctx) {
    await ctx.reconcileEntitySchema()
    const nodes: SeedAccountNode[] = []
    collectNewNodes(ACCOUNT_SEED, nodes)
    const companies = (await ctx.queryRunner.query('SELECT id FROM sys_company')) as Array<{ id: string }>
    for (const company of companies) {
      for (const node of nodes) {
        const exists = (await ctx.queryRunner.query(
          'SELECT id FROM fin_account WHERE company_id = ? AND code = ? LIMIT 1',
          [company.id, node.code],
        )) as unknown[]
        if (exists.length) continue
        const category = inferCategory(node.code)
        const fullName = (CATEGORY_LABELS[category] ?? String(category)) + '.' + node.name
        await ctx.execute(
          'INSERT INTO fin_account (id, company_id, code, name, full_name, category, level, direction, parent_id, is_leaf, auxiliary_types, is_cash, is_bank, is_controlled, control_role, enabled_date, is_system, status, sort, remark, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 1, ?, NULL, 1, NULL, 0, 0, 0, NULL, NULL, 0, 1, ?, NULL, datetime(\'now\'), datetime(\'now\'))',
          [randomUUID(), company.id, node.code, node.name, fullName, category, node.direction, node.sort ?? 0],
        )
      }
      await seedDefaultReportItemMaps(ctx.dataSource.manager, company.id)
    }
  },
}
