import { Controller, Get, Param, Query } from '@nestjs/common'
import { AuxValueService } from './aux-value.service'
import { Authenticated } from '../../common/decorators/authenticated.decorator'
import { Operation } from '../../common/decorators/operation.decorator'

/** 辅助核算维度定义与选项（按注册表动态返回，不写死维度枚举） */
@Controller('aux-dimensions')
export class AuxController {
  constructor(private readonly auxValue: AuxValueService) {}

  /** 启用且已注册 provider 的维度定义 */
  @Get()
  @Authenticated()
  @Operation('查询启用的辅助核算维度定义')
  async list() {
    const defs = await this.auxValue.listDefinitions()
    return defs
      .filter((d) => d.enabled && d.registered)
      .map((d) => ({
        code: d.code,
        name: d.name,
        entityType: d.entityType,
        sort: d.sort,
        source: d.source,
      }))
  }

  /** 当前公司的维度选项（{id, code, name}，对齐现有选项接口） */
  @Get(':code/options')
  @Authenticated()
  @Operation('查询辅助核算维度选项')
  options(@Param('code') code: string, @Query('keyword') keyword?: string) {
    return this.auxValue.listOptions(code, keyword)
  }
}
