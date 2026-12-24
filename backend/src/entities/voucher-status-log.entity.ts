import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/**
 * AU-04 凭证状态流转历史（与业务状态变更同事务写入）
 */
@Entity('fin_voucher_status_log')
@Index('idx_voucher_status_log_voucher', ['companyId', 'voucherId', 'createdAt'])
export class VoucherStatusLog {
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Column({ name: 'company_id', type: 'varchar', length: 64 })
  companyId: string

  @Column({ name: 'voucher_id', type: 'varchar', length: 64 })
  voucherId: string

  @Column({ name: 'from_status', type: 'varchar', length: 20, nullable: true })
  fromStatus: string | null

  @Column({ name: 'to_status', type: 'varchar', length: 20 })
  toStatus: string

  @Column({ name: 'operator_id', type: 'varchar', length: 64, nullable: true })
  operatorId: string | null

  @Column({ name: 'operator_name', type: 'varchar', length: 50, nullable: true })
  operatorName: string | null

  @Column({ type: 'varchar', length: 200, nullable: true })
  reason: string | null

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date
}
