/** 操作人上下文（由 Controller 从请求中提取） */
export interface Operator {
  id: string
  nickname: string
}

/**
 * 系统操作人：无请求上下文的联动清理（如删除来源单据时联动撤销/删除草稿凭证）使用，
 * 审计日志中标识为系统而非真实用户。有请求上下文的入口应尽量透传真实操作人。
 */
export const SYSTEM_OPERATOR: Operator = { id: 'system', nickname: '系统' }
