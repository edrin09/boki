import { createHash } from 'node:crypto'

/** 参与 sys_log 哈希链计算的原始行字段（DB 列别名） */
export const LOG_HASH_FIELDS = [
  'id',
  'seq',
  'createdAt',
  'userId',
  'username',
  'module',
  'action',
  'method',
  'path',
  'params',
  'ip',
  'userAgent',
  'success',
  'errorMsg',
  'duration',
  'entityType',
  'recordId',
  'beforeValue',
  'afterValue',
] as const

/** 原始 SQL 查询 sys_log 的统一列投影（与 LOG_HASH_FIELDS 对齐） */
export const SYS_LOG_RAW_SELECT =
  'id, seq, created_at AS createdAt, user_id AS userId, username, module, action, method, path, params, ' +
  'ip, user_agent AS userAgent, success, error_msg AS errorMsg, duration, entity_type AS entityType, ' +
  'record_id AS recordId, before_value AS beforeValue, after_value AS afterValue, prev_hash AS prevHash, hash'

function normalize(v: unknown): string | null {
  if (v === undefined || v === null) return null
  if (typeof v === 'boolean') return v ? '1' : '0'
  return String(v)
}

/** 规范化行内容为稳定字符串（与 SQLite 原始存储值对齐） */
export function canonicalLogRow(row: Record<string, any>): string {
  return JSON.stringify(LOG_HASH_FIELDS.map((f) => [f, normalize(row[f])]))
}

/** 计算单条日志哈希：sha256(prevHash + '|' + canonical) */
export function computeLogHash(prevHash: string | null, row: Record<string, any>): string {
  return createHash('sha256')
    .update(`${prevHash ?? ''}|${canonicalLogRow(row)}`)
    .digest('hex')
}
