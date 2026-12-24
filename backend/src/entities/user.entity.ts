import { Column, Entity, Index, JoinTable, ManyToMany } from 'typeorm'
import { BaseEntity } from './base.entity'
import { Role } from './role.entity'

/**
 * 用户
 */
@Entity('sys_user')
export class User extends BaseEntity {
  @Index('uk_user_username', { unique: true })
  @Column({ length: 50, comment: '登录账号' })
  username: string

  @Column({ length: 120, select: false, comment: '密码哈希' })
  password: string

  @Column({ length: 50, comment: '姓名/昵称' })
  nickname: string

  @Column({ length: 100, nullable: true, comment: '邮箱' })
  email: string | null

  @Column({ length: 30, nullable: true, comment: '手机号' })
  phone: string | null

  @Column({ type: 'int', default: 1, comment: '状态：1 启用 0 禁用' })
  status: number

  @Column({ name: 'auth_version', type: 'int', default: 0, comment: '认证版本号：改密/禁用/删除/角色分配后旧 token 失效' })
  authVersion: number

  @Column({ name: 'must_change_password', type: 'int', default: 0, comment: '首次登录/密码过期/存量弱密码需强制改密：1 是 0 否' })
  mustChangePassword: number

  @Column({ name: 'failed_login_attempts', type: 'int', default: 0, comment: '连续登录失败次数' })
  failedLoginAttempts: number

  @Column({ name: 'locked_until', type: 'datetime', nullable: true, comment: '账号锁定截止时间' })
  lockedUntil: Date | null

  @Column({ name: 'last_login_at', type: 'datetime', nullable: true })
  lastLoginAt: Date | null

  @Column({ name: 'last_login_ip', length: 50, nullable: true })
  lastLoginIp: string | null

  /** SE-04：TOTP 密钥（仅内部校验读取，默认查询不返回） */
  @Column({ name: 'totp_secret', type: 'varchar', length: 255, nullable: true, select: false, comment: 'TOTP 密钥（Base32）' })
  totpSecret: string | null

  @Column({ name: 'totp_enabled', type: 'int', default: 0, comment: '是否启用 TOTP：1 是 0 否' })
  totpEnabled: number

  @Column({ name: 'totp_confirmed_at', type: 'datetime', nullable: true, comment: 'TOTP 确认启用时间' })
  totpConfirmedAt: Date | null

  @Column({ name: 'totp_last_used_step', type: 'int', nullable: true, comment: '最近一次已使用的 TOTP 时间步（防重放）' })
  totpLastUsedStep: number | null

  @Column({ length: 200, nullable: true })
  remark: string | null

  /** 拥有的角色（拥有方，定义连接表） */
  @ManyToMany(() => Role, (role) => role.users)
  @JoinTable({
    name: 'sys_user_role',
    joinColumn: { name: 'user_id', referencedColumnName: 'id' },
    inverseJoinColumn: { name: 'role_id', referencedColumnName: 'id' },
  })
  roles: Role[]
}
