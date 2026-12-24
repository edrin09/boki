import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/**
 * 操作日志（AU-03 结构化实体/记录/前后值；AU-05 哈希链防篡改）
 */
@Entity('sys_log')
export class SysLog {
  @PrimaryGeneratedColumn('uuid')
  id: string

  /** 单调递增序号（哈希链顺序；运行时由 SystemService 串行分配） */
  @Index('idx_sys_log_seq')
  @Column({ type: 'int', nullable: true, comment: '日志序号（哈希链顺序）' })
  seq: number | null

  @Column({ name: 'user_id', type: 'varchar', nullable: true })
  userId: string | null

  @Column({ length: 50, nullable: true })
  username: string | null

  @Column({ length: 50, nullable: true, comment: '模块' })
  module: string | null

  @Column({ length: 100, nullable: true, comment: '操作描述' })
  action: string | null

  @Column({ length: 10, nullable: true, comment: '请求方式' })
  method: string | null

  @Column({ length: 200, nullable: true, comment: '请求路径' })
  path: string | null

  @Column({ type: 'text', nullable: true, comment: '请求参数' })
  params: string | null

  /** AU-03：业务实体类型（voucher / account / initial_balance / closing 等） */
  @Index('idx_sys_log_entity')
  @Column({ name: 'entity_type', type: 'varchar', length: 50, nullable: true, comment: '业务实体类型' })
  entityType: string | null

  /** AU-03：业务记录 ID */
  @Index('idx_sys_log_record')
  @Column({ name: 'record_id', type: 'varchar', length: 64, nullable: true, comment: '业务记录 ID' })
  recordId: string | null

  /** AU-03：变更前值（JSON，已脱敏） */
  @Column({ name: 'before_value', type: 'text', nullable: true, comment: '变更前值' })
  beforeValue: string | null

  /** AU-03：变更后值（JSON，已脱敏） */
  @Column({ name: 'after_value', type: 'text', nullable: true, comment: '变更后值' })
  afterValue: string | null

  /** AU-05：上一条日志哈希 */
  @Column({ name: 'prev_hash', type: 'varchar', length: 64, nullable: true, comment: '上一条日志哈希' })
  prevHash: string | null

  /** AU-05：本条日志哈希 sha256(prevHash + '|' + canonical) */
  @Column({ type: 'varchar', length: 64, nullable: true, comment: '本条日志哈希' })
  hash: string | null

  @Column({ length: 50, nullable: true })
  ip: string | null

  @Column({ name: 'user_agent', length: 300, nullable: true })
  userAgent: string | null

  @Column({ type: 'boolean', default: true, comment: '是否成功' })
  success: boolean

  @Column({ name: 'error_msg', type: 'text', nullable: true })
  errorMsg: string | null

  @Column({ type: 'int', default: 0, comment: '耗时(ms)' })
  duration: number

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date
}
