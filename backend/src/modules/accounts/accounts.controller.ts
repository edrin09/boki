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
  Req,
} from '@nestjs/common'
import type { Request } from 'express'
import { AccountsService } from './accounts.service'
import {
  CreateAccountDto,
  UpdateAccountDto,
  UpdateAccountStatusDto,
} from './dto/account.dto'
import { RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Authenticated } from '../../common/decorators/authenticated.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { getCurrentUser } from '../../common/utils/request.util'

@Controller('accounts')
export class AccountsController {
  constructor(private readonly accountsService: AccountsService) {}

  @Get()
  @RequirePermissions('settings:account')
  @Operation('查询会计科目列表')
  findAll(
    @Query('keyword') keyword?: string,
    @Query('category') category?: string,
    @Query('status') status?: string,
  ) {
    return this.accountsService.findAll({
      keyword,
      category,
      status: status !== undefined && status !== '' ? Number(status) : undefined,
    })
  }

  @Get('tree')
  @RequirePermissions('settings:account')
  @Operation('查询会计科目树')
  tree(@Query('keyword') keyword?: string, @Query('status') status?: string) {
    return this.accountsService.findTree({
      keyword,
      status: status !== undefined && status !== '' ? Number(status) : undefined,
    })
  }

  @Get('options')
  @Authenticated()
  @Operation('查询明细科目下拉选项')
  options() {
    return this.accountsService.findLeafOptions()
  }

  @Get(':id')
  @RequirePermissions('settings:account')
  @Operation('查询会计科目详情')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.accountsService.findOne(id)
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('account:create')
  @Operation('新增会计科目')
  create(@Body() dto: CreateAccountDto) {
    return this.accountsService.create(dto)
  }

  @Put(':id')
  @RequirePermissions('account:update')
  @Operation('编辑会计科目')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountDto,
    @Req() req: Request,
  ) {
    return this.accountsService.update(id, dto, getCurrentUser(req))
  }

  @Put(':id/status')
  @RequirePermissions('account:update')
  @Operation('启用/禁用会计科目')
  updateStatus(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateAccountStatusDto,
  ) {
    return this.accountsService.updateStatus(id, dto.status)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('account:delete')
  @Operation('删除会计科目')
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    return this.accountsService.remove(id, getCurrentUser(req))
  }
}