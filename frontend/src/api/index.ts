import { get, post, put, del, download, downloadPost, postBlob, fileStamp, type ApiResult, type RequestOptions } from './http'

/** 统一导出，业务模块从这里引用 */
export * from './http'

export type { ApiResult }

// ============ 认证 / 记账公司 ============
/** 公司简要信息（下拉选择用） */
export interface CompanyBrief {
  id: string
  code: string
  name: string
  taxNo?: string | null
  status: number
  isOwner?: boolean
}

export interface AuthResult {
  accessToken: string
  expiresIn: string
  refreshToken?: string
  refreshExpiresIn?: string
  user: any
  company: CompanyBrief | null
  companies: CompanyBrief[]
  /** IC-07：首次登录或弱密码时需强制修改密码 */
  mustChangePassword?: boolean
  /** AU-06：近期多次登录失败时的异常登录提醒 */
  loginWarning?: string
  /** SE-04：已启用 TOTP 时密码校验后仅返回挑战，不返回业务令牌 */
  requireTotp?: boolean
  totpToken?: string
}

export interface TotpStatus {
  enabled: boolean
  totpEnabled?: boolean
  confirmedAt?: string | null
}

export interface TotpSetupResult {
  secret: string
  otpauthUri: string
  otpauthUrl?: string
  issuer?: string
  account?: string
}

export interface LoginRecordItem {
  id: string
  event: string
  success: boolean
  ip?: string | null
  userAgent?: string | null
  failReason?: string | null
  createdAt: string
}

export interface LoginRecordsResult {
  total: number
  page: number
  pageSize: number
  items: LoginRecordItem[]
}

export const authApi = {
  login: (data: { username: string; password: string }) =>
    post<AuthResult>('/auth/login', data),
  /** SE-04：两步验证登录（challenge + 6 位动态码） */
  verifyTotpLogin: (data: { totpToken: string; code: string }) =>
    post<AuthResult>('/auth/totp/verify-login', data),
  totpStatus: () => get<TotpStatus>('/auth/totp/status'),
  totpSetup: () => post<TotpSetupResult>('/auth/totp/setup'),
  totpConfirm: (data: { code: string }) =>
    post<{ enabled: boolean; confirmedAt?: string }>('/auth/totp/confirm', data),
  totpDisable: (data: { password: string; code: string }) =>
    post<{ enabled: boolean; message?: string }>('/auth/totp/disable', data),
  profile: () => get<any>('/auth/profile'),
  /** 可管理的公司列表 */
  companies: () => get<CompanyBrief[]>('/auth/companies'),
  /** 切换公司：返回带新 companyId 的令牌 */
  switchCompany: (companyId: string) => post<AuthResult>('/auth/switch-company', { companyId }),
  logout: () => post('/auth/logout'),
  changePassword: (data: { oldPassword: string; newPassword: string }) =>
    post('/auth/change-password', data),
  /** SE-02：我的登录记录（仅本人） */
  loginRecords: (params?: { page?: number; pageSize?: number; event?: string }) =>
    get<LoginRecordsResult>('/auth/login-records', params),
}

// ============ 记账公司管理 ============
export const companyApi = {
  /** 内核建账入口：仅当系统还没有任何记账公司时可用（零插件也能建账套） */
  bootstrap: (data: any) => post<any>('/companies/bootstrap', data),
  /** 我可管理的公司（multi-company 插件） */
  mine: () => get<CompanyBrief[]>('/companies'),
  detail: (id: string) => get<any>(`/companies/${id}`),
  create: (data: any) => post<any>('/companies', data),
  update: (id: string, data: any) => put(`/companies/${id}`, data),
  /** 删除公司；force=true 时连同全部业务数据一并删除（不可恢复，需前端二次确认） */
  remove: (id: string, force = false) =>
    del(`/companies/${id}${force ? '?force=true' : ''}`),
  addMembers: (id: string, userIds: string[]) => post(`/companies/${id}/members`, { userIds }),
  setMembers: (id: string, data: { userIds: string[]; roleIds?: string[] }) =>
    put(`/companies/${id}/members`, data),
  removeMember: (id: string, userId: string) =>
    del(`/companies/${id}/members/${encodeURIComponent(userId)}`),
}

