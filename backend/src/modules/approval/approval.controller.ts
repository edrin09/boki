import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
} from '@nestjs/common'
import { ApprovalService } from './approval.service'
import { SaveApprovalRuleDto } from './dto/approval.dto'
import { RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Authenticated } from '../../common/decorators/authenticated.decorator'
import { Operation } from '../../common/decorators/operation.decorator'

@Controller()
export class ApprovalController {
  constructor(private readonly service: ApprovalService) {}

  @Get('approval-rules')
  @Authenticated()
  @Operation('查询审批规则列表')
  listRules(@Query('docType') docType?: string) {
    return this.service.listRules(docType)
  }

  @Post('approval-rules')
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('system:role')
  @Operation('新增审批规则')
  createRule(@Body() dto: SaveApprovalRuleDto) {
    return this.service.createRule(dto)
  }

  @Put('approval-rules/:id')
  @RequirePermissions('system:role')
  @Operation('编辑审批规则')
  updateRule(@Param('id', ParseUUIDPipe) id: string, @Body() dto: SaveApprovalRuleDto) {
    return this.service.updateRule(id, dto)
  }

  @Delete('approval-rules/:id')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('system:role')
  @Operation('删除审批规则')
  removeRule(@Param('id', ParseUUIDPipe) id: string) {
    return this.service.removeRule(id)
  }

  @Get('approval-records')
  @Authenticated()
  @Operation('查询审批记录')
  listRecords(@Query('docType') docType?: string, @Query('docId') docId?: string) {
    return this.service.listRecords(docType, docId)
  }
}