/** 发票查验输入 */
export interface InvoiceVerifyInput {
  invoiceNo: string
  invoiceCode?: string | null
  invoiceDate?: string | null
  totalAmount?: number | null
  sellerTaxNo?: string | null
}

/** 查验结果：verified 已查验 / unverified 未查验 / failed 查验失败 */
export type InvoiceVerifyStatus = 'verified' | 'unverified' | 'failed'

export interface InvoiceVerifyResult {
  status: InvoiceVerifyStatus
  provider: string
  message: string
  verifiedAt: string | null
  raw?: Record<string, unknown> | null
}

/** 可插拔发票查验适配器（预留税局/第三方查验渠道） */
export interface InvoiceVerifyAdapter {
  readonly name: string
  verify(input: InvoiceVerifyInput): Promise<InvoiceVerifyResult>
}

/** 离线默认适配器：未配置任何查验渠道，一律返回未查验 */
export class OfflineInvoiceVerifyAdapter implements InvoiceVerifyAdapter {
  readonly name = 'offline'
  async verify(_input: InvoiceVerifyInput): Promise<InvoiceVerifyResult> {
    return {
      status: 'unverified',
      provider: this.name,
      message: '未配置发票查验渠道，离线模式下默认未查验，请人工核验发票真伪',
      verifiedAt: null,
      raw: null,
    }
  }
}