// ============ 工作台 / 系统 ============
export const systemApi = {
  dashboard: () => get<any>('/system/dashboard'),
  info: () => get<any>('/system/info'),
  company: () => get<any>('/system/company'),
  saveCompany: (data: {
    companyName?: string
    taxNo?: string
    taxpayerType?: string
    vatRate?: number
    taxDeclareCycle?: string
    autoPostEnabled?: number
    autoPostThreshold?: number
    /** 账套模式：1=允许制单人自审（单人账套），0=禁止自审（制单与审核必须分离） */
    allowSelfApproval?: number
  }) => put('/system/company', data),
  logs: (params?: Record<string, any>) => get<any>('/system/logs', params),
  /** AU-05：校验操作日志哈希链 */
  verifyLogs: () => get<{ valid: boolean; total: number; firstBrokenId?: string | null; brokenReason?: string }>('/system/logs/verify'),
  /** AU-05：归档后清理历史日志（至少保留 7 天） */
  cleanLogs: (data: { keepDays?: number }) =>
    post<{ message: string; archivedCount: number; archiveFile: string | null; archiveHash: string | null; deletedCount: number }>(
      '/system/logs/clean',
      data,
    ),
  /** AU-06：登录日志分页查询 */
  loginLogs: (params?: Record<string, any>) => get<any>('/system/login-logs', params),
  backups: () => get<any[]>('/system/backups'),
  createBackup: () => post<{ filename: string; size: number }>('/system/backups'),
  restore: (data: { filename: string; confirm: boolean }) =>
    post<{ message: string; filename: string; restarting: boolean }>('/system/backups/restore', data),
  /** 上传明文数据库：服务端用当前 vault.key 重新加密后暂存，随后自动重启换库 */
  restorePlain: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    form.append('confirm', 'true')
    return post<{ message: string; filename: string; vouchers: number; restarting: boolean }>(
      '/system/backups/restore-plain',
      form,
      { timeout: 300000 },
    )
  },
  removeBackup: (filename: string) => del(`/system/backups/${encodeURIComponent(filename)}`),
  downloadBackup: (filename: string) =>
    download('/system/backups/download', { filename }, filename),
  /** 明文导出：前端须二次确认，导出的文件无需密钥即可打开 */
  downloadBackupPlain: (filename: string) =>
    download(
      '/system/backups/download',
      { filename, format: 'plain' },
      filename.replace(/\.db$/, '-plain.db'),
    ),
  // ============ AI 模型设置 ============
  aiConfig: () =>
    get<{
      provider: string
      baseURL: string
      model: string
      enabled: boolean
      temperature: number
      timeoutMs: number
      apiKeyMasked: string | null
      ready: boolean
      providers: Array<{
        id: string
        name: string
        baseURL: string
        model: string
        keyRequired: boolean
        local: boolean
        remark?: string
      }>
    }>('/ai/config'),
  saveAiConfig: (data: {
    provider?: string
    baseURL?: string
    apiKey?: string
    model?: string
    enabled?: boolean
    temperature?: number
    timeoutMs?: number
  }) => put<{ message: string }>('/ai/config', data),
  testAi: () => post<{ ok: boolean; latencyMs: number; model: string }>('/ai/test'),
  aiStatus: () => get<{ ready: boolean; provider: string; model: string }>('/ai/status'),
}

// ============ 用户 / 角色 / 权限 ============
export const userApi = {
  list: (params?: Record<string, any>) => get<any>('/users', params),
  options: () => get<any[]>('/users/options'),
  detail: (id: string) => get<any>(`/users/${id}`),
  create: (data: any) => post('/users', data),
  update: (id: string, data: any) => put(`/users/${id}`, data),
  updateStatus: (id: string, status: number) => put(`/users/${id}/status`, { status }),
  assignRoles: (id: string, roleIds: string[], confirmExclusion = false) =>
    put(`/users/${id}/roles`, { roleIds, confirmExclusion }),
  resetPassword: (id: string, password: string) =>
    post(`/users/${id}/reset-password`, { password }),
  /** SE-02：管理员强制用户下线 */
  forceLogout: (id: string) => post(`/users/${id}/force-logout`),
  remove: (id: string) => del(`/users/${id}`),
}

export const roleApi = {
  list: () => get<any[]>('/roles'),
  options: () => get<any[]>('/roles/options'),
  detail: (id: string) => get<any>(`/roles/${id}`),
  create: (data: any) => post('/roles', data),
  update: (id: string, data: any) => put(`/roles/${id}`, data),
  assignPermissions: (id: string, permissionIds: string[]) =>
    put(`/roles/${id}/permissions`, { permissionIds }),
  resetPermissions: (id: string) => post(`/roles/${id}/permissions/reset`),
  remove: (id: string) => del(`/roles/${id}`),
}

export const permissionApi = {
  list: () => get<any[]>('/permissions'),
  tree: () => get<any[]>('/permissions/tree'),
  menus: () => get<any[]>('/permissions/menus'),
  create: (data: any) => post('/permissions', data),
  update: (id: string, data: any) => put(`/permissions/${id}`, data),
  remove: (id: string) => del(`/permissions/${id}`),
}

// ============ 智能识别（证件一键录入） ============
export type ExtractTarget = 'partner' | 'employee'

export interface ExtractField {
  key: string
  label: string
  value: string | number | null
  confidence: number
  targetKey: string | null
  targetLabel: string | null
  selected: boolean
}

export interface ExtractResult {
  fileName: string
  target: ExtractTarget
  targetLabel: string
  docType: string
  docTypeName: string
  docTypeMatched: boolean
  confidence: number
  source: 'ocr' | 'pdf'
  fields: ExtractField[]
  values: Record<string, string | number>
  message?: string
}

export const ocrApi = {
  status: () => get<any>('/ocr/status'),
  /** 上传证件，抽取目标档案的字段建议 */
  extract: (file: File, target: ExtractTarget) => {
    const form = new FormData()
    form.append('file', file)
    return post<ExtractResult>(`/ocr/extract?target=${target}`, form)
  },
}

// ============ 基础档案 ============
export const accountApi = {
  list: (params?: Record<string, any>) => get<any[]>('/accounts', params),
  tree: (params?: Record<string, any>) => get<any[]>('/accounts/tree', params),
  options: () => get<any[]>('/accounts/options'),
  detail: (id: string) => get<any>(`/accounts/${id}`),
  create: (data: any) => post('/accounts', data),
  update: (id: string, data: any) => put(`/accounts/${id}`, data),
  updateStatus: (id: string, status: number) => put(`/accounts/${id}/status`, { status }),
  remove: (id: string) => del(`/accounts/${id}`),
}

