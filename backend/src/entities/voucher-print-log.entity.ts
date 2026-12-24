import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/** AU-07 凭证打印日志：每次打印写入一条记录，用于统计与「未打印」筛选 */
@Entity('fin_voucher_print_log')
@Index('idx_voucher_print_log_voucher', ['companyId', 'voucherId', 'printedAt'])
@Index('idx_voucher_print_log_time', ['companyId', 'printedAt'])
export class VoucherPrintLog {
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Column({ name: 'company_id', type: 'varchar', length: 64 })
  companyId: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 64 })
  voucherId: string

  @Column({ name: 'operator_id', type: 'varchar', length: 64, nullable: true })
  operatorId: string | null

  @Column({ name: 'operator_name', type: 'varchar', length: 50, nullable: true })
  operatorName: string | null

  @Column({ name: 'printed_at', type: 'datetime' })
  printedAt: Date

  @Column({ type: 'varchar', length: 40, default: 'standard', comment: '打印模板' })
  template: string

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date
}
