# BOKI 开放式 AI 财务软件 — 架构合理性评估（模块划分 / 数据模型 / 跨模块闭环）

评估人：软件架构师（资深财务信息化架构顾问视角）
评估范围：`backend/src/modules/`（accounts / books / vouchers / closing / initial-balance / partners）、`backend/src/entities/`、`backend/src/db/seeds/`、`frontend/src/router/` 与 `frontend/src/views/` 对应页面
评估视角：模块划分、数据模型（凭证-分录-科目-辅助核算-期初期末）、模块间衔接、插件化边界；重点验证「凭证 → 账簿 → 结账 → 期初 → 科目体系」闭环

## 0. 事实基线与总体结论

### 0.1 已确认的事实（读码确认，非推断）

| 项 | 事实 | 证据 |
|---|---|---|
| 内核模块 | 12 个：accounts / ai-bridge / auth / books / closing / initial-balance / mcp / meta / partners / setup / system / vouchers | `backend/src/modules/app.module.ts:34-56` CORE_MODULES |
| 内核实体 | 32 个 `@Entity`（`grep '@Entity(' backend/src/entities` 计数），含 `fin_voucher` / `fin_voucher_entry` / `fin_account` / `fin_initial_balance` / `fin_cash_flow` / `fin_write_off` / `fin_income_expense` / `fin_bank_stmt_row` / hr 七表；**无 `fin_period`** | `backend/src/entities/`（`index.ts:55-88` 为导出清单） |
| 金额精度 | DB 层 `decimal(18,2)`，应用层 number，经 `decimalTransformer` 四舍五入到分 | `backend/src/common/transformers/decimal.transformer.ts:7-20` |
| 期间锁定判据 | **无期间状态实体**；`assertPeriodOpen` 以「该期间存在 `sourceType=closing` 的凭证」作为「已结账」判据 | `backend/src/modules/vouchers/vouchers.service.ts:822-831` |
| 期初余额模型 | 单表 `fin_initial_balance`，键为 `(companyId, fiscalYear, accountId, partnerId, departmentId, projectId, employeeId)`，仅 `direction + amount` 两个金额字段 | `backend/src/entities/initial-balance.entity.ts:9-52` |
| 科目模型 | 四级树，`category` 五类（asset/liability/equity/cost/profit），`auxiliaryTypes` 为 simple-json 数组 | `backend/src/entities/account.entity.ts:24-46` |
| 结转算法 | `build()` 按 `v.period <= :period` 累计损益科目余额（余额法，非本期发生额法） | `backend/src/modules/closing/closing.service.ts:333` |
| 年末处理 | 12 月额外生成「3102→3103.01」凭证，并 `carryForwardNextYear` 写次年 `fin_initial_balance` | `backend/src/modules/closing/closing.service.ts:256-267, 516-636` |

### 0.2 总体判断

**「单笔凭证的正确性」做得相当扎实，「期间的完整性」和「跨年闭环」是结构性短板。**

- 强项：借贷平衡按「分」整数比较（`money.util.ts`）、分录科目必须明细且启用（`vouchers.service.ts:899-901`）、辅助核算声明即必填（`:912-924`）、结转前拦截未审核凭证与期初不平衡（`closing.service.ts:184-197`）。这些是很多同类产品漏掉的。
- 短板集中在三点：**(1) 没有「会计期间」这个一等公民**，结账状态寄生在凭证记录上；**(2) 期初余额只有「年度年初」一种语义**，无法表达年中启用；**(3) 跨年只有「自动搬余额」没有「年结锁定」**，导致取消结转后次年年初成为不可回收的残留数据。
- 另有 3 处可直接导致报表数字错误的实现缺陷：账簿余额方向反、科目余额表合计重复计数、跨年区间查询丢数据（详见 §2、§4）。

---

## 1. 凭证模块（vouchers）

### 1.1 凭证编辑/删除不联动「现金银行」单据，资金台账与账面脱钩

- **【功能点】** `VouchersService.create` 的 `syncCashFlowIfBank` 联动 vs `update` / `remove` 的不联动。
- **【评估结论】** `create()` 在凭证落库后对含 `isBank/isCash` 科目的凭证补建 `fin_cash_flow` 单据（`vouchers.service.ts:1005-1070`）；但 `update()`（`:626-684`）只 `delete` 分录再重建，**完全不动 `cashFlowRepo`**；`remove()`（`:687-706`）也只 `releaseReceiptsByVoucher`，**不删除/不回退关联的 CashFlow**。同一笔业务改一次金额，资金台账仍是旧值；删掉凭证，资金台账留下孤儿单据。
- **【问题类型】** 错误（跨模块断层）
- **【财务影响】** 银行存款日记账/资金台账与总账余额必然对不上，出纳对账失去基准；`fin_cash_flow.voucher_id` 悬空后，按凭证反查资金流水的报表会取到不存在的凭证。这是「凭证是唯一真相源」原则被破坏。
- **【修改建议】** 把 `syncCashFlowIfBank` 提升为「凭证副作用」统一入口：在 `update` 事务内先按 `voucherId` 删除旧 CashFlow 再重建；`remove` 事务内一并删除。更稳妥的做法是改为**事件驱动**（`VoucherCreated/Updated/Deleted` 领域事件 + CashFlow 订阅者），避免 `VouchersService` 继续堆叠跨模块副作用。
- **【优先级】** 高

### 1.2 已审核凭证可直接「作废」，绕过反审核且不留红冲痕迹

- **【功能点】** `VouchersService.cancel`（`vouchers.service.ts:771-785`）。
- **【评估结论】** 方法只拦截 `status === CANCELLED`，**未校验 `status === APPROVED`**，因此已审核（已入账）凭证可直接置为 `cancelled`，分录仍在库中但被账簿口径排除。同时 `unapprove`（`:752-768`）也**未校验 `reversedById`**，允许把「已被红冲的原凭证」反审核成草稿，此时账面只剩红冲凭证，形成单边账。
- **【问题类型】** 错误（内控缺失）
- **【财务影响】** 《会计基础工作规范》要求已入账凭证的更正必须走「红字冲销」或「补充登记」，不得直接作废或删除。当前实现使已结账数据可在无痕迹情况下消失，审计不可追溯；被红冲凭证再反审核会产生「只有贷方没有借方」的不平账。
- **【修改建议】** ① `cancel` 增加 `if (voucher.status === APPROVED) throw ...`，已审核只能红冲；② `unapprove` 增加 `if (voucher.reversedById) throw '该凭证已被红冲，请先删除红冲凭证'`；③ `remove` 同理增加 `reversedById` / `isReversal` 校验。
- **【优先级】** 高

### 1.3 制单与审核未分离，`approveNow` 让任意制单人一键过账

- **【功能点】** `SaveVoucherDto.approveNow` → `VouchersController.isApproveNow`（`vouchers.controller.ts:160-163`）→ `create(dto, operator, autoApprove)`（`vouchers.service.ts:568-623`）。
- **【评估结论】** 只要持有 `voucher:create` 权限，提交时带 `approveNow=true` 即可生成 `status=approved`、`approvedBy=自己` 的凭证。系统只做了权限点区分（`voucher:approve`），但 `approveNow` 路径**不校验调用者是否拥有 `voucher:approve`**。
- **【问题类型】** 不合理（内控）
- **【财务影响】** 违反「制单与审核不得为同一人」的会计内控基本要求；代理记账场景下客户方与代账方权限混同，事后无法证明凭证经过复核。
- **【修改建议】** `autoApprove=true` 时在 controller/service 层强制校验 `voucher:approve` 权限；或引入 `sys_config` 开关「是否允许制单即审核」，默认关闭。系统性做法是把审核做成独立状态机（`draft → submitted → approved`），`approveNow` 只是「提交并自动审核」的语法糖。
- **【优先级】** 高

### 1.4 凭证号取号依赖 `MAX+1`，删除/改期造成断号且前端预览号与实际号可能不一致

- **【功能点】** `getNextVoucherNo`（`vouchers.service.ts:248-256`）与 `nextVoucherNoInTx`（`:833-846`）。
- **【评估结论】** 两者均为 `MAX(voucherNo)+1`（按 `period + word` 维度）。`update()` 在期间或凭证字变化时重新取号（`:655-657`），原号被丢弃；`remove()` 删除后号段不回收。前端 `GET /vouchers/next-no` 预取号（`closing/index.vue:180`、`voucher/create` 同）与实际落库号之间无锁，多人并发时预览号必然错位。
- **【问题类型】** 不合理
- **【财务影响】** 凭证号断号在《会计档案管理办法》下需书面说明；预览号与实号不一致会让打印出来的凭证与系统记录对不上，代理记账批量出凭证时尤其明显。
- **【修改建议】** 引入 `fin_voucher_seq(company_id, period, word, next_no)` 序列表，在事务内 `UPDATE ... RETURNING` 取号；断号保留但提供「凭证号连续性检查」报表；前端预览号标注「预计号，以保存后为准」。
- **【优先级】** 中

### 1.5 结转凭证与手工凭证共用「记」字与同一号段

- **【功能点】** `closing.service.ts:221` `word: VoucherWord.GENERAl`（即 `'记'`）。
- **【评估结论】** 期末结转凭证与手工记账凭证同字同号段，仅靠 `sourceType=closing` 区分。`VoucherWord` 枚举已定义 `转`（`common/enums.ts:34`）却未使用。
- **【问题类型】** 不合理
- **【财务影响】** 凭证册中结转凭证与业务凭证混排，月末打印装订时无法按「业务凭证 / 结转凭证」分段；部分企业要求结转凭证单独编号（转字）。
- **【修改建议】** 结转凭证改用 `VoucherWord.TRANSFER`（转字）或独立 `closing` 字，使其自成号段；`assertPeriodOpen` 的判据也随之更清晰。
- **【优先级】** 低

### 1.6 红冲凭证日期默认取「今天」，可能跨期间且未提示