export const partnerApi = {
  list: (params?: Record<string, any>) => get<any>('/partners', params),
  options: (type?: string, config?: RequestOptions) => get<any[]>('/partners/options', { type }, config),
  detail: (id: string) => get<any>(`/partners/${id}`),
  create: (data: any) => post('/partners', data),
  batchCreate: (items: any[]) => post<any>('/partners/batch', { items }),
  update: (id: string, data: any) => put(`/partners/${id}`, data),
  remove: (id: string) => del(`/partners/${id}`),
}

export const bankApi = {
  list: (params?: Record<string, any>) => get<any>('/banks', params),
  options: (type?: string, config?: RequestOptions) => get<any[]>('/banks/options', { type }, config),
  detail: (id: string) => get<any>(`/banks/${id}`),
  create: (data: any) => post('/banks', data),
  update: (id: string, data: any) => put(`/banks/${id}`, data),
  remove: (id: string) => del(`/banks/${id}`),
}

export const departmentApi = {
  list: (params?: Record<string, any>) => get<any[]>('/departments', params),
  tree: (params?: Record<string, any>) => get<any[]>('/departments/tree', params),
  options: (config?: RequestOptions) => get<any[]>('/departments/options', undefined, config),
  create: (data: any) => post('/departments', data),
  update: (id: string, data: any) => put(`/departments/${id}`, data),
  remove: (id: string) => del(`/departments/${id}`),
}

export const projectApi = {
  list: (params?: Record<string, any>) => get<any>('/projects', params),
  options: (config?: RequestOptions) => get<any[]>('/projects/options', undefined, config),
  detail: (id: string) => get<any>(`/projects/${id}`),
  create: (data: any) => post('/projects', data),
  update: (id: string, data: any) => put(`/projects/${id}`, data),
  end: (id: string) => post(`/projects/${id}/end`),
  reopen: (id: string) => post(`/projects/${id}/reopen`),
  remove: (id: string) => del(`/projects/${id}`),
}

// ============ 期初余额 ============
export const initialBalanceApi = {
  list: (fiscalYear: number, accountId?: string) =>
    get<any[]>('/initial-balances', { fiscalYear, accountId }),
  check: (fiscalYear: number) => get<any>('/initial-balances/check', { fiscalYear }),
  save: (data: any) => post('/initial-balances', data),
  batch: (data: any) => post('/initial-balances/batch', data),
  remove: (id: string) => del(`/initial-balances/${id}`),
  clearYear: (fiscalYear: number) => del('/initial-balances', { params: { fiscalYear } }),
  unlock: (data: { fiscalYear: number; reason: string }) => post('/initial-balances/unlock', data),
}

