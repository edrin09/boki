import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { CashBankBizType } from '../common/enums'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 现金银行单据（收 / 付 / 转账 / 费用报销 / 其他收入）
 * 每张单据自动生成一张记账凭证，通过 voucherId 关联。
 */
@Entity('fin_cash_flow')
export class CashFlow extends BaseEntity {
  @Index('idx_cash_flow_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 20, comment: '业务类型：receipt/payment/transfer/expense/income' })
  bizType: CashBankBizType | string

  @Column({ name: 'biz_date', type: 'date', comment: '业务日期' })
  bizDate: string

  @Column({ name: 'bank_account_id', type: 'varchar', comment: '资金账户ID（收付方）' })
  bankAccountId: string

  @Column({ name: 'bank_account_name', length: 100, comment: '资金账户名称快照' })
  bankAccountName: string

  @Column({ name: 'account_id', type: 'varchar', nullable: true, comment: '对方会计科目ID' })
  accountId: string | null

  @Column({ name: 'account_name', length: 100, nullable: true, comment: '对方科目名称快照' })
  accountName: string | null

  /** 转账时的转入账户 */
  @Column({ name: 'to_bank_account_id', type: 'varchar', nullable: true })
  toBankAccountId: string | null

  @Column({ name: 'to_bank_account_name', length: 100, nullable: true })
  toBankAccountName: string | null

  @Column({ name: 'to_account_id', type: 'varchar', nullable: true, comment: '转入账户对应科目ID' })
  toAccountId: string | null

  @Column({ name: 'partner_id', type: 'varchar', nullable: true })
  partnerId: string | null

  @Column({ name: 'department_id', type: 'varchar', nullable: true })
  departmentId: string | null

  @Column({ name: 'project_id', type: 'varchar', nullable: true })
  projectId: string | null

  @Index('idx_cash_flow_contract')
  @Column({ name: 'contract_id', type: 'varchar', length: 36, nullable: true, comment: '关联合同ID（收款归集合同累计收款）' })
  contractId: string | null

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  amount: number

  @Column({ length: 200, default: '', comment: '摘要' })
  summary: string

  @Column({ name: 'voucher_id', type: 'varchar', nullable: true, comment: '生成的凭证ID' })
  voucherId: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  /** CB-05：资金单据独立审核状态：draft 草稿 / approved 已审核（与凭证审核解耦） */
  @Column({ length: 20, default: 'draft', comment: '审核状态：draft/approved' })
  status: string

  @Column({ name: 'approved_by', type: 'varchar', nullable: true, comment: '审核人ID' })
  approvedBy: string | null

  @Column({ name: 'approved_by_name', length: 50, nullable: true, comment: '审核人姓名' })
  approvedByName: string | null

  @Column({ name: 'approved_at', type: 'datetime', nullable: true, comment: '审核时间' })
  approvedAt: Date | null
}

/** 逐笔勾对匹配目标类型：凭证 / 资金单据 */
export type BankReconcileTargetType = 'voucher' | 'cash_flow'

/**
 * 银行流水逐笔勾对匹配记录（CB-01）
 * 一条流水可匹配多张凭证/资金单据（一对多分拆匹配），合计金额不得超过流水金额。
 */
@Entity('fin_bank_reconcile_match')
@Index('idx_bank_match_company', ['companyId'])
@Index('idx_bank_match_stmt', ['stmtRowId'])
@Index('idx_bank_match_target', ['targetType', 'targetId'])
@Index('uk_bank_match_stmt_target', ['companyId', 'stmtRowId', 'targetType', 'targetId'], { unique: true })
export class BankReconcileMatch extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'bank_account_id', type: 'varchar' })
  bankAccountId: string

  @Column({ name: 'stmt_row_id', type: 'varchar' })
  stmtRowId: string

  @Column({ name: 'target_type', length: 20, comment: '匹配目标类型：voucher/cash_flow' })
  targetType: BankReconcileTargetType | string

  @Column({ name: 'target_id', type: 'varchar', length: 36 })
  targetId: string

  @Column({ name: 'matched_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  matchedAmount: number

  @Column({ name: 'matched_by', type: 'varchar', nullable: true })
  matchedBy: string | null

  @Column({ name: 'matched_by_name', length: 50, nullable: true })
  matchedByName: string | null

  @Column({ name: 'matched_at', type: 'datetime', nullable: true })
  matchedAt: Date | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}

/** 未达账项四类口径（GAP-09） */
export const BANK_OUTSTANDING_TYPES = [
  'enterprise_received_bank_not',
  'enterprise_paid_bank_not',
  'bank_received_enterprise_not',
  'bank_paid_enterprise_not',
] as const

export type BankOutstandingType = (typeof BANK_OUTSTANDING_TYPES)[number]

/**
 * 银行存款余额调节表未达账项（GAP-09）
 * 金额一律正数，增减方向由 type 决定。
 */
@Entity('fin_bank_outstanding_item')
@Index('idx_bank_outstanding_company', ['companyId'])
@Index('idx_bank_outstanding_account', ['bankAccountId'])
export class BankOutstandingItem extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'bank_account_id', type: 'varchar' })
  bankAccountId: string

  @Column({
    length: 40,
    comment: 'enterprise_received_bank_not/enterprise_paid_bank_not/bank_received_enterprise_not/bank_paid_enterprise_not',
  })
  type: BankOutstandingType | string

  @Column({ name: 'biz_date', type: 'date', comment: '业务日期' })
  bizDate: string

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '金额（正数）' })
  amount: number

  @Column({ length: 200, default: '', comment: '摘要' })
  summary: string

  @Column({ length: 200, nullable: true })
  remark: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null
}

