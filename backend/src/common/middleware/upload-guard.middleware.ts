import type { NextFunction, Request, Response } from 'express'
import {
  getUploadMaxConcurrent,
  getUploadWindowMaxBytes,
  getUploadWindowMs,
} from '../../config/security.config'
import { getClientIp } from '../utils/client-ip.util'

interface UploadUsageEntry {
  ts: number
  bytes: number
}

const usageByIp = new Map<string, UploadUsageEntry[]>()
let activeUploads = 0

/** 测试/诊断用：当前并发上传数与窗口占用（只读快照） */
export function getUploadGuardState(): { active: number; ips: number } {
  return { active: activeUploads, ips: usageByIp.size }
}

function isMultipartUpload(req: Request): boolean {
  const method = (req.method || '').toUpperCase()
  if (method !== 'POST' && method !== 'PUT' && method !== 'PATCH') return false
  const contentType = String(req.headers['content-type'] ?? '').toLowerCase()
  return contentType.includes('multipart/form-data')
}

function pruneUsage(entries: UploadUsageEntry[], now: number, windowMs: number): UploadUsageEntry[] {
  const cutoff = now - windowMs
  let index = 0
  while (index < entries.length && entries[index].ts <= cutoff) index++
  return index > 0 ? entries.slice(index) : entries
}

function currentUsage(ip: string, now: number, windowMs: number): { entries: UploadUsageEntry[]; bytes: number } {
  const existing = usageByIp.get(ip) ?? []
  const entries = pruneUsage(existing, now, windowMs)
  if (entries.length) usageByIp.set(ip, entries)
  else usageByIp.delete(ip)
  return { entries, bytes: entries.reduce((sum, item) => sum + item.bytes, 0) }
}

function parseDeclaredLength(req: Request): number {
  const raw = req.headers['content-length']
  const value = Number(Array.isArray(raw) ? raw[0] : raw)
  return Number.isFinite(value) && value > 0 ? value : 0
}

/** 统计请求体实际到达的字节数（包裹 req 的 data 监听，不主动消费流，不改变现有行为） */
function instrumentRequestBytes(req: Request): () => number {
  let bytes = 0
  const anyReq = req as any
  const methods = ['on', 'addListener', 'prependListener'] as const
  for (const methodName of methods) {
    const original = anyReq[methodName]
    if (typeof original !== 'function') continue
    anyReq[methodName] = function (event: string | symbol, listener: any, ...rest: any[]) {
      if (event === 'data' && typeof listener === 'function') {
        const wrapped = function (this: any, chunk: any, ...args: any[]) {
          try {
            if (Buffer.isBuffer(chunk)) bytes += chunk.length
            else if (typeof chunk === 'string') bytes += Buffer.byteLength(chunk)
            else if (chunk && typeof chunk.byteLength === 'number') bytes += chunk.byteLength
          } catch {
            // 仅统计用途，忽略计量异常
          }
          return listener.call(this, chunk, ...args)
        }
        return original.call(this, event, wrapped, ...rest)
      }
      return original.call(this, event, listener, ...rest)
    }
  }
  return () => bytes
}

function rejectUpload(req: Request, res: Response, status: number, code: string, message: string): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.status(status).json({ code, message, path: req.originalUrl ?? req.url, timestamp: Date.now() })
}

/**
 * 全局上传守卫中间件（SE-03）：覆盖内核与动态插件全部路由。
 * - 并发上限 UPLOAD_MAX_CONCURRENT（默认 2），超限 429 UPLOAD_BUSY
 * - 按 IP 滑动窗口流量上限 UPLOAD_WINDOW_MS / UPLOAD_WINDOW_MAX_MB（默认 60000 / 1024MB），超限 429 UPLOAD_QUOTA_EXCEEDED
 * - 请求结束/错误/中断一律释放并发与计量，避免计数泄漏
 */
export function uploadGuardMiddleware(req: Request, res: Response, next: NextFunction): void {
  if (!isMultipartUpload(req)) return next()

  const ip = getClientIp(req) || 'unknown'
  const now = Date.now()
  const windowMs = getUploadWindowMs()
  const maxBytes = getUploadWindowMaxBytes()
  const usage = currentUsage(ip, now, windowMs)
  const declared = parseDeclaredLength(req)

  // 先看配额：Content-Length 未知时为 0，后续仍按实际流量核算
  if (usage.bytes + declared > maxBytes) {
    rejectUpload(req, res, 429, 'UPLOAD_QUOTA_EXCEEDED', '上传流量超出当前时间窗口限额，请稍后再试')
    return
  }

  const maxConcurrent = getUploadMaxConcurrent()
  if (activeUploads >= maxConcurrent) {
    rejectUpload(req, res, 429, 'UPLOAD_BUSY', '当前上传任务较多，请稍后再试')
    return
  }

  activeUploads += 1
  const entry: UploadUsageEntry = { ts: now, bytes: declared }
  const list = pruneUsage(usage.entries, now, windowMs)
  list.push(entry)
  usageByIp.set(ip, list)

  const getActualBytes = instrumentRequestBytes(req)
  let settled = false
  const settle = () => {
    if (settled) return
    settled = true
    activeUploads = Math.max(0, activeUploads - 1)
    // 以实际到达的字节为准：错误/中断时只计已消耗部分，未传输的不占配额
    entry.bytes = getActualBytes()
  }

  res.once('finish', settle)
  res.once('close', settle)
  req.once('error', settle)
  req.once('aborted', settle)

  next()
}