// ============ 凭证 ============
export const voucherApi = {
  list: (params?: Record<string, any>) => get<any>('/vouchers', params),
  detail: (id: string) => get<any>(`/vouchers/${id}`),
  nextNo: (period: number, word = '记') =>
    get<number>('/vouchers/next-no', { period, word }),
  /** 复制凭证：返回新建草稿数据 */
  copy: (id: string) => get<any>(`/vouchers/${id}/copy`),
  create: (data: any) => post('/vouchers', data),
  update: (id: string, data: any) => put(`/vouchers/${id}`, data),
  /** 审核凭证（审核通过即自动过账入账） */
  approve: (id: string) => post(`/vouchers/${id}/approve`),
  /** 反审核凭证（已入账/已审核一步退回未审核草稿，并退出账簿与资金流水） */
  unapprove: (id: string, reason?: string) => post(`/vouchers/${id}/unapprove`, { reason }),
  /** VO-15 批量审核（审核通过即自动入账）：逐张复用单张审核校验，返回 { ok, failed } */
  batchApprove: (ids: string[]) =>
    post<{ ok: Array<{ id: string; no: string }>; failed: Array<{ id: string; no: string; message: string }> }>(
      '/vouchers/batch-approve',
      { ids },
    ),
  /** VO-15 导出 xlsx：ids 优先，否则按当前筛选条件（period/word/status/keyword） */
  exportXlsx: (data: Record<string, any>, filename?: string) =>
    downloadPost('/vouchers/export', data, filename),
  /** VO-15 打印数据：每张凭证完整分录与借贷合计；AU-07 服务端同时写入打印日志 */
  printData: (data: Record<string, any>) =>
    post<{ list: any[]; total: number; printedAt?: string; template?: string; printCount?: number }>('/vouchers/print-data', data),
  /** GAP-10 凭证 PDF 打印：服务端生成 PDF 并写入 AU-07 打印日志 */
  printPdf: (data: Record<string, any>, filename?: string) =>
    downloadPost('/vouchers/print-pdf', data, filename || '凭证打印.pdf'),
  /** AU-07 打印次数统计（凭证级打印次数、最近打印人/时间、未打印数量） */
  printStats: (params?: Record<string, any>) =>
    get<any>('/vouchers/print-stats', params),
  /** AU-07 单张凭证的打印日志 */
  printLogs: (id: string) => get<any>(`/vouchers/${id}/print-logs`),
  /** AU-10 全量校验凭证附件磁盘哈希与登记哈希 */
  verifyAttachments: () =>
    post<{ summary: any; list: any[]; abnormal: any[] }>('/vouchers/attachments/verify', {}),
  /** VO-06 修改历史（按 rev_no 升序，首条是首次修改前快照） */
  revisions: (id: string) => get<any[]>(`/vouchers/${id}/revisions`),
  /** AU-04：凭证状态流转历史（按时间升序） */
  statusLogs: (id: string) => get<any[]>(`/vouchers/${id}/status-logs`),
  /** AU-03：凭证操作记录（sys_log 按 record_id） */
  logs: (id: string) => get<any>(`/vouchers/${id}/logs`),
  /** VO-07 单据候选：可关联的票据与已上传附件 */
  evidence: (id: string) => get<any>(`/vouchers/${id}/evidence`),
  /** VO-07 上传凭证附件（multipart/form-data，字段名 file） */
  uploadAttachment: (id: string, file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>(`/vouchers/${id}/attachments`, form)
  },
  /** VO-07 移除凭证附件 */
  removeAttachment: (id: string, attachmentId: string) =>
    del<any>(`/vouchers/${id}/attachments/${attachmentId}`),
  /** VO-07 下载凭证附件 */
  downloadAttachment: (id: string, attachmentId: string, filename: string) =>
    download(`/vouchers/${id}/attachments/${attachmentId}/download`, undefined, filename),
  /** VO-07 预览凭证附件（带鉴权的二进制流，页面内生成 blob URL） */
  previewAttachment: (id: string, attachmentId: string) =>
    get(`/vouchers/${id}/attachments/${attachmentId}/preview`, undefined, { responseType: 'blob' }),
  /** VO-07 关联已有票据 */
  attachReceipt: (id: string, receiptId: string) =>
    post<{ receiptCount: number }>(`/vouchers/${id}/receipts`, { receiptId }),
  /** VO-07 解除票据关联 */
  detachReceipt: (id: string, receiptId: string) =>
    del<{ receiptCount: number }>(`/vouchers/${id}/receipts/${receiptId}`),
  cancel: (id: string, reason?: string) => post(`/vouchers/${id}/cancel`, { reason }),
  /** 红字冲销 */
  reverse: (id: string, data?: { reversalDate?: string; reason?: string }) =>
    post<{ message: string }>(`/vouchers/${id}/reverse`, data ?? {}),
  remove: (id: string) => del(`/vouchers/${id}`),
  /** 员工辅助核算选项（内核提供，供凭证录入的「员工」列使用） */
  employeeOptions: () =>
    get<Array<{ id: string; code: string; name: string; departmentName?: string | null }>>(
      '/vouchers/employee-options',
    ),
  /** 辅助核算历史：该往来单位 / 员工 / 项目名下的凭证、收付款单、借款、报销、工资 */
  auxHistory: (kind: 'partner' | 'employee' | 'project', id: string) =>
    get<any>('/vouchers/aux-history', { kind, id }),
  /** 断号检查：返回本期该凭证字的已用号、缺号、重号、已删号 */
  numberCheck: (period: number, word = '记') =>
    get<{
      period: number
      word: string
      existing: number[]
      missing: number[]
      duplicated: number[]
      deleted: number[]
    }>('/vouchers/number-check', { period, word }),
}

// ============ 期末结转 ============
export const closingApi = {
  /** 结转预览（本期损益余额 + 将生成的结转分录） */
  preview: (period: number) => get<any>('/closing/preview', { period }),
  /** 执行结转（生成已审核的结转凭证） */
  execute: (data: { period: number; voucherDate?: string; remark?: string; fingerprint?: string }) =>
    post<any>('/closing/execute', data),
  /** 取消结转（删除本期结转凭证） */
  rollback: (period: number, reason: string) =>
    post<{ message: string; reason: string }>('/closing/rollback', { period, reason }),
}

// ============ 税务管理（P6 GAP-13） ============
export const taxApi = {
  /** 增值税申报底稿 */
  vatReturn: (period: number | string) => get<any>('/tax/vat-return', { period }),
  /** 税务配置 */
  config: () => get<any>('/tax/config'),
  updateConfig: (data: Record<string, any>) => put<any>('/tax/config', data),
  /** 附加税计提（同期间幂等） */
  accrueSurcharge: (period: number | string) => post<any>('/tax/surcharge/accrue', { period: String(period) }),
  /** 按底稿/完税凭证明细生成缴税凭证 */
  paymentVoucher: (data: Record<string, any>) => post<any>('/tax/payment-voucher', data),
}

// ============ 现金银行 / 往来 / 其他收支 ============
export const cashBankApi = {
  list: (params?: Record<string, any>) => get<any>('/cash-bank', params),
  detail: (id: string) => get<any>(`/cash-bank/${id}`),
  create: (data: any) => post('/cash-bank', data),
  update: (id: string, data: any) => put(`/cash-bank/${id}`, data),
  remove: (id: string) => del(`/cash-bank/${id}`),
  /** CB-05 资金单据独立审核 / 反审核（与凭证状态解耦） */
  approve: (id: string) => post(`/cash-bank/${id}/approve`),
  unapprove: (id: string) => post(`/cash-bank/${id}/unapprove`),
}

