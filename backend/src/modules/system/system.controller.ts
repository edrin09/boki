import {
  BadRequestException,
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common'
import type { Request, Response } from 'express'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { SystemService } from './system.service'
import { CleanLogsDto, RestoreBackupDto } from './dto/system.dto'
import { PaginationQueryDto } from '../../common/dto/pagination.dto'
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/permissions.decorator'
import { RequireRoles } from '../../common/decorators/roles.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { SkipWrap } from '../../common/decorators/skip-wrap.decorator'

@Controller('system')
export class SystemController {
  constructor(private readonly systemService: SystemService) {}

  // ==================== 工作台 / 信息 ====================

  @Get('company')
  @RequirePermissions('system:company:view')
  @Operation('查询公司信息')
  companyInfo() {
    return this.systemService.getCompanyInfo()
  }

  @Put('company')
  @RequirePermissions('settings:company')
  @Operation('保存公司信息')
  saveCompanyInfo(@Body() dto: {
    companyName?: string
    taxNo?: string
    taxpayerType?: string
    vatRate?: number
    taxDeclareCycle?: string
    autoPostEnabled?: number
    autoPostThreshold?: number
    allowSelfApproval?: number
  }) {
    return this.systemService.saveCompanyInfo(dto)
  }

  @Get('dashboard')
  @RequirePermissions('system:dashboard:view')
  @Operation('查询工作台统计')
  dashboard() {
    return this.systemService.getDashboard()
  }

  @Get('info')
  @RequirePermissions('system:backup')
  @Operation('查询系统信息')
  info() {
    return this.systemService.getSystemInfo()
  }

  // ==================== 操作日志 ====================

  @Get('logs')
  @RequirePermissions('system:log')
  @Operation('查询操作日志')
  findLogs(
    @Query() query: PaginationQueryDto,
    @Query('module') module?: string,
    @Query('username') username?: string,
    @Query('success') success?: string,
    @Query('recordId') recordId?: string,
    @Query('entityType') entityType?: string,
  ) {
    return this.systemService.findLogs({ ...query, module, username, success, recordId, entityType })
  }

  @Get('logs/verify')
  @RequirePermissions('system:log')
  @Operation('校验操作日志哈希链')
  verifyLogs() {
    return this.systemService.verifyLogChain()
  }

  @Get('login-logs')
  @RequirePermissions('system:log')
  @Operation('查询登录日志')
  findLoginLogs(
    @Query() query: PaginationQueryDto,
    @Query('username') username?: string,
    @Query('success') success?: string,
    @Query('event') event?: string,
  ) {
    return this.systemService.findLoginLogs({ ...query, username, success, event })
  }

  @Post('logs/clean')
  @HttpCode(HttpStatus.OK)
  @RequireRoles('admin')
  @Operation('清理历史日志')
  cleanLogs(@Body() dto: CleanLogsDto, @Req() req: Request) {
    const user = (req as any).user
    return this.systemService.cleanLogs(dto.keepDays ?? 30, {
      id: user?.sub ?? user?.userId ?? null,
      username: user?.username ?? null,
    })
  }

  // ==================== 备份与恢复 ====================

  @Get('backups')
  @RequirePermissions('system:backup')
  @Operation('查询备份列表')
  listBackups() {
    return this.systemService.listBackups()
  }

  @Post('backups')
  @HttpCode(HttpStatus.CREATED)
  @RequireRoles('admin')
  @Operation('创建数据库备份')
  createBackup() {
    return this.systemService.createBackup()
  }

  @Get('backups/download')
  @SkipWrap()
  @RequirePermissions('system:backup:download')
  @Operation('下载数据库备份')
  downloadBackup(
    @Query('filename') filename: string,
    @Query('format') format: string,
    @Res() res: Response,
  ) {
    if (!filename) throw new BadRequestException('filename 必填')
    const fmt = format === 'plain' ? 'plain' : 'cipher'
    const { stream, filename: name } = this.systemService.openBackupStream(filename, fmt)
    res.setHeader('Content-Type', 'application/octet-stream')
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`)
    stream.on('error', (err: Error) => {
      if (res.headersSent) return
      const body = JSON.stringify({ code: 500, message: err.message, data: null, timestamp: Date.now() })
      res.status(500).setHeader('Content-Type', 'application/json').end(body)
    })
    stream.pipe(res)
  }

  @Post('backups/restore')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('system:backup:restore', 'system:backup')
  @Operation('从备份恢复数据库')
  restore(@Body() dto: RestoreBackupDto) {
    return this.systemService.restoreBackup(dto.filename)
  }

  /**
   * 上传明文 SQLite 数据库，用当前 vault.key 重新加密后恢复。
   * 与列表恢复的区别：允许明文文件（《数据备份与恢复手册》§4 的界面化实现）。
   */
  @Post('backups/restore-plain')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('system:backup:restore', 'system:backup')
  @Operation('上传明文数据库并加密恢复')
  @UseInterceptors(
    FileInterceptor('file', {
      storage: memoryStorage(),
      // 单文件上限 1GB，正常账套库远小于此
      limits: { fileSize: 1024 * 1024 * 1024 },
    }),
  )
  restorePlain(@UploadedFile() file: Express.Multer.File, @Body() body: { confirm?: string }) {
    return this.systemService.restorePlainDatabase(file, body?.confirm)
  }

  @Delete('backups/:filename')
  @HttpCode(HttpStatus.OK)
  @RequireRoles('admin')
  @Operation('删除备份文件')
  removeBackup(@Param('filename') filename: string) {
    return this.systemService.removeBackup(filename)
  }
}
