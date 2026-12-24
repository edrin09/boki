import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { AccountCategory, AccountControlRole, AuxiliaryType, BalanceDirection } from '../common/enums'
import { ValueTransformer } from 'typeorm'

/** 可空百分比税率：保留 null（decimalTransformer 会把 null 转成 0） */
const nullableRateTransformer: ValueTransformer = {
  to: (value?: number | string | null) => {
    if (value === undefined) return undefined
    if (value === null || value === '') return null
    const num = typeof value === 'string' ? parseFloat(value) : value
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : null
  },
  from: (value?: string | number | null) => {
    if (value === null || value === undefined || value === '') return null
    const num = typeof value === 'string' ? parseFloat(value) : value
    return Number.isFinite(num) ? Math.round(num * 100) / 100 : null
  },
}

/**
 * 会计科目（多级科目树）
 */
@Entity('fin_account')
@Index('uk_account_code', ['companyId', 'code'], { unique: true })
export class Account extends BaseEntity {
  @Index('idx_account_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ length: 20, comment: '科目编码' })
  code: string

  @Column({ length: 100, comment: '科目名称' })
  name: string

  @Column({ name: 'full_name', length: 200, comment: '全名，如：资产.货币资金.库存现金' })
  fullName: string

  @Column({ length: 20, comment: '科目类别：asset/liability/equity/cost/profit' })
  category: AccountCategory

  @Column({ type: 'int', default: 1, comment: '级次：1~4' })
  level: number

  @Column({ length: 10, comment: '余额方向：debit 借方 / credit 贷方' })
  direction: BalanceDirection

  @Column({ name: 'parent_id', type: 'varchar', nullable: true })
  parentId: string | null

  @Column({ name: 'is_leaf', type: 'boolean', default: true, comment: '是否明细科目' })
  isLeaf: boolean

  @Column({ name: 'auxiliary_types', type: 'simple-json', nullable: true, comment: '辅助核算维度数组' })
  auxiliaryTypes: AuxiliaryType[] | null

  @Column({ name: 'is_cash', type: 'boolean', default: false, comment: '是否现金科目' })
  isCash: boolean

  @Column({ name: 'is_bank', type: 'boolean', default: false, comment: '是否银行科目' })
  isBank: boolean

  @Column({ name: 'is_controlled', type: 'boolean', default: false, comment: '是否受控科目（系统专用，禁止手工记账）' })
  isControlled: boolean

  @Column({
    name: 'control_role',
    type: 'varchar',
    length: 30,
    nullable: true,
    comment: '受控角色：profit_year 本年利润 / undistributed_profit 未分配利润',
  })
  controlRole: AccountControlRole | null

  @Column({ name: 'enabled_date', type: 'date', nullable: true, comment: '启用日期' })
  enabledDate: string | null

  @Column({ name: 'is_system', type: 'boolean', default: false, comment: '系统预置科目：可停用不可删除' })
  isSystem: boolean

  @Column({ type: 'int', default: 1, comment: '状态：1 启用 0 禁用' })
  status: number

  @Column({ type: 'int', default: 0 })
  sort: number

  @Column({ length: 200, nullable: true })
  remark: string | null

  @Column({ name: 'tax_rate', type: 'decimal', precision: 6, scale: 2, nullable: true, transformer: nullableRateTransformer, comment: '默认税率（%），如 13 表示 13%' })
  taxRate: number | null
}
