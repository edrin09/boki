import { Injectable, Logger } from '@nestjs/common'
import {
  InvoiceVerifyAdapter,
  InvoiceVerifyInput,
  InvoiceVerifyResult,
  OfflineInvoiceVerifyAdapter,
} from './invoice-verify.adapter'

/** 发票查验服务：可插拔适配器，默认离线未查验，预留税局/第三方渠道注册 */
@Injectable()
export class InvoiceVerifyService {
  private readonly logger = new Logger(InvoiceVerifyService.name)
  private readonly adapters = new Map<string, InvoiceVerifyAdapter>()
  private activeName: string

  constructor() {
    const offline = new OfflineInvoiceVerifyAdapter()
    this.adapters.set(offline.name, offline)
    const envName = (process.env.INVOICE_VERIFY_PROVIDER || 'offline').trim()
    this.activeName = this.adapters.has(envName) ? envName : 'offline'
  }

  registerAdapter(adapter: InvoiceVerifyAdapter): void {
    this.adapters.set(adapter.name, adapter)
  }

  listProviders(): string[] {
    return Array.from(this.adapters.keys())
  }

  getActiveProvider(): string {
    return this.activeName
  }

  useProvider(name: string): boolean {
    if (!this.adapters.has(name)) return false
    this.activeName = name
    return true
  }

  async verify(input: InvoiceVerifyInput): Promise<InvoiceVerifyResult> {
    const adapter = this.adapters.get(this.activeName) ?? this.adapters.get('offline')!
    try {
      const result = await adapter.verify(input)
      return {
        status: result.status,
        provider: result.provider || adapter.name,
        message: result.message || '',
        verifiedAt: result.verifiedAt,
        raw: result.raw ?? null,
      }
    } catch (e: any) {
      this.logger.warn(`发票查验适配器 ${adapter.name} 执行失败：${e?.message ?? e}`)
      return {
        status: 'failed',
        provider: adapter.name,
        message: `发票查验失败：${e?.message ?? '未知错误'}`,
        verifiedAt: new Date().toISOString(),
        raw: null,
      }
    }
  }
}
