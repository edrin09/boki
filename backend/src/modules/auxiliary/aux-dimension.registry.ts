import { Injectable } from '@nestjs/common'

export interface AuxOptionItem {
  id: string
  code: string
  name: string
}

/** 辅助核算维度的选项与名称提供者（内核四维由 AuxValueService 注册，插件可扩展） */
export interface AuxProvider {
  code: string
  entityType: string
  label?: string
  listOptions(companyId: string, keyword?: string): Promise<AuxOptionItem[]>
  findNames(companyId: string, ids: string[]): Promise<Map<string, string>>
}

@Injectable()
export class AuxDimensionRegistry {
  private readonly providers = new Map<string, AuxProvider>()

  register(provider: AuxProvider): void {
    if (!provider?.code) return
    this.providers.set(provider.code, provider)
  }

  get(code: string): AuxProvider | undefined {
    return this.providers.get(code)
  }

  has(code: string): boolean {
    return this.providers.has(code)
  }

  list(): AuxProvider[] {
    return Array.from(this.providers.values())
  }
}