- **【功能点】** `reverse()` 的 `reversalDate = dto.reversalDate ?? new Date().toISOString().slice(0, 10)`（`vouchers.service.ts:520`）。
- **【评估结论】** 红冲原凭证（如 2025-11）时，新凭证默认落在当前月（2026-03），跨了两个期间。虽然 `create()` 内会 `assertPeriodOpen` 拦截已结转期间，但**未拦截「红冲日期早于原凭证日期」或「跨年度红冲」**。
- **【问题类型】** 不合理
- **【财务影响】** 跨年度红冲会使上年利润在次年调整，需通过「以前年度损益调整」处理；当前实现直接冲当年损益类科目，导致本年利润被上年业务污染。
- **【修改建议】** 红冲日期默认取原凭证日期（同期间冲销）；跨年度红冲时强制走「以前年度损益调整（6901 之外新增 6xxx 科目）」路径并给出提示；至少加一条「红冲期间 ≠ 原凭证期间」的二次确认。
- **【优先级】** 中

### 1.7 凭证无附件实体，票据与凭证为「多对一取首条」

- **【功能点】** `loadSourceReceipts`（`vouchers.service.ts:192-209`）：`if (!r.voucherId || map.has(r.voucherId)) continue`。
- **【评估结论】** `fin_receipt.voucher_id` 允许多张票据指向同一凭证，但列表/详情只展示第一条（`map.has` 短路）。凭证侧只有 `attachments: int`（附单据数）这一计数，没有「凭证附件」关联表。
- **【问题类型】** 遗漏
- **【财务影响】** 一张凭证对应多张发票（如差旅费含机票+住宿+打车）时，除第一张外的原始凭证在凭证界面不可见，审计时无法从凭证追溯到全部原始单据。
- **【修改建议】** 新增 `fin_voucher_attachment(voucher_id, receipt_id, sort)` 关联表，或直接以 `fin_receipt.voucher_id` 为主并让 `loadSourceReceipts` 返回数组；`attachments` 字段改为由关联表 `count` 派生，避免两处真相。
- **【优先级】** 中

### 1.8 内核凭证服务直接依赖 hr 与业务实体，插件边界被穿透

- **【功能点】** `VouchersService` 构造函数注入 `Loan` / `ExpenseClaim` / `Payroll` / `PayrollItem` / `Employee`（`vouchers.service.ts:14-22, 64-67`），`auxHistory()`（`:296-460`）直接聚合借款、报销、工资数据。
- **【评估结论】** 代码注释称「员工档案表属于内核实体（插件未装也存在）」，但 `fin_loan` / `fin_expense_claim` / `fin_payroll` 属于薪酬报销域，其**服务模块在插件里**，实体却在内核。结果是内核凭证模块必须认识插件域表结构，插件改表即破坏内核。
- **【问题类型】** 不合理（依赖方向）
- **【财务影响】** 间接：插件升级/替换时内核编译或运行失败，账套数据无法访问。这是可用性风险而非记账错误。
- **【修改建议】** 二选一并明确写入架构约束：① 承认 hr 是内核域（则把 hr 模块也移入 CORE_MODULES，插件只做扩展）；② 保持 hr 为插件域（则 `auxHistory` 改为**注册式扩展点**——内核只聚合凭证分录，插件通过 `AuxHistoryProvider` 注册自己的数据源）。当前「实体在内核、服务在插件」是最坏的中间态。
- **【优先级】** 中

### 1.9 缺少「银行存款余额不得为负」校验

- **【功能点】** `normalizeEntries`（`vouchers.service.ts:851-974`）与 `approve`（`:724-749`）均无资金科目余额检查。
- **【评估结论】** 项目根 `AGENTS.md` 明确写「银行存款不得出现负数：银行不会垫钱给你，账面银行存款余额出现负数，一定是收款漏记或付款多记」。但系统在保存/审核凭证时**不做任何资金科目余额校验**，负余额只能靠人事后发现。
- **【问题类型】** 遗漏
- **【财务影响】** 负银行余额会让资产负债表出现「负资产」，是税务稽查与银行对账的高风险信号；且错误发现越晚，追溯漏记收款成本越高。
- **【修改建议】** 在 `approve()` 中对 `isBank=true` 的科目做「审核后余额 ≥ 0」校验（可配置为警告而非阻断，因存在未达账项）；同时在科目余额表对 `isBank` 科目负余额做红色高亮。
- **【优先级】** 中

### 1.10 `includeUnapproved` 的 DTO 校验会拒绝字符串 `'true'`，导致「含未审核」查询 400

- **【功能点】** `BooksQueryDto.includeUnapproved`（`books/dto/books.dto.ts:37-40`）只有 `@IsBoolean()`，无 `@Type(() => Boolean)`；全局 `ValidationPipe` 设置了 `enableImplicitConversion: false`（`main.ts:76`）。
- **【评估结论】** 前端以 query string 传 `includeUnapproved=true`（`views/books/balance/index.vue:78`、`trial-balance` 同），axios 序列化为字符串 `'true'`，`@IsBoolean` 判定失败 → 400。账簿页面「含未审核」勾选后查询直接报错。
- **【问题类型】** 错误
- **【财务影响】** 未审核凭证无法纳入账簿预览，月末结账前无法用「含未审核」口径预演报表，只能逐张审核后才能看数。
- **【修改建议】** 加 `@Transform(({ value }) => value === true || value === 'true' || value === 1 || value === '1')`，或复用 `voucher.dto.ts:88` 的 `@IsIn([true,false,'true','false',1,0,'1','0'])` 写法保持一致。
- **【优先级】** 中

### 1.11 MCP 只读工具的状态枚举与实际状态不符，作废凭证永远查不到

- **【功能点】** `core-mcp-tools.ts:57` `status: { enum: ['draft', 'approved', 'void'] }`。
- **【评估结论】** 实际状态枚举为 `VoucherStatus = { DRAFT:'draft', APPROVED:'approved', CANCELLED:'cancelled' }`（`common/enums.ts:21-25`）。传 `void` 查不到任何记录，传 `cancelled` 又不在 schema 允许值内。
- **【问题类型】** 错误
- **【财务影响】** 外部 AI 客户端无法核查作废凭证，审计场景下会漏掉已作废但需说明的凭证。
- **【修改建议】** 改为 `enum: ['draft', 'approved', 'cancelled']`，并直接从 `VoucherStatus` 枚举生成 schema，避免硬编码漂移。
- **【优先级】** 低
---

## 2. 账簿模块（books）

### 2.1 【严重】明细账余额方向计算错误，贷方科目的运行余额与方向完全反

- **【功能点】** `BooksService.subLedger` 的 `runningMap` 初始化与逐行累加（`books.service.ts:437-454`）。
- **【评估结论】** 初始化：`account.direction === DEBIT ? openingDebit - openingCredit : -(openingDebit - openingCredit)`；累加：`running + sign * (debit - credit)`，其中 `sign = direction === DEBIT ? 1 : -1`。对贷方科目（负债/权益/收入），`openingDebit/openingCredit` 在 `:409-410` 已按 `sign` 归一化为「正数表示贷方余额」，但 `:443` 又乘了一次 `-1`，`:453` 再乘一次 `-1`——**期初方向被反转，且发生额的符号约定与期初不一致**。对借方科目（`sign=1`）无此问题，故缺陷只在贷方科目上暴露。
- **【问题类型】** 错误（计算错误）
- **【财务影响】** 明细账里「应付账款 / 预收账款 / 实收资本 / 营业收入」等贷方科目的每一行余额与方向都是错的（贷方余额显示为借方），出纳/会计据此核对往来会得出相反结论。这是账簿模块最直接的报表级错误。
- **【修改建议】** 统一约定：`openingNet = sign * (openDebit - openCredit)`（`sign` 使「正常方向余额为正」），`running = openingNet + sign * (debit - credit)`，输出 `direction = running >= 0 ? 科目方向 : 反方向`。总账 `ledger()` 的 `:252-266` 已是正确写法（`running += sign*(d-c)` 且初值 `sign*(openDebit-openCredit)`），**明细账应与总账复用同一段计算**，避免两处独立实现。建议抽 `computeRunningBalance(account, openDebit, openCredit, entries)` 公共函数。
- **【优先级】** 高

### 2.2 【严重】科目余额表合计重复计数：父级与子级同时计入 totals

- **【功能点】** `balanceTable()` 的 `rows` 过滤与 `totals` 求和（`books.service.ts:539-555`）。
- **【评估结论】** `rows` 保留「有金额的科目 + 所有非明细科目」（`:542` `hasAmount || !isLeaf`）；而 `totals` 是对 `rows` **逐行直接相加**（`:545-555`）。由于 `computeBalances` 的 `addTo()`（`:107-116`）已把明细科目金额向上汇总到全部祖先，父级行与子级行金额重复，`totals` 必然虚增。
- **【问题类型】** 错误（计算错误）
- **【财务影响】** 科目余额表底部「合计」行金额远大于真实发生额，用户据此判断「本期借方合计」会得到错误数字；导出 Excel（`views/books/balance/index.vue:124` `summary: totals.value`）把这个错误数字固化到对外报表。试算平衡表（`trialBalance`，`:576-589` 只取 `level===1`）不受影响，两者数字对不上会引发用户对系统的不信任。
- **【修改建议】** `totals` 只对 `isLeaf === true` 的行求和（父级行仅用于展示层级）；或明确「合计 = 一级科目合计」。两种口径择一并在表头标注。
- **【优先级】** 高

### 2.3 【严重】跨年度区间查询丢失上年发生额：期初只取结束年度

- **【功能点】** `computeBalances()`（`books.service.ts:89-132`）。
- **【评估结论】** `fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)`（`:91`），期初余额只查该年度（`:120`）；凭证区间固定为 `periodToYear(startPeriod)*100+1 ~ endPeriod`（`:132`），即**总是从起始期间的年初开始**。当用户查询 `startPeriod=202501, endPeriod=202603`（跨年）时：`fiscalYear=2026`，期初取 2026 年年初，凭证区间 `202601~202603`——**2025 全年发生额被完全丢弃**，报表既不体现在期初也不体现在本期。
- **【问题类型】** 错误（计算错误）
- **【财务影响】** 跨年查询（如「近 15 个月科目余额」）得到的期末余额是错的，且错得很隐蔽（数字看起来正常）。若用户以此做跨年趋势分析或税务自查，结论会偏离。
- **【修改建议】** 三选一：① 禁止跨年查询（`startPeriod` 与 `endPeriod` 同年校验，前端 PeriodPicker 也限制）；② 跨年时把「起始年度之后、startPeriod 之前」的发生额并入期初（`openDebit/openCredit`）；③ 明确语义为「本年累计」，在 UI 上标注「跨年查询仅显示起始年度之后数据」。推荐 ②，语义最符合用户预期。
- **【优先级】** 高