// ============ 银行流水（对账单导入） ============
export const bankStmtApi = {
  /** 上传对账单 Excel/CSV，解析落库并自动匹配 */
  import: (file: File, bankAccountId: string) => {
    const form = new FormData()
    form.append('file', file)
    form.append('bankAccountId', bankAccountId)
    return post<any>('/bank-stmt/import', form)
  },
  list: (params?: Record<string, any>) => get<any>('/bank-stmt', params),
  summary: () => get<any>('/bank-stmt/summary'),
  reconcile: (bankAccountId: string, endPeriod?: number) =>
    get<any>('/bank-stmt/reconcile', { bankAccountId, endPeriod }),
  book: (id: string, data: { bizType: string; accountId: string; summary?: string; employeeId?: string; partnerId?: string; projectId?: string; contractId?: string }) =>
    post<any>(`/bank-stmt/${id}/book`, data),
  batchBook: () => post<any>('/bank-stmt/batch-book', {}),
  /** 逐笔勾对候选匹配（CB-01/CB-04） */
  candidates: (stmtRowId: string, dateTolerance?: number) =>
    get<any>('/bank-stmt/candidates', { stmtRowId, dateTolerance }),
  refreshCandidates: (id: string, dateTolerance?: number) =>
    post<any>(`/bank-stmt/${id}/candidates/refresh`, {}, { params: { dateTolerance } }),
  match: (id: string, data: { targetType: string; targetId: string; amount?: number; remark?: string }) =>
    post<any>(`/bank-stmt/${id}/match`, data),
  unmatch: (matchId: string) => del(`/bank-stmt/match/${matchId}`),
  matches: (id: string) => get<any>(`/bank-stmt/${id}/matches`),
  /** 批量审核由流水入账生成的草稿凭证 */
  batchApprove: (data?: { ids?: string[] }) => post<any>('/bank-stmt/batch-approve', data ?? {}),
  /** 未达账项（GAP-09） */
  outstanding: (params: { bankAccountId: string; endPeriod?: number }) =>
    get<any>('/bank-stmt/outstanding', params),
  createOutstanding: (data: any) => post<any>('/bank-stmt/outstanding', data),
  updateOutstanding: (id: string, data: any) => put<any>(`/bank-stmt/outstanding/${id}`, data),
  removeOutstanding: (id: string) => del(`/bank-stmt/outstanding/${id}`),
  /** 标准银行存款余额调节表 */
  statement: (bankAccountId: string, endPeriod?: number) =>
    get<any>('/bank-stmt/statement', { bankAccountId, endPeriod }),
  skip: (id: string, remark?: string) => post<any>(`/bank-stmt/${id}/skip`, { remark }),
  restore: (id: string) => post<any>(`/bank-stmt/${id}/restore`),
  remove: (id: string) => del(`/bank-stmt/${id}`),
  removeBatch: (batchId: string) => del(`/bank-stmt/batch/${batchId}`),
}

export const arApApi = {
  receivable: (params?: Record<string, any>) => get<any>('/ar-ap/receivable', params),
  payable: (params?: Record<string, any>) => get<any>('/ar-ap/payable', params),
  /** CB-11：未结项（分录级） */
  openItems: (params?: Record<string, any>) => get<any>('/ar-ap/open-items', params),
  /** GAP-08：往来账龄分析 */
  aging: (params?: Record<string, any>) => get<any>('/ar-ap/aging', params),
  writeOffs: (params?: Record<string, any>) => get<any>('/ar-ap/write-offs', params),
  writeOffDetail: (id: string) => get<any>(`/ar-ap/write-offs/${id}`),
  createWriteOff: (data: any) => post('/ar-ap/write-off', data),
  /** CB-11：作废核销（逻辑作废，不再物理删除） */
  removeWriteOff: (id: string, reason?: string) =>
    del(`/ar-ap/write-off/${id}${reason ? `?reason=${encodeURIComponent(reason)}` : ''}`),
}

export const incomeExpenseApi = {
  list: (params?: Record<string, any>) => get<any>('/income-expense', params),
  detail: (id: string) => get<any>(`/income-expense/${id}`),
  create: (data: any) => post('/income-expense', data),
  update: (id: string, data: any) => put(`/income-expense/${id}`, data),
  remove: (id: string) => del(`/income-expense/${id}`),
}

export const fixedExpenseApi = {
  list: (params?: Record<string, any>) => get<any>('/fixed-expenses', params),
  pending: (untilPeriod?: string) =>
    get<any>('/fixed-expenses/pending', untilPeriod ? { untilPeriod } : undefined),
  suggest: (name: string) => get<any>('/fixed-expenses/suggest', { name }),
  logs: (id: string) => get<any>(`/fixed-expenses/${id}/logs`),
  create: (data: any) => post('/fixed-expenses', data),
  generate: (untilPeriod?: string) =>
    post<any>('/fixed-expenses/generate', untilPeriod ? { untilPeriod } : {}),
  update: (id: string, data: any) => put(`/fixed-expenses/${id}`, data),
  toggleStatus: (id: string, status: number) => put(`/fixed-expenses/${id}/status`, { status }),
  remove: (id: string) => del(`/fixed-expenses/${id}`),
}