/** 往来核销记录 */
@Entity('fin_write_off')
@Index('idx_write_off_partner', ['partnerId', 'type'])
export class WriteOff extends BaseEntity {
  @Index('idx_write_off_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 20, comment: '核销类型：receivable 应收 / payable 应付' })
  type: string

  @Column({ name: 'partner_id', type: 'varchar', comment: '往来单位ID' })
  partnerId: string

  @Column({ name: 'partner_name', length: 100, comment: '往来单位名称快照' })
  partnerName: string

  @Column({ name: 'biz_date', type: 'date', comment: '核销日期' })
  bizDate: string

  @Column({ name: 'bank_account_id', type: 'varchar', comment: '收付款资金账户ID' })
  bankAccountId: string

  @Column({ name: 'bank_account_name', length: 100 })
  bankAccountName: string

  @Column({ name: 'account_id', type: 'varchar', nullable: true, comment: '应收/应付科目ID' })
  accountId: string | null

  @Column({ name: 'account_name', length: 100, nullable: true })
  accountName: string | null

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  amount: number

  @Column({ length: 200, default: '', comment: '摘要' })
  summary: string

  @Column({ name: 'voucher_id', type: 'varchar', nullable: true })
  voucherId: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  /** 状态：posted 有效 / voided 已作废（作废不物理删除，明细保留） */
  @Index('idx_write_off_status')
  @Column({ length: 20, default: 'posted', comment: '状态：posted 有效 / voided 已作废' })
  status: string

  @Column({ name: 'voided_at', type: 'datetime', nullable: true })
  voidedAt: Date | null

  @Column({ name: 'voided_by', type: 'varchar', nullable: true })
  voidedBy: string | null

  @Column({ name: 'voided_by_name', length: 50, nullable: true })
  voidedByName: string | null

  @Column({ name: 'void_reason', length: 200, nullable: true })
  voidReason: string | null
}

/**
 * 核销明细（CB-11）：记录一笔核销在各未结项上的分摊
 * - source_type = voucher_entry：source_entry_id 指向被核销的应收/应付分录（fin_voucher_entry.id）
 * - source_type = legacy：无法归集到具体分录的核销金额（如只有期初余额、历史核销无明细）
 */
@Entity('fin_write_off_detail')
@Index('idx_write_off_detail_company_writeoff', ['companyId', 'writeOffId'])
@Index('idx_write_off_detail_company_entry', ['companyId', 'sourceEntryId'])
@Index('idx_write_off_detail_company_partner', ['companyId', 'partnerId'])
export class WriteOffDetail extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'write_off_id', type: 'varchar', comment: '核销主记录ID' })
  writeOffId: string

  @Column({ name: 'partner_id', type: 'varchar', nullable: true, comment: '往来单位ID' })
  partnerId: string | null

  @Column({ name: 'source_type', length: 20, default: 'voucher_entry', comment: '来源类型：voucher_entry/legacy' })
  sourceType: string

  @Column({ name: 'source_entry_id', type: 'varchar', nullable: true, comment: '来源分录ID fin_voucher_entry.id' })
  sourceEntryId: string | null

  @Column({ name: 'source_voucher_id', type: 'varchar', nullable: true, comment: '来源凭证ID' })
  sourceVoucherId: string | null

  @Column({ name: 'source_voucher_no', type: 'int', nullable: true, comment: '来源凭证号快照' })
  sourceVoucherNo: number | null

  @Column({ name: 'source_biz_date', type: 'date', nullable: true, comment: '来源业务日期快照' })
  sourceBizDate: string | null

  @Column({ name: 'source_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '来源未结项原始金额快照' })
  sourceAmount: number

  @Column({ name: 'written_off_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '本次核销金额' })
  writtenOffAmount: number

  @Column({ length: 200, nullable: true, comment: '备注' })
  remark: string | null
}

/** 其他收支单据 */
@Entity('fin_income_expense')
export class IncomeExpense extends BaseEntity {
  @Index('idx_income_expense_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 20, comment: '类型：income 收入 / expense 支出' })
  bizType: string

  @Column({ name: 'biz_date', type: 'date' })
  bizDate: string

  @Column({ name: 'bank_account_id', type: 'varchar', nullable: true, comment: '收付款账户ID' })
  bankAccountId: string | null

  @Column({ name: 'bank_account_name', length: 100, nullable: true })
  bankAccountName: string | null

  @Column({ name: 'account_id', type: 'varchar', comment: '收入/费用科目ID' })
  accountId: string

  @Column({ name: 'account_name', length: 100 })
  accountName: string

  @Column({ name: 'partner_id', type: 'varchar', nullable: true })
  partnerId: string | null

  @Column({ name: 'department_id', type: 'varchar', nullable: true })
  departmentId: string | null

  @Column({ name: 'project_id', type: 'varchar', nullable: true })
  projectId: string | null

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  amount: number

  @Column({ length: 200, default: '', comment: '摘要' })
  summary: string

  @Column({ name: 'voucher_id', type: 'varchar', nullable: true })
  voucherId: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}

/** 银行流水行状态 */
export const BankStmtStatus = {
  BOOKED: 'booked', // 已入账（已生成资金单据+凭证）
  MATCHED: 'matched', // 已匹配其他单据（如借款单），无需重复记账
  PENDING: 'pending', // 待确认（用户选科目后入账）
  SKIPPED: 'skipped', // 已跳过（已在其他模块记账/无需记账）
} as const

/**
 * 银行流水行（对账单导入）
 * 一行流水 = 一条银行账户资金变动。入账复用现金银行单据链路生成凭证。
 * CB-03：字段按银行视角命名——bankOut = 银行支出（资金流出），bankIn = 银行收入（资金流入），
 * 与会计借贷视角相反（会计上收入记银行存款借方、支出记贷方）；对外 VO 统一给 direction/正数 amount。
 */
@Entity('fin_bank_stmt_row')
@Index('idx_bank_stmt_company', ['companyId'])
@Index('idx_bank_stmt_batch', ['batchId'])
export class BankStmtRow extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 36, comment: '导入批次ID' })
  batchId: string

  @Column({ name: 'bank_account_id', type: 'varchar', comment: '资金账户ID' })
  bankAccountId: string

  @Column({ name: 'row_date', type: 'date', comment: '交易日期' })
  rowDate: string

  @Column({ length: 200, default: '', comment: '摘要/用途' })
  summary: string

  @Column({ name: 'counter_name', length: 100, nullable: true, comment: '对方户名' })
  counterName: string | null

  @Column({ name: 'counter_account', length: 50, nullable: true, comment: '对方账号' })
  counterAccount: string | null

  @Column({ name: 'flow_no', length: 50, nullable: true, comment: '银行流水号' })
  flowNo: string | null

  @Column({ name: 'bank_out', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '银行支出（资金流出）' })
  bankOut: number

  @Column({ name: 'bank_in', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '银行收入（资金流入）' })
  bankIn: number

  @Column({ type: 'decimal', precision: 18, scale: 2, nullable: true, transformer: decimalTransformer, comment: '账户余额' })
  balance: number | null

  @Column({ length: 20, default: 'pending', comment: '状态：booked/matched/pending/skipped' })
  status: string

  @Column({ name: 'match_info', length: 200, default: '', comment: '匹配/建议说明' })
  matchInfo: string

  @Column({ name: 'suggest_biz_type', length: 20, nullable: true, comment: '建议业务类型' })
  suggestBizType: string | null

  @Column({ name: 'suggest_account_id', type: 'varchar', nullable: true, comment: '建议对方科目ID' })
  suggestAccountId: string | null

  @Column({ name: 'suggest_account_code', length: 20, nullable: true, comment: '建议对方科目编码' })
  suggestAccountCode: string | null

  @Column({ name: 'suggest_account_name', length: 100, nullable: true, comment: '建议对方科目名称' })
  suggestAccountName: string | null

  @Column({ name: 'suggest_partner_id', type: 'varchar', nullable: true, comment: '建议往来单位ID' })
  suggestPartnerId: string | null

  @Column({ name: 'suggest_employee_id', type: 'varchar', nullable: true, comment: '建议员工ID（对方户名命中员工时）' })
  suggestEmployeeId: string | null

  @Column({ name: 'auto_bookable', type: 'integer', default: 0, comment: '高置信建议：1=可一键智能批量入账' })
  autoBookable: number

  @Column({ name: 'cash_flow_id', type: 'varchar', nullable: true, comment: '生成的资金单据ID' })
  cashFlowId: string | null

  @Column({ name: 'voucher_id', type: 'varchar', nullable: true, comment: '生成的凭证ID' })
  voucherId: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}