### 2.4 总账逐笔查询全表扫描分录，无期间下推

- **【功能点】** `ledger()` 的 `this.entryRepo.find({ where: { accountId: account.id } })`（`books.service.ts:246-249`）与 `subLedger()` 的同类调用（`:370-373`）。
- **【评估结论】** 先取该科目**全部历史分录**，再在内存用 `voucherMap` 过滤期间（`:256-259`）。`fin_voucher_entry` 上只有 `idx_entry_voucher` / `idx_entry_account` / `idx_entry_company`，没有 `(account_id, voucher_id)` 复合索引，也没有按期间过滤。
- **【问题类型】** 不合理（性能）
- **【财务影响】** 间接：账套运行 3~5 年、分录数十万行后，打开总账需数秒；代理记账场景下一人管数十账套，体验劣化明显。
- **【修改建议】** 用 `innerJoin(Voucher, 'v', 'v.id = e.voucherId AND v.period BETWEEN :s AND :e')` 把期间条件下推到 SQL；补 `(company_id, account_id)` 与 `(company_id, voucher_id)` 复合索引。
- **【优先级】** 中

### 2.5 明细账的辅助核算分组过滤与合计口径不一致

- **【功能点】** `subLedger()` 的 `groups` 生成与 `totals`（`books.service.ts:392-500`）。
- **【评估结论】** `list` 经过 4 层 `filter`（partner/department/project/employee）后只剩匹配分组，`totals` 由 `list` 求和（`:470-480`）——这本身正确。但 `groups` 中「无任何发生额且无期初」的分组被 `:393` 过滤掉时，用的是 `key !== '-|-|-|-'` 判断，对「有辅助核算但金额为 0」的分组会保留空行；而 `:418-433` 的过滤条件是 `g.partnerId && query.partnerIds.includes(...)`，当用户按辅助核算过滤时，**未指定该维度的分组（partnerId=null）被无条件排除**，其金额从合计中消失。
- **【问题类型】** 不合理
- **【财务影响】** 按「项目」过滤明细账时，未挂项目的分录金额不参与合计，合计与科目余额表的该科目本期发生额对不上。
- **【修改建议】** 过滤时保留 `null` 分组（或提供「未指定」选项），并在 UI 上明示「合计仅含已选辅助项」。
- **【优先级】** 低

### 2.6 试算平衡表只取一级科目，无法定位不平的具体科目

- **【功能点】** `trialBalance()` 的 `accounts.filter(a => a.level === 1)`（`books.service.ts:576-577`）。
- **【评估结论】** 试算平衡只展示一级科目，`balanced` 判据为 `|Σ期末借方 - Σ期末贷方| === 0`（`:612-626`）。当不平（差额非 0）时，用户只能看到「不平衡，差额 X」，无法下钻到二级/三级科目定位。
- **【问题类型】** 遗漏
- **【财务影响】** 试算平衡表的核心用途就是「发现并定位不平」，只报总额等于把定位工作退回给人工。
- **【修改建议】** 提供「展开到明细科目」开关（`level` 参数），不平的行高亮；差额非 0 时给出「差额可能来源」提示（如期初不平衡、结转未完成）。
- **【优先级】** 低

### 2.7 报表取数辅助方法已实现但内核无消费者，报表能力完全外置

- **【功能点】** `getClosingBalancesByCategory`（`books.service.ts:633`）、`getPeriodAmounts`（`:651`）、`getYearToDateAmounts`（`:709`）、`categoryTotals`（`:718`）。
- **【评估结论】** 四个方法在 `backend/src` 内**无任何调用点**（grep 仅命中定义处），`BooksModule` 虽 `exports: [BooksService]`（`books.module.ts:27`）供插件使用，但内核自身没有任何报表。`frontend/src/router/menus.ts:81-87` 的「财务报表」分组 `children: []`，完全依赖插件填充。
- **【问题类型】** 不合理（边界设计）
- **【财务影响】** 零插件安装时，用户无法产出资产负债表 / 利润表 / 现金流量表——而这三张表是记账的最终交付物。内核只到「账簿」为止，等于「记了账但出不了报表」。
- **【修改建议】** 明确架构决策：若坚持报表外置，则必须在 `AGENTS.md` 的「零插件可用」承诺中排除报表（当前表述为「内核必须能在零插件状态下完成登录 → 建账套 → 记账」，未含报表，尚可自洽）；但**建议把「科目余额表 → 资产负债表 / 利润表」的最小映射放进内核**，因为它是账簿的直接衍生，不涉及业务域耦合。至少应提供「按类别汇总」的只读接口，让插件不必重复实现 `computeBalances`。
- **【优先级】** 中

### 2.8 期初余额的 `openDebit/openCredit` 双列语义与 `direction` 单值模型冲突

- **【功能点】** `computeBalances()` 期初加载（`books.service.ts:118-125`）与 `AmountSet` 定义（`:22-29`）。
- **【评估结论】** 期初表只有 `direction + amount` 单值（`initial-balance.entity.ts:44-48`），加载时按 `direction` 塞进 `openDebit` 或 `openCredit`（`:123`）。但 `serialize()`（`:190-211`）用 `openDebit - openCredit` 的**净额**推导方向，两者混用导致：同一科目既有借方期初又有贷方期初（如往来科目红字余额）时，`direction` 必须由用户手工选对，选错则净额方向反转且无任何提示。
- **【问题类型】** 不合理（数据模型）
- **【财务影响】** 应收账款出现贷方余额（预收）时，用户需手工把方向改成「贷」；若漏改，试算平衡仍平（借贷各计各的），但资产负债表里该科目会被归到负债侧，报表错位。
- **【修改建议】** 期初改为 `debitAmount` / `creditAmount` 双列（与凭证分录一致），或保留单值但在保存时**用科目 `direction` 校验**：科目为借方科目而用户选「贷」时提示「该科目出现反方向余额，请确认」。
- **【优先级】** 中
### 2.9 总账运行余额的「方向」标签对贷方科目反了

- **【功能点】** `ledger()` 的 `direction: running >= 0 ? BalanceDirection.DEBIT : BalanceDirection.CREDIT`（`books.service.ts:276`）。
- **【评估结论】** `running` 的符号约定是「按科目正常方向为正」（`:252-254` 已把贷方科目期初翻正，`:266` 也用 `c - d` 累加），但标签却无条件把正数判为借方。对「应付账款」贷方余额 1500，`running = 1500`，输出「方向：借 余额 1500」。
- **【问题类型】** 错误（展示错误）
- **【财务影响】** 总账中所有贷方科目（负债、权益、收入）的每行余额方向都标成「借」，与科目余额表（`computeBalances` 正确）互相矛盾，会计人员无法判断这是显示问题还是真错账。
- **【修改建议】** 改为 `direction = (running >= 0) === (account.direction === DEBIT) ? account.direction : 反方向`；与 §2.1 合并为同一个 `computeRunningBalance` 函数。
- **【优先级】** 高

### 2.10 科目余额表前端合计列取值 key 不匹配，期初/期末合计永远为空

- **【功能点】** `views/books/balance/index.vue:92` `const key = ['openingBalance','periodDebit','periodCredit','closingBalance'][index - 3]`。
- **【评估结论】** 后端 `balanceTable` 返回的 `totals` 键为 `openingDebit / openingCredit / periodDebit / periodCredit / closingDebit / closingCredit`（`books.service.ts:560-567`），前端却取 `openingBalance` / `closingBalance`——这两个键不存在，`Number(undefined ?? 0)` 得 0，单元格渲染为空串。
- **【问题类型】** 错误（展示错误）
- **【财务影响】** 屏幕上的科目余额表「合计」行只有本期借贷，期初/期末合计为空，用户会误以为没有期初余额。导出 Excel 走的是 `summary: totals.value`（`:124`），反而正常，屏幕与导出不一致。
- **【修改建议】** 与 §2.2 一并修正：合计口径确定后，前后端用同一份字段名；建议由后端返回 `summary` 结构（含 label/direction），前端不再自行拼 key。
- **【优先级】** 中

---

## 3. 结账 / 期末结转模块（closing）

### 3.1 【严重】没有「会计期间」实体，结账状态寄生在凭证上，导致「跨期补记」破坏已结账数据

- **【功能点】** `VouchersService.assertPeriodOpen`（`vouchers.service.ts:822-831`）与 `ClosingService.execute/rollback`（`closing.service.ts:167-296`）。
- **【评估结论】** 系统**不存在 `fin_period`（期间状态）表**，`assertPeriodOpen` 用「该期间是否存在 `sourceType=closing` 的凭证」推断「已结账」。由此产生三个连锁缺陷：
  1. **只锁「已结转的那个月」，不锁它之前的所有月份**。例如 2025-06 已结转，用户仍可往 2025-01~05 任意记账；这些新分录不会进入 06 月的结转凭证，06 月及以后的余额、报表全部失真，且系统无任何提示。
  2. **结账顺序无强制**。`execute()` 只校验「后期未结转」（`findLaterClosingPeriods`，`:176-181`），不校验「前期是否已结转」。可直接结转 2025-06 而 01~05 从未结转过——由于 `build()` 是累计余额法（`:333` `v.period <= :period`），结转结果「碰巧」正确，但 01~05 永远不会产生结转凭证，账簿上看不出这些月份是否处理过。
  3. **结转 ≠ 结账**。结转只处理损益类科目，没有「本期发生额已核对、余额已锁定」的语义；`assertPeriodOpen` 却把它当结账用，名实不符。
- **【问题类型】** 遗漏（核心数据模型缺失）
- **【财务影响】** 这是最严重的架构缺陷。《企业会计准则》与《会计基础工作规范》要求月结后本期不得再变动；当前实现下「已结账月份的数据可被后续补记改写」，账套的可审计性不成立。代理记账场景中客户补交票据是常态，几乎必然触发。
- **【修改建议】** 新增 `fin_period(company_id, period, status[open|closing|closed], closed_at, closed_by, closing_voucher_id)` 作为一等公民：① `assertPeriodOpen` 改为查该表；② 结账按期间顺序推进（前期未结账不允许结后期）；③ 「结转损益」与「结账」拆成两步——结转只生成凭证，结账才把 `status` 置 `closed` 并锁定 ≤ 该期的所有期间；④ 反结账需逐期倒序。这是本次评估**唯一建议优先重构**的模块。
- **【优先级】** 高