// ============ 账簿 ============
// ============ 员工 / 报销 / 工资 ============
export const employeeApi = {
  list: (params?: Record<string, any>) => get<any>('/employees', params),
  options: (onlyOnJob?: boolean, config?: RequestOptions) =>
    get<any[]>('/employees/options', { onlyOnJob }, config),
  detail: (id: string) => get<any>(`/employees/${id}`),
  /** 员工欠款明细：借款单列表 + 核销流水 + 汇总 */
  debts: (id: string) => get<any>(`/employees/${id}/loans`),
  create: (data: any) => post('/employees', data),
  batchCreate: (items: any[]) => post<any>('/employees/batch', { items }),
  /** 导入员工花名册（Excel/CSV）→ 预览解析 */
  importPreview: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>('/employees/import', form)
  },
  /** 确认导入预览行 → 批量新建员工（exists 行由后端自动跳过） */
  importCommit: (data: any) => post<any>('/employees/import/commit', data),
  update: (id: string, data: any) => put(`/employees/${id}`, data),
  remove: (id: string) => del(`/employees/${id}`),
}

export const expenseClaimApi = {
  list: (params?: Record<string, any>) => get<any>('/expense-claims', params),
  detail: (id: string) => get<any>(`/expense-claims/${id}`),
  nextNo: (claimDate?: string) => get<string>('/expense-claims/next-no', { claimDate }),
  /** 导入报销单（Excel/CSV）→ 预览解析 */
  importPreview: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>('/expense-claims/import', form)
  },
  /** 确认导入预览行 → 生成报销单草稿 */
  importCommit: (data: any) => post<any>('/expense-claims/import/commit', data),
  create: (data: any) => post('/expense-claims', data),
  update: (id: string, data: any) => put(`/expense-claims/${id}`, data),
  approve: (id: string) => post(`/expense-claims/${id}/approve`),
  pay: (id: string, data: any) => post(`/expense-claims/${id}/pay`, data),
  reject: (id: string, reason: string) => post(`/expense-claims/${id}/reject`, { reason }),
  remove: (id: string) => del(`/expense-claims/${id}`),
  /** 批量生成原始凭证 PDF 压缩包（ids 优先，否则按筛选条件） */
  downloadPdfPackage: (data?: Record<string, any>) =>
    downloadPost('/expense-claims/pdf-package', data, `报销单原始凭证_${fileStamp()}.zip`),
  /** 批量打印：合并为单个 A5 横向 PDF 返回 Blob（ids 优先，否则按筛选条件） */
  printMergedPdf: (data?: Record<string, any>) => postBlob('/expense-claims/pdf-merged', data),
}

// ============ 借款单 ============
export const loanApi = {
  list: (params?: Record<string, any>) => get<any>('/loans', params),
  detail: (id: string) => get<any>(`/loans/${id}`),
  nextNo: (loanDate?: string) => get<string>('/loans/next-no', { loanDate }),
  create: (data: any) => post('/loans', data),
  update: (id: string, data: any) => put(`/loans/${id}`, data),
  approve: (id: string) => post(`/loans/${id}/approve`),
  repay: (id: string, data: any) => post(`/loans/${id}/repay`, data),
  reject: (id: string, reason: string) => post(`/loans/${id}/reject`, { reason }),
  remove: (id: string) => del(`/loans/${id}`),
  /** 按员工汇总的往来余额（含未还清借款余额 balance） */
  employeeBalances: (params?: Record<string, any>) => get<any>('/loans/employee-balances', params),
  /** 导入借款单（Excel/CSV）→ 预览解析 */
  importPreview: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>('/loans/import', form)
  },
  /** 确认导入预览行 → 生成借款单草稿 */
  importCommit: (data: any) => post<any>('/loans/import/commit', data),
  /** 批量生成原始凭证 PDF 压缩包（ids 优先，否则按筛选条件） */
  downloadPdfPackage: (data?: Record<string, any>) =>
    downloadPost('/loans/pdf-package', data, `借款单原始凭证_${fileStamp()}.zip`),
  /** 批量打印：合并为单个 A5 横向 PDF 返回 Blob（ids 优先，否则按筛选条件） */
  printMergedPdf: (data?: Record<string, any>) => postBlob('/loans/pdf-merged', data),
}

export const payrollApi = {
  list: (params?: Record<string, any>) => get<any>('/payrolls', params),
  detail: (id: string) => get<any>(`/payrolls/${id}`),
  generate: (data: any) => post('/payrolls/generate', data),
  /** 导入工资表（Excel/CSV/图片/PDF）→ 预览解析 */
  importPreview: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>('/payrolls/import', form)
  },
  /** 确认导入预览行 → 生成工资单草稿 */
  importCommit: (data: { period: number; payDate: string; rows: any[]; remark?: string }) =>
    post('/payrolls/import/commit', data),
  create: (data: any) => post('/payrolls', data),
  update: (id: string, data: any) => put(`/payrolls/${id}`, data),
  approve: (id: string) => post(`/payrolls/${id}/approve`),
  pay: (id: string, data: any) => post(`/payrolls/${id}/pay`, data),
  remove: (id: string) => del(`/payrolls/${id}`),
  /** 批量生成原始凭证 PDF 压缩包（ids 优先，否则按筛选条件） */
  downloadPdfPackage: (data?: Record<string, any>) =>
    downloadPost('/payrolls/pdf-package', data, `工资表原始凭证_${fileStamp()}.zip`),
  /** 批量打印：合并为单个 A5 横向 PDF 返回 Blob（ids 优先，否则按筛选条件） */
  printMergedPdf: (data?: Record<string, any>) => postBlob('/payrolls/pdf-merged', data),
  /** 工资发放资金前置校验（预检） */
  fundCheck: (id: string, data?: { bankAccountId?: string; payDate?: string }) =>
    post<any>(`/payrolls/${id}/fund-check`, data ?? {}),
  /** 工资单发放资金校验记录（倒序分页） */
  fundLogs: (id: string, params?: { page?: number; pageSize?: number }) =>
    get<any>(`/payrolls/${id}/fund-logs`, params),
  /** 释放垫付资金占用（仅管理员，付款凭证已作废/红冲后） */
  fundRelease: (id: string, data: { reason: string; evidenceVoucherId: string }) =>
    post<any>(`/payrolls/${id}/fund-release`, data),
  /** 查询发放资金校验规则配置 */
  fundGuardConfig: () => get<any>('/payrolls/fund-guard/config'),
  /** 修改发放资金校验规则配置（仅管理员，必填原因） */
  saveFundGuardConfig: (data: Record<string, any>) =>
    put<any>('/payrolls/fund-guard/config', data),
  /** 垫付资金占用完整性巡检 */
  fundGuardIntegrity: () => get<any>('/payrolls/fund-guard/integrity'),
}

