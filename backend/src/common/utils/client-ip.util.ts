import type { Request } from 'express'
import { isTrustProxyEnabled } from '../../config/security.config'

/** 规范化 IP：去掉 IPv4-mapped IPv6 前缀、空白，截断到数据库列宽 */
export function normalizeClientIp(raw: unknown): string {
  let ip = typeof raw === 'string' ? raw.trim() : ''
  if (!ip) return ''
  if (ip.includes(',')) ip = ip.split(',')[0].trim()
  if (ip.toLowerCase().startsWith('::ffff:')) {
    const v4 = ip.slice(7)
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(v4)) ip = v4
  }
  return ip.slice(0, 64)
}

/**
 * 获取客户端 IP。
 * - 默认只信任 Express 的 req.ip，完全不读取 X-Forwarded-For（不可伪造）。
 * - 仅 TRUST_PROXY=true 时信任 X-Forwarded-For 最左地址（Express trust proxy=1）。
 */
export function getClientIp(req: Pick<Request, 'ip' | 'headers' | 'socket'> & Record<string, any>): string {
  if (isTrustProxyEnabled()) {
    const xff = req.headers?.['x-forwarded-for']
    const raw = Array.isArray(xff) ? xff[0] : xff
    if (typeof raw === 'string' && raw.trim()) {
      const first = raw.split(',')[0].trim()
      if (first) return normalizeClientIp(first)
    }
  }
  const direct = req.ip || (req.socket as any)?.remoteAddress || ''
  return normalizeClientIp(direct)
}

/** 仅 127.0.0.0/8 与 ::1 视为本机回环地址 */
export function isLoopbackIp(raw: unknown): boolean {
  const ip = normalizeClientIp(raw)
  if (!ip) return false
  if (ip === '::1' || ip === '0:0:0:0:0:0:0:1') return true
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(ip)
}
