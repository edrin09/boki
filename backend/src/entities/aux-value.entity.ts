import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'

/** 凭证分录辅助核算纵表（每个分录每个维度一行，UNIQUE(entry_id, dimension_code)） */
@Entity('fin_voucher_entry_aux')
@Index('uk_entry_aux_dim', ['entryId', 'dimensionCode'], { unique: true })
@Index('idx_entry_aux_value', ['companyId', 'dimensionCode', 'valueId'])
@Index('idx_entry_aux_voucher', ['voucherId'])
export class VoucherEntryAux extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'entry_id', type: 'varchar', length: 36 })
  entryId: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 36 })
  voucherId: string

  @Column({ name: 'dimension_code', type: 'varchar', length: 50 })
  dimensionCode: string

  @Column({ name: 'value_id', type: 'varchar', length: 64 })
  valueId: string

  @Column({ name: 'value_name', type: 'varchar', length: 200, nullable: true })
  valueName: string | null
}

/** 期初余额辅助核算纵表（每条期初行按辅助组合拆分，保留同一科目多组合多条期初行语义） */
@Entity('fin_initial_balance_aux')
@Index('uk_initial_aux_dim', ['initialBalanceId', 'dimensionCode'], { unique: true })
@Index('idx_initial_aux_value', ['companyId', 'dimensionCode', 'valueId'])
@Index('idx_initial_aux_balance', ['initialBalanceId'])
export class InitialBalanceAux extends BaseEntity {
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'initial_balance_id', type: 'varchar', length: 36 })
  initialBalanceId: string

  @Column({ name: 'fiscal_year', type: 'int' })
  fiscalYear: number

  @Column({ name: 'account_id', type: 'varchar', length: 36 })
  accountId: string

  @Column({ name: 'dimension_code', type: 'varchar', length: 50 })
  dimensionCode: string

  @Column({ name: 'value_id', type: 'varchar', length: 64 })
  valueId: string

  @Column({ name: 'value_name', type: 'varchar', length: 200, nullable: true })
  valueName: string | null
}
