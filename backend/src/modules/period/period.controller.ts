import { Body, Controller, Get, Post, Query, Req } from '@nestjs/common'
import { PeriodService } from './period.service'
import { RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { getCurrentUser } from '../../common/utils/request.util'
import type { Request } from 'express'
import { ClosePeriodDto, ReopenPeriodDto } from './dto/period.dto'

@Controller('periods')
export class PeriodController {
  constructor(private readonly periodService: PeriodService) {}

  @Get()
  @RequirePermissions('books:closing')
  @Operation('查询会计期间')
  list(@Query('fiscalYear') fiscalYear?: string) {
    const year = fiscalYear ? Number(fiscalYear) : undefined
    return this.periodService.list(Number.isFinite(year as number) ? year : undefined)
  }

  @Get('status')
  @RequirePermissions('books:closing')
  @Operation('查询期间结账状态')
  async status(@Query('period') period: string) {
    const value = Number(period)
    return this.periodService.getStatus(value)
  }

  @Post('close')
  @RequirePermissions('books:close-period')
  @Operation('会计期间结账')
  close(@Body() dto: ClosePeriodDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.periodService.markClosed(dto.period, { id: user.sub, nickname: user.nickname })
  }

  @Post('reopen')
  @RequirePermissions('books:reopen-period')
  @Operation('反结账')
  reopen(@Body() dto: ReopenPeriodDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    const reason = this.periodService.assertReopenReason(dto.reason)
    return this.periodService.markReopened(dto.period, { id: user.sub, nickname: user.nickname }, reason)
  }
}
