import { Column, CreateDateColumn, Entity, Index, PrimaryGeneratedColumn } from 'typeorm'

/**
 * AU-06 登录/认证事件日志（只增不改，独立于 sys_log 哈希链）
 */
@Entity('sys_login_log')
export class SysLoginLog {
  @PrimaryGeneratedColumn('uuid')
  id: string

  @Column({ name: 'user_id', type: 'varchar', nullable: true, comment: '用户 ID（不存在账号失败时为空）' })
  userId: string | null

  @Index('idx_login_log_username')
  @Column({ length: 50, comment: '登录名' })
  username: string

  /** login / login-failed / logout / change-password / change-password-failed */
  @Column({ length: 30, comment: '事件类型' })
  event: string

  @Column({ type: 'boolean', default: false, comment: '是否成功' })
  success: boolean

  @Column({ length: 64, nullable: true, comment: '来源 IP' })
  ip: string | null

  @Column({ name: 'user_agent', length: 300, nullable: true, comment: '浏览器标识' })
  userAgent: string | null

  @Column({ name: 'fail_reason', length: 200, nullable: true, comment: '失败原因' })
  failReason: string | null

  @Index('idx_login_log_created_at')
  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date
}