### 3.2 【严重】取消 12 月结转不回收「次年自动期初」，且次年一旦有期初就永久跳过

- **【功能点】** `carryForwardNextYear`（`closing.service.ts:516-636`）与 `rollback`（`:275-296`）。
- **【评估结论】** 12 月结转时，`carryForwardNextYear` 把当年余额写入次年 `fin_initial_balance`（`:613-635`）。`rollback()` 只 `unapprove + remove` 两张结转凭证，**不删除 `carryForwardNextYear` 写入的次年记录**。而 `carryForwardNextYear` 开头有 `if (existing > 0) return { created: 0, skipped: true }`（`:523-524`）——一旦次年有任何一条期初，后续结转就**静默跳过**，不覆盖、不校验、不告警。
- **【问题类型】** 错误（数据一致性）
- **【财务影响】** 典型事故链：12 月结转 → 发现错误 → 取消结转 → 修正凭证 → 重新结转 → 次年年初余额**仍是错误的那一版**（因为 skipped）。此时次年所有报表从年初就是错的，且无任何界面提示，用户只会看到「结转成功」。
- **【修改建议】** ① 给自动结转的期初打标记（如 `remark` 前缀已有 `${year} 年末自动结转`，应改为独立字段 `source='year_end_rollover'` + `sourceYear`）；② `rollback()` 一并删除该标记的次年记录；③ 重新结转时若存在自动结转记录则**覆盖**（先删后建），只有存在**手工录入**的次年期初才 skipped 并明确告警。④ 整个 `execute` 的「凭证 + 次年结转」应放进同一事务。
- **【优先级】** 高

### 3.3 结转凭证与年末结转凭证不在同一事务，中途失败留下半套数据

- **【功能点】** `execute()` 中两次 `vouchersService.create(...)`（`closing.service.ts:219-249`）与 `carryForwardNextYear`（`:266`）。
- **【评估结论】** 两次 `create` 各自开独立事务（`vouchers.service.ts:622` `this.dataSource.transaction(write)`）。年末凭证失败时用手写补偿回滚（`:243-248` `unapprove` + `remove`）；但 `carryForwardNextYear` 在两次 create 之后执行，**若它失败，两张凭证已提交**，且此时 `sourceType/sourceId` 已写入（`:252-261`），期间被锁定在「已结账但次年无期初」的中间态。补偿逻辑没有覆盖这一步。
- **【问题类型】** 错误（事务边界）
- **【财务影响】** 半套数据最难排查：用户看到「结转失败」，但期间实际已被锁，既不能重做也不能记账。
- **【修改建议】** 把 `execute()` 整体包进一个 `dataSource.transaction`，`vouchersService.create(..., manager)` 已支持传入外部 manager（`vouchers.service.ts:568-574` 的 `manager?` 参数），只需把 `carryForwardNextYear` 也改为接受 manager 并全程复用。删除手写补偿代码。
- **【优先级】** 高

### 3.4 结转凭证的期间标记靠「创建后再 update」，与唯一性判据存在竞态

- **【功能点】** `execute()` 先 `create`（`:219`）再 `voucherRepo.update({id}, {sourceType: CLOSING, sourceId})`（`:252-261`）；`findClosingVoucher` 靠 `sourceType` 判断（`:639-651`）。
- **【评估结论】** 凭证以 `sourceType=manual` 落库，随后才改标记。这个窗口期内：① 另一并发 `execute` 的 `findClosingVoucher` 查不到已存在的结转凭证，可重复结转；② 用户在窗口期内编辑/删除该凭证不受 `CLOSING` 保护（`update`/`remove` 的 `sourceType === CLOSING` 校验失效）。
- **【问题类型】** 错误（并发安全）
- **【财务影响】** 重复结转会让损益类科目被结转两次，本年利润翻倍。
- **【修改建议】** `VouchersService.create` 的 `source` 参数已支持传 `{type, id}`（`vouchers.service.ts:597-598`），结转应直接传 `source: { type: VoucherSource.CLOSING, id: String(period) }` 一次写对，而不是事后 update。同时给 `(company_id, source_type, source_id)` 加唯一索引兜底。
- **【优先级】** 中

### 3.5 结转期间允许早于「最早凭证期间」，也允许结转未来期间

- **【功能点】** `ClosingExecuteDto.period` 只有 `@IsInt`（`closing/dto/closing.dto.ts:15-17`），`preview` 缺省 `currentPeriod()`（`closing.service.ts:130`）。
- **【评估结论】** 没有「period 必须 ≥ 建账期间」「period 不得晚于当前期间」的校验。用户可对 2030-12 执行结转（`build()` 返回空则报「本期没有需要结转的损益发生额」，但若已有未来期凭证则会真实生成）；也可对建账前的期间结转。
- **【问题类型】** 不合理
- **【财务影响】** 未来期间被提前结转后，`assertPeriodOpen` 会阻止后续在该期间正常记账，只能再取消结转，属于自伤操作。
- **【修改建议】** 增加 `period <= currentPeriod()` 与 `period >= 建账期间` 校验；建账期间来自 `Company.fiscalStartMonth` + 首张凭证期间（当前 `fiscalStartMonth` 完全未被业务使用，见 §5.4）。
- **【优先级】** 中

### 3.6 结转/年末结转依赖硬编码科目编码，科目被改名或改码即失效

- **【功能点】** `PROFIT_ACCOUNT_CODE = '3102'`（`closing.service.ts:29`）、`UNDISTRIBUTED_PROFIT_CODE = '3103.01'`（`:32`）。
- **【评估结论】** 两个常量直接按 `code` 查科目（`:311`、`:444-445`）。而 `AccountsService.update` **不允许改 code**（`account.dto.ts:70-105` 的 `UpdateAccountDto` 无 `code` 字段），所以编码不会漂移——这一点是安全的。但「本年利润」「未分配利润」的**语义**只靠编码绑定，用户若新建账套时手工删掉 3102 或另建「本年利润」子科目，结转会报「未找到本年利润科目」。
- **【问题类型】** 不合理（耦合方式）
- **【财务影响】** 报错信息清晰（`:204`），属于可恢复故障，不产生错账。但依赖「种子科目必须原样保留」这一隐式契约，任何自定义科目体系的账套都会踩到。
- **【修改建议】** 在 `fin_account` 增加 `system_role` 字段（`current_year_profit` / `undistributed_profit`），建账时由种子写入，结转按 role 查而非按 code 查；用户改编码/名称不影响。
- **【优先级】** 低

### 3.7 结转凭证未使用独立凭证字，与手工凭证混排（同 §1.5）

- **【功能点】** `closing.service.ts:221` `word: VoucherWord.GENERAl`。
- **【评估结论】** 结转凭证占用「记」字号段，月末最后一号往往是结转凭证，与业务凭证无法在凭证册上分段。
- **【问题类型】** 不合理
- **【财务影响】** 见 §1.5。
- **【修改建议】** 见 §1.5。
- **【优先级】** 低

### 3.8 结转预览与执行之间无版本校验，预览后数据变化仍按旧预览落库

- **【功能点】** `preview()`（`:129-164`）与 `execute()`（`:167-272`）各自独立调用 `build(period)`。
- **【评估结论】** `execute` 会重新 `build`，因此金额本身是最新的（这点正确）。但前端 `views/books/closing/index.vue:196-206` 用**预览时的 `netProfit`** 做二次确认文案，实际落库金额可能已不同；用户确认的是「结转 X 元」，系统执行的是「结转 Y 元」。
- **【问题类型】** 不合理
- **【财务影响】** 确认信息与实际执行不一致，属于操作风险；金额差异大时用户会认为系统算错。
- **【修改建议】** `execute` 接收预览时返回的 `netProfit`（或 `previewToken`）做乐观校验，不一致则拒绝并提示「数据已变化，请重新预览」。
- **【优先级】** 低
---

## 4. 期初余额模块（initial-balance）

### 4.1 【严重】期初余额只有「年度年初」一种语义，无法表达年中建账

- **【功能点】** `InitialBalance` 实体只有 `fiscalYear`（`initial-balance.entity.ts:20-21`），无期间字段；`computeBalances` 以 `periodToYear(startPeriod)*100+1` 为凭证起点（`books.service.ts:119, 132`）。
- **【评估结论】** 期初余额按「年度」存储，隐含假设「账套从 1 月 1 日开始」。若企业 2026-07 启用，用户录入的期初实为「2026-06-30 余额」，但系统把它当作「2026-01-01 余额」，随后 `computeBalances` 把 202601~202606 的凭证发生额**再叠加一次**——余额直接翻倍（若 7 月前录过凭证）或凭空多出半年（若没录）。`Company.fiscalStartMonth` 字段存在（`company.entity.ts:84-90`）但**全系统无任何业务模块读取**（grep 仅命中 setup/seed/entity/dto 的定义与回填）。
- **【问题类型】** 遗漏（数据模型）
- **【财务影响】** 年中建账是代理记账的绝对主流场景（新客户 7 月接手）。当前模型下这类账套的期初必然错误，且错在「多算半年发生额」这种不易察觉的方向，试算平衡仍是平的（借贷同步虚增），只能靠人工比对科目余额表才能发现。
- **【修改建议】** 给 `InitialBalance` 增加 `startPeriod`（或 `openingPeriod`），语义为「该期初余额对应的期间（上一期末）」，默认 `fiscalYear*100+1`；`computeBalances` 的凭证起点改为 `max(年初, 期初所属期间的下一期)`。同时把 `Company.fiscalStartMonth` 真正接入建账流程与期间校验。若短期不改模型，至少在建账向导中**禁止选择非 1 月的启用月份**并明确提示。
- **【优先级】** 高

### 4.2 【严重】期初余额无「已结账/已启用」锁定，可随时改删，历史报表被追溯改写

