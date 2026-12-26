import { Column, DeleteDateColumn, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { VoucherSource, VoucherStatus, VoucherWord } from '../common/enums'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 记账凭证
 */
@Entity('fin_voucher')
@Index('uk_voucher_period_no', ['companyId', 'period', 'word', 'voucherNo'], { unique: true })
@Index('idx_voucher_source', ['companyId', 'sourceType', 'sourceId'])
export class Voucher extends BaseEntity {
  @Index('idx_voucher_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'voucher_no', type: 'int', comment: '凭证号（按期间连续，从 1 开始）' })
  voucherNo: number

  @Column({ length: 10, default: '记', comment: '凭证字' })
  word: VoucherWord | string

  @Column({ type: 'int', comment: '会计期间 YYYYMM' })
  period: number

  @Column({ name: 'voucher_date', type: 'date', comment: '凭证日期' })
  voucherDate: string

  @Column({ name: 'entry_count', type: 'int', default: 0, comment: '分录条数' })
  entryCount: number

  @Column({
    name: 'debit_total',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '借方合计',
  })
  debitTotal: number

  @Column({
    name: 'credit_total',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '贷方合计',
  })
  creditTotal: number

  @Column({ length: 10, default: 'draft', comment: '状态：draft草稿/posted已入账/cancelled已作废（approved为兼容中间态）' })
  status: VoucherStatus | string

  @Column({ type: 'int', default: 0, comment: '附单据数' })
  attachments: number

  @Column({ length: 200, nullable: true, comment: '凭证说明' })
  remark: string | null

  /** 是否红字冲销凭证 */
  @Column({ name: 'is_reversal', type: 'boolean', default: false, comment: '是否红冲凭证' })
  isReversal: boolean

  /** 被红冲的原凭证ID */
  @Column({ name: 'reversal_of_id', type: 'varchar', nullable: true, comment: '原凭证ID' })
  reversalOfId: string | null

  /** 红冲本凭证的反凭证ID */
  @Column({ name: 'reversed_by_id', type: 'varchar', nullable: true, comment: '红冲凭证ID' })
  reversedById: string | null

  @Column({ length: 20, default: 'manual', comment: '来源：manual/cash_bank/ar_ap/income_expense' })
  sourceType: VoucherSource | string

  /** VO-16：来源单据ID 非空，手工/红冲凭证固定 'MANUAL'，系统单据写真实主单据 ID */
  @Column({ name: 'source_id', type: 'varchar', default: 'MANUAL', comment: '来源单据ID（手工为 MANUAL）' })
  sourceId: string

  @Index('idx_voucher_contract')
  @Column({ name: 'contract_id', type: 'varchar', length: 36, nullable: true, comment: '关联合同ID（收款入账合同累计收款归集）' })
  contractId: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true, comment: '制单人ID' })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true, comment: '制单人姓名' })
  createdByName: string | null

  @Column({ name: 'approved_by', type: 'varchar', nullable: true })
  approvedBy: string | null

  @Column({ name: 'approved_by_name', length: 50, nullable: true })
  approvedByName: string | null

  @Column({ name: 'approved_at', type: 'datetime', nullable: true })
  approvedAt: Date | null

  // ==================== 记账留痕（VO-09）====================
  // 记账 = 过账进入账簿；approved 只是审核通过，不代表已影响余额。
  @Column({ name: 'posted_by', type: 'varchar', nullable: true, comment: '记账操作人ID' })
  postedBy: string | null

  @Column({ name: 'posted_by_name', length: 50, nullable: true, comment: '记账操作人姓名' })
  postedByName: string | null

  @Column({ name: 'posted_at', type: 'datetime', nullable: true, comment: '记账时间' })
  postedAt: Date | null

  // ==================== 反审核留痕（VO-04/AU-01）====================
  // 反审核不清空 approvedBy/approvedByName/approvedAt：审核人属于历史事实，
  // 清空会让「谁审核过」永久丢失。语义约定：approvedBy = 最近一次审核人。

  @Column({ name: 'unapproved_by', type: 'varchar', nullable: true, comment: '反审核操作人ID' })
  unapprovedBy: string | null

  @Column({ name: 'unapproved_by_name', length: 50, nullable: true, comment: '反审核操作人姓名' })
  unapprovedByName: string | null

  @Column({ name: 'unapproved_at', type: 'datetime', nullable: true, comment: '反审核时间' })
  unapprovedAt: Date | null

  @Column({ name: 'unapprove_reason', length: 200, nullable: true, comment: '反审核原因' })
  unapproveReason: string | null

  // ==================== 作废留痕（VO-08）====================
  // 作废原因写独立字段，不再拼进 remark（拼 remark 会污染凭证说明，且无法结构化查询）

  @Column({ name: 'cancel_reason', length: 200, nullable: true, comment: '作废原因' })
  cancelReason: string | null

  @Column({ name: 'cancelled_by', type: 'varchar', nullable: true, comment: '作废操作人ID' })
  cancelledBy: string | null

  @Column({ name: 'cancelled_at', type: 'datetime', nullable: true, comment: '作废时间' })
  cancelledAt: Date | null

  // ==================== 软删除（VO-05/AU-02）====================
  // 凭证改为软删除：物理删除会让凭证号出现空洞却查不到痕迹，
  // 断号检查（GET /vouchers/number-check）正是靠 deleted_at 判断「这个号是被删了还是从来没存在」。
  // 注意：@DeleteDateColumn 让 TypeORM 自动给所有 select 追加 deleted_at IS NULL，
  // 取号（MAX(voucherNo)）必须显式 .withDeleted()，否则删掉的号会被重复使用。

  @DeleteDateColumn({ name: 'deleted_at', type: 'datetime', nullable: true, comment: '删除时间（软删除）' })
  deletedAt: Date | null

  @Column({ name: 'deleted_by', type: 'varchar', nullable: true, comment: '删除操作人ID' })
  deletedBy: string | null
}
