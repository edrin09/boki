import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  HttpStatus,
  Param,
  ParseIntPipe,
  ParseUUIDPipe,
  Post,
  Put,
  Query,
  Req,
  Res,
  UploadedFile,
  UseInterceptors,
} from '@nestjs/common'
import { FileInterceptor } from '@nestjs/platform-express'
import { memoryStorage } from 'multer'
import type { Request, Response } from 'express'
import { VouchersService } from './vouchers.service'
import { SaveVoucherDto, ReverseVoucherDto, BatchPostDto, BatchApproveDto, ExportVouchersDto, AttachReceiptDto } from './dto/voucher.dto'
import { PaginationQueryDto } from '../../common/dto/pagination.dto'
import { RequireAllPermissions, RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Operation } from '../../common/decorators/operation.decorator'
import { getCurrentUser } from '../../common/utils/request.util'

@Controller('vouchers')
export class VouchersController {
  constructor(private readonly vouchersService: VouchersService) {}

  @Get()
  @RequirePermissions('voucher:list')
  @Operation('查询凭证列表')
  findAll(
    @Query() query: PaginationQueryDto,
    @Query('period') period?: string,
    @Query('status') status?: string,
    @Query('word') word?: string,
    @Query('accountId') accountId?: string,
    @Query('startPeriod') startPeriod?: string,
    @Query('endPeriod') endPeriod?: string,
    @Query('unprinted') unprinted?: string,
  ) {
    return this.vouchersService.findAll({
      ...query,
      period: period ? Number(period) : undefined,
      status,
      word,
      accountId,
      startPeriod: startPeriod ? Number(startPeriod) : undefined,
      endPeriod: endPeriod ? Number(endPeriod) : undefined,
      unprinted: unprinted === 'true' || unprinted === '1' || unprinted === 'yes',
    })
  }

  /**
   * VO-13：下一个凭证号预览（按当前账套，与建单取号同源）。
   * @RequirePermissions('voucher:list', 'voucher:create') 为 OR 语义：具备 voucher:list 或 voucher:create 任一权限即可调用。
   */
  @Get('next-no')
  @RequirePermissions('voucher:list', 'voucher:create')
  @Operation('获取下一个凭证号')
  nextNo(
    @Query('period', ParseIntPipe) period: number,
    @Query('word') word?: string,
  ) {
    return this.vouchersService.getNextVoucherNo(period, word || '记')
  }

  @Get('employee-options')
  @RequirePermissions('voucher:list', 'voucher:create')
  @Operation('员工辅助核算选项')
  employeeOptions() {
    return this.vouchersService.employeeOptions()
  }

  /** 断号检查：必须放在 `:id` 之前，否则 number-check 会被当成凭证 ID 解析 */
  @Get('number-check')
  @RequirePermissions('voucher:list')
  @Operation('凭证断号检查')
  numberCheck(
    @Query('period', ParseIntPipe) period: number,
    @Query('word') word?: string,
  ) {
    return this.vouchersService.numberCheck(period, word || '记')
  }

  /**
   * 辅助核算档案的往来历史（凭证 / 收付款单 / 借款 / 报销 / 工资）。
   * 必须放在 `:id` 路由之前，否则会被当成凭证 ID 解析。
   */
  @Get('aux-history')
  @RequirePermissions('voucher:list')
  @Operation('查询辅助核算历史')
  auxHistory(@Query('kind') kind: string, @Query('id') id: string) {
    return this.vouchersService.auxHistory(kind, id)
  }

  /** VO-16：按来源单据反查凭证；必须放在 `:id` 之前，否则 by-source 会被当成凭证 ID 解析 */
  @Get('by-source')
  @RequirePermissions('voucher:list')
  @Operation('按来源单据反查凭证')
  bySource(@Query('sourceType') sourceType: string, @Query('sourceId') sourceId: string) {
    return this.vouchersService.bySource(sourceType, sourceId)
  }

  /** AU-07：打印次数统计（必须放在 :id 之前） */
  @Get('print-stats')
  @RequirePermissions('voucher:list')
  @Operation('凭证打印次数统计')
  printStats(
    @Query('period') period?: string,
    @Query('startPeriod') startPeriod?: string,
    @Query('endPeriod') endPeriod?: string,
    @Query('status') status?: string,
    @Query('word') word?: string,
  ) {
    return this.vouchersService.printStats({
      period: period ? Number(period) : undefined,
      startPeriod: startPeriod ? Number(startPeriod) : undefined,
      endPeriod: endPeriod ? Number(endPeriod) : undefined,
      status,
      word,
    })
  }

