import { Injectable } from '@nestjs/common'
import { DataSource } from 'typeorm'
import { DataScopeMode } from '../enums'
import { getCompanyContext } from './company-context'

/** 解析后的数据范围：all=true 表示不受限；否则仅允许 departmentIds 命中的分录 */
export interface DataScopeFilter {
  all: boolean
  departmentIds: string[]
}

export const ALL_DATA_SCOPE: DataScopeFilter = { all: true, departmentIds: [] }

/**
 * IC-10 统一数据范围服务。
 *
 * 每次请求都按「当前用户角色 + 当前账套成员关系」实时查库解析，不使用 JWT 中的范围缓存，
 * 因此角色 dataScope 由 department 改为 all 后，同一 token 的下一次请求立即恢复全部数据。
 * 规则：admin 或任一角色为 all → 全部；部门档取 sys_user_company.department_id；
 * 多角色取并集；部门档未绑定部门或未知档位（project/self 本批不开放）→ 空集（fail-closed）。
 */
@Injectable()
export class DataScopeService {
  constructor(private readonly dataSource: DataSource) {}

  /** 当前请求的数据范围；无认证用户上下文（系统任务/种子）时保持原有全部可见 */
  async resolveCurrent(): Promise<DataScopeFilter> {
    const ctx = getCompanyContext()
    if (!ctx?.userId) return { ...ALL_DATA_SCOPE }
    return this.resolveForUser(ctx.userId, ctx.companyId)
  }

  /** 按用户 + 账套解析数据范围 */
  async resolveForUser(userId: string, companyId: string): Promise<DataScopeFilter> {
    const roles: Array<{ code: string; dataScope: string | null }> = await this.dataSource.query(
      'SELECT r.code AS code, r.data_scope AS dataScope FROM sys_role r INNER JOIN sys_user_role ur ON ur.role_id = r.id WHERE ur.user_id = ?',
      [userId],
    )
    if (!roles.length) return { ...ALL_DATA_SCOPE }
    if (roles.some((r) => r.code === 'admin' || r.dataScope === DataScopeMode.ALL)) {
      return { ...ALL_DATA_SCOPE }
    }
    if (!roles.some((r) => r.dataScope === DataScopeMode.DEPARTMENT)) {
      return { all: false, departmentIds: [] }
    }
    const rows: Array<{ departmentId: string | null }> = await this.dataSource.query(
      "SELECT DISTINCT uc.department_id AS departmentId FROM sys_user_company uc WHERE uc.user_id = ? AND uc.company_id = ? AND uc.status = 1 AND uc.department_id IS NOT NULL AND TRIM(uc.department_id) != ''",
      [userId, companyId],
    )
    const departmentIds = [...new Set(rows.map((r) => r.departmentId).filter((v): v is string => !!v))]
    return { all: false, departmentIds }
  }
}
