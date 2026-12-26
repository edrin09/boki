import { Column, DeleteDateColumn, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { ReceiptStatus, ReceiptType } from '../common/enums'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 票据与识别记录（一键录入的原始落盘 + 结构化结果）
 */
@Entity('fin_receipt')
@Index('uk_receipt_sha256', ['companyId', 'sha256'], { unique: true, where: 'deleted_at IS NULL' })
export class Receipt extends BaseEntity {
  @Index('idx_receipt_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'file_name', length: 255, comment: '原始文件名' })
  fileName: string

  @Column({ name: 'mime_type', length: 50, comment: '原始 MIME 类型' })
  mimeType: string

  @Column({
    name: 'receipt_type',
    length: 30,
    default: 'unknown',
    comment: '票据类型：invoice/id_card/business_license/train_ticket/receipt/unknown',
  })
  receiptType: ReceiptType | string

  @Column({ name: 'receipt_type_name', length: 50, default: '未识别', comment: '票据类型中文名' })
  receiptTypeName: string

  @Column({ name: 'storage_path', length: 500, comment: '落盘相对路径（data/uploads 下）' })
  storagePath: string

  @Column({ length: 64, comment: '文件 sha256' })
  sha256: string

  @Column({ name: 'page_count', type: 'int', default: 1, comment: '页数' })
  pageCount: number

  @Column({ name: 'raw_text', type: 'text', nullable: true, comment: '原始文本（OCR 或 PDF 文本层）' })
  rawText: string | null

  @Column({ type: 'text', nullable: true, comment: '结构化抽取结果 JSON' })
  structured: string | null

  @Column({
    type: 'float',
    default: 0,
    comment: '整体置信度 0-1',
  })
  confidence: number

  @Column({ length: 20, default: 'parsed', comment: '状态：parsed/duplicate/failed' })
  status: ReceiptStatus | string

  @Column({
    name: 'bookable',
    type: 'int',
    nullable: true,
    comment: '能否自动生成凭证：1 可，0 需人工，null 未评估',
  })
  bookable: number | null

  @Column({
    name: 'block_reason',
    length: 200,
    nullable: true,
    comment: '不能自动入账的原因（前端直接展示，避免用户到下一步才报错）',
  })
  blockReason: string | null

  @Column({ name: 'issue_date', type: 'date', nullable: true, comment: '开票/交易日期' })
  issueDate: string | null

  @Column({
    name: 'amount',
    type: 'decimal',
    precision: 18,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
    comment: '价税合计（台账汇总用）',
  })
  amount: number | null

  @Column({
    name: 'tax_amount',
    type: 'decimal',
    precision: 18,
    scale: 2,
    nullable: true,
    transformer: decimalTransformer,
    comment: '税额',
  })
  taxAmount: number | null

  @Column({ name: 'invoice_code', length: 30, nullable: true, comment: '发票代码' })
  invoiceCode: string | null

  @Column({ name: 'invoice_no', length: 30, nullable: true, comment: '发票号码' })
  invoiceNo: string | null

  @Column({ name: 'seller_name', length: 200, nullable: true, comment: '销售方名称' })
  sellerName: string | null

  @Column({ name: 'buyer_name', length: 200, nullable: true, comment: '购买方名称' })
  buyerName: string | null

  @Column({ name: 'seller_tax_no', length: 30, nullable: true, comment: '销售方纳税人识别号' })
  sellerTaxNo: string | null

  @Column({ name: 'buyer_tax_no', length: 30, nullable: true, comment: '购买方纳税人识别号' })
  buyerTaxNo: string | null

  @Column({ name: 'related_id', type: 'varchar', nullable: true, comment: '关联单据ID（报销单/凭证等，P16+ 使用）' })
  relatedId: string | null

  /**
   * 上传时的相对目录路径（浏览器 webkitRelativePath，如「采购单/张三/」）。
   * 文件夹批量上传时用于智能判定用途与归属员工；单文件上传为空。
   */
  @Column({ name: 'folder_path', type: 'varchar', length: 500, nullable: true, comment: '上传相对目录路径（文件夹批量上传时用于智能判定）' })
  folderPath: string | null

  @Column({ name: 'created_by', type: 'varchar', nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ name: 'voucher_id', type: 'varchar', nullable: true, comment: '关联凭证ID（草稿或已入账，P17 使用）' })
  voucherId: string | null

  @Index('idx_receipt_contract')
  @Column({ name: 'contract_id', type: 'varchar', length: 36, nullable: true, comment: '关联合同ID（收款/开票关联合同时写入）' })
  contractId: string | null

  /**
   * 关联的报销单ID列表（JSON 数组）。
   * 上传目录归属员工（如「采购单/张三/」）时改走报销单流程：
   * 有借款生成冲抵借款型、超出/无借款生成直接付款型，确认入账时审核报销单。
   */
  @Column({ name: 'claim_ids', type: 'text', nullable: true, comment: '关联报销单ID JSON数组（目录归属员工时生成）' })
  claimIds: string | null

  @Column({ name: 'reject_reason', length: 200, nullable: true, comment: '驳回原因' })
  rejectReason: string | null

  @Column({ name: 'confirmed_by', type: 'varchar', nullable: true })
  confirmedBy: string | null

  @Column({ name: 'confirmed_by_name', length: 50, nullable: true })
  confirmedByName: string | null

  @Column({ name: 'confirmed_at', type: 'datetime', nullable: true })
  confirmedAt: Date | null

  // RC-01：提交复核（submitted*）与复核入账（audited*）分离，状态值保持 parsed/drafted/confirmed/rejected 不变
  @Column({ name: 'submitted_by', type: 'varchar', length: 64, nullable: true, comment: '提交复核人ID' })
  submittedBy: string | null

  @Column({ name: 'submitted_by_name', type: 'varchar', length: 50, nullable: true, comment: '提交复核人姓名' })
  submittedByName: string | null

  @Column({ name: 'submitted_at', type: 'datetime', nullable: true, comment: '提交复核时间' })
  submittedAt: Date | null

  @Column({ name: 'audited_by', type: 'varchar', length: 64, nullable: true, comment: '复核入账人ID' })
  auditedBy: string | null

  @Column({ name: 'audited_by_name', type: 'varchar', length: 50, nullable: true, comment: '复核入账人姓名' })
  auditedByName: string | null

  @Column({ name: 'audited_at', type: 'datetime', nullable: true, comment: '复核入账时间' })
  auditedAt: Date | null

  @Column({ name: 'rejected_at', type: 'datetime', nullable: true })
  rejectedAt: Date | null

  // RC-02：软删除（垃圾箱）与保管期限（到期不自动物理清理，留后续运维作业）
  @DeleteDateColumn({ name: 'deleted_at', type: 'datetime', nullable: true, comment: '软删除时间（移入回收站）' })
  deletedAt: Date | null

  @Column({ name: 'deleted_by', type: 'varchar', length: 64, nullable: true, comment: '删除操作人ID' })
  deletedBy: string | null

  @Column({ name: 'deleted_by_name', type: 'varchar', length: 50, nullable: true, comment: '删除操作人姓名' })
  deletedByName: string | null

  @Column({ name: 'retention_until', type: 'datetime', nullable: true, comment: '保管期限截止（开票/创建年度 + 30 年 12-31）' })
  retentionUntil: Date | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  @Column({
    name: 'direction_override',
    length: 10,
    nullable: true,
    comment: '人工修正的进销项方向：input 进项 / output 销项（归类时优先于税号比对）',
  })
  directionOverride: 'input' | 'output' | null

  /** RC-10：首次识别时 structured 的不可变快照（人工修正不改变它） */
  @Column({ name: 'original_structured', type: 'text', nullable: true, comment: '首次识别的 structured 原样快照（不可变）' })
  originalStructured: string | null

  /** RC-10：人工修正留痕（JSON 数组：{field,oldValue,newValue,operatorId,operatorName,correctedAt}） */
  @Column({ name: 'correction_log', type: 'text', nullable: true, comment: '人工修正留痕 JSON 数组' })
  correctionLog: string | null

  /** RC-05：红字发票对应的原蓝票票据ID（红票→蓝票） */
  @Column({ name: 'reversal_of_receipt_id', type: 'varchar', length: 64, nullable: true, comment: '红票对应的原蓝票票据ID' })
  reversalOfReceiptId: string | null

  /** RC-05：本蓝票已被哪张红票冲销（蓝票→红票；仅复核入账成功后回写） */
  @Column({ name: 'reversed_by_receipt_id', type: 'varchar', length: 64, nullable: true, comment: '冲销本蓝票的红票票据ID' })
  reversedByReceiptId: string | null

  /** RC-04：发票查验状态 verified/unverified/failed（默认 unverified） */
  @Column({ name: 'verify_status', length: 20, default: 'unverified', comment: '发票查验状态：verified/unverified/failed' })
  verifyStatus: string

  /** RC-04：发票查验时间 */
  @Column({ name: 'verified_at', type: 'datetime', nullable: true, comment: '发票查验时间' })
  verifiedAt: Date | null

  /** RC-04：发票查验结果 JSON（provider/message/raw） */
  @Column({ name: 'verify_result', type: 'text', nullable: true, comment: '发票查验结果 JSON' })
  verifyResult: string | null
}
