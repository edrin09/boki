import { Column, Entity, Index } from 'typeorm'
import { BaseEntity } from './base.entity'
import { BalanceDirection, InitialBalanceSource } from '../common/enums'
import { decimalTransformer } from '../common/transformers/decimal.transformer'

/**
 * 期初余额（按会计年度 + 科目 + 辅助核算组合）
 */
@Entity('fin_initial_balance')
@Index(
  'uk_initial_balance',
  ['companyId', 'fiscalYear', 'accountId', 'partnerId', 'departmentId', 'projectId', 'employeeId'],
  { unique: true },
)
export class InitialBalance extends BaseEntity {
  @Index('idx_initial_balance_company')
  @Column({ name: 'company_id', type: 'varchar', length: 36, default: '' })
  companyId: string

  @Column({ name: 'fiscal_year', type: 'int', comment: '会计年度，如 2026' })
  fiscalYear: number

  @Column({ name: 'account_id', type: 'varchar', comment: '会计科目ID' })
  accountId: string

  @Column({ name: 'account_code', length: 20 })
  accountCode: string

  @Column({ name: 'account_name', length: 100 })
  accountName: string

  @Column({ name: 'partner_id', type: 'varchar', nullable: true, comment: '往来单位ID' })
  partnerId: string | null

  @Column({ name: 'department_id', type: 'varchar', nullable: true, comment: '部门ID' })
  departmentId: string | null

  @Column({ name: 'project_id', type: 'varchar', nullable: true, comment: '项目ID' })
  projectId: string | null

  @Column({ name: 'employee_id', type: 'varchar', nullable: true, comment: '员工ID' })
  employeeId: string | null

  @Column({ length: 10, default: 'debit', comment: '期初余额方向：debit/credit' })
  direction: BalanceDirection

  @Column({ type: 'decimal', precision: 18, scale: 2, default: 0, transformer: decimalTransformer })
  amount: number

  /** 本年年初余额（借方），年中建账时与 amount 不同 */
  @Column({
    name: 'year_begin_debit',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '本年年初借方余额',
  })
  yearBeginDebit: number

  /** 本年年初余额（贷方） */
  @Column({
    name: 'year_begin_credit',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '本年年初贷方余额',
  })
  yearBeginCredit: number

  /** 本年年初至启用期初的累计借方发生额 */
  @Column({
    name: 'ytd_debit',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '本年累计借方发生额',
  })
  ytdDebit: number

  /** 本年年初至启用期初的累计贷方发生额 */
  @Column({
    name: 'ytd_credit',
    type: 'decimal',
    precision: 18,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
    comment: '本年累计贷方发生额',
  })
  ytdCredit: number

  /** 期初来源：manual 手工录入 / carried_forward 上年度结转生成 */
  @Column({
    name: 'source_type',
    length: 20,
    default: InitialBalanceSource.MANUAL,
    comment: '期初来源：manual/carried_forward',
  })
  sourceType: InitialBalanceSource

  /** 由哪一年结转而来（sourceType=carried_forward 时有效） */
  @Column({ name: 'carried_from_year', type: 'int', nullable: true, comment: '结转来源年度' })
  carriedFromYear: number | null

  @Column({ name: 'generated_at', type: 'datetime', nullable: true, comment: '系统生成时间' })
  generatedAt: Date | null

  @Column({ name: 'generated_by', type: 'varchar', length: 36, nullable: true, comment: '系统生成人ID' })
  generatedBy: string | null

  /**
   * 期初锁定（IB-02）：首次结账后自动置 1，此后期初余额只读，
   * 需管理员用「解锁期初余额」显式解锁并留审计。
   */
  @Column({ name: 'locked', type: 'boolean', default: false, comment: '是否已锁定期初' })
  locked: boolean

  @Column({ name: 'locked_at', type: 'datetime', nullable: true, comment: '锁定时间' })
  lockedAt: Date | null

  @Column({ name: 'locked_by', type: 'varchar', length: 36, nullable: true, comment: '锁定期初操作人ID' })
  lockedBy: string | null

  @Column({ length: 200, nullable: true })
  remark: string | null
}