- **【功能点】** `save`（`initial-balance.service.ts:76-110`）、`remove`（`:139-144`）、`clearYear`（`:147-150`）均**不调用 `assertPeriodOpen` 或任何期间校验**。
- **【评估结论】** 与凭证不同（凭证有 `assertPeriodOpen` 保护），期初余额模块对「该年度已结转、已有凭证、已有报表」完全无感知。用户可以随时修改 2025 年期初，2025 全年报表与 2026 年自动结转的期初会立刻失真，且**不产生任何凭证、不留任何痕迹**。`clearYear` 更是整年清空，仅需 `initial-balance:delete` 权限。
- **【问题类型】** 错误（内控缺失）
- **【财务影响】** 期初余额是报表的基石，它的变动等价于「无凭证的追溯调账」，直接违反「一切账务变动必须有凭证」的原则。审计时无法解释「为什么上个月资产负债表变了但凭证没变」。
- **【修改建议】** ① 期初余额的修改/删除必须校验「该年度是否已结转」与「是否存在该年度凭证」，已发生业务后只允许通过「以前年度损益调整」凭证更正；② `clearYear` 增加二次确认 + 要求输入年度字符串，并写入 `sys_log` 审计；③ 期初余额变更应记录变更前后值（当前只有 `updatedAt`）。
- **【优先级】** 高

### 4.3 期初余额未校验「必须为明细科目」，可录到父级科目导致双计

- **【功能点】** `assertAuxiliaryValid`（`initial-balance.service.ts:200-226`）只校验辅助核算维度，**不校验 `account.isLeaf`**；`save` 也未校验科目 `status`。
- **【评估结论】** 凭证分录强制 `isLeaf`（`vouchers.service.ts:899-901`），期初余额却允许挂父级科目。若用户对「1002 银行存款」（一级）录期初 50000，又对「1002.01 工行」录 30000，`computeBalances` 的 `addTo()` 会把 30000 再累加到父级，父级变 80000——**父子双计**。同时 `assertUsable`（`accounts.service.ts:287-294`）这套「存在+启用+明细」的校验在期初模块完全没复用。
- **【问题类型】** 错误（校验缺失）
- **【财务影响】** 银行存款虚增，且试算平衡依然平（借贷同步虚增），只能靠与银行对账单核对才能发现。
- **【修改建议】** `save()` 中复用 `AccountsService.assertUsable(dto.accountId)`；前端虽然用 `accountApi.options()`（`accounts.controller.ts:52-56` 返回 `findLeafOptions()`）已限制为明细科目，但接口层必须自证。
- **【优先级】** 高

### 4.4 `PUT /initial-balances/:id` 忽略 URL 中的 id，按「年度+科目+辅助」组合覆盖

- **【功能点】** `InitialBalanceController.update`（`initial-balance.controller.ts:60-66`）：`void id; return this.initialBalanceService.save(dto)`。
- **【评估结论】** 路径参数 `:id` 被显式丢弃（`void id`），`save()` 内部用 `findExisting(dto)`（`initial-balance.service.ts:183-195`）按业务组合查找。若前端传入的 `accountId` 与 URL 指向的记录不同，会**更新另一条记录**（或新建一条），URL 语义与实际操作完全脱节。
- **【问题类型】** 错误（接口契约）
- **【财务影响】** 间接：前端当前未使用该 PUT（页面只有 save/remove），属潜伏缺陷；一旦插件或外部客户端按 REST 语义调用，会改错科目。
- **【修改建议】** 要么删除该路由（避免误导），要么实现真正的按 id 更新并校验 id 与组合一致。
- **【优先级】** 低

### 4.5 单条期初录入不校验借贷平衡，只有批量导入才校验

- **【功能点】** `save()`（`:76-110`）无平衡校验；`batchSave()`（`:113-137`）在写库前校验 `debitCents === creditCents`。
- **【评估结论】** 逐条录入路径下，用户可以录入任意不平衡的期初，系统不提示。平衡性只在 `checkBalance()`（`:153-174`）查询时展示，且仅在 `closing.execute` 时作为硬拦截（`closing.service.ts:184-190`）。
- **【问题类型】** 不合理
- **【财务影响】** 用户录完期初看不到「不平衡」的强制反馈，直到月末结转被拦才发现，中间产生的所有报表都是不平的。
- **【修改建议】** 保存后在响应中返回最新 `checkBalance` 结果，前端在页面顶部常驻展示（当前 `views/settings/initial-balance/index.vue:16-21` 已有展示，但只在 `load()` 时刷新，录入后未强制刷新平衡状态——实际 `onSubmit` 后调了 `load()`，属于可用但无阻断）。建议增加「不平衡时禁止离开页面/禁止结转」的显式提示链。
- **【优先级】** 中

### 4.6 期初余额缺少「本年累计发生额」录入位，年中建账无法产出利润表

- **【功能点】** `SaveInitialBalanceDto`（`initial-balance/dto/initial-balance.dto.ts:17-56`）只有 `direction + amount`。
- **【评估结论】** 年中建账时，损益类科目（6001 营业收入、6602 管理费用等）的「本年累计发生额」是利润表「本年累计」列的必要数据，但期初表只有余额。由于损益类科目在年末结转后余额为 0，期初表里根本不会出现它们，导致年中建账的账套**本年累计利润表无法编制**（只能显示建账后月份）。
- **【问题类型】** 遗漏
- **【财务影响】** 年中接手的代理记账客户，第一个年度的利润表本年累计列缺失，无法满足季度预缴申报与年度汇算清缴的数据需求。
- **【修改建议】** 期初录入增加「损益类科目本年累计借方/贷方发生额」录入区（独立表 `fin_initial_ytd` 或 `InitialBalance` 增加 `ytdDebit/ytdCredit` 字段），`getYearToDateAmounts`（`books.service.ts:709-715`）把这部分并入。这是 §4.1 的配套改造。
- **【优先级】** 中

### 4.7 `clearYear` 无事务、无审计、无二次校验，且不联动次年自动结转标记

- **【功能点】** `clearYear()`（`initial-balance.service.ts:147-150`）：`this.repo.delete({ fiscalYear })`。
- **【评估结论】** 一次 delete 清空整年，不检查该年度是否有凭证、是否已结转、是否为次年自动结转生成（§3.2 的 `remark='${year} 年末自动结转'` 记录也会被无差别删除）。删除量以 `affected` 返回，无日志。
- **【问题类型】** 不合理
- **【财务影响】** 误操作即造成整年报表失真且不可恢复（只能从备份还原整库）；且删掉自动结转记录后，重新 12 月结转会因为 `existing > 0` 判定变化而产生不一致行为。
- **【修改建议】** 增加前置校验（有凭证/已结转则拒绝）、软删除或「回收站」、写入 `sys_log`；自动结转记录单独标记并禁止手工清除。
- **【优先级】** 中

---

## 5. 科目体系模块（accounts）

### 5.1 【严重】辅助核算 DTO 不含 `employee`，但内核凭证与期初都要求它，科目界面无法勾选

- **【功能点】** `CreateAccountDto.auxiliaryTypes` 与 `UpdateAccountDto.auxiliaryTypes`：`@ArrayMaxSize(3)` + `@IsIn(['partner','department','project'])`（`accounts/dto/account.dto.ts:42-46, 80-84`）；前端复选框只有三项（`views/settings/accounts/index.vue:141-148`）。
- **【评估结论】** `AuxiliaryType` 枚举含 `EMPLOYEE`（`common/enums.ts:55`），种子科目 `1221 备用金` 声明了 `auxiliaryTypes: [EMPLOYEE]`（`account.seed.ts:47-52`），`normalizeEntries` 会强制校验员工必填（`vouchers.service.ts:922-924`），`InitialBalanceService.assertAuxiliaryValid` 同样校验（`initial-balance.service.ts:221-225`）。**但科目维护接口与界面都不允许设置 employee**。结果是：新建任何需要员工辅助核算的科目（如「其他应收款-员工」）都无法实现；且已有 employee 科目在编辑保存时，`@IsIn` 校验会**直接拒绝**（前端提交的三项不含 employee，等于把 employee 抹掉——实际上若前端回传 `['employee']` 会被 400 拒绝）。
- **【问题类型】** 错误（DTO 与领域模型不一致）
- **【财务影响】** 员工往来（备用金、代垫款）无法按人核算，只能挂在「其他应收款」一个科目下，个人往来余额无法核对；而 `AGENTS.md` 明确要求「备用金-员工往来按员工拆分」。
- **【修改建议】** 两处 DTO 的 `@IsIn` 补 `'employee'`，`@ArrayMaxSize(3)` 改为 `4`；前端复选框补「员工」项。同时补一个「辅助核算维度」枚举的单一来源（从 `AuxiliaryType` 生成，避免再漂移）。
- **【优先级】** 高

### 5.2 科目级次上限 4 级，与「明细科目才可记账」组合后易触发不可用状态

- **【功能点】** `create()` 的 `if (parent.level >= 4) throw`（`accounts.service.ts:115`）；`Account.level` 注释「1~4」（`account.entity.ts:27`）。
- **【评估结论】** 四级上限本身符合多数小企业需求，但与 `fullName` 拼接（`:120` `[类别中文, ...parentPath, name]`）和编码自动生成（`:161-191`）叠加后，`generateCode` 的一级科目分支用 `String(max+1)`（`:190`）产生 4 位码（如 `1602`），而下级用 `parent.code + '.' + 两位序号`（`:173`）。若用户手工建了一级科目 `16010`（5 位，DTO 允许 `MaxLength(20)` 且只校验字符集），`generateCode` 的 `/^\d{4}$/` 过滤（`:185`）会跳过它，导致新一级科目编码与已有编码冲突风险。
- **【问题类型】** 不合理（编码策略）
- **【财务影响】** 间接：编码混乱会让报表按编码排序失真（科目余额表按 `code` 升序，`16010` 会排在 `1602` 与 `1603` 之间的字典序位置）。
- **【修改建议】** 编码规则收敛为「固定 4 位一级 + 2 位下级」，DTO 用正则 `^\d{4}(\.[0-9]{2}){0,3}$` 强约束，拒绝自由编码；`generateCode` 与校验共用同一函数。
- **【优先级】** 中

### 5.3 科目 `direction` 可在有余额后随意修改，历史余额方向瞬间反转

- **【功能点】** `update()` 允许改 `direction`（`accounts.service.ts:198-200`），无任何前置校验。
- **【评估结论】** `computeBalances` 用 `account.direction` 决定 `closeDebit/closeCredit` 的归属（`books.service.ts:173-179`）。把一个已有贷方余额 50000 的科目从 `credit` 改为 `debit`，余额立刻显示为「借 50000」，且试算平衡表的借贷合计随之改变（可能从平衡变不平衡）。
- **【问题类型】** 错误（校验缺失）
- **【财务影响】** 一个误操作就让资产负债表整体错位，且没有任何提示。`AccountsService.update` 对 `auxiliaryTypes` 的修改同样无校验（见 §5.4）。
- **【修改建议】** 有分录或期初余额时禁止改 `direction`（与 `updateStatus` 的「已有分录禁止禁用」逻辑一致，`accounts.service.ts:216-226`）；确需修改则要求先清理余额。
- **【优先级】** 中

