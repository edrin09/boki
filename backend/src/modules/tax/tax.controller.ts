import { Body, Controller, Get, Post, Put, Query, Req } from '@nestjs/common'
import type { Request } from 'express'
import { TaxService } from './tax.service'
import { AccrueSurchargeDto, GenerateTaxPaymentDto, TaxReturnQueryDto, UpdateTaxConfigDto } from './dto/tax.dto'
import { RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { getCurrentUser } from '../../common/utils/request.util'

@Controller('tax')
export class TaxController {
  constructor(private readonly taxService: TaxService) {}

  /** 增值税申报底稿 */
  @Get('vat-return')
  @RequirePermissions('books:closing')
  @Operation('增值税申报底稿')
  vatReturn(@Query() query: TaxReturnQueryDto) {
    return this.taxService.vatReturn(query)
  }

  /** 税务配置（附加税税率、申报周期、默认增值税率） */
  @Get('config')
  @RequirePermissions('books:closing')
  @Operation('查看税务配置')
  getConfig() {
    return this.taxService.getConfig()
  }

  /** 修改税务配置：复用 settings:account 权限 */
  @Put('config')
  @RequirePermissions('settings:account')
  @Operation('修改税务配置')
  updateConfig(@Body() dto: UpdateTaxConfigDto) {
    return this.taxService.updateConfig(dto)
  }

  /** 附加税计提（幂等） */
  @Post('surcharge/accrue')
  @RequirePermissions('books:closing')
  @Operation('计提附加税')
  accrueSurcharge(@Body() dto: AccrueSurchargeDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.taxService.accrueSurcharge(dto, { id: user.sub, nickname: user.nickname })
  }

  /** 按底稿或完税凭证明细生成缴纳税款凭证 */
  @Post('payment-voucher')
  @RequirePermissions('books:closing')
  @Operation('生成税款缴纳凭证')
  generatePaymentVoucher(@Body() dto: GenerateTaxPaymentDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.taxService.generatePaymentVoucher(dto, { id: user.sub, nickname: user.nickname })
  }
}
