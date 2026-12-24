import { defineStore } from 'pinia'
import {
  authApi,
  clearRefreshToken,
  clearToken,
  getRefreshToken,
  getToken,
  setRefreshToken,
  setToken,
  type CompanyBrief,
} from '@/api'

export interface UserProfile {
  id: string
  username: string
  nickname: string
  email?: string | null
  phone?: string | null
  roles: string[]
  roleNames: string[]
  permissions: string[]
  lastLoginAt?: string | null
  /** 当前记账公司ID */
  companyId?: string | null
  /** 当前记账公司 */
  company?: CompanyBrief | null
  /** 可管理的公司列表 */
  companies?: CompanyBrief[]
  /** IC-07：是否需强制修改密码 */
  mustChangePassword?: boolean
  /** SE-04：是否已启用两步验证（TOTP） */
  totpEnabled?: boolean
}

export const useUserStore = defineStore('user', {
  state: () => ({
    token: getToken() ?? '',
    refreshToken: getRefreshToken() ?? '',
    profile: null as UserProfile | null,
    /** SE-04：当前账号是否已启用 TOTP（与 profile 同步，登录挑战阶段不变） */
    totpEnabled: false,
    loading: false,
    switching: false,
  }),

  getters: {
    isLoggedIn: (state) => !!state.token,
    isAdmin: (state) => state.profile?.roles?.includes('admin') ?? false,
    nickname: (state) => state.profile?.nickname ?? '',
    /** 当前记账公司ID */
    companyId: (state) => state.profile?.companyId ?? '',
    /** 当前记账公司 */
    currentCompany: (state) => state.profile?.company ?? null,
    /** 可管理的公司（用于切换器） */
    companies: (state) => state.profile?.companies ?? [],
    companyName: (state) => state.profile?.company?.name ?? '',
    /** 多公司时（可管理 1 家以上）才展示切换入口 */
    canSwitchCompany: (state) => (state.profile?.companies?.length ?? 0) > 1,
    /** 权限判断：admin 全通过 */
    hasPermission: (state) => (code: string | string[]) => {
      const perms = state.profile?.permissions ?? []
      if (perms.length === 0) return false
      const list = Array.isArray(code) ? code : [code]
      return list.some((c) => perms.includes(c))
    },
    /** 角色判断：admin 全通过 */
    hasRole: (state) => (codes: string | string[]) => {
      const roles = state.profile?.roles ?? []
      if (roles.includes('admin')) return true
      const list = Array.isArray(codes) ? codes : [codes]
      return list.some((c) => roles.includes(c))
    },
  },

  actions: {
    async login(username: string, password: string) {
      this.loading = true
      try {
        const res = await authApi.login({ username, password })
        // SE-04：需要两步验证时不写入任何令牌/档案，由登录页调用 verifyTotpLogin
        if (res?.requireTotp) return res
        this.applyResult(res)
        return res
      } finally {
        this.loading = false
      }
    },

    /** SE-04：完成两步验证登录，成功后落盘业务令牌 */
    async verifyTotpLogin(totpToken: string, code: string) {
      this.loading = true
      try {
        const res = await authApi.verifyTotpLogin({ totpToken, code })
        this.applyResult(res)
        return res
      } finally {
        this.loading = false
      }
    },

    /** 拉取当前用户信息（刷新页面后恢复状态） */
    async fetchProfile() {
      if (!this.token) return null
      const res = await authApi.profile()
      this.profile = res
      this.totpEnabled = !!res?.totpEnabled
      return res
    },

    /**
     * 切换记账公司。
     *
     * 后端为隔离边界重新签发带 companyId 的令牌，
     * 因此切换后必须整体刷新，避免残留上一个公司的缓存数据。
     */
    async switchCompany(companyId: string) {
      if (!companyId || companyId === this.companyId) return null
      this.switching = true
      try {
        const res = await authApi.switchCompany(companyId)
        this.applyResult(res)
        return res
      } finally {
        this.switching = false
      }
    },

    /** 应用登录/切换公司的返回结果 */
    applyResult(res: {
      accessToken: string
      refreshToken?: string
      mustChangePassword?: boolean
      user: any
      company: CompanyBrief | null
      companies: CompanyBrief[]
    }) {
      this.token = res.accessToken
      setToken(res.accessToken)
      // SE-07：仅在返回新 refreshToken 时更新（switch-company 保留原 refreshToken）
      if (res.refreshToken) {
        this.refreshToken = res.refreshToken
        setRefreshToken(res.refreshToken)
      }
      this.profile = {
        ...(this.profile ?? {}),
        ...res.user,
        mustChangePassword:
          res.mustChangePassword ?? res.user?.mustChangePassword ?? false,
        companyId: res.company?.id ?? null,
        company: res.company,
        companies: res.companies ?? [],
      }
      this.totpEnabled = !!res.user?.totpEnabled
    },

    async logout() {
      try {
        await authApi.logout()
      } catch {
        // 无状态 JWT，忽略退出接口异常
      }
      this.reset()
    },

    reset() {
      this.token = ''
      this.refreshToken = ''
      this.profile = null
      this.totpEnabled = false
      this.switching = false
      clearToken()
      clearRefreshToken()
    },

    async changePassword(oldPassword: string, newPassword: string) {
      await authApi.changePassword({ oldPassword, newPassword })
      this.reset()
    },
  },
})