### 5.4 科目新增/修改辅助核算声明时，不校验历史数据是否满足新约束

- **【功能点】** `update()` 修改 `auxiliaryTypes`（`accounts.service.ts:201-203`）后直接 `save`，无历史校验；`create()` 时新科目当然无历史，但 `update()` 是在已有分录的科目上改约束。
- **【评估结论】** `normalizeEntries` 在保存凭证时按**科目当前**的 `auxiliaryTypes` 强制校验（`vouchers.service.ts:912-924`：声明了 `partner` 就必须有 `partnerId`，否则 `throw BadRequestException`）。因此给一个已有 200 条历史分录、原来无辅助核算的科目加上 `partner` 声明后，这 200 条历史分录全部变成「不合法」——但它们已经落库，不会被回溯修改；后果是这些历史凭证**一旦被打开编辑并保存，就会因缺少 partnerId 被拒**，只能作废重录。反向操作（去掉 `partner` 声明）则让已有辅助余额失去维度，`subLedger` 的 `groupKey` 四元组分组（`books.service.ts:324-325`）与科目余额表的辅助列立刻失真。
- **【问题类型】** 错误（校验缺失 + 历史数据不可迁移）
- **【财务影响】** 科目辅助核算一经启用就无法安全调整，代理记账场景下客户从「不分明细」升级到「按客户/项目核算」时，只能新建科目重记，历史数据割裂。
- **【修改建议】** 三条：①`update()` 在 `auxiliaryTypes` 变更时统计该科目已有分录数与期初余额数，>0 则要求显式传 `confirmHistoricalImpact: true`（或直接禁止，只允许对「无发生额科目」变更）；②变更时把旧声明写入审计日志（`sys_log`）；③提供「批量补辅助核算」的迁移动作，而不是让用户逐张凭证改。
- **【优先级】** 中

### 5.5 科目删除的引用校验不完整，可删掉仍被资金流水/收支/核销引用的科目

- **【功能点】** `remove()` 依次校验子科目、`VoucherEntry`、`InitialBalance`、`BankAccount.accountCode`（`accounts.service.ts:228-254`）。
- **【评估结论】** 遗漏了三处按 `accountId` 引用科目的表：`CashFlow.accountId`（`entities/business.entity.ts:28-29`）、`IncomeExpense.accountId`（`:99`）、`WriteOff.accountId`（`:143`）。这些表当前由插件消费（内核无对应控制器），但数据就存在同一张加密库里。科目被删后，这些表里的 `accountId` 成为悬空外键——SQLite 的 `foreign_keys=ON`（`database.config.ts:60`）只在**声明了** FK 约束时生效，而 `accountId` 是普通 `int` 列，没有 FK，所以删除会静默成功。
- **【问题类型】** 遗漏（引用完整性）
- **【财务影响】** 资金台账、收支明细里出现「未知科目」行，与账簿对不上；若插件随后按 `accountId` 反查科目名（`accountCode/accountName` 快照只在凭证分录上有，这些表没有快照），会显示空白。
- **【修改建议】** 把「科目被引用检查」做成集中式：在内核提供一个 `AccountReferenceRegistry`，各模块（含插件）注册自己的 `(table, column)` 引用，`remove()` 遍历注册表统一校验；短期内至少补齐上述三张表。
- **【优先级】** 低

### 5.6 科目与分录均无数量/单价/外币字段，存货与外币业务无法核算

- **【功能点】** `Account`（`account.entity.ts:1-56`）与 `VoucherEntry`（`voucher-entry.entity.ts:1-56`）都没有 `quantity`/`unitPrice`/`currency`/`exchangeRate`/`amountFc` 字段；只有 `BankAccount.currency`（`bank-account.entity.ts:25`）单列存在。
- **【评估结论】** 种子科目里已经建了 `1401 材料采购`、`1403 原材料`、`1405 库存商品`（`account.seed.ts`），这些科目按会计准则必须能反映数量金额；`1601 固定资产` 也需要数量（台/套）。同时 `Account` 没有「是否数量核算 / 是否外币核算」的开关，意味着这套科目体系**只支持纯金额记账**。对外币，`sys_company` 有 `taxpayerType` 与 `vatRate`（`company.entity.ts`）却没有任何币种设置，`fin_voucher` 也没有币种与汇率。
- **【问题类型】** 遗漏（核算维度缺失）
- **【财务影响】** ①存货类科目只能记总金额，无法产出数量金额式明细账（《企业会计准则第1号——存货》要求反映存货数量与金额）；②有外币业务的小企业（跨境电商、外贸代理）无法记账，只能按折算后人民币单币种记，汇兑损益无法自动计算；③固定资产无法按台管理。
- **【修改建议】** 分两步：①`Account` 增 `isQuantity`/`isForeignCurrency`/`currencyCode` 三个标志位，`VoucherEntry` 增可空的 `quantity`/`unitPrice`/`currencyCode`/`exchangeRate`/`amountFc`；②账簿查询在科目带数量标志时切换为「数量金额式」列。若产品定位明确排除存货与外币，则应在 `AGENTS.md` 与产品文档中显式声明「本产品仅支持人民币金额核算」，并**从种子科目中移除 1401/1403/1405 这类必须数量核算的科目**，避免给出错误的能力暗示。
- **【优先级】** 中

---

## 6. 跨模块闭环与插件化边界

### 6.1 【严重】内核凭证服务直接读写插件域实体，依赖方向反转；卸载插件会打穿内核

- **【功能点】** `vouchers.module.ts:9-10, 24-29` 把 `CashFlow`、`Loan`、`ExpenseClaim`、`Payroll`、`PayrollItem` 纳入 `TypeOrmModule.forFeature`；`vouchers.service.ts:62-63` 注入 `Receipt`、`CashFlow` 仓库；`:296-460` `auxHistory()` 聚合凭证/收付款/借款/报销/工资；`:714-724` `releaseReceiptsByVoucher()` 直接改 `fin_receipt.status`；`:1005-1070` `syncCashFlowIfBank()` 写 `fin_cash_flow`。
- **【评估结论】** 这四类单据（票据、资金流水、借款、报销、工资）的业务模块已全部移出内核（内核 `@Controller` 无对应路由），但内核凭证服务仍在**编译期与运行期**依赖它们的实体。更严重的是 `plugins.service.ts:140-155, 169-197` 的 `uninstall(id, keepData=false)` 会按 `manifest.tables` 与插件实体元数据执行 `DROP TABLE IF EXISTS`——**卸载 HR 插件会把 `fin_employee`/`fin_payroll` 等表删掉，而内核 `vouchers.service` 的 `auxHistory()` 仍在 `find()` 这些表，此后凭证列表、凭证详情、凭证删除、期末结转全线 500**。这是「插件卸载即损坏内核」的结构性问题，与 AGENTS.md「插件依赖方向未反转」的自检项直接冲突。
- **【问题类型】** 不合理（架构边界）
- **【财务影响】** 用户卸载一个不需要的插件后账套整体不可用；若此时正处于月末结账，账务处理被完全阻断。
- **【修改建议】** 把「凭证 ↔ 业务单据」的耦合降级为**可选扩展点**：内核只保留 `VoucherSource` 枚举与 `sourceType/sourceId` 契约（`voucher.entity.ts` 已有字段），`auxHistory()`/`loadSourceReceipts()` 改为经内核接口（如 `VoucherSourceProvider`，插件在 `onModuleInit` 注册）取数，无 provider 时返回空数组；`syncCashFlowIfBank()` 同理改为可选 sink。**这个模式内核里已经有一个做对的样板**：`ai-bridge/ai-action.registry.ts:14-56` 的 `AiActionRegistry` 正是「内核定义注册表、插件动态注册、内核不反向依赖」——同一思路应复用到凭证扩展点。
- **【优先级】** 高

### 6.2 【严重】内核自己的页面依赖插件才提供的接口，零插件下凭证录入与期初余额打不开

- **【功能点】** 前端 `api/index.ts:229/239/247/375` 调用 `/banks/options`、`/departments/options`、`/projects/options`、`/employees/options`；`stores/basic.ts` 的 `loadAll()` 用 `Promise.all` 并发拉取且无 `catch`；`views/voucher/create/index.vue:536` 与 `views/settings/initial-balance/index.vue:347` 均 `await basicStore.loadAll()` 无 try/catch。内核 `@Controller` 全量清单中**没有 banks / departments / projects / employees**（员工只有 `vouchers.controller.ts:61` 的 `employee-options`）。
- **【评估结论】** `Department`/`Project`/`BankAccount` 三个实体在内核（`entities/index.ts` 收录、`vouchers.module.ts:21-23` 注册），`VoucherEntry` 也有 `departmentId/projectId` 字段——说明辅助核算是**内核凭证模型的一部分**，但它们的下拉数据源却完全由插件提供。结果是零插件环境下 `Promise.all` 因 404 整体 reject，`onMounted` 中断，凭证录入页与期初余额页白屏。
- **【问题类型】** 不合理（边界划分错误）
- **【财务影响】** 干净安装的软件无法录第一张凭证，也无法录期初余额——记账主链路在默认配置下不可用。
- **【修改建议】** 二选一并明确记录：① 把 departments/projects/banks 的**只读 options 查询下沉内核**（维护 CRUD 仍留插件），因为它们是内核凭证模型的字典；② `basicStore.loadAll()` 改 `Promise.allSettled` 并对每个视图做缺省容错。推荐 ①，与 6.1 的「内核定义契约、插件提供实现」保持一致。
- **【优先级】** 高

### 6.3 【中】没有数据库迁移机制，内核表结构演进在存量库上永远不会生效

