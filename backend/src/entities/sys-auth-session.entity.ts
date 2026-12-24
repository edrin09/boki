import { Column, CreateDateColumn, Entity, Index, PrimaryColumn } from 'typeorm'

/**
 * 登录会话（P7 SE-02 / SE-07）
 * 每次登录创建一条会话，JWT 通过 jti 绑定会话；登出/强制下线撤销会话后旧 access/refresh 立即失效。
 * refresh_token 只保存 SHA-256 哈希，不保存明文。
 */
@Entity('sys_auth_session')
export class SysAuthSession {
  @PrimaryColumn({ type: 'varchar', length: 36 })
  id: string

  @Index('idx_auth_session_user_id')
  @Column({ name: 'user_id', type: 'varchar', length: 36, comment: '用户 ID' })
  userId: string

  @Column({ name: 'auth_version', type: 'int', default: 0, comment: '会话创建时的认证版本号' })
  authVersion: number

  @Column({ name: 'company_id', type: 'varchar', length: 36, nullable: true, comment: '当前记账公司 ID' })
  companyId: string | null

  @Index('idx_auth_session_refresh_hash')
  @Column({ name: 'refresh_token_hash', type: 'varchar', length: 64, nullable: true, comment: 'refresh token 的 SHA-256 哈希' })
  refreshTokenHash: string | null

  @Column({ name: 'refresh_expires_at', type: 'datetime', nullable: true, comment: 'refresh token 过期时间' })
  refreshExpiresAt: Date | null

  @Column({ type: 'varchar', length: 64, nullable: true, comment: '登录来源 IP' })
  ip: string | null

  @Column({ name: 'user_agent', type: 'varchar', length: 300, nullable: true, comment: '浏览器标识' })
  userAgent: string | null

  @CreateDateColumn({ name: 'created_at', type: 'datetime' })
  createdAt: Date

  @Column({ name: 'last_seen_at', type: 'datetime', nullable: true, comment: '最后活跃/刷新时间' })
  lastSeenAt: Date | null

  @Column({ name: 'revoked_at', type: 'datetime', nullable: true, comment: '撤销时间（登出/强制下线/改密）' })
  revokedAt: Date | null

  @Column({ name: 'revoke_reason', type: 'varchar', length: 50, nullable: true, comment: '撤销原因' })
  revokeReason: string | null
}