export const booksApi = {
  ledger: (params?: Record<string, any>) => get<any>('/books/ledger', params),
  subLedger: (params?: Record<string, any>) => get<any>('/books/sub-ledger', params),
  balance: (params?: Record<string, any>) => get<any>('/books/balance', params),
  trialBalance: (params?: Record<string, any>) => get<any>('/books/trial-balance', params),
  /** GAP-18 科目汇总表 */
  accountSummary: (params?: Record<string, any>) => get<any>('/books/account-summary', params),
  /** GAP-18 凭证汇总表 */
  voucherSummary: (params?: Record<string, any>) => get<any>('/books/voucher-summary', params),
  /** GAP-17 辅助核算余额表 */
  auxBalance: (params?: Record<string, any>) => get<any>('/books/aux-balance', params),
  /** 年初数比对：本年年初 vs 上年年末（IB-08） */
  yearBeginCompare: (params?: Record<string, any>) =>
    get<any>('/books/year-begin-compare', params),
  /** GAP-10 账簿 PDF 打印：kind=balance|trial-balance|ledger */
  printPdf: (params: Record<string, any>, filename?: string) =>
    download('/books/print', { ...params, format: 'pdf' }, filename || '账簿打印.pdf'),
}

// ============ 辅助核算维度（按注册表动态返回） ============
export interface AuxDimensionDef {
  code: string
  name: string
  entityType?: string
  sort?: number
  source?: string
}

export const auxDimensionApi = {
  /** 启用且已注册 provider 的维度定义 */
  list: () => get<AuxDimensionDef[]>('/aux-dimensions'),
  /** 当前公司的维度选项 */
  options: (code: string, keyword?: string, config?: RequestOptions) =>
    get<any[]>(`/aux-dimensions/${encodeURIComponent(code)}/options`, { keyword }, config),
}

// ============ 报表 ============
export const reportApi = {
  balanceSheet: (params?: Record<string, any>) => get<any>('/reports/balance-sheet', params),
  profitLoss: (params?: Record<string, any>) => get<any>('/reports/profit-loss', params),
  ledger: (params?: Record<string, any>) => get<any>('/reports/ledger', params),
  cashFlow: (params?: Record<string, any>) => get<any>('/reports/cash-flow', params),
  expenseAnalysis: (params?: Record<string, any>) => get<any>('/reports/expense-analysis', params),
  monthlyClose: (params?: Record<string, any>) => get<any>('/reports/monthly-close', params),
  overview: (params?: Record<string, any>) => get<any>('/reports/overview', params),
  cockpit: (params?: Record<string, any>) => get<any>('/reports/cockpit', params),
  /** RP-03/RP-04 报表项目映射维护 */
  itemMaps: (reportCode?: string) => get<any>('/reports/item-maps', reportCode ? { reportCode } : undefined),
  createItemMap: (data: { reportCode: string; itemCode: string; accountCodePrefix: string }) =>
    post<any>('/reports/item-maps', data),
  deleteItemMap: (id: string) => del<any>(`/reports/item-maps/${id}`),
  resetItemMaps: (reportCode: string) => post<any>('/reports/item-maps/reset', {}, { params: { reportCode } }),
  /** RP-03 利润表出表登记（存在未映射损益类科目时被拦截） */
  issueProfitLoss: (data: Record<string, any>) => post<any>('/reports/profit-loss/issue', data),
  revokeProfitLossIssue: (period: number) => del<any>(`/reports/profit-loss/issue/${period}`),
  /** RP-07 正式导出（XLSX/PDF 服务端生成） */
  exportReport: (type: 'balance-sheet' | 'profit-loss' | 'cash-flow', format: 'xlsx' | 'pdf', params?: Record<string, any>, filename?: string) =>
    download('/reports/export', { ...(params || {}), type, format }, filename || `report_${type}_${format}.${format}`),
  /** GAP-16 报表附注 */
  notes: (params: { reportCode: string; period: number }) => get<any>('/reports/notes', params),
  createNote: (data: Record<string, any>) => post<any>('/reports/notes', data),
  updateNote: (id: string, data: Record<string, any>) => put<any>(`/reports/notes/${id}`, data),
  deleteNote: (id: string) => del<any>(`/reports/notes/${id}`),
  reconcileNotes: (params: { reportCode: string; period: number; fiscalYear?: number; includeUnapproved?: boolean }) =>
    get<any>('/reports/notes/reconcile', params),
  /** RP-08 月度结账检查（内核 closing） */
  monthlyCheck: (params?: Record<string, any>) => get<any>('/closing/monthly-check', params),
  /** AU-08 年度归档 */
  archives: () => get<any>('/reports/archives'),
  generateArchive: (fiscalYear: number) => post<any>('/reports/archives', { fiscalYear }),
  downloadArchive: (id: string, filename?: string) => download(`/reports/archives/${id}/download`, undefined, filename || `archive_${id}.zip`),
  importArchivePreview: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return post<any>('/reports/archives/import-preview', form, { headers: { 'Content-Type': 'multipart/form-data' } })
  },
}

