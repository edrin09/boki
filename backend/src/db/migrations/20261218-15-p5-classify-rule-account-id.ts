import type { MigrationScript } from './types'

/**
 * P5 第三批 CB-10：票据归类规则目标科目改用稳定主键 target_account_id
 * - fin_classify_rule 加列 target_account_id（可空，旧数据无匹配时保持 NULL，运行期回退 code）；
 * - 按 company_id + target_account_code 匹配 fin_account.code 回填 target_account_id；
 * - 保留 target_account_code / target_account_name 兼容旧数据与外部展示。
 * 幂等：加列走 ctx.addColumn，回填只补 NULL，不改动已有数据；索引由 Index 元数据创建。
 */
export const migration20261218P5ClassifyRuleAccountId: MigrationScript = {
  version: '20261218-15-p5-classify-rule-account-id',
  description: 'P5 票据归类规则增加 target_account_id 并按 company_id+code 回填',
  async up(ctx) {
    if (await ctx.hasTable('fin_classify_rule')) {
      await ctx.addColumn('fin_classify_rule', 'target_account_id', 'varchar(36) NULL')
    }
    await ctx.reconcileEntitySchema()
    if (await ctx.hasTable('fin_classify_rule') && await ctx.hasTable('fin_account')) {
      await ctx.execute(
        "UPDATE fin_classify_rule SET target_account_id = (" +
          "SELECT a.id FROM fin_account a WHERE a.company_id = fin_classify_rule.company_id AND a.code = fin_classify_rule.target_account_code LIMIT 1" +
        ") WHERE target_account_id IS NULL AND target_account_code IS NOT NULL AND target_account_code <> ''"
      )
    }
  },
}
