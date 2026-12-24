import {
  ArgumentsHost,
  Catch,
  ExceptionFilter,
  HttpException,
  HttpStatus,
  Logger,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import { QueryFailedError } from 'typeorm'

/**
 * 统一异常处理过滤器
 */
@Catch()
export class HttpExceptionFilter implements ExceptionFilter {
  private readonly logger = new Logger(HttpExceptionFilter.name)

  catch(exception: unknown, host: ArgumentsHost): void {
    const ctx = host.switchToHttp()
    const response = ctx.getResponse<Response>()
    const request = ctx.getRequest<Request>()

    let status: number = HttpStatus.INTERNAL_SERVER_ERROR
    let code: number | string = status
    let message: string | string[] = '服务器内部错误'
    let errorMsg: string | null = null
    let extraData: unknown = null
    let reasonCode: string | undefined
    let detail: unknown

    if (exception instanceof HttpException) {
      status = exception.getStatus()
      code = status
      const res = exception.getResponse() as any
      // SE-03：Nest FileInterceptor 会把 Multer LIMIT_FILE_SIZE 转成 PayloadTooLargeException('File too large')，
      // 这里统一映射为业务错误码 FILE_TOO_LARGE 与中文提示（HTTP 413）。
      const rawMessage = typeof res === 'string' ? res : Array.isArray(res?.message) ? res.message[0] : res?.message
      const isMulterFileTooLarge = status === HttpStatus.PAYLOAD_TOO_LARGE && (
        exception.message === 'File too large' ||
        rawMessage === 'File too large' ||
        (res && typeof res === 'object' && res.error === 'Payload Too Large')
      )
      if (isMulterFileTooLarge) {
        code = 'FILE_TOO_LARGE'
        message = '上传文件超过大小限制'
      } else if (typeof res === 'string') {
        message = res
      } else if (res && typeof res === 'object') {
        message = res.message ?? exception.message
        errorMsg = typeof res.error === 'string' ? res.error : null
        // 业务错误码：内核/插件可以抛 { code: 42300, message, data }，
        // 此时 `code` 用业务码，HTTP 状态码保持不变（前端按 code 分支处理）。
        // 也支持字符串业务码（如 PAYROLL_FUND_GUARD_BLOCKED），并透传 reasonCode / detail。
        if (typeof res.code === 'number' && Number.isFinite(res.code)) {
          code = res.code
        } else if (typeof res.code === 'string' && res.code) {
          code = res.code
        }
        if (typeof res.reasonCode === 'string') reasonCode = res.reasonCode
        if (res.detail !== undefined) detail = res.detail
        if (res.data !== undefined && res.data !== null) {
          extraData = res.data
        }
      } else {
        message = exception.message
      }
    } else if ((exception as any)?.name === 'MulterError') {
      // SE-03：上传超限/非法统一中文 JSON，绝不落成 500
      const multerCode = String((exception as any)?.code ?? '')
      if (multerCode === 'LIMIT_FILE_SIZE') {
        status = HttpStatus.PAYLOAD_TOO_LARGE
        code = 'FILE_TOO_LARGE'
        message = '上传文件超过大小限制'
      } else {
        status = HttpStatus.BAD_REQUEST
        code = 'UPLOAD_INVALID'
        message = '上传文件不符合要求'
      }
    } else if (exception instanceof QueryFailedError) {
      const driverError: any = (exception as any).driverError ?? {}
      const driverCode = driverError.code ?? ''
      if (driverCode === 'SQLITE_CONSTRAINT' || driverCode === 'SQLITE_CONSTRAINT_UNIQUE') {
        status = HttpStatus.BAD_REQUEST
        code = status
        message = '数据已存在或违反唯一/外键约束'
      } else if (driverCode === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        status = HttpStatus.BAD_REQUEST
        code = status
        message = '该数据已被其他单据引用，无法删除'
      } else {
        message = `数据库操作失败：${exception.message}`
      }
      this.logger.error(`QueryFailed: ${exception.message}`, exception.stack)
    } else if (exception instanceof Error) {
      message = exception.message
      this.logger.error(`Unhandled: ${exception.message}`, exception.stack)
    }

    const normalizedMessage = Array.isArray(message)
      ? (message[0] ?? '参数校验失败')
      : message || '请求失败'

    response.status(status).json({
      code,
      message: normalizedMessage,
      ...(reasonCode !== undefined ? { reasonCode } : {}),
      ...(detail !== undefined ? { detail } : {}),
      data: extraData,
      errors: Array.isArray(message) ? message : undefined,
      error: errorMsg ?? undefined,
      path: request.url,
      timestamp: Date.now(),
    })
  }
}
