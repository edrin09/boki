import { Body, Controller, Delete, Get, HttpCode, HttpStatus, Param, ParseIntPipe, ParseUUIDPipe, Post, Put, Query, Req, Res, UploadedFile, UseInterceptors } from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import { Response, Request } from 'express'
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { getCurrentUser } from '../../common/utils/request.util'
import { ReportsService } from './reports.service'
import { AnalysisService } from './analysis.service'
import { ReportPrintService } from './report-print.service'
import { ReportNotesService } from './report-notes.service'
import { ArchiveService } from './archive.service'
import { ReportItemMapDto, ReportQueryDto } from './dto/report.dto'
import { CreateReportNoteDto, ReportNoteQueryDto, UpdateReportNoteDto } from './dto/report-note.dto'

/** RP-08：月度结账检查并入内核 closing（无需报表插件即可使用） */
@Controller('closing')
export class MonthlyCheckController {
  constructor(private readonly analysisService: AnalysisService) {}

  @Get('monthly-check')
  @RequirePermissions('books:closing', 'reports:monthly-close')
  @Operation('月度结账检查')
  monthlyCheck(@Query() query: ReportQueryDto) {
    return this.analysisService.monthlyClose(query)
  }
}

@Controller('reports')
export class ReportsController {
  constructor(
    private readonly reportsService: ReportsService,
    private readonly analysisService: AnalysisService,
    private readonly reportPrint: ReportPrintService,
    private readonly reportNotes: ReportNotesService,
    private readonly archiveService: ArchiveService,
  ) {}

  @Get('balance-sheet')
  @RequirePermissions('reports:balance-sheet')
  @Operation('查询资产负债表')
  balanceSheet(@Query() query: ReportQueryDto) {
    return this.reportsService.balanceSheet(query)
  }

  @Get('profit-loss')
  @RequirePermissions('reports:profit-loss')
  @Operation('查询利润表')
  profitLoss(@Query() query: ReportQueryDto) {
    return this.reportsService.profitLoss(query)
  }

  @Get('cash-flow')
  @RequirePermissions('reports:cash-flow')
  @Operation('查询现金流量表')
  cashFlow(@Query() query: ReportQueryDto) {
    return this.analysisService.cashFlow(query)
  }

  // ==================== RP-07 正式导出（XLSX / PDF） ====================
  @Get('export')
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('正式导出法定报表（XLSX/PDF）')
  async exportReport(
    @Query('type') type: string,
    @Query('format') format: string,
    @Query() query: ReportQueryDto,
    @Res() res: Response,
  ) {
    const t = String(type || '').trim()
    if (t !== 'balance-sheet' && t !== 'profit-loss' && t !== 'cash-flow') {
      res.status(400).send({ message: '报表类型不合法，仅支持 balance-sheet / profit-loss / cash-flow' })
      return
    }
    const f = String(format || 'xlsx').trim().toLowerCase()
    if (f !== 'xlsx' && f !== 'pdf') {
      res.status(400).send({ message: '导出格式不合法，仅支持 xlsx / pdf' })
      return
    }
    const out = await this.reportPrint.export(t, f, query)
    res.setHeader('Content-Type', out.contentType)
    res.setHeader('Content-Disposition', 'attachment; filename="export.' + f + '"; filename*=UTF-8\'\'' + encodeURIComponent(out.filename))
    res.setHeader('Content-Length', String(out.buffer.length))
    res.send(out.buffer)
  }

  // ==================== RP-03 / RP-04 报表项目映射 ====================
  @Get('item-maps')
  @RequirePermissions('reports:profit-loss', 'reports:cash-flow')
  @Operation('查询报表项目映射')
  itemMaps(@Query('reportCode') reportCode?: string) {
    return this.reportsService.listItemMaps(reportCode)
  }

  @Post('item-maps')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('新增报表项目映射')
  createItemMap(@Body() dto: ReportItemMapDto) {
    return this.reportsService.createItemMap(dto)
  }

  @Post('item-maps/reset')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('重置默认报表项目映射')
  resetItemMaps(@Query('reportCode') reportCode: string) {
    return this.reportsService.resetItemMaps(reportCode)
  }

  @Delete('item-maps/:id')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('删除报表项目映射')
  deleteItemMap(@Param('id', ParseUUIDPipe) id: string) {
    return this.reportsService.deleteItemMap(id)
  }

  @Post('profit-loss/issue')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('标记利润表已出表')
  issueProfitLoss(@Body() body: ReportQueryDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.reportsService.issueProfitLoss(body, { id: user.sub, nickname: user.nickname })
  }

  @Delete('profit-loss/issue/:period')
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('取消利润表出表标记')
  revokeProfitLossIssue(@Param('period', ParseIntPipe) period: number) {
    return this.reportsService.revokeProfitLossIssue(period)
  }

  // ==================== GAP-16 报表附注与勾稽 ====================
  @Get('notes')
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('查询报表附注')
  listNotes(@Query() query: ReportNoteQueryDto) {
    return this.reportNotes.list(query)
  }

  @Post('notes')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('新增报表附注')
  createNote(@Body() dto: CreateReportNoteDto) {
    return this.reportNotes.create(dto)
  }

  @Put('notes/:id')
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('修改报表附注')
  updateNote(@Param('id', ParseUUIDPipe) id: string, @Body() dto: UpdateReportNoteDto) {
    return this.reportNotes.update(id, dto)
  }

  @Delete('notes/:id')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('删除报表附注')
  removeNote(@Param('id', ParseUUIDPipe) id: string) {
    return this.reportNotes.remove(id)
  }

  @Get('notes/reconcile')
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('报表附注与主表勾稽')
  reconcileNotes(
    @Query('reportCode') reportCode: string,
    @Query('period') period: string,
    @Query('fiscalYear') fiscalYear?: string,
    @Query('includeUnapproved') includeUnapproved?: string,
  ) {
    return this.reportNotes.reconcile({
      reportCode: reportCode as any,
      period: Number(period),
      fiscalYear: fiscalYear ? Number(fiscalYear) : undefined,
      includeUnapproved: includeUnapproved === 'true' || includeUnapproved === '1',
    })
  }

  // ==================== AU-08 年度归档 ====================
  @Get('archives')
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('查询年度归档记录')
  listArchives() {
    return this.archiveService.list()
  }

  @Post('archives')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('reports:profit-loss', 'books:closing')
  @Operation('生成年度归档标准包（年度只读）')
  generateArchive(@Body() body: { fiscalYear?: number }, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.archiveService.generate(Number(body?.fiscalYear), { id: user.sub, nickname: user.nickname })
  }

  @Get('archives/:id/download')
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('下载年度归档包')
  async downloadArchive(@Param('id', ParseUUIDPipe) id: string, @Res() res: Response) {
    const out = await this.archiveService.download(id)
    res.setHeader('Content-Type', 'application/zip')
    res.setHeader('Content-Disposition', 'attachment; filename="archive.zip"; filename*=UTF-8\'\'' + encodeURIComponent(out.filename))
    res.setHeader('Content-Length', String(out.buffer.length))
    res.send(out.buffer)
  }

  @Post('archives/import-preview')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('reports:balance-sheet', 'reports:profit-loss', 'reports:cash-flow')
  @Operation('导入归档包查阅校验')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 100 * 1024 * 1024 } }))
  importArchivePreview(@UploadedFile() file: Express.Multer.File) {
    return this.archiveService.importPreview(file)
  }
}
