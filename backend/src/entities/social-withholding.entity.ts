import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/** 社保公积金参保地基数上下限与比例配置（按公司） */
@Entity('fin_social_insurance_config')
@Index('uk_social_config_company', ['companyId'], { unique: true })
export class SocialInsuranceConfig extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'region_name', length: 100, nullable: true, comment: '参保地名称' })
  regionName: string | null

  @Column({ name: 'base_min', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '社保基数下限（0 不限）' })
  baseMin: number

  @Column({ name: 'base_max', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '社保基数上限（0 不限）' })
  baseMax: number

  @Column({ name: 'fund_base_min', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '公积金基数下限（0 不限）' })
  fundBaseMin: number

  @Column({ name: 'fund_base_max', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '公积金基数上限（0 不限）' })
  fundBaseMax: number

  @Column({ name: 'pension_rate', type: 'decimal', precision: 6, scale: 2, default: 8, transformer: decimalTransformer, comment: '个人养老比例%' })
  pensionRate: number

  @Column({ name: 'medical_rate', type: 'decimal', precision: 6, scale: 2, default: 2, transformer: decimalTransformer, comment: '个人医疗比例%' })
  medicalRate: number

  @Column({ name: 'unemployment_rate', type: 'decimal', precision: 6, scale: 2, default: 0.5, transformer: decimalTransformer, comment: '个人失业比例%' })
  unemploymentRate: number

  @Column({ name: 'fund_rate', type: 'decimal', precision: 6, scale: 2, default: 12, transformer: decimalTransformer, comment: '个人公积金比例%' })
  fundRate: number

  @Column({ name: 'employer_pension_rate', type: 'decimal', precision: 6, scale: 2, default: 0, transformer: decimalTransformer, comment: '单位养老比例%' })
  employerPensionRate: number

  @Column({ name: 'employer_medical_rate', type: 'decimal', precision: 6, scale: 2, default: 0, transformer: decimalTransformer, comment: '单位医疗比例%' })
  employerMedicalRate: number

  @Column({ name: 'employer_unemployment_rate', type: 'decimal', precision: 6, scale: 2, default: 0, transformer: decimalTransformer, comment: '单位失业比例%' })
  employerUnemploymentRate: number

  @Column({ name: 'employer_fund_rate', type: 'decimal', precision: 6, scale: 2, default: 0, transformer: decimalTransformer, comment: '单位公积金比例%' })
  employerFundRate: number
}

/** 社保/公积金/个税缴纳单 */
@Entity('fin_social_payment')
@Index('uk_social_payment_no', ['companyId', 'paymentNo'], { unique: true })
export class SocialPayment extends BaseEntity {
  @Index('idx_social_payment_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'payment_no', length: 30, comment: '缴纳单号' })
  paymentNo: string

  @Column({ type: 'int', comment: '属期 YYYYMM' })
  period: number

  @Column({ name: 'pay_type', length: 20, default: 'normal', comment: 'normal 正常 / supplement 补缴' })
  payType: string

  @Column({ name: 'pay_date', type: 'date', nullable: true, comment: '缴纳日期' })
  payDate: string | null

  @Column({ name: 'bank_account_id', type: 'varchar', length: 36, nullable: true })
  bankAccountId: string | null

  @Column({ name: 'bank_account_name', length: 100, nullable: true })
  bankAccountName: string | null

  @Column({ length: 20, default: 'draft', comment: '状态：draft 待缴/部分缴纳，paid 已缴清' })
  status: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 36, nullable: true, comment: '最近一次缴纳凭证ID' })
  voucherId: string | null

  @Column({ name: 'total_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '应缴合计' })
  totalAmount: number

  @Column({ name: 'paid_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '累计实缴' })
  paidAmount: number

  @Column({ name: 'created_by', type: 'varchar', length: 36, nullable: true })
  createdBy: string | null

  @Column({ name: 'created_by_name', length: 50, nullable: true })
  createdByName: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}

/** 社保/公积金/个税缴纳单明细 */
@Entity('fin_social_payment_item')
@Index('idx_social_payment_item_payment', ['paymentId'])
export class SocialPaymentItem extends BaseEntity {
  @Index('idx_social_payment_item_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'payment_id', type: 'varchar', length: 36, comment: '缴纳单ID' })
  paymentId: string

  @Column({ length: 20, comment: '类别：social 社保 / fund 公积金 / iit 个税' })
  category: string

  @Column({ name: 'item_name', length: 50, nullable: true, comment: '险种说明' })
  itemName: string | null

  @Column({ type: 'int', comment: '属期 YYYYMM' })
  period: number

  @Column({ name: 'payable_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '应缴金额' })
  payableAmount: number

  @Column({ name: 'paid_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '本次实缴（累计）' })
  paidAmount: number

  @Column({ name: 'outstanding_amount', type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer, comment: '欠缴金额' })
  outstandingAmount: number

  @Column({ length: 200, nullable: true })
  remark: string | null

  @Column({ type: 'int', default: 0, comment: '行号' })
  sort: number
}