  /** AU-10：全量校验凭证附件哈希（必须放在 :id 之前） */
  @Post('attachments/verify')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:list')
  @Operation('全量校验凭证附件哈希')
  verifyAttachments(@Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.verifyAttachments({ id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Get(':id')
  @RequirePermissions('voucher:list')
  @Operation('查询凭证详情')
  findOne(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.findOne(id)
  }

  @Get(':id/copy')
  @RequirePermissions('voucher:list', 'voucher:create')
  @Operation('复制凭证（返回新建草稿数据）')
  copy(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.copyPayload(id)
  }

  // ==================== VO-06 修改历史 ====================
  @Get(':id/revisions')
  @RequirePermissions('voucher:list')
  @Operation('查询凭证修改历史')
  revisions(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.revisions(id)
  }

  // ==================== AU-04 状态流转 / AU-03 操作记录 ====================
  @Get(':id/status-logs')
  @RequirePermissions('voucher:list')
  @Operation('查询凭证状态流转历史')
  statusLogs(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.statusLogs(id)
  }

  @Get(':id/logs')
  @RequirePermissions('voucher:list')
  @Operation('查询凭证操作记录')
  operationLogs(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.operationLogs(id)
  }

  /** AU-07：查询凭证打印日志 */
  @Get(':id/print-logs')
  @RequirePermissions('voucher:list')
  @Operation('查询凭证打印日志')
  printLogs(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.printLogs(id)
  }

  // ==================== VO-07 附件与关联票据 ====================
  @Get(':id/evidence')
  @RequirePermissions('voucher:list')
  @Operation('凭证单据候选（票据 / 附件）')
  evidence(@Param('id', ParseUUIDPipe) id: string) {
    return this.vouchersService.evidenceCandidates(id)
  }

  @Post(':id/attachments')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:update', 'voucher:create')
  @Operation('上传凭证附件（仅草稿可传）')
  @UseInterceptors(FileInterceptor('file', { storage: memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } }))
  uploadAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file: Express.Multer.File,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.uploadAttachment(
      id,
      file,
      { id: user.sub, nickname: user.nickname, permissions: user.permissions },
      { allowCreateOnly: true },
    )
  }

  /** 删除附件：DELETE :id/attachments/:attachmentId；查询列表并入 GET :id/evidence */
  @Delete(':id/attachments/:attachmentId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:update')
  @Operation('移除凭证附件（仅草稿可移除）')
  unlinkAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.unlinkAttachment(id, attachmentId, {
      id: user.sub,
      nickname: user.nickname,
      permissions: user.permissions,
    })
  }