- **【功能点】** `config/database.config.ts:29-40` `shouldSynchronize()`：仅全新库 / `plugins/.sync-required` 标记存在 / `DB_SYNCHRONIZE` 显式开启时才同步；`plugins/plugin.state.ts:44-48` 负责写读该标记。全仓无 `migration` 目录、无 `MigrationInterface`、无 `.sql`（glob 与 grep 均为空）。
- **【评估结论】** 当前唯一的建表手段是 TypeORM `synchronize`，而它在生产库上默认关闭，且只由**插件安装**触发。这意味着本报告提出的任何内核表结构改造（如 §5.6 加 `quantity/currency`、§4.1 加 `startPeriod`、§6.4 加 `source`）在存量账套上都**不会自动落地**，只能靠人工设 `DB_SYNCHRONIZE=true` 让 TypeORM 做全库 diff——SQLite 下这会重建表，对加密库与已有数据风险很高。AGENTS.md 的「数据库改动有迁移/兼容」目前没有任何机制支撑。
- **【问题类型】** 遗漏（基础设施）
- **【财务影响】** 间接但致命：升级后旧账套要么缺列（功能报错），要么被强制同步重建表（数据风险）。
- **【修改建议】** 引入极简版本化迁移：`sys_schema_version` 表 + 有序 SQL/TS 迁移列表，启动时在 synchronize 之后按版本号顺序执行并记录；内核与插件各自维护自己的迁移段（插件段随 `onInstall` 执行）。这是 §8 中所有 P1 改造的前置条件。
- **【优先级】** 中（做任何表结构改造前必须先落地）

### 6.4 【中】自动结转的次年期初与手工期初共用一张表、同一唯一键，没有来源标记

- **【功能点】** `closing.service.ts:614-635` 写 `fin_initial_balance`，仅用 `remark = '${year} 年末自动结转'` 区分；`initial-balance.service.ts:76-110` `save()` 按 `findExisting()` 覆盖同键记录、`:139-150` `remove`/`clearYear` 无差别删除。
- **【评估结论】** 「来源」只存在于自由文本 `remark` 里，没有任何代码读它。三个后果：① 用户手工改一条自动结转的期初后，再执行 12 月结转会因 `existing > 0` 直接 `skipped`（`closing.service.ts:523-524`），系统**永久失去自愈能力**；② `clearYear` 会静默删掉结转结果，而结账侧不知道；③ 无法回答「这个数是我录的还是系统算的」——审计上不可接受。
- **【问题类型】** 遗漏（数据模型）
- **【财务影响】** 年末结转结果被手工篡改后无痕迹；次年年初数来源不可追溯。
- **【修改建议】** `InitialBalance` 增加 `source`（`manual` / `auto_closing`）+ `sourcePeriod`；自动记录在 UI 上只读（或编辑时明确降级为手工并提示「结转不再覆盖」）；`clearYear` 只清 `manual`。
- **【优先级】** 中

### 6.5 【中】辅助核算维度有 5 处独立定义，已出现实质漂移

- **【功能点】** 枚举 `AuxiliaryType`（`common/enums.ts`，5 值）；`accounts/dto/account.dto.ts:42-46, 80-84`（3 值）；`vouchers.service.ts:912-924`（4 值强校验）；`initial-balance.service.ts:200-226`（4 值）；前端 `views/settings/accounts/index.vue:141-148`（3 项）与 `views/settings/initial-balance/index.vue:126-168`（4 项）。
- **【评估结论】** 同一个领域概念被定义了五次，且已经漂移出 §5.1 的 `employee` 缺口（科目侧写不进 employee，凭证侧却强制要求）。新增维度（客户细分、合同、仓库）必须同时改五处，必然再次漂移。
- **【问题类型】** 不合理（单一来源缺失）
- **【财务影响】** 间接：辅助核算维度不完整 → 往来/项目/员工三套辅助账都不可靠。
- **【修改建议】** 以 `AuxiliaryType` 为唯一来源：DTO 用 `@IsEnum(AuxiliaryType, { each: true })`，校验收敛为一个 `AuxiliaryGuard`（校验「科目声明了哪些维度」「分录是否给齐」两件事），前端维度列表从后端元数据接口取。
- **【优先级】** 中

### 6.6 【低】插件无法声明对内核表结构的依赖，内核加列/改名会让插件静默失效

- **【功能点】** `plugin.loader.ts:73-84` `validateManifest` 只校验 `apiVersion` 形如 `^1`；`plugin.types.ts` 的 `PluginManifest` 有 `engines`、`dependencies`、`optionalDependencies`，但**没有内核表/列级依赖声明**；插件实体经 `app.module.ts:79` 并入 `buildDatabaseOptions(pluginEntities)` 与内核实体同库同前缀 `fin_`。
- **【评估结论】** 插件只要声明实体就能建表，但无法表达「我依赖 `fin_voucher_entry.partnerId`」。内核做任何表结构变更（§5.6、§4.1、§6.4 都需要）时，已装插件不会报错，只会静默读到 null 或抛 SQL 错误。同时插件表与内核表共用 `fin_` 前缀，命名空间没有隔离，`dropPluginTables` 的 `DROP TABLE` 边界依赖 manifest 自觉。
- **【问题类型】** 遗漏（插件契约）
- **【财务影响】** 间接：插件升级/内核升级组合下的账务数据错乱难以定位。
- **【修改建议】** manifest 增加 `requiresCore`（内核最低版本 + 依赖的表/列清单），加载时校验并在不满足时明确禁用；插件表名强制前缀（如 `plg_<id>_`），与内核 `fin_` 隔离。
- **【优先级】** 低

### 6.7 模块划分总体判断：主干合理，「期间」缺席导致结账职责过载

- **【功能点】** `closing.module.ts:22-40` 依赖 `VouchersModule` + `InitialBalanceModule`；`closing.service.ts` 同时做「判已结账」「生成结转凭证」「生成年末凭证」「写次年期初」；`books.service.ts` 的 `getClosingBalancesByCategory:633`、`getPeriodAmounts:651`、`getYearToDateAmounts:709`、`categoryTotals:718` **在 `backend/src` 内无任何调用点**。
- **【评估结论】** 凭证 / 账簿 / 结账 / 期初 / 科目 五个模块的切分方向是对的（结账复用 `VouchersService.create` 而不是另写一套记账逻辑，`closing.module.ts:19-20` 的注释也明确了这个意图，值得肯定）。问题在于「会计期间」这一上下文被并进了结账（§3.1），使 `ClosingService` 承担了「期间状态机 + 结转生成 + 次年开账」三件事；同时账簿模块里四个报表聚合方法无人调用，说明报表上下文已被整体外移到插件，内核只留了半成品接口。
- **【问题类型】** 不合理（职责划分）
- **【财务影响】** 间接：结账逻辑一旦出错（§3.2、§3.3），影响面覆盖凭证、账簿、期初三条链路。
- **【修改建议】** ① 拆出 `PeriodService`（期间开关/状态/顺序校验），`ClosingService` 只负责结转生成；② `BooksService` 的四个无调用点方法要么删除，要么明确标注为「插件可用的报表 API」并写入插件契约文档。
- **【优先级】** 低

---

## 7. 缺失模块清单（按「内核应不应该有」分档）

> 判据：**内核 = 记账正确性所必需的最小闭环**（科目 → 凭证 → 账簿 → 结账 → 期初），其余一律插件。下表只列「按现有代码与权限种子推断出应当存在、但内核里确实没有」的模块。

### 7.1 【严重】会计期间（Period）——内核级缺失，不是插件

- **【功能点】** 全仓 32 个 `@Entity` 中没有 `fin_period`；结账状态靠 `assertPeriodOpen` 反查 `fin_voucher` 的 `sourceType='closing'`（`vouchers.service.ts:822-831`）。
- **【评估结论】** 这是整套架构**唯一的结构性缺环**。期间状态（未启用/已启用/已结账/已锁账）是账簿与结账共同依赖的领域概念，被塞进凭证表后：①「已结账」只能等于「存在结转凭证」，无法表达「已启用但未结账」「已锁账不可反结账」；②结账失败留下的半套凭证（§3.3）会让系统认为该期「已结账」；③没有期间就无处挂「期间序号」「会计年度」「是否调整期」等属性，年度切换只能靠 `period % 100 === 12` 判断。
- **【问题类型】** 遗漏（领域模型）
- **【财务影响】** §3.1 描述的全部后果：跨期补记可改写已结账数据、上年报表随时变动、审计追溯失效。
- **【修改建议】** 新增 `fin_period`（`companyId, year, month, status: open|closed|locked, closedBy, closedAt, closedVoucherId`），唯一键 `(companyId, year, month)`；`assertPeriodOpen` 改为查该表；`closing.execute` 在事务内先写 `fin_period.status='closed'` 再生成结转凭证；`fin_voucher` 的 `period` 保留为冗余索引列。这是**必须做、且越早做越便宜**的一项（§6.3 没有迁移机制，越晚做存量库越难改）。
- **【优先级】** 高

### 7.2 【严重】报表模块（资产负债表 / 利润表 / 现金流量表）——内核应保留取数 API，模板可外置

- **【功能点】** `permission.seed.ts` 里存在 `reports:balance-sheet`、`reports:profit-loss`、`reports:cash-flow`、`reports:ledger`、`reports:expense-analysis`、`reports:monthly-close`、`reports:overview` 权限码；`menus.ts` 有 `reports` 分组但 `children: []`；内核 `@Controller` 中**没有任何报表路由**；`BooksService` 有 `getClosingBalancesByCategory`/`getPeriodAmounts`/`getYearToDateAmounts`/`categoryTotals` 四个方法但**无调用点**。
- **【评估结论】** 权限与菜单都已经为报表留了位置，内核也写了取数方法，但既没有 HTTP 接口也没有消费者——这是一条**断掉的链路**（权限码指向不存在的功能）。从架构上说，报表「模板」外置（报表项目 ↔ 科目映射由插件维护）是合理的，但「按科目取期末余额/本期发生额/本年累计」是记账内核的固有能力，不应外置：否则任何报表插件都要重新实现一遍 §2 的账簿取数逻辑，而 §2 里已经确认有 3 个高危计算错误（§2.1/2.2/2.3），错误会被复制多份。
- **【问题类型】** 遗漏（能力断层）
- **【财务影响】** 小企业最刚需的三张表（资产负债表、利润表、现金流量表）无法出具；`fin_cash_flow` 表有数据但无报表消费。
- **【修改建议】** 内核补 `GET /books/report/balances`（按科目返回期初/本期/累计，即已有四个方法的合并出口），报表插件只做「报表项目 → 科目区间」映射与排版。同时清理指向不存在功能的权限码，或明确标注为「插件提供」。
- **【优先级】** 高

### 7.3 【中】凭证附件的实体与存储

