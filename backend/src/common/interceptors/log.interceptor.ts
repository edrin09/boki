import {
  CallHandler,
  ExecutionContext,
  Injectable,
  NestInterceptor,
} from '@nestjs/common'
import { Reflector } from '@nestjs/core'
import { Observable, tap } from 'rxjs'
import type { Request, Response } from 'express'
import { OPERATION_KEY } from '../decorators/operation.decorator'
import { tryGetCurrentUser } from '../utils/request.util'
import { SystemService } from '../../modules/system/system.service'

/** 不记录请求级日志的路径前缀（认证事件由 AU-06 登录日志记录，避免重复） */
const IGNORE_PATHS = ['/auth/login', '/auth/logout', '/auth/profile']

/** 核心单据路径：参数不按 1000 字截断，上限提升到 64KB */
const CORE_PATH_PREFIXES = [
  '/vouchers',
  '/initial-balance',
  '/accounts',
  '/closing',
  '/period',
  '/periods',
  '/receipts',
  '/payrolls',
  '/invoices',
]

/** 路径首段 → 实体类型映射 */
const ENTITY_TYPE_MAP: Record<string, string> = {
  vouchers: 'voucher',
  accounts: 'account',
  'initial-balance': 'initial-balance',
  closing: 'closing',
  periods: 'period',
  period: 'period',
  roles: 'role',
  users: 'user',
  partners: 'partner',
  companies: 'company',
  receipts: 'receipt',
  partners_: 'partner',
}

function redact(input: any, depth = 0): any {
  if (input === null || input === undefined) return input
  if (typeof input !== 'object') return input
  if (depth > 5) return '[Object]'
  if (Array.isArray(input)) return input.slice(0, 200).map((v) => redact(v, depth + 1))
  const out: Record<string, any> = {}
  for (const [k, v] of Object.entries(input)) {
    if (/password|passwd|secret|token/i.test(k)) out[k] = '***'
    else out[k] = redact(v, depth + 1)
  }
  return out
}

/** 去掉全局路由前缀（默认 /api），得到业务路径（/vouchers/...、/auth/login 等） */
function normalizePath(req: Request): string {
  const raw = (req.path || req.url?.split('?')[0] || '/').trim()
  const prefix = '/' + String(process.env.APP_PREFIX || 'api').replace(/^\/+|\/+$/g, '')
  if (prefix !== '/' && (raw === prefix || raw.startsWith(prefix + '/'))) {
    return raw.slice(prefix.length) || '/'
  }
  return raw
}

/**
 * 操作日志拦截器：所有写操作（POST/PUT/PATCH/DELETE）均记录，不再要求 @Operation；
 * 带 @Operation 的查询仍记录。核心单据路径参数保留到 64KB，其余截断 1000 字。
 * AU-03：提取 entityType / recordId，便于按单据追溯。
 */
@Injectable()
export class LogInterceptor implements NestInterceptor {
  constructor(
    private readonly reflector: Reflector,
    private readonly systemService: SystemService,
  ) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<any> {
    const http = context.switchToHttp()
    const req = http.getRequest<Request>()
    const res = http.getResponse<Response>()

    const description = this.reflector.getAllAndOverride<string>(OPERATION_KEY, [
      context.getHandler(),
      context.getClass(),
    ])
    const normalizedPath = normalizePath(req)
    if (IGNORE_PATHS.includes(normalizedPath)) {
      return next.handle()
    }
    const isWrite = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(req.method.toUpperCase())
    if (!description && !isWrite) {
      return next.handle()
    }

    const startAt = Date.now()
    const user = tryGetCurrentUser(req)
    const action = description || `${req.method.toUpperCase()} ${normalizedPath}`

    return next.handle().pipe(
      tap({
        next: () => {
          void this.write({
            req,
            description: action,
            userId: user?.sub ?? null,
            username: user?.username ?? null,
            duration: Date.now() - startAt,
            success: res.statusCode < 400,
          })
        },
        error: (err: any) => {
          void this.write({
            req,
            description: action,
            userId: user?.sub ?? null,
            username: user?.username ?? null,
            duration: Date.now() - startAt,
            success: false,
            errorMsg: err?.message ?? String(err),
          })
        },
      }),
    )
  }

  private async write(params: {
    req: Request
    description: string
    userId: string | null
    username: string | null
    duration: number
    success: boolean
    errorMsg?: string
  }): Promise<void> {
    const { req } = params
    const body = req.body
    const normalizedPath = normalizePath(req)
    const segments = normalizedPath.split('/').filter(Boolean)
    const moduleName = segments[0] ?? ''
    const entityType = ENTITY_TYPE_MAP[moduleName] ?? moduleName ?? null
    const recordId =
      (req.params as any)?.id ??
      (body && typeof body === 'object' && typeof body.id === 'string' ? body.id : null) ??
      null
    const isCore = CORE_PATH_PREFIXES.some((p) => normalizedPath === p || normalizedPath.startsWith(p + '/'))
    const limit = isCore ? 65536 : 1000
    let paramsText: string | null = null
    try {
      if (body && typeof body === 'object') {
        const redacted = redact(body)
        paramsText = JSON.stringify(redacted).slice(0, limit)
      }
    } catch {
      paramsText = null
    }

    await this.systemService.record({
      userId: params.userId,
      username: params.username,
      module: moduleName,
      action: params.description,
      method: req.method,
      path: req.originalUrl ?? req.url,
      params: paramsText,
      entityType: entityType ? String(entityType).slice(0, 50) : null,
      recordId: recordId ? String(recordId).slice(0, 64) : null,
      ip:
        (req.headers['x-forwarded-for'] as string)?.split(',')[0]?.trim() ||
        req.ip ||
        req.socket?.remoteAddress ||
        null,
      userAgent: (req.headers['user-agent'] ?? '').slice(0, 300) || null,
      success: params.success,
      errorMsg: params.errorMsg ?? null,
      duration: params.duration,
    })
  }
}
