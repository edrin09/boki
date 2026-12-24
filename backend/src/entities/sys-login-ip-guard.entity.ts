import { Column, Entity, PrimaryColumn, UpdateDateColumn } from 'typeorm'

/** 登录 IP 防爆破记录（P7 SE-03）：同 IP 第 20 次认证失败锁定 1 小时 */
@Entity('sys_login_ip_guard')
export class SysLoginIpGuard {
  @PrimaryColumn({ type: 'varchar', length: 64 })
  ip: string

  @Column({ name: 'failed_attempts', type: 'int', default: 0 })
  failedAttempts: number

  @Column({ name: 'locked_until', type: 'datetime', nullable: true })
  lockedUntil: Date | null

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime' })
  updatedAt: Date
}