- **【功能点】** `fin_voucher.attachments` 是 `int`（附单据**数**，`voucher.entity.ts`），没有附件表、没有文件存储、没有 `voucherId` 关联；`loadSourceReceipts` 用 `if (!r.voucherId || map.has(r.voucherId)) continue` 只取首张票据（`vouchers.service.ts:192-209`）。
- **【评估结论】** 见 §1.7。凭证与原始凭证（发票/银行回单）的关联是《会计档案管理办法》的硬要求，目前只有「张数」这一个数字，无法归档。
- **【问题类型】** 遗漏
- **【财务影响】** 无法满足电子会计档案留存要求；一张凭证对应多张票据时只显示一张。
- **【修改建议】** 新增 `fin_voucher_attachment`（`voucherId, fileName, storedPath, mimeType, size, hash, uploadedBy`），`attachments` 改为派生值或直接废弃；文件落 `data/attachments/`，随备份一起打包。
- **【优先级】** 中

### 7.4 【中】用户/角色/权限的维护界面

- **【功能点】** `sys_user`/`sys_role`/`sys_permission`/`sys_user_company` 四张表齐全，`permission.seed.ts` 种了 4 个角色 4 个用户，但内核 `@Controller` 里**没有 users/roles 控制器**（只有 `auth` 登录）；`permission.seed.ts` 里 `system:user`、`system:role`、`system:permission` 权限码存在，`menus.ts` 的 `system` 分组只有插件市场/操作日志/数据备份三项。
- **【评估结论】** RBAC 的数据模型与种子都在，缺的是维护入口。当前只能靠种子内置的 4 个账号使用，无法新增用户、无法改角色权限。
- **【问题类型】** 遗漏（半成品）
- **【财务影响】** 代理记账场景下「一个会计管多个账套」需要按公司授权（`sys_user_company` 已支持），但没有界面就无法配置；「制单/审核分离」（§1.3）也依赖多用户。
- **【修改建议】** 若定位为单机自记账，应显式删除这些权限码与表，避免误导；若支持代账，则必须补 users/roles 的 CRUD。**当前状态属于「两不靠」，需产品决策（见 §9）**。
- **【优先级】** 中

### 7.5 【低】期间锁账与反结账审批

- **【功能点】** `closing.rollback` 无任何审批、无二次确认校验（`closing.service.ts:275-296` 只校验「后期已结转」，`closing.controller.ts:31-36` 只有 `books:closing` 一个权限码）。
- **【评估结论】** 与 §3.1 同源：没有 `fin_period` 就没有 `locked` 状态，反结账是任意用户随时可做的操作。
- **【问题类型】** 遗漏
- **【财务影响】** 已出报表的期间可被静默重算。
- **【修改建议】** 并入 §7.1 的 `fin_period.status='locked'`；反结账要求 `period:unlock` 权限 + 审计日志。
- **【优先级】** 低

---

## 8. 优先级修复路线

> 排序原则：**先修「算错」，再修「算不全」，最后修「不好用」**。P0 全部是「会产出错误账表或让账套不可用」的问题。

### 8.1 P0（必须先修，否则账表不可信）

| # | 问题 | 位置 | 一句话修法 |
|---|---|---|---|
| 1 | 明细账贷方科目运行余额双重取负（§2.1） | `books.service.ts:443, 453` | 统一为「`running = 期初 + Σ(debit-credit)`」，方向只在展示层按 `account.direction` 判定 |
| 2 | 科目余额表 totals 父子双计（§2.2） | `books.service.ts:545-555` | totals 只累加 `isLeaf` 行，或改为 SQL 聚合 |
| 3 | 跨年区间丢上年发生额（§2.3） | `books.service.ts:91, 119-132` | 期初按 `startPeriod` 所在年度取，凭证区间从 `startPeriod` 起算而非年初 |
| 4 | 总账方向标签对贷方科目反（§2.9） | `books.service.ts:276` | 同上，与 #1 共用一套「余额+方向」函数 |
| 5 | 无 `fin_period`，已结账数据可被改写（§3.1 / §7.1） | `vouchers.service.ts:822-831` | 新增期间表，`assertPeriodOpen` 改查表 |
| 6 | 取消 12 月结转不回收次年期初（§3.2） | `closing.service.ts:275-296, 523-524` | 次年自动期初加 `source='auto_closing'` 标记，rollback 时按标记回收 |
| 7 | 内核凭证服务依赖插件实体，卸载即打穿（§6.1） | `vouchers.module.ts:9-10,24-29`；`vouchers.service.ts:296-460` | 改为 `VoucherSourceProvider` 注册表（样板：`ai-action.registry.ts`） |
| 8 | 零插件下凭证录入/期初页打不开（§6.2） | `stores/basic.ts` `loadAll`；`views/voucher/create/index.vue:536` | `loadAll` 用 `Promise.allSettled`，缺失维度降级为空数组 |

### 8.2 P1（影响正确性，但有规避路径）

| # | 问题 | 位置 |
|---|---|---|
| 9 | 凭证 update/remove 不联动 CashFlow（§1.1） | `vouchers.service.ts:626-721` |
| 10 | 已审核凭证可直接作废、反审核不拦已红冲（§1.2） | `vouchers.service.ts:752-785` |
| 11 | `approveNow` 绕过 `voucher:approve` 权限（§1.3） | `vouchers.controller.ts:160-163` |
| 12 | 结转与年末结转不在同一事务（§3.3） | `closing.service.ts:219-261` |
| 13 | 期初可随时改删，无锁定（§4.2） | `initial-balance.service.ts:76-150` |
| 14 | 期初不校验明细科目（§4.3） | `initial-balance.service.ts:83` |
| 15 | 辅助核算 DTO 缺 `employee`（§5.1） | `accounts/dto/account.dto.ts:42-46,80-84` |
| 16 | `includeUnapproved` 字符串导致 400（§1.10） | `books/dto/books.dto.ts:37-40`；前端两处 |
| 17 | 报表能力断层（§7.2） | `books.service.ts:633-729` 无出口 |
| 18 | 无迁移机制（§6.3） | `database.config.ts:29-40` |

### 8.3 P2（体验与规范）

§1.4 凭证号 MAX+1、§1.5/§3.7 结转凭证字、§1.6 红冲默认日期、§1.7 附件、§1.9 银行负余额、§1.11 MCP 状态枚举、§2.4 全表扫描、§2.5 辅助合计口径、§2.6 试算平衡无下钻、§2.10 前端合计 key、§3.4 事后 update、§3.5 结转期间校验、§3.6 硬编码科目、§3.8 预览无版本、§4.4 PUT 忽略 id、§4.5 单条不校验平衡、§4.6 缺本年累计、§4.7 clearYear、§5.2 编码策略、§5.3 direction 可改、§5.4 辅助声明变更、§5.5 删除引用校验、§5.6 数量/外币、§6.4 期初来源标记、§6.5 维度漂移、§6.6 插件表依赖声明。

### 8.4 建议的实施顺序（考虑 §6.3 无迁移机制）

1. **先补迁移机制**（§6.3）——否则后面所有表结构改动都落不到存量库，等于白做。这是 P0 的前置。
2. 再修 #1–#4（纯计算错误，不动表结构，可立即发版）。
3. 再补 `fin_period`（#5）与次年期初来源标记（#6）——这两项要改表，务必在迁移机制就位后一起做。
4. 最后做插件边界重构（#7、#8）——它改的是模块依赖，风险最高但收益最长。

---

## 9. 待确认事项（信息不足，不做推断）

> 以下每项都直接影响上面某条结论的成立范围。标注『待确认』的部分，本文档只给出「若成立则如何」，不视为已确认事实。

### 9.1 产品定位：单机自记账 vs 代理记账（影响 §7.4、§5.6、§1.3）

- **待确认**：`AGENTS.md` 同时写了「面向小企业代理记账/自记账场景」，但种子只有 4 个内置账号、无用户管理界面（§7.4）。**若定位为单机自记账**，则「制单/审核分离」（§1.3）、多用户授权、角色权限维护都属于过度设计，应删除而非补齐；**若定位为代理记账**，则 §7.4 是 P0 级缺失。
- **需要补充的信息**：①是否有「一个会计管多个客户账套」的真实使用场景；②`sys_user_company` 的授权流程设计文档。

### 9.2 存货与外币是否在范围内（影响 §5.6）

- **待确认**：种子科目建了 `1401/1403/1405`，但实体无数量字段。**若明确不做存货**，应从种子中移除这些科目；**若要做**，§5.6 升级为 P0（存货计价错误会直接导致成本与利润错误）。
- **需要补充的信息**：目标客户是否含制造业/贸易业；是否需要外币业务。

### 9.3 插件市场里是否已有报表/存货/HR 插件（影响 §7.2、§6.1 的实际风险）

- **待确认**：`PLUGIN_MARKET_URL` 指向的远程市场内容本文档无法读取。**若已有报表插件**，§7.2 的「能力断层」实际影响降级（但仍存在「取数逻辑重复实现」问题）；**若已有 HR 插件**，§6.1 的「卸载即打穿」是现实风险而非理论风险。
- **需要补充的信息**：市场插件清单与各插件的 `manifest.tables`。

### 9.4 `fiscalStartMonth` 的设计意图（影响 §4.1）

- **待确认**：`company.entity.ts:84-90` 有 `fiscalStartMonth`（默认 1），`setup.dto` 允许录入，但**除 setup/seed/entity/dto 外无任何业务模块读取**（已 grep 确认）。这说明「非 1 月开始的会计年度」是设计过但未实现的，还是纯遗留字段？
- **需要补充的信息**：是否有客户使用非自然年会计年度（如 4 月制）。

### 9.5 未在本次评估范围内的部分

- `ai-bridge`（AI 动作注册表、文档识别）与 `mcp`（只读工具）只做了边界检查（§6.1 提及 `ai-action.registry.ts` 为正面样板），**未评估其功能正确性**——不在本次「凭证-账簿-结账-期初-科目闭环」范围内。
- `vault`（加密库）与 `system`（备份/恢复/日志）只确认了与主库的交互方式（`createBackupSnapshot` 用 `VACUUM INTO`、恢复走 `pending-restore.ts`），**未评估其安全性**。
- 前端仅评估了与后端契约相关的部分（§1.10、§2.10、§5.1、§6.2），**未做 UI/交互评审**。

