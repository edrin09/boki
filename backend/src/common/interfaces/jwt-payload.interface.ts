/**
 * JWT 载荷
 */
export interface JwtPayload {
  /** 用户ID */
  sub: string
  /**
   * 当前记账公司ID（多公司隔离的关键，可为空）。
   * 切换公司会重新签发令牌，因此该值由服务端签名保证不可伪造。
   */
  companyId?: string | null
  /** 认证版本号（sys_user.auth_version） */
  ver: number
  /** 会话 ID（sys_auth_session.id），登出/强制下线后旧令牌立即失效 */
  jti: string
  iat?: number
  exp?: number
}

/**
 * 当前登录用户（挂载到 request.user）
 */
export interface CurrentUser extends JwtPayload {
  id: string
  username: string
  nickname: string
  /** 角色标识列表（每次请求由数据库身份解析注入） */
  roles: string[]
  /** 权限标识列表（每次请求由数据库身份解析注入） */
  permissions: string[]
  /** 是否需要强制修改密码（首次登录/弱密码/密码过期） */
  mustChangePassword?: boolean
}
