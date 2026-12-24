import { BadRequestException, Controller, Get, Query, Req, Res } from '@nestjs/common'
import type { Request, Response } from 'express'
import { getCurrentUser } from '../../common/utils/request.util'
import { BooksService } from './books.service'
import { AuxBalanceQueryDto, BooksQueryDto, LedgerQueryDto, SummaryQueryDto } from './dto/books.dto'
import { RequirePermissions } from '../../common/decorators/permissions.decorator'
import { Operation } from '../../common/decorators/operation.decorator'

@Controller('books')
export class BooksController {
  constructor(private readonly booksService: BooksService) {}

  /** GAP-10：账簿打印（PDF），kind=balance|trial-balance|ledger */
  @Get('print')
  @RequirePermissions('books:balance', 'books:trial-balance', 'books:ledger')
  @Operation('打印账簿 PDF')
  async print(
    @Query('kind') kind: string,
    @Query('format') format: string,
    @Query() query: BooksQueryDto & { accountId?: string; accountIds?: string[] },
    @Req() req: Request,
    @Res() res: Response,
  ) {
    const k = String(kind || '').trim()
    if (k !== 'balance' && k !== 'trial-balance' && k !== 'ledger') {
      res.status(400).send({ message: '账簿类型不合法，仅支持 balance / trial-balance / ledger' })
      return
    }
    const f = String(format || 'pdf').trim().toLowerCase()
    if (f !== 'pdf') {
      res.status(400).send({ message: '账簿打印目前仅支持 pdf' })
      return
    }
    const user = getCurrentUser(req)
    const { buffer, filename } = await this.booksService.printPdf(k, query, { id: user.sub, nickname: user.nickname })
    res.setHeader('Content-Type', 'application/pdf')
    res.setHeader('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`)
    res.setHeader('Content-Length', String(buffer.length))
    res.send(buffer)
  }

  @Get('ledger')
  @RequirePermissions('books:ledger')
  @Operation('查询总账')
  ledger(@Query() query: LedgerQueryDto, @Query('accountId') accountId?: string) {
    return this.booksService.ledger({ ...query, accountId: this.resolveAccountId(accountId, query) })
  }

  @Get('sub-ledger')
  @RequirePermissions('books:sub-ledger')
  @Operation('查询明细账')
  subLedger(@Query() query: LedgerQueryDto, @Query('accountId') accountId?: string) {
    return this.booksService.subLedger({ ...query, accountId: this.resolveAccountId(accountId, query) })
  }

  @Get('balance')
  @RequirePermissions('books:balance')
  @Operation('查询科目余额表')
  balance(@Query() query: BooksQueryDto) {
    return this.booksService.balanceTable(query)
  }

  @Get('trial-balance')
  @RequirePermissions('books:trial-balance')
  @Operation('查询试算平衡表')
  trialBalance(@Query() query: BooksQueryDto) {
    return this.booksService.trialBalance(query)
  }

  @Get('year-begin-compare')
  @RequirePermissions('books:balance')
  @Operation('年初数比对')
  yearBeginCompare(@Query() query: BooksQueryDto) {
    return this.booksService.compareYearBegin(Number(query.fiscalYear))
  }

  @Get('account-summary')
  @RequirePermissions('books:trial-balance')
  @Operation('查询科目汇总表')
  accountSummary(@Query() query: SummaryQueryDto) {
    return this.booksService.accountSummary(query)
  }

  @Get('voucher-summary')
  @RequirePermissions('books:trial-balance')
  @Operation('查询凭证汇总表')
  voucherSummary(@Query() query: SummaryQueryDto) {
    return this.booksService.voucherSummary(query)
  }

  @Get('aux-balance')
  @RequirePermissions('books:balance')
  @Operation('查询辅助核算余额表')
  auxBalance(@Query() query: AuxBalanceQueryDto) {
    return this.booksService.auxBalance(query)
  }

  /** 科目必填校验：支持 accountId 或 accountIds 两种传参方式 */
  private resolveAccountId(accountId: string | undefined, query: LedgerQueryDto): string {
    const id = accountId || query.accountIds?.[0]
    if (!id) throw new BadRequestException('请选择会计科目')
    return id
  }
}