// ============ 插件市场 ============
export interface PluginManifest {
  id: string
  name: string
  version: string
  apiVersion: string
  description?: string
  icon?: string
  author?: string
  license?: string
  trust?: string
  scopeMode?: string
  kind?: string
  dependencies?: Record<string, string>
  /** 软依赖：仅共享数据/接口，停用后相关功能降级，不拦截、不隐藏 */
  optionalDependencies?: Record<string, string>
  permissions?: string[]
  /** 本插件替代的旧插件 id 列表（如 projects 替代 contracts） */
  replaces?: string[]
  tables?: string[]
  contributes?: Record<string, any>
}

export interface MarketPlugin {
  manifest: PluginManifest
  installed: boolean
  enabled: boolean
  installedVersion?: string
  hasUpdate: boolean
}

export interface InstalledPlugin {
  manifest: PluginManifest
  enabled: boolean
  installedAt: string
  dir: string
  /** 是否有更新：前端用远程市场目录比对（内核不持有目录版本） */
  hasUpdate?: boolean
  /** 硬依赖中缺失（未安装/未启用）的项；此时插件会从菜单隐藏 */
  missingDependencies?: string[]
}

export interface PluginActionResult {
  id: string
  restartRequired: boolean
  installed?: string[]
  enabled?: boolean
  keepData?: boolean
}

// ============ 远程插件市场（boki-market 独立服务端）============

export interface RemoteMarketCategory {
  id: string
  name: string
  parentId?: string | null
  sort?: number
  icon?: string
}

export interface RemoteMarketPlugin extends MarketPlugin {
  kind?: string
  category?: string
  categories?: string[]
  price?: number
  currency?: string
  download?: string
  sha256?: string
  size?: number
}

export interface RemoteMarketCatalog {
  market?: string
  publishedAt?: string
  version?: number
  categories?: RemoteMarketCategory[]
  plugins: RemoteMarketPlugin[]
}

export interface RemoteMarketStatus {
  enabled: boolean
  url?: string
  market?: string
  snapshotVersion?: number
  publishedAt?: string
  snapshotStale?: boolean
  publicKeysConfigured: boolean
  /** 不可用原因（未配置地址 / 健康检查失败），原样展示给管理员 */
  error?: string
}

/** 远程插件安装超时：与后端 DOWNLOAD_TIMEOUT_MS（10 分钟）保持一致，避免大包被 30s 全局超时中断 */
const REMOTE_INSTALL_TIMEOUT_MS = 600_000

export const pluginApi = {
  installed: () => get<InstalledPlugin[]>('/plugins'),
  manifests: () => get<PluginManifest[]>('/plugins/manifests'),
  detail: (id: string) => get<{ manifest: PluginManifest; installed: boolean; enabled: boolean }>(`/plugins/${id}`),
  remoteStatus: () => get<RemoteMarketStatus>('/market/remote/status'),
  remoteCatalog: () => get<RemoteMarketCatalog>('/market/remote/catalog'),
  // 插件包可达上百 MB，下载+解包远超全局 30s 超时；与后端 DOWNLOAD_TIMEOUT_MS（10 分钟）对齐
  remoteInstall: (id: string, licenseKey?: string) =>
    post<PluginActionResult>(
      `/market/remote/plugins/${id}/install`,
      licenseKey ? { licenseKey } : {},
      { timeout: REMOTE_INSTALL_TIMEOUT_MS },
    ),
  enable: (id: string) => post<PluginActionResult>(`/plugins/${id}/enable`),
  disable: (id: string) => post<PluginActionResult>(`/plugins/${id}/disable`),
  uninstall: (id: string, keepData = true) =>
    del<PluginActionResult>(`/plugins/${id}?keepData=${keepData}`),
}

/**
 * 合同功能是否可用：
 * - 已合并环境：projects 插件已启用加载且 manifest.replaces 包含 'contracts'
 * - 旧独立环境：contracts 插件已启用加载
 * 使用 manifests()（后端仅返回已启用且依赖满足的插件 manifest），避免 installed() 中停用项的误判。
 */
export async function isContractFeatureAvailable(): Promise<boolean> {
  try {
    const list = await pluginApi.manifests()
    const manifests: any[] = Array.isArray(list) ? list : []
    if (manifests.some((m) => m?.id === 'contracts')) return true
    return manifests.some((m) => m?.id === 'projects' && Array.isArray(m.replaces) && m.replaces.includes('contracts'))
  } catch {
    return false
  }
}