  @Get(':id/attachments/:attachmentId/download')
  @RequirePermissions('voucher:list')
  @Operation('下载凭证附件')
  async downloadAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Res() res: Response,
  ) {
    const file = await this.vouchersService.attachmentFile(id, attachmentId)
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream')
    res.setHeader('Content-Disposition', 'attachment; filename="attachment"')
    res.send(file.data)
  }

  /** 预览在页面内消费同一份解密文件；Content-Disposition 使用 inline。 */
  @Get(':id/attachments/:attachmentId/preview')
  @RequirePermissions('voucher:list')
  @Operation('预览凭证附件')
  async previewAttachment(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('attachmentId', ParseUUIDPipe) attachmentId: string,
    @Res() res: Response,
  ) {
    const file = await this.vouchersService.attachmentFile(id, attachmentId)
    res.setHeader('Content-Type', file.mimeType || 'application/octet-stream')
    res.setHeader('Content-Disposition', 'inline')
    res.send(file.data)
  }

  @Post(':id/receipts')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:update')
  @Operation('凭证关联票据')
  attachReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: AttachReceiptDto,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.attachReceipt(id, dto.receiptId, dto.relationType, {
      id: user.sub,
      nickname: user.nickname,
      permissions: user.permissions,
    })
  }

  @Delete(':id/receipts/:receiptId')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:update')
  @Operation('凭证取消关联票据')
  detachReceipt(
    @Param('id', ParseUUIDPipe) id: string,
    @Param('receiptId', ParseUUIDPipe) receiptId: string,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.detachReceipt(id, receiptId, {
      id: user.sub,
      nickname: user.nickname,
      permissions: user.permissions,
    })
  }

  // ==================== VO-09 记账 / 取消记账（兼容旧版插件保留；正常审核已自动入账） ====================
  @Post(':id/post')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:approve', 'voucher:list')
  @Operation('记账（兼容旧版插件保留，审核已自动入账）')
  post(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.post(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post(':id/unpost')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:unapprove', 'voucher:list')
  @Operation('取消记账（兼容旧版插件保留，反审核已自动退回草稿）')
  unpost(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.unpost(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post('batch-post')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:approve', 'voucher:list')
  @Operation('批量记账（兼容旧版插件保留）')
  batchPost(@Body() dto: BatchPostDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.batchPost(dto.ids, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post('batch-unpost')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:unapprove', 'voucher:list')
  @Operation('批量取消记账（兼容旧版插件保留）')
  batchUnpost(@Body() dto: BatchPostDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.batchUnpost(dto.ids, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  /** VO-15：批量审核（逐张复用审核校验，部分失败不影响成功项） */
  @Post('batch-approve')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:approve', 'voucher:list')
  @Operation('批量审核')
  batchApprove(@Body() dto: BatchApproveDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.batchApprove(dto.ids, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  /** VO-15：导出凭证 xlsx（ids 优先，否则按列表筛选条件） */
  @Post('export')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:list')
  @Operation('导出凭证')
  async export(
    @Body() dto: ExportVouchersDto,
    @Res() res: Response,
  ) {
    const { buffer, filename } = await this.vouchersService.exportXlsx(dto)
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.setHeader('Content-Length', String(buffer.length))
    res.send(buffer)
  }

  /** VO-15：打印数据（前端渲染 A4 排版打印） */
  @Post('print-data')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:list')
  @Operation('获取凭证打印数据')
  printData(@Body() dto: ExportVouchersDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.printData(dto, { id: user.sub, nickname: user.nickname, permissions: user.permissions }, dto.template)
  }

  /** GAP-10：服务端 PDF 凭证打印（写入 AU-07 打印日志） */
  @Post('print-pdf')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:list')
  @Operation('打印凭证 PDF')
  async printPdf(@Body() dto: ExportVouchersDto, @Req() req: Request, @Res() res: Response) {
    const user = getCurrentUser(req)
    const { buffer, filename } = await this.vouchersService.printPdf(dto, { id: user.sub, nickname: user.nickname, permissions: user.permissions }, dto.template)
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.setHeader('Content-Length', String(buffer.length))
    res.send(buffer)
  }

  @Post(':id/reverse')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:reverse', 'voucher:list')
  @Operation('红字冲销凭证')
  reverse(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: ReverseVoucherDto,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.reverse(id, dto, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post()
  @HttpCode(HttpStatus.CREATED)
  @RequirePermissions('voucher:create')
  @Operation('新增凭证')
  create(@Body() dto: SaveVoucherDto, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.create(dto, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Put(':id')
  @RequirePermissions('voucher:update')
  @Operation('编辑凭证')
  update(
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: SaveVoucherDto,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.update(id, dto, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post(':id/approve')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:approve', 'voucher:list')
  @Operation('审核凭证（审核通过即自动入账）')
  approve(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.approve(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }

  @Post(':id/unapprove')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:unapprove', 'voucher:list')
  @Operation('反审核凭证')
  unapprove(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('reason') reason: string | undefined,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.unapprove(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions }, { reason })
  }

  @Post(':id/cancel')
  @HttpCode(HttpStatus.OK)
  @RequirePermissions('voucher:cancel')
  @Operation('作废凭证')
  cancel(
    @Param('id', ParseUUIDPipe) id: string,
    @Body('reason') reason: string | undefined,
    @Req() req: Request,
  ) {
    const user = getCurrentUser(req)
    return this.vouchersService.cancel(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions }, reason)
  }

  @Delete(':id')
  @HttpCode(HttpStatus.OK)
  @RequireAllPermissions('voucher:delete', 'voucher:list')
  @Operation('删除凭证')
  remove(@Param('id', ParseUUIDPipe) id: string, @Req() req: Request) {
    const user = getCurrentUser(req)
    return this.vouchersService.remove(id, { id: user.sub, nickname: user.nickname, permissions: user.permissions })
  }
}
