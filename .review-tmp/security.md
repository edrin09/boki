# BOKI 开放式 AI 财务软件 — 内控与信息安全评估报告

> 评估角色：财务系统内控与信息安全顾问（应用安全工程师视角）
> 评估对象：`D:\wwwroot\boki`（NestJS 后端 + Vue 前端 + SQLite 加密库 + 插件市场，面向小微企业自记账/代账）
> 评估日期：2026-12-15　｜　评估方式：静态代码审阅（只读，未修改、未提交任何代码）
> 职责范围：职责分离、权限角色模型、审批流、操作日志与审计追踪、凭证编号连续性与防篡改、反结账/反记账、备份恢复、加密库与密钥管理

---

## 0. 评估说明

### 0.1 证据等级约定

| 标记 | 含义 |
| --- | --- |
| **【事实】** | 已在指定文件与行号处直接读到代码/配置，可直接复核 |
| **【推断】** | 由已读代码推导，但依赖运行时条件（并发、配置、部署方式），需实测确认 |
| **【待确认】** | 材料不足，需补充信息才能定论（见 §13） |

### 0.2 已覆盖材料

后端内核：`backend/src/modules/{vouchers,closing,books,initial-balance,accounts,partners,system,auth,setup,mcp,ai-bridge}`、`backend/src/entities/*`、`backend/src/common/{guards,interceptors,company,utils,decorators,enums.ts}`、`backend/src/vault/*`、`backend/src/config/{jwt,database}.config.ts`、`backend/src/main.ts`、`backend/src/db/seeds/permission.seed.ts`。
插件侧：`boki-market/plugins/{iam,cash-bank,income-expense,ar-ap,hr}` 的 controller/service/dto。
前端：`frontend/src/router/{menus,routes}.ts`、`frontend/src/directives/permission.ts`、`frontend/src/views/{voucher,books,settings,system}/*`。

### 0.3 总体判断

该产品的**会计引擎（借贷平衡、整数分运算、辅助核算、结转分录生成）实现质量尚可**，但在**内控骨架**上存在系统性缺口，可归纳为一条主线：

> **系统只有「草稿 / 已审核 / 已作废」三态，没有「已记账」与「已锁账」两态；而「已审核」既可以由制单人自己触发（`approveNow`），也可以由业务插件默认触发（`autoApprove ?? true`）。**

这意味着：**制单、审核、记账、结账四权在默认配置下由同一账号在同一秒内完成**，而唯一能阻止事后修改的机制（`assertPeriodOpen`）只对「已生成结转凭证的期间」生效。对小微企业自记账场景，这尚可解释为「老板一人多角色」；但对**代账场景（一个会计管多套账、需要向客户与税务证明账务未经篡改）**，当前设计无法提供任何可验证的职责分离证据。

按风险排序的前五项（详见各节）：

1. `approveNow` 自助审核后门 —— 只校验 `voucher:create`（SEC-01）
2. 业务插件 `autoApprove` 默认 `true`，单据审核即凭证入账（SEC-03）
3. 无「已记账 / 已锁账」状态，历史期间可任意改写（SEC-05、SEC-40、SEC-46）
4. 操作日志无账套维度、无前后快照、可被物理删除（SEC-24、SEC-26、SEC-27）
5. 凭证物理删除导致编号永久断号且无留痕（SEC-35、SEC-41）

---

## 1. 模块：职责分离（制单 / 审核 / 记账 / 结账 / 出纳）

### SEC-01 · 制单人可自助审核（`approveNow` 后门）

- **【功能点】** 凭证新增 / 编辑接口的审核时机由请求体字段决定。
- **【评估结论】** `POST /vouchers` 仅声明 `@RequirePermissions('voucher:create')`（`backend/src/modules/vouchers/vouchers.controller.ts:106-113`），随后 `this.isApproveNow(dto)`（同文件 `:160-163`）读取请求体 `approveNow` 字段，为真则调用 `vouchersService.create(dto, operator, true)`；`create()` 内 `status: autoApprove ? APPROVED : DRAFT`、`approvedBy/approvedByName/approvedAt` 全部直接写成**制单人本人**（`backend/src/modules/vouchers/vouchers.service.ts:594`、`:599-603`）。`PUT /vouchers/:id` 同样只校验 `voucher:update` 并透传 `isApproveNow`（`vouchers.controller.ts:115-125`），即**编辑草稿时也能顺手自审**。DTO 明确放行该字段：`SaveVoucherDto.approveNow?: boolean | string | number`，`@IsIn([true,false,'true','false',1,0,'1','0'])`（`backend/src/modules/vouchers/dto/voucher.dto.ts:86-89`）。
  前端虽然要求同时具备 `voucher:create` + `voucher:approve` 才显示「保存并审核」按钮（`frontend/src/views/voucher/create/index.vue:203-208`），但后端没有做对应校验——**绕过前端直连 API 即可用单一 `voucher:create` 权限完成自审**。
- **【问题类型】** 错误（授权校验缺失）+ 不合理（接口设计允许制单人决定审核结果）
- **【财务影响】** 直接破坏《会计法》第三十七条与《企业内部控制基本规范》第二十八条所要求的「不相容职务分离」：制单与审核必须由不同人承担。凭证一经自审即计入账簿与报表（`books.service.ts:134-140` 只认 `status = approved`），形成**无第二人复核的账务记录**；在税务稽查或审计中，这类凭证无法证明其经过复核，企业需自行承担账务真实性举证责任。同时使 `voucher:approve` 权限点（以及基于它设计的任何审批流）在人工记账路径上完全失效。
- **【修改建议】**
  1. 删除 `SaveVoucherDto.approveNow` 字段与 `isApproveNow()`，`POST/PUT /vouchers` 一律只产生草稿；审核统一走 `POST /vouchers/:id/approve`。
  2. 若确需保留「保存并提交审核」的便捷操作，改为语义明确的 `submitForReview`，其结果只能是「待审核」而非「已审核」。
  3. 在 `approve()` 内增加硬校验：`if (voucher.createdBy === operator.id) throw new ForbiddenException('制单人与审核人不能为同一人')`（`vouchers.service.ts:724-749`）。
  4. 保留一个受控的「单人模式」开关（见 SEC-02 建议），但必须在公司级配置中显式开启、记录开启人与开启时间，并在报表/凭证上标注「未经复核」。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-02 · 内置角色「会计」同时拥有制单、审核、反审核、删除、红冲、结账、期初维护

- **【功能点】** 角色-权限种子定义。
- **【评估结论】** `backend/src/db/seeds/permission.seed.ts` 仅内置 4 个角色（`:1042-1237`）：`admin`（`allPermissions: true`）、`accountant`「会计」、`cashier`「出纳」、`viewer`「查看员」。其中 `accountant` 的权限列表同时包含 `voucher:create`、`voucher:update`、`voucher:delete`、`voucher:approve`、`voucher:unapprove`、`voucher:cancel`、`voucher:reverse`（`:1055-1066`），以及 `books:closing`（期末结转）、`settings:initial-balance` 与 `initial-balance:create/update/delete`（期初余额增删改）、`settings:company`（`:1110`、`:1146-1150` 附近）。**系统内不存在独立的「制单员」「审核员」「记账员」「财务主管」角色**，也不存在按金额分级的审批角色。
- **【问题类型】** 不合理（角色粒度与内控要求不匹配）
- **【财务影响】** 默认部署下「会计」一个账号即可完成：录入凭证 → 自己审核 → 自己红冲 → 自己删凭证 → 自己结账 → 自己改期初余额。任何事后调整都不会留下「谁提出、谁批准」的分工痕迹，账务的可审计性完全依赖该账号的自律。对代账机构而言，这等于**把客户账套的完整性交给单个员工的道德水平**，一旦发生员工舞弊（虚增费用、挪用资金后平账），事后无法从系统内识别。
- **【修改建议】**
  1. 拆分为最小角色集：`bookkeeper`（制单，仅 `voucher:create/update`，且仅限本人草稿）、`reviewer`（审核，仅 `voucher:approve/unapprove`，禁止 create）、`chief`（结账 + 反结账 + 期初调整）、`cashier`（出纳，仅资金类单据）、`viewer`（只读）。
  2. 权限点补 `voucher:approve-own` 的**否定**语义：审核接口内校验 `createdBy !== operator.id`（代码层强制，不依赖角色配置）。
  3. 反审核、删除、红冲、取消结转、清空期初等高危动作独立成权（如 `voucher:reverse`、`period:reopen`、`initial-balance:clear`），默认只授给 `chief`，并要求二次确认 + 填写原因。
  4. 保留「单人记账模式」作为公司级配置项，开启时在账簿页与凭证打印件上明示「本账套未启用复核」。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-03 · 业务插件生成的凭证默认「已审核」，单据审核被等同于凭证审核

- **【功能点】** 资金、往来、收支、薪酬等业务单据自动生成凭证。
- **【评估结论】** 内核 `createFromSystem()` 的默认值为 `params.autoApprove ?? true`（`backend/src/modules/vouchers/vouchers.service.ts:792-817`，关键行 `:813`），而它正是**全部业务插件生成凭证的唯一通道**：
  - 现金银行 `cash-bank.service.ts:94`（`create(..., autoApprove = true)`）、`:138-142`（update），controller 侧 `autoApprove()` 在字段缺省时返回 `true`（`cash-bank.controller.ts:79-83`）；
  - 其他收支 `income-expense.service.ts:62`、`:108`（默认 `true`）、`fixed-expense.service.ts:187/214/283/413`（`toBool(dto.autoApprove, true)`）；
  - 往来核销 `ar-ap.service.ts:123`、`ar-ap.controller.ts:53-55`；
  - 薪酬与借款 `hr/.../payroll.service.ts:301`、`:439`、`loans.service.ts:237`、`employee-settlement.service.ts:145`、`expense-claims.service.ts:310`、`:413` —— 这 6 处**硬编码 `autoApprove: true`**，不接受调用方关闭。
  尤其 `payroll.service.ts:239-312`：`approve()` 审核工资单时同步 `createFromSystem({... sourceType: PAYROLL, sourceId: id, autoApprove: true })`（`:267-304`），随后 `payroll.status = APPROVED`（`:306`）。也就是说**工资单的「审核」动作本身就是凭证的「审核」动作**，工资计提凭证由审核人自己生成并直接入账，`voucher:approve` 权限点在薪酬链路上完全不参与。
  对照：AI 通道反而更严格——`backend/src/modules/ai-bridge/landing.ts:82` 显式拒绝 `autoApprove`/`autoAudit`（`AI_LANDINGS` 故意不含 `direct`，`protocol.ts:51`）。**三条写入通道（人工 HTTP / 业务插件 / AI）安全强度不一致，最弱的恰是最常用的两条。**
- **【问题类型】** 错误（默认值取反了内控要求）+ 不合理（单据审批与凭证审批耦合）
- **【财务影响】** 出纳或业务人员录入一张付款单，系统立即生成已审核凭证并计入总账与报表，**记账与出纳两个岗位在事实上合并**。资金支付与账务记录失去交叉核对（出纳可自行完成「付款 + 记账」闭环），是资金舞弊最典型的温床。同时，因 `status = approved` 的凭证才进账簿（`books.service.ts:134-140`），任何「未复核」的业务单据在报表上表现为与手工凭证等价的正式数据。
- **【修改建议】**
  1. 将 `createFromSystem` 默认改为 `autoApprove ?? false`，并把 `payroll/loans/expense-claims/employee-settlement` 中的 6 处硬编码 `true` 改为读取公司级配置 `autoPostEnabled`（`Company.auto_post_enabled` 字段已存在，`backend/src/entities/company.entity.ts`），默认关闭。
  2. 引入「单据审核」与「凭证审核」双轨：单据审核只把凭证置为 `DRAFT`，由具备 `voucher:approve` 的人（且非单据制单人）审核后才入账。
  3. 若保留自动入账，必须在凭证上打标「系统自动生成·未经复核」，并在账簿/报表页提供该标记的筛选与占比统计。
  4. 统一三条通道的安全策略：任一通道都禁止 `autoApprove`，或都走同一份公司级策略。
- **【优先级】** **高**
- **【证据等级】** 【事实】（默认值、硬编码、调用链均可直接复核）

### SEC-04 · 期末结转凭证由执行人一人生成并自审

- **【功能点】** 期末结转损益。
- **【评估结论】** `closing.service.ts:219-228` 调 `vouchersService.create({...}, operator, true)` —— 第三个参数 `autoApprove = true`；12 月年末结转同样 `true`（`:233-242`）。`closing.controller.ts` 的 `execute` 只声明 `books:closing`，并把当前用户作为 `operator` 传入。**预览、执行、取消结转共用同一个权限点 `books:closing`**（`closing.controller.ts` 全文 37 行）。
- **【问题类型】** 不合理（结账属高风险动作，应与日常记账分权）
- **【财务影响】** 结账意味着「本期账务封版」。由同一人既做日常记账又做结账，等于自己给自己盖章，期间锁（`assertPeriodOpen`）形同自设自解。若该人存在错账或舞弊，可通过「结账 → 取消结转 → 修改 → 再结账」无限循环，而每一步都不需要第二人同意。
- **【修改建议】**
  1. 拆权限：`books:closing:preview`（预览）、`books:closing:execute`（执行）、`books:closing:rollback`（取消结转，建议只授给财务主管）。
  2. 执行结转前强制校验「本期制单人中不含当前操作人」（即本期凭证全部由他人制单）或至少记录「单人结账」标记。
  3. 结转凭证生成后置 `DRAFT`，由第二人审核；或将「审核结转凭证」作为结账流程的最后一步。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-05 · 系统缺少「已记账（过账）」与「已锁账」状态，审核即入账

- **【功能点】** 凭证生命周期与期间状态机。
- **【评估结论】** `VoucherStatus` 仅有 `DRAFT / APPROVED / CANCELLED` 三值（`backend/src/common/enums.ts:21-25`），实体 `voucher.entity.ts` 全文无 `posted`、`postedAt`、`lockedAt`、`deletedAt`、`@VersionColumn`（全文 94 行）。账簿取值条件为 `v.status = 'approved'`（`books.service.ts:134-140`），即**审核通过立刻进账**。系统没有「会计年度关闭」或「账套锁账」概念：`Company` 实体（`company.entity.ts`，97 行）无任何期间/年度状态字段，全库也无 `period-lock` 类实体（`backend/src/entities/` 23 个实体清单中不存在）。
- **【问题类型】** 遗漏（缺少记账与锁账两个关键控制点）
- **【财务影响】** 违反《企业内部控制应用指引第 18 号——信息系统》对「记账与审核分离、已记账数据不可直接修改」的要求。实务后果：**已出具报表的月份，凭证仍可被反审核并修改**（只要该期间未结转过，见 SEC-40），报表与账簿可能在同一会计期间内出现多个不一致版本，且系统不保留版本差异。对已申报纳税的月份，这直接构成申报数据与账面数据不一致的风险。
- **【修改建议】**
  1. 增加 `POSTED`（已记账）状态：审核后进入 `APPROVED`，由记账岗批量过账进入 `POSTED`；只有 `POSTED` 才进账簿与报表。
  2. 增加 `period_lock` 表（companyId, period, lockedAt, lockedBy, reason），支持「月结锁定」「年度锁定」两级；锁定后除红冲外禁止任何写入。
  3. 反审核只允许在未过账或主管解锁后执行，且必须留下审计事件。
- **【优先级】** **高**
- **【证据等级】** 【事实】（枚举与实体已全文核对）

### SEC-06 · 出纳可查看总账、明细账、科目余额表，且无出纳-会计数据边界

- **【功能点】** 出纳角色权限。
- **【评估结论】** `cashier` 角色含 `books`、`books:ledger`、`books:sub-ledger`、`books:balance`（`permission.seed.ts:1164-1203`），可查看全部总账与明细账；同时拥有 `hr:loan:approve`（借款审批）与 `hr:expense-claim:create/update`（报销单录入），但**没有** `hr:loan:delete`。出纳还能 `cash-bank:create/update/delete` 与 `bank-stmt:import/book/delete`（银行流水导入与记账）。
- **【问题类型】** 不合理（出纳职责过宽）+ 遗漏（无「出纳只碰资金、不碰账务」的边界）
- **【财务影响】** 出纳同时掌握「银行流水导入」「资金单据生成」「总账查看」三项，可在导入流水后自行生成资金凭证（配合 SEC-03 默认自审），再通过总账自我核对——形成**资金侧闭环**，缺少会计独立核对环节。经典舞弊路径（截留收款、虚构付款）在系统内不会触发任何告警。
- **【修改建议】**
  1. 出纳只保留 `cash-bank:*`、`bank-stmt:import`、`ar-ap:write-off` 与必要的只读资金日报；总账/明细账查看权收回给会计与主管。
  2. 银行流水导入与「流水转凭证」分权：导入归出纳，记账归会计。
  3. 出纳录入的资金单据一律生成 `DRAFT` 凭证，由会计审核。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-07 · 反审核 / 作废 / 删除均不记录操作人，审核痕迹被物理清除

- **【功能点】** 反审核、作废、删除。
- **【评估结论】**
  - `unapprove()`（`vouchers.service.ts:752-768`）执行 `voucher.status = DRAFT; voucher.approvedBy = null; voucher.approvedByName = null; voucher.approvedAt = null`（`:762-765`）—— **原审核人、审核时间被置空，不是追加一条「已反审核」记录**。且 controller 侧 `unapprove(@Param('id'))` 根本不取 `@Req()`（`vouchers.controller.ts:136-142`），服务层也无 `operator` 参数，**反审核人无任何记录**。
  - `cancel()`（`:771-785`）同样无 `operator` 参数，作废原因被拼接进 `remark` 文本（`:782`），controller 只取 `@Body('reason')`（`vouchers.controller.ts:144-150`）；`reason` 可省略，**作废可以不留任何原因**。
  - `remove()`（`:687-706`）直接 `entryRepo.delete` + `voucherRepo.delete`（`:700-701`）物理删除，无操作人、无删除时间、无 tombstone。
  前端印证：凭证卡片仅在 `approvedByName` 存在时显示审核人（`frontend/src/views/voucher/list/index.vue:157-171`），**反审核后界面立刻不再显示审核人**；作废对话框提示「请输入作废原因（可选）」（同文件 `:700-719`）。
- **【问题类型】** 错误（销毁审计证据）+ 遗漏（无审计事件模型）
- **【财务影响】** 违反《会计档案管理办法》与《企业内部控制基本规范》关于「会计记录不得随意销毁、变更须留痕」的要求。后果是**「曾由谁审核、何时被撤销」这一关键事实在系统中不可恢复**：一旦发生争议（如客户主张某笔凭证未经其同意即入账），企业无法自证。同时为「审核 → 反审核 → 改数 → 再审核」的无痕调账提供了便利。
- **【修改建议】**
  1. `unapprove` 改为追加状态而非清空：保留 `approvedBy/approvedAt`，另设 `unapprovedBy/unapprovedAt/unapproveReason`；或引入 `voucher_audit` 事件表（voucherId, action, operatorId, operatorName, at, beforeSnapshot, afterSnapshot, reason）。
  2. `cancel` 增加 `cancelledBy/cancelledAt/cancelReason` 独立字段，`reason` 改为必填（`@IsNotEmpty`）。
  3. `remove` 改为软删除（`deletedAt/deletedBy`），物理删除仅保留给管理员且需二次确认 + 审计。
  4. 所有高危动作（approve/unapprove/cancel/delete/reverse/closing）统一写入审计事件表，并同步进操作日志。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-08 · 无审核工作台，无法按制单人/审核人筛选，审核环节在 UI 上不可管理

- **【功能点】** 凭证审核的作业界面。
- **【评估结论】** 侧边菜单「凭证管理」下只有「凭证列表」与「手动录入」两项（`frontend/src/router/menus.ts:36-111`），**没有独立的「凭证审核」菜单**。凭证列表工具栏只有期间、状态、关键字筛选（`frontend/src/views/voucher/list/index.vue:5-25`），**无制单人筛选、无审核人筛选**；后端 `findAll()` 的查询参数也只有 period/status/word/accountId/keyword（`vouchers.service.ts:74-120`），不支持按人筛选。
- **【问题类型】** 遗漏（审核岗缺少作业工具）
- **【财务影响】** 审核人无法回答「今天有哪些待我审核的凭证」「哪些凭证是我制单的、应回避」这类基本问题，只能靠翻列表肉眼找。在凭证量稍大的账套里，审核必然退化为「批量点通过」，职责分离在流程上被架空。
- **【修改建议】**
  1. 新增「凭证审核」工作台：默认列出 `status = draft` 且 `createdBy != 当前用户` 的凭证，支持按期间/制单人/金额区间/来源筛选，支持批量审核与逐张查看分录。
  2. 后端 `findAll` 增加 `createdBy`、`approvedBy`、`excludeSelf` 参数。
  3. 列表增加「制单人 / 审核人 / 审核时间」列（当前仅有制单人与条件显示的审核人，`voucher/list/index.vue:157-171`）。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-09 · 红冲凭证由发起人自己直接审核，且与原凭证的关联写入不在同一事务

- **【功能点】** 红字冲销。
- **【评估结论】** `reverse()`（`vouchers.service.ts:490-557`）校验原凭证状态后，调用 `this.create({...借贷对调...}, operator, true)`（`:525-543`）—— **`autoApprove = true`**，红冲凭证由发起人自己直接审核入账；随后分两条独立的 `voucherRepo.update` 建立 `isReversal/reversalOfId/reversedById` 双向关联（`:546-550`），**不在同一事务内**（`create` 内部已自行提交事务）。`ReverseVoucherDto.reason` 非必填（`dto/voucher.dto.ts:93-101`），仅前端 `inputValidator` 强制填写（`voucher/list/index.vue:762-787`）——**API 直连可无理由红冲**。
- **【问题类型】** 错误（自审 + 事务边界错误）
- **【财务影响】** 红冲是「更正已入账错误」的唯一手段，其本身必须受更严格管控。当前设计让发起人一人完成「提出冲销 + 批准冲销」，可被用于掩盖舞弊（先虚增费用入账，再红冲平账，全程无需第二人）。事务缺陷的后果是：若第二次 `update` 失败，会留下**单向关联的孤儿红冲凭证**——原凭证未被标记 `reversedById`，仍可被再次红冲，导致重复冲销、损益重复调整。
- **【修改建议】**
  1. 红冲凭证置 `DRAFT`，由他人审核；或在 `approve()` 中禁止审核自己创建的红冲凭证。
  2. 把 `create` 与两次 `update` 合并进一个 `dataSource.transaction()`；`create` 已支持传入 `manager`（`vouchers.service.ts:568-574`、`:622`），应改用该重载。
  3. `reason` 改为必填（后端 `@IsNotEmpty`），并落独立字段而非拼接 remark。
  4. 红冲后禁止对原凭证再次红冲（当前依赖 `reversedById` 非空判断，事务缺陷会削弱该保护）。
- **【优先级】** **中**
- **【证据等级】** 【事实】（事务边界可由代码结构直接确认；孤儿凭证的触发概率属【推断】，取决于失败时机）

### SEC-10 · 期初余额由会计一人维护，无审批、无版本、可整年清空

- **【功能点】** 期初余额录入与清空。
- **【评估结论】** `initial-balance.service.ts`：`save()`（`:76-110`）单条保存，**不校验借贷平衡**（仅 `batchSave` 校验，`:113-137`）；`clearYear(fiscalYear)`（`:147-150`）直接 `repo.delete({ fiscalYear })`，**无二次确认、无结账状态校验、无操作人记录**；`remove(id)`（`:139-144`）物理删除。前端「清空年度」按钮点击后直接 `clearYear()` 并提示「已清空」（`frontend/src/views/settings/initial-balance/index.vue:27`、`:276-277`），**grep 全文无 `ElMessageBox.confirm`**。权限点为 `initial-balance:delete`，`accountant` 角色默认拥有（`permission.seed.ts:1146-1149`）。
- **【问题类型】** 错误（高危操作无确认）+ 遗漏（无审批、无留痕）
- **【财务影响】** 期初余额是全部报表的起点。一次误点「清空年度」即可让整年账簿期初归零，且**无法从系统内追溯是谁在何时清空的**。更严重的是，期初可在任意时点被修改而不触发任何校验（不检查该年度是否已有凭证、是否已结账），意味着**已出具的资产负债表可以被事后静默改写**。
- **【修改建议】**
  1. `clearYear` 增加二次确认（前端）+ 后端要求 `confirmText` 参数（如输入年度数字）+ 记录 `clearedBy/clearedAt/原记录数` 到审计日志。
  2. `save` 单条保存后校验该年度整体借贷平衡，不平衡时告警而非静默接受（或至少在前端顶部常驻显示差额）。
  3. 期初余额变更需审批：提交 → 审核 → 生效，或至少要求「年度未结账且无凭证」才允许修改。
  4. 增加期初余额版本快照（每次保存留存一份），支持对比与回滚。
- **【优先级】** **中**
- **【证据等级】** 【事实】

---
## 2. 模块：权限角色模型

### SEC-11 · 未声明权限的接口默认放行，存在多处「任何登录用户可读」

- **【功能点】** 权限守卫的默认策略。
- **【评估结论】** `PermissionsGuard.canActivate()` 第一行即 `if (!required || required.length === 0) return true`（`backend/src/common/guards/permissions.guard.ts:20`）——**未标注 `@RequirePermissions` 的接口对所有已登录用户开放**，属 fail-open 设计。据此实际开放的接口至少有：
  - `GET /accounts/options`（`backend/src/modules/accounts/accounts.controller.ts:52-56`）—— 全部明细科目；
  - `GET /partners/options`（`backend/src/modules/partners/partners.controller.ts:31-35`）—— 全部往来单位；
  - `GET /system/company`（`backend/src/modules/system/system.controller.ts:34-38`）—— 公司信息（含税号、银行账号）；
  - `GET /system/dashboard`（同文件 `:55-59`）；
  - `GET /system/users/options`（`boki-market/plugins/iam/server/modules/users/users.controller.ts:36-40`）—— 全部用户 id/username/nickname；
  - `GET /system/roles/options`（`boki-market/plugins/iam/server/modules/roles/roles.controller.ts:29-33`）；
  - `GET /system/permissions/menus`（`boki-market/plugins/iam/server/modules/permissions/permissions.controller.ts:35-39`）。
  此外 `roles.guard.ts:18` 同样 `if (!required || required.length === 0) return true`。
- **【问题类型】** 不合理（默认放行与最小权限原则相反）
- **【财务影响】** 单看每一项泄露的信息有限，但组合后可完成**侦察**：用 `users/options` 拿到全部账号与昵称（进而定向爆破，配合 SEC-31 无锁定策略），用 `partners/options` + `accounts/options` 拿到完整客户名单与科目表，用 `system/company` 拿到税号与银行账号。对代账场景，客户名单本身就是核心商业秘密。
- **【修改建议】**
  1. 守卫默认改为 **fail-closed**：未声明权限时抛出 403，并在启动期扫描路由表，对未声明的接口打印告警清单，强制开发者显式声明。
  2. 为上列接口补最小权限点（如 `settings:account`、`settings:partner`、`system:company:read`）；确实需要「登录即可用」的（如当前用户自己的 profile）用显式 `@AuthenticatedOnly()` 标注。
  3. `users/options` 改为按用途拆分（如「选择经办人」只返回 id+nickname，且限定本公司成员）。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-12 · `admin` 角色在守卫中被硬编码为「拥有全部权限」，绕过权限表

- **【功能点】** 超级管理员判定。
- **【评估结论】** `permissions.guard.ts:26-27`：`const roleCodes: string[] = user.roles ?? []; if (roleCodes.includes('admin')) return true`。同样逻辑在 `mcp.controller.ts:142-150` 的 `assertPermission()` 中重复实现。这意味着**权限表里对 admin 的任何收窄都不生效**，且角色编码字符串 `'admin'` 是硬编码常量，若 IAM 插件允许创建 code 为 `admin` 的自定义角色（`roles.service.ts:35-53` 仅校验 code 唯一，未保留 `admin`），则可**通过创建同名角色获得超级管理员**（【推断】，需实测 `roles.service.ts` 是否拒绝保留字）。
- **【问题类型】** 不合理（隐式全权，破坏最小权限与职责分离）
- **【财务影响】** 「超级管理员」可绕过一切内控，且系统无法限制其操作范围。代账机构若把 admin 交给运维而非财务负责人，则运维可在不知会财务的情况下改账、删日志、导明文库。审计上也无法证明「admin 未介入某笔业务」。
- **【修改建议】**
  1. 去掉硬编码，改为在权限表内为 `admin` 角色显式授予 `*` 通配权限，由权限表驱动；或保留硬编码但在审计日志中把 admin 操作标红并在报表上单列。
  2. 保留 `admin` 为不可创建、不可删除、不可改权限的保留角色编码（`roles.service.ts` 增加保留字校验）。
  3. 引入「双人授权」：admin 执行改账/删日志/明文导出时，需第二个 admin 确认。
- **【优先级】** **中**
- **【证据等级】** 【事实】（硬编码已确认）；保留字缺失导致提权为【推断】

### SEC-13 · 多权限为「或」语义，无法表达「且」

- **【功能点】** 权限组合判定。
- **【评估结论】** `permissions.guard.ts:30`：`const has = required.some((p) => owned.includes(p))`，错误信息也写「需要权限：a 或 b」（`:32`）。因此 `@RequirePermissions('voucher:create', 'voucher:approve')` 实际含义是「有其中之一即可」。
- **【问题类型】** 错误（语义与调用方预期不符）
- **【财务影响】** 开发者若按直觉用多权限表达「制单+审核都要有」，实际得到的是「有制单权即可」，会**在无意识中制造 SEC-01 那类后门**。当前代码里 `GET /vouchers/next-no`、`GET /vouchers/:id/copy` 使用了多权限声明（`vouchers.controller.ts`），其语义与作者意图是否一致需逐处复核（【待确认】）。
- **【修改建议】** 引入 `@RequireAllPermissions(...)` 与 `@RequireAnyPermission(...)` 两个语义明确的装饰器，废弃含糊的多参 `@RequirePermissions`；对现有调用点逐一改判。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-14 · 角色与权限可在运行时被在线增删改，权限模型自描述

- **【功能点】** IAM 插件的权限管理。
- **【评估结论】** `boki-market/plugins/iam/server/modules/permissions/permissions.controller.ts` 提供 `@Post()`（`permission:create`）、`@Put(':id')`（`permission:update`）、`@Delete(':id')`（`permission:delete`），且 `@Body() dto: any` —— **无 DTO、无校验**。`roles.service.ts:72-80` 的 `assignPermissions()` **只禁止修改 `admin` 角色的权限**，内置的 `accountant`/`cashier`/`viewer` 权限可被任意持有 `role:assign-permission` 的账号改写。`users.service.ts:107-136` 的 `update()` 允许同时改 `roleIds` 与 `companyIds`。
- **【问题类型】** 不合理（权限模型自身缺乏保护）
- **【财务影响】** 若 `role:assign-permission` 只授给 admin，风险受限；但一旦该权限被授予非 admin（例如为了「让主管自己管权限」），则**任何拥有它的人都能给自己加上 `voucher:approve`、`system:backup:download`、`system:log` 等高危权限**，且这种提权在操作日志里只表现为一次普通的「修改角色权限」。对审计而言，「谁在何时获得了什么权限」这一基础事实无法可靠重建。
- **【修改建议】**
  1. 权限定义（`sys_permission`）改为**只读种子**，禁止运行期增删改；如确需自定义，只允许新增 `custom:*` 前缀且不得覆盖内置权限点。
  2. 角色-权限变更独立权限点 `role:assign-permission`，默认仅 admin；变更需双人确认。
  3. `assignPermissions` 增加「不可授予超出自身权限范围的权限」（no privilege escalation）校验。
  4. 权限/角色变更全部写入审计事件表并保留前后快照。
- **【优先级】** **中**
- **【证据等级】** 【事实】（接口与 `any` 已确认）；实际持有者分布为【待确认】（见 §13-Q3）

### SEC-15 · 用户-公司关联只有「可见性」，没有公司级角色，代账场景无法最小权限

- **【功能点】** 多账套下的角色模型。
- **【评估结论】** `backend/src/entities/user-company.entity.ts:7-8` 的注释明确写道：『能进入某公司即可使用其全局角色（RBAC），因此这里只记录「可见性」，不再做公司级角色细分』。实体只有 `userId/companyId/isOwner/status`，**无 roleId**。而 `UserCompany` 表在 `auth.service.ts` 的 `switchCompany()` 中被用于校验成员资格（`:97-114`）。
- **【问题类型】** 不合理（代账核心场景下无法实现最小权限）
- **【财务影响】** 代账机构的典型需求是「同一会计对 A 客户可制单、对 B 客户只读、对 C 客户完全不可见」。当前模型下，会计对**所有**其可见公司拥有完全相同的 `accountant` 权限。一旦某员工离职或客户终止合作，只能整体移除成员资格，无法降级为只读；而任何一次「临时帮忙看某客户账」的授权，实际给的是**该客户账套的全部写权限**。这是代账场景下最实质的合规缺口（《代理记账管理办法》要求对委托人资料保密、限制访问范围）。
- **【修改建议】**
  1. `sys_user_company` 增加 `roleId`（公司级角色），权限判定改为「公司级角色权限 ∩ 全局权限」，或在 `PermissionsGuard` 中优先取当前 `companyId` 对应的角色。
  2. 保留全局角色作为「能力上限」，公司级角色作为「授权范围」，取交集。
  3. 提供「只读授权」与「临时授权（带有效期）」两种模式。
- **【优先级】** **高**（对代账场景）/ 中（纯自记账场景）
- **【证据等级】** 【事实】

### SEC-16 · 权限全集写入 JWT，8 小时内角色变更不生效；无 token 吊销

- **【功能点】** 会话与授权时效。
- **【评估结论】** `auth.service.ts:140-164` 的 `buildResult()` 把 `sub/username/nickname/companyId/roles/permissions` 全部塞进 JWT payload；`jwt.config.ts:26-28` 默认有效期 `'8h'`；`jwt.strategy.ts:25-27` 的 `validate()` 直接返回 `{...payload, id: payload.sub}`，**不回查数据库**。因此：撤权、停用账号、改角色后，旧 token 在最长 8 小时内仍可正常使用全部旧权限。`changePassword()`（`auth.service.ts:119-136`）只更新密码哈希，**不使既有 token 失效**；`logout` 是空实现（`auth.controller.ts:67-72`，仅返回「已退出登录」）。
- **【问题类型】** 遗漏（无吊销机制）
- **【财务影响】** 员工离职当天被停用账号，仍可继续操作账套最长 8 小时——足以完成改账、导出、删日志。`resetPassword`（`users.service.ts:162-166`）重置他人密码后旧会话同样有效，无法用于「紧急切断」。在需要向审计证明「访问权限即时生效」的场景，这是硬伤。
- **【修改建议】**
  1. JWT 只放 `sub` + `companyId` + `jti`，权限每次请求从缓存（TTL ≤ 60s）读取；或引入 `tokenVersion` 字段，改密/改角色/停用时自增，`validate()` 校验版本。
  2. 实现真正的 logout：服务端维护吊销表（jti 黑名单，TTL 与 token 等长）。
  3. 缩短有效期至 15-30 分钟并引入 refresh token。
  4. 提供「强制下线某用户全部会话」的管理操作。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-17 · 前端权限指令仅为 DOM 移除，且与后端权限口径不一致

- **【功能点】** 前端按钮级权限控制。
- **【评估结论】** `frontend/src/directives/permission.ts:8-17` 在 `mounted` 时若 `hasPermission()` 为假则 `el.parentNode?.removeChild(el)` —— **纯展示层隐藏，元素仍在 DOM 初始化过程中存在，且不影响任何 API 调用**。更关键的是口径不一致：凭证录入页「保存并审核」按钮要求 `['voucher:create', 'voucher:approve']`（`voucher/create/index.vue:203-208`），而后端只校验 `voucher:create`（SEC-01）。
- **【问题类型】** 不合理（前后端双重标准，形成虚假安全感）
- **【财务影响】** 前端隐藏给人一种「系统已做权限控制」的错觉，实际控制点只在后端，且后端比前端更宽松。这直接导致 SEC-01 可被利用——**UI 上看不到「保存并审核」按钮的账号，仍可通过 API 完成自审**。
- **【修改建议】**
  1. 明确「前端权限仅用于 UX，后端为唯一控制点」并写入开发规范；所有按钮的权限声明必须与后端 `@RequirePermissions` 逐一对齐，建立对照表并纳入 code review checklist。
  2. 引入契约测试：扫描前端 `v-permission` 声明与后端装饰器，不一致则 CI 失败。
- **【优先级】** **中**
- **【证据等级】** 【事实】

---

## 3. 模块：审批流

### SEC-18 · 系统不存在可配置审批流，只有「单级审核」

- **【功能点】** 审批机制。
- **【评估结论】** 全库检索无 workflow/approval-flow/approval-node 类实体或服务；`backend/src/entities/` 23 个实体中无审批相关表。所谓「审批」在各模块中均实现为**一次状态位翻转**：凭证 `approve()`（`vouchers.service.ts:724-749`）、工资单 `approve()`（`payroll.service.ts:239-312`）、报销单、借款单等，均为「一人点击 → 状态变 approved」，**无审批人指定、无审批链、无金额分级、无驳回意见字段、无并行/会签**。
- **【问题类型】** 遗漏（审批流是内控核心，当前缺失）
- **【财务影响】** 无法满足《企业内部控制应用指引》对「重大事项集体决策、分级授权」的要求。实务中，「超过 5 万元的支出需财务负责人审批」这类最常见的控制点**在系统里无处安放**，只能靠线下签字，系统记录无法反映审批层级。对代账机构，无法向客户证明「贵司的大额凭证经过我方主管复核」。
- **【修改建议】**
  1. 引入轻量审批流：`approval_rule`（条件：单据类型/金额区间/科目/来源）+ `approval_instance`（单据 → 审批节点 → 审批人 → 结论/意见/时间）。
  2. 至少支持两级：制单 → 复核（金额阈值以上追加主管审批）。
  3. 审批意见必填（驳回时），并写入审计事件。
  4. 与 SEC-05 的 `POSTED` 状态串联：审批通过 → 待过账 → 已过账。
- **【优先级】** **中**（小微企业自记账可降级为低，代账场景为高）
- **【证据等级】** 【事实】（实体清单与服务清单已全量核对）

### SEC-19 · 单据状态与凭证状态强耦合，单据审核即凭证入账

- **【功能点】** 业务单据与会计凭证的关系。
- **【评估结论】** 见 SEC-03 的调用链。补充证据：`cash-bank.service.ts:152-155` 在 `update()` 时若旧凭证已审核则抛『已生成已审核凭证，请先在凭证管理中反审核后再修改单据』，否则 `await this.vouchersService.remove(old.id)` **物理删除旧凭证后重建**——单据修改会导致凭证被删除重建、**凭证号变化、原凭证痕迹消失**。
- **【问题类型】** 不合理（单据与凭证应为「源单-目标单」追溯关系，而非可互相删除）
- **【财务影响】** 单据一改，凭证号就变，**账面凭证序列与业务单据序列失去稳定的对应关系**；若该凭证已被打印、已用于申报，则账面与纸质/申报件不一致。同时「删旧建新」使凭证的创建时间被重置，无法反映原始入账时点。
- **【修改建议】**
  1. 单据修改采用「红冲原凭证 + 生成新凭证」而非删除重建，保留完整链条。
  2. 单据与凭证之间建立稳定的 `sourceType/sourceId` 双向引用（已有字段，`voucher.entity.ts:74`），并在单据详情页展示关联凭证及其状态。
  3. 已审核凭证对应的单据，修改必须走「反审核 → 修改 → 重新审核」并留痕。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-20 · 审核无意见字段、无驳回语义，只有「通过」与「作废」

- **【功能点】** 审核结论的表达。
- **【评估结论】** `approve()`（`vouchers.service.ts:724-749`）只写 `approvedBy/approvedByName/approvedAt`，**无审核意见字段**；驳回的唯一方式是 `cancel()`（作废），而作废后凭证不可再编辑（`update()` 仅允许 `draft`，`:634`），只能重新录入。`voucher.entity.ts` 全文无 `approveComment`/`rejectReason` 字段。
- **【问题类型】** 遗漏（审核结论只有二元，缺少「退回修改」）
- **【财务影响】** 审核人发现错误时只能作废，导致**凭证号断号**（见 SEC-35），且制单人需从零重录。这会实质性地抑制审核人「退回」的意愿——因为退回的代价太高，审核倾向于「先通过再说」，职责分离的质量下降。
- **【修改建议】** 增加 `REJECTED`（已退回）状态：审核人可退回并填写意见，凭证回到 `DRAFT` 且保留原凭证号与修改历史；增加 `approveComment` 字段。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-21 · 结转预览、执行、取消共用一个权限点

- **【功能点】** 期末结转的权限划分。
- **【评估结论】** `closing.controller.ts` 三个接口 `preview` / `execute` / `rollback` 均声明 `@RequirePermissions('books:closing')`（全文 37 行）；`rollback` 也不传 `operator`，取消结转的操作人无记录。
- **【问题类型】** 不合理（高风险动作未分权）
- **【财务影响】** 能看结转预览的人就能取消结转，进而解锁已封版期间。见 SEC-04、SEC-40。
- **【修改建议】** 拆分 `books:closing:preview` / `books:closing:execute` / `books:closing:rollback`；`rollback` 传入 `operator` 并记录原因。
- **【优先级】** **中**
- **【证据等级】** 【事实】

---
## 4. 模块：操作日志与审计追踪

### SEC-22 · 只有标注 `@Operation()` 的接口才写日志，登录不记日志

- **【功能点】** 操作日志的采集范围。
- **【评估结论】** `backend/src/common/interceptors/log.interceptor.ts:32-38`：`if (!description || IGNORE_PATHS.includes(req.path)) return next.handle()` —— 只有带 `@Operation()` 装饰器的接口才落日志。`IGNORE_PATHS = ['/auth/login', '/auth/logout', '/auth/profile']`（`:15`），**登录成功与失败均不留日志**。
- **【问题类型】** 遗漏（审计覆盖不完整）
- **【财务影响】** 「谁在何时登录了账套」是审计追踪的第一环，缺失后无法回答「某笔异常操作发生时，该账号是否确为本人使用」。配合 SEC-31（无失败锁定），暴力破解在日志上完全不可见。
- **【修改建议】**
  1. 登录/登出/改密/重置密码/切换账套一律记录（成功与失败都记，失败记录用户名与来源 IP，不记密码）。
  2. 把日志采集从「注解驱动」改为「默认全量 + 敏感字段脱敏」，避免新增接口忘记加注解导致审计缺口。
  3. 启动期扫描路由表，列出未覆盖 `@Operation()` 的接口并告警。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-23 · 日志写入失败不影响业务，日志可静默丢失

- **【功能点】** 日志持久化的可靠性。
- **【评估结论】** `log.interceptor.ts:46` 与 `:56` 均为 `void this.write({...})`（不 await、不 catch 业务影响）；`system.service.ts:207-213` 的 `record()` 内部 catch 后仅 `warn`。**日志写失败时业务照常成功**。
- **【问题类型】** 不合理（审计证据的可靠性低于业务数据）
- **【财务影响】** 在磁盘满、数据库锁争用、进程即将退出等场景下，最需要审计的时刻恰恰是最容易丢日志的时刻。审计上「日志缺失」无法与「操作未发生」区分。
- **【修改建议】** 高危动作（审核/反审核/删除/红冲/结账/取消结转/期初清空/恢复备份/导出明文）的日志改为**同步写入**，写失败则业务回滚；普通查询日志可异步。或引入本地 append-only 文件日志作为二级缓冲（先写文件，再异步入库）。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-24 · 操作日志无账套（companyId）维度，多账套下无法按客户取证

- **【功能点】** 日志的数据模型。
- **【评估结论】** `backend/src/entities/sys-log.entity.ts`（全文 49 行）字段为 id/userId/username/module/action/method/path/params/ip/userAgent/success/errorMsg/duration/createdAt，**无 `companyId` 列**。前端日志页列也仅有「时间/操作人/操作/请求/IP/耗时/结果/详情」（`frontend/src/views/system/logs/index.vue`），**无账套列**。
- **【问题类型】** 遗漏（代账场景下审计不可用）
- **【财务影响】** 一个会计在同一天操作 5 家客户账套，日志混在一起且无法区分。当客户要求「提供我司账套的全部操作记录」或发生纠纷需要举证时，**系统无法给出该账套的操作轨迹**。这是代账场景下最直接的合规障碍。
- **【修改建议】** `sys_log` 增加 `companyId`（可空，登录类操作无账套）+ 索引；前端日志页增加账套筛选列；导出时按账套过滤。
- **【优先级】** **高**（代账）/ 中（自记账）
- **【证据等级】** 【事实】

### SEC-25 · 日志只记请求参数，不记变更前后数据快照

- **【功能点】** 日志的信息含量。
- **【评估结论】** `log.interceptor.ts:70-112` 的 `write()` 只序列化 `req.body`/`req.query`（脱敏 password/newPassword/oldPassword 三个键，`:85-87`），并 `JSON.stringify(redacted).slice(0, 1000)`（**1000 字符截断**）。**没有任何 before/after 数据快照**。对 `PUT /vouchers/:id` 这类更新接口，日志里只有「改成了什么」，没有「改之前是什么」。
- **【问题类型】** 遗漏（无法还原变更）
- **【财务影响】** 无法回答「这张凭证昨天和今天有什么不同」。凭证分录被整体删除重建（`vouchers.service.ts:659` `manager.delete(VoucherEntry, { voucherId: id })` 后重建），分录 id 全变，即使有快照也难以比对。审计追溯退化为「知道有人改过，但不知道改了什么」。
- **【修改建议】**
  1. 引入 `audit_event` 表：`entityType/entityId/action/operatorId/beforeJson/afterJson/at/companyId/reason`，在 service 层对关键实体（凭证、分录、期初余额、科目、角色权限）显式记录。
  2. 凭证编辑改为「增量更新分录」而非删表重建，保留分录 id 稳定性。
  3. 1000 字符截断改为可配置，并对凭证类请求保留完整分录结构（可脱敏但不可截断关键金额）。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-26 · 操作日志可被物理删除且无归档，删除动作本身仅留一条记录

- **【功能点】** 日志清理。
- **【评估结论】** `system.service.ts:196-204` 的 `cleanLogs(keepDays = 30)` 执行物理 `delete`；`system.controller.ts:82-84` 的 `POST /system/logs/clean` 用 `@RequireRoles('admin')` 保护。**无归档、无导出前置、无保留期策略配置**。删除动作本身会在 `sys_log` 里留一条记录，但那条记录随后也可能被下一次 clean 删除。
- **【问题类型】** 不合理（审计日志不具备不可否认性）
- **【财务影响】** 《会计档案管理办法》要求会计档案（含电子会计档案的元数据）保存期限远长于 30 天（月度/季度报告 10 年、年度报告永久）。当前默认 30 天清理意味着**一个月前的所有操作痕迹消失**，年度审计时无法提供完整轨迹。更严重的是，admin 可在实施不当操作后主动清理日志以掩盖痕迹。
- **【修改建议】**
  1. 默认保留期改为 ≥ 10 年（或按会计档案期限分级），清理前强制归档到独立文件/独立库。
  2. 日志清理改为「归档 + 删除」，归档件不可被应用删除；清理动作写入独立的、不可被应用删除的审计文件。
  3. 高危操作日志单独存放到 append-only 存储（如按月滚动的只写文件 + 哈希链），与业务库分离。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-27 · 日志无防篡改机制（无哈希链、无签名、无外部锚定）

- **【功能点】** 日志完整性。
- **【评估结论】** `sys-log.entity.ts` 无 `prevHash`/`chainHash`/`signature` 字段；`system.service.ts` 无相关逻辑。日志存于同一个加密 SQLite 库中，**任何拥有库密钥的人（即任何能启动系统的管理员）都可直接 UPDATE/DELETE 日志行而不留痕迹**。
- **【问题类型】** 遗漏（审计证据不具备防篡改性）
- **【财务影响】** 在司法/税务争议中，电子日志的可采信性取决于能否证明其未被篡改。当前设计下，企业无法自证日志完整——**对方只需指出「管理员有数据库完全控制权」即可质疑全部日志证据**。这与《电子签名法》对数据电文「生成、储存或传递方式可靠」的要求存在差距。
- **【修改建议】**
  1. 日志表增加 `prevHash`/`rowHash`，形成哈希链（`rowHash = H(prevHash || 规范化字段串)`），写入时校验链连续性。
  2. 每日生成「日终哈希」并对接到不可由应用删除的位置（独立只写文件、系统事件日志、或可选的第三方时间戳服务）。
  3. 提供「日志完整性自检」功能，输出断链位置报告。
- **【优先级】** **中**
- **【证据等级】** 【事实】（字段缺失已确认）；篡改可行性为【推断】（需库密钥，而库密钥对管理员可得，见 SEC-45）

### SEC-28 · 日志 IP 取 `X-Forwarded-For` 首段，可被伪造

- **【功能点】** 日志来源标识。
- **【评估结论】** `log.interceptor.ts:102-106`：`ip = x-forwarded-for 首段 || req.ip || socket.remoteAddress`；`auth.controller.ts:25` 登录 IP 同样取法；`vault-bootstrap.ts:54-59` 的 `clientIp()` 亦同。**未校验代理可信来源**。
- **【问题类型】** 错误（可伪造的审计字段）
- **【财务影响】** 攻击者可通过自定义 `X-Forwarded-For` 让日志记录任意 IP，**将操作嫁祸给他人或掩盖真实来源**。审计日志中的 IP 字段因此不可作为证据。
- **【修改建议】** 仅在明确配置了可信代理（`TRUST_PROXY` 白名单）时才采信 XFF，否则一律用 socket 地址；同时记录 XFF 原值作为附加字段以便取证。
- **【优先级】** **中**
- **【证据等级】** 【事实】

---

## 5. 模块：凭证编号连续性与防篡改

### SEC-29 · 凭证号 `MAX+1` 生成，无序列号表、无行锁、无重试

- **【功能点】** 凭证号分配。
- **【评估结论】** `vouchers.service.ts:833-846` 的 `nextVoucherNoInTx()`：`SELECT MAX(v.voucherNo) ... WHERE period = :period AND word = :word AND company_id = :companyId`，返回 `max + 1`。**无独立序列号表、无 `SELECT ... FOR UPDATE`、无冲突重试**，仅依赖唯一索引 `uk_voucher_period_no(companyId, period, word, voucherNo)`（`voucher.entity.ts:10`）兜底。另一处 `getNextVoucherNo()`（`:248-256`）写法不同（未显式写 `company_id`，依赖 `CompanyScopedRepository.createQueryBuilder` 注入，`company.repository.ts:63-89`），功能上应正确，但两处口径不一致属维护隐患。
- **【问题类型】** 错误（并发缺陷）+ 不合理（编号机制过于脆弱）
- **【财务影响】** 并发录入时（多用户同时保存、或插件批量生成凭证）唯一索引冲突会直接抛 `SQLITE_CONSTRAINT`，前端表现为 500 错误，用户看到「保存失败」但不知原因，重试可能再次失败。更糟的是**没有断号记录机制**：任何一次失败或删除都会留下永久断号（见 SEC-35），而凭证号连续性是《会计基础工作规范》对记账凭证的基本要求。
- **【修改建议】**
  1. 引入 `voucher_sequence(companyId, period, word, nextNo)` 表，在同一事务内 `UPDATE ... SET nextNo = nextNo + 1` 后读回（SQLite 下行级写锁即可保证原子性）。
  2. 冲突时自动重试（最多 3 次）。
  3. 统一取号实现，删除重复的 `getNextVoucherNo()` 或让其调用 `nextVoucherNoInTx`。
- **【优先级】** **中**
- **【证据等级】** 【事实】（机制已确认）；并发冲突频率为【推断】

### SEC-30 · 修改凭证期间/凭证字时旧号直接丢弃，不记断号

- **【功能点】** 凭证号在编辑时的处理。
- **【评估结论】** `update()`（`vouchers.service.ts:626-684`）中，若 `period` 或 `word` 发生变化，则重新 `nextVoucherNoInTx()` 取号（`:655-657`），**旧号被静默丢弃**，不写入任何断号记录，也不保留「原号 → 新号」的映射。
- **【问题类型】** 遗漏（断号无记录）
- **【财务影响】** 账簿上出现缺号，而系统内无任何说明，审计时无法解释该号去向。若发生在已打印凭证之后，纸质与电子账的号段对不上。
- **【修改建议】** 引入 `voucher_no_gap` 记录（period, word, voucherNo, reason, voucherId, operatorId, at），断号在「凭证号连续性报告」中列出；或禁止修改已分配号（改为作废原凭证 + 新凭证）。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-31 · 删除草稿凭证造成永久断号，且无删除留痕

- **【功能点】** 凭证删除。
- **【评估结论】** `remove()`（`vouchers.service.ts:687-706`）对草稿凭证执行 `entryRepo.delete` + `voucherRepo.delete` 物理删除（`:700-701`），**该凭证号从此永久空缺**，无 tombstone、无断号表、无操作人记录。同时 `releaseReceiptsByVoucher()`（`:709-721`）会把关联票据的 `confirmedBy/confirmedByName/confirmedAt` 一并清空。
- **【问题类型】** 错误（破坏编号连续性）+ 遗漏（无留痕）
- **【财务影响】** 违反《会计基础工作规范》第五十一条关于记账凭证应当连续编号的要求。断号本身在审计上是「红旗信号」，而系统不仅制造断号，还抹去了产生断号的原因。
- **【修改建议】**
  1. 草稿凭证删除改为软删除（保留记录、状态标 `DELETED`、号段标记为「已作废」），账簿不显示但号段连续可查。
  2. 提供「凭证号连续性检查」报表：列出每个 period+word 的号段、缺号、对应凭证状态。
  3. 删除操作记录操作人与原因。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-32 · 已审核凭证的反审核会清空审核痕迹（与编号无关但同属防篡改）

- **【功能点】** 见 SEC-07。此处补充编号视角：反审核后凭证回到 `DRAFT`，若随后被删除（SEC-31），该号段永久空缺；若被修改期间，则原号丢弃（SEC-30）。**「审核 → 反审核 → 删除」三步组合可在不留任何痕迹的情况下消除一张曾入账的凭证**。
- **【问题类型】** 错误（可组合出无痕消除路径）
- **【财务影响】** 这是本系统最需要警惕的**组合风险**：单看每一步都有合理理由（草稿可删、已审核可反审核），但组合起来等价于「任意删除已入账凭证且无痕」。对舞弊者而言，这是一条完整路径。
- **【修改建议】** 上述 SEC-07、SEC-30、SEC-31 的建议需**同时**落地；另加：反审核次数统计与阈值告警（同一凭证反审核 ≥ 2 次、同一用户单月反审核 ≥ N 次时告警）。
- **【优先级】** **高**
- **【证据等级】** 【推断】（组合路径由三条已确认的独立事实推导，实际可利用性需实测）

### SEC-33 · 数据库层无凭证防篡改机制（无触发器、无哈希、无版本锁）

- **【功能点】** 数据层完整性。
- **【评估结论】** `voucher.entity.ts` 全文（94 行）无 `@VersionColumn`；全仓 grep `VersionColumn|@Version` **零命中**；无数据库触发器校验分录借贷平衡；无凭证内容哈希。凭证与分录的完整性完全依赖应用层校验（`normalizeEntries()`，`vouchers.service.ts:851-974`）。
- **【问题类型】** 遗漏（缺少纵深防御）
- **【财务影响】** 任何绕过应用层的写入（直接改库、插件越权、SQL 注入、备份恢复引入的旧数据）都不会被发现。对需要向外部证明账务完整性的场景（融资尽调、税务稽查、司法鉴定），缺少可验证的完整性证据。
- **【修改建议】**
  1. 凭证保存时计算内容哈希（含分录）存入 `contentHash`，读取时可选校验。
  2. 增加数据库触发器：分录借贷合计与凭证 `debitTotal/creditTotal` 不一致时拒绝写入（SQLite 支持 `BEFORE INSERT/UPDATE` 触发器 + `RAISE(ABORT)`）。
  3. 关键表增加 `@VersionColumn` 乐观锁，防止并发覆盖。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-34 · 凭证金额无上限校验

- **【功能点】** 金额输入约束。
- **【评估结论】** `VoucherEntryDto.debit/credit` 仅有 `@Min(0)` 与 `@IsNumber({ maxDecimalPlaces: 2 })`（`backend/src/modules/vouchers/dto/voucher.dto.ts:45-55`），**无 `@Max`**。金额运算本身使用整数分（`money.util.ts:7-17` 的 `toCents`/`fromCents`），精度无问题，但超大数值（如 1e15）会超出 JS 安全整数范围。
- **【问题类型】** 遗漏（缺少合理上限）
- **【财务影响】** 误输入（多打几个零）不会被告警，直接入账；超大金额可能导致 `toCents` 溢出（`Math.round(1e15 * 100)` 已超 `Number.MAX_SAFE_INTEGER`），进而使借贷平衡校验失效。
- **【修改建议】** 增加 `@Max(999999999999.99)` 之类的业务上限（可配置）；`toCents` 内部对超出安全整数范围的值抛错。
- **【优先级】** **低**
- **【证据等级】** 【事实】（无 @Max 已确认）；溢出触发条件为【推断】

---

## 6. 模块：反结账 / 反记账

### SEC-35 · 唯一的期间锁只覆盖「已生成结转凭证的期间」，未结转期间完全无锁

- **【功能点】** 期间锁定机制。
- **【评估结论】** `assertPeriodOpen(period, allowClosing)`（`vouchers.service.ts:822-831`）查询是否存在 `sourceType = CLOSING AND sourceId = String(period)` 且状态非 `CANCELLED` 的凭证，存在则拒绝新增/修改/删除/作废/反审核。**这是系统里唯一的期间锁**，且：
  - 只在「已执行期末结转」后才生效——**未结转的历史月份（包括去年、前年）完全无锁**，可任意新增、修改、删除凭证；
  - 通过「取消结转」（`closing.service.ts:275-296`）即可解锁，而取消结转与执行结转共用 `books:closing` 权限（SEC-21），且不记录操作人。
- **【问题类型】** 不合理（控制点覆盖不足）
- **【财务影响】** 实务后果：**任何历史月份，只要没做过结转，就能被随意改写**。已出具报表、已申报纳税的月份若未结转，账面数据可被静默变更。这是本系统在「反结账/反记账」维度最严重的设计缺陷——它让「反结账」这个概念变得多余，因为大多数期间本来就没锁。
- **【修改建议】**
  1. 引入独立的期间状态表：`period_status(companyId, period, status: open|closed|locked, closedBy, closedAt)`，与凭证是否存在解耦。
  2. 月度「关账」动作（不等同于结转损益）即锁定该期间；年度关账再锁全年。
  3. 反结账（解锁）需要 `period:reopen` 独立权限 + 必填原因 + 审计事件 + 可选的第二人审批。
  4. 结转凭证仅是关账的结果之一，不应作为锁的唯一依据。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-36 · 取消结转 = 物理删除结转凭证，无反向凭证、无留痕

- **【功能点】** 反结账。
- **【评估结论】** `closing.service.ts:275-296` 的 `rollback()`：校验后期未结转后，对本期每个结转凭证执行 `unapprove({allowClosing: true})` + `remove({allowClosing: true})`（`:289-294`）——**物理删除**。无操作人参数（`closing.controller.ts` 的 rollback 不传 `operator`），无原因字段，无反向凭证。前端确认文案亦明确「将删除本期结转凭证」（`frontend/src/views/books/closing/index.vue:225-228`）。
- **【问题类型】** 不合理（反结账应留反向痕迹）+ 遗漏（无留痕）
- **【财务影响】** 结转凭证一旦生成即参与报表，删除后**该凭证号永久空缺**（SEC-31），且「本期曾结转过」这一事实在系统中完全消失（`findClosingVoucher` 查不到，`preview` 显示「未结转」）。若在结转后、取消结转前已出具报表，则前后两份报表的差异无任何系统记录可解释。
- **【修改建议】**
  1. 取消结转改为「生成反向结转凭证（红冲）+ 保留原凭证（标 `isReversal` 关联）」，与原结转凭证成对留存。
  2. 若必须删除，至少保留 tombstone 记录（period、原凭证号、删除人、时间、原因）。
  3. `rollback` 传入 `operator`，原因必填。
  4. 结转/取消结转均写入审计事件表。
- **【优先级】** **高**
- **【证据等级】** 【事实】

### SEC-37 · 结转凭证的生成与「打来源标记」不在同一事务，可能产生孤儿凭证

- **【功能点】** 结转凭证的事务完整性。
- **【评估结论】** `execute()`（`closing.service.ts:219-261`）：先 `vouchersService.create(...)` 生成并自审结转凭证（`create` 内部自开事务并已提交），随后再两次 `voucherRepo.update({id}, { sourceType: CLOSING, sourceId: String(period) })`（`:252-261`）打标记。**两步不在同一事务**。若在 `create` 之后、`update` 之前进程崩溃/断电，会留下**一张已审核但不被识别为结转凭证的孤儿凭证**：它既不受 `assertPeriodOpen` 保护（因为查不到 `sourceType=CLOSING`），也不出现在 `findClosingVouchers()` 里，`preview` 会显示「本期未结转」，用户再次点击结转会**生成第二套结转凭证，损益被重复结转**。年末结转失败时的补偿逻辑（`:243-248` 手工 `unapprove` + `remove`）同样非事务。
- **【问题类型】** 错误（事务边界）
- **【财务影响】** 损益重复结转会导致「本年利润」科目余额虚增/虚减，资产负债表与利润表的勾稽关系断裂。且该错误**不会触发任何校验**——系统认为本期未结转，允许再次结转。
- **【修改建议】** 把 `create` 与 `sourceType/sourceId` 标记合并为单次事务：`create()` 已支持 `source` 参数（`vouchers.service.ts:568-574`、`:597-598`），**应直接传 `source: { type: CLOSING, id: String(period) }`**，删除事后 update。年末结转同理。补偿逻辑改为同一事务内回滚。
- **【优先级】** **高**
- **【证据等级】** 【事实】（事务边界可由代码结构确认）；崩溃触发概率为【推断】

### SEC-38 · 结转金额口径为「年初至本期累计」，与「结转本期损益」语义不符

- **【功能点】** 期末结转损益的取数口径。
- **【评估结论】** `build(period)`（`closing.service.ts:303-426`）的 SQL 条件为 `v.period <= :period`（`:333`），即**本年年初至本期的累计发生额**；而函数注释（`:301`）写「汇总本期之前（含本期、不含本期结转凭证）的损益余额」，凭证摘要常量 `CLOSING_SUMMARY = '结转本期损益'`（`:35`）也指向本期口径。`buildYearEnd()` 同样用 `v.period <= :period`（`:462`）。
  进一步分析：若此前各月均已各自结转（`sourceId = 各月`），则前期损益已被结平，累计口径与本期口径**结果相同**；但系统**允许跳月结转**（只禁止「后期已结转」，`:176-181`），若 3 月未结转而 4 月结转，则 4 月结转凭证会把 3+4 月的损益一并结转，摘要仍写「结转本期损益」。
- **【问题类型】** 不合理（口径与语义不一致，且缺少强制约束）
- **【财务影响】** 跳月结转时，4 月的利润表（本期口径）与 4 月结转凭证金额（累计口径）不一致，导致「本年利润」科目余额与利润表累计净利润出现差额；若跨年，差额会污染下年期初。对按月申报的企业，可能造成季度/年度申报数据与账面不符。
- **【修改建议】**
  1. 明确口径并在代码与摘要中一致：若为「结转本期」，SQL 改 `v.period = :period`；若为「结转本年累计」，摘要改「结转 1-{period} 月累计损益」。
  2. 增加强制约束：结转本期前校验**所有前期已结转**（不只是「后期未结转」），不允许跳月结转。
  3. 结转预览页明确展示「本次结转的期间范围」与「本年已结转期间列表」。
- **【优先级】** **高**
- **【证据等级】** 【事实】（SQL 与常量已核对）；影响程度取决于是否跳月结转，属【推断】

### SEC-39 · 年末结转直接写期初余额，无审批、无留痕、无操作人

- **【功能点】** 年度结转（12 月）。
- **【评估结论】** `carryForwardNextYear(period)`（`closing.service.ts:516-636`）：若下年期初已存在则跳过（`:523-524`），否则把本年非损益类科目的「期初 + 本年发生额」结转到下年期初，最后 `await this.initialBalanceRepo.save(entities)`（`:634`）**直接写库**，`remark` 仅 `${year} 年末自动结转`，**无操作人、无审批、无版本**。
- **【问题类型】** 遗漏（自动化动作缺少留痕）
- **【财务影响】** 下年期初余额是全部报表的起点，由系统自动写入且不可追溯来源（只能靠 remark 字符串猜）。若结转结果有误（例如受 SEC-38 口径问题影响），用户只能通过「清空年度」（SEC-10）重来，而清空本身也无留痕。
- **【修改建议】** 结转结果写入时记录 `generatedBy='system:closing'`、`generatedAt`、`sourcePeriod`；提供「期初余额生成明细」查看页；允许在锁定前手工调整并留痕。
- **【优先级】** **中**
- **【证据等级】** 【事实】

### SEC-40 · 跨年账簿查询期初口径错配（可复现缺陷）

- **【功能点】** 账簿查询的期初取值。
- **【评估结论】** `books.service.ts:82-183` 的 `computeBalances()`：`fiscalYear = query.fiscalYear ?? periodToYear(endPeriod)`（`:91`），期初只取**这一年的** `initialBalanceRepo.find({ where: { fiscalYear } })`（`:120`），而凭证范围是 `yearStart = periodToYear(startPeriod) * 100 + 1` 至 `endPeriod`（`:119`、`:132`）。前端 `frontend/src/views/books/{ledger,balance,sub-ledger,trial-balance}/index.vue` 各有**两个 PeriodPicker**（起始 + 结束），用户可自由选择跨年区间（如 `202412` ~ `202501`）。此时 `fiscalYear = 2025`，期初取 2025 年，但凭证从 `202501` 起算，**2024 年 12 月的发生额既不进期初也不进发生额**；反之若选 `202401`~`202512`，期初取 2025 年而凭证从 2024 年 1 月起，2025 年期初被重复计入。
- **【问题类型】** 错误（跨年口径错配）
- **【财务影响】** 跨年查询的账簿余额、科目余额表、试算平衡表全部错误，且**试算平衡表可能显示不平衡**（`trialBalance()` 的 `balanced` 判定为 `|closingDebit - closingCredit| === 0`，`books.service.ts:573-628`），用户会误以为账务有问题。年末年初的跨期核对（会计最常做的操作之一）因此不可靠。
- **【修改建议】**
  1. 跨年查询时按期初逐层累加：起始年度期初 + 各中间年度「期初 + 全年发生额」。
  2. 或明确禁止跨年查询（前端限制 + 后端校验），跨年分析走「多年度对比报表」。
  3. 后端对 `startPeriod`/`endPeriod` 跨年时给出显式提示或直接拒绝，避免静默出错。
- **【优先级】** **高**
- **【证据等级】** 【事实】（代码路径与前端控件均已确认）

### SEC-41 · `Company.fiscalStartMonth` 字段存在但全系统未使用，会计年度固定自然年

- **【功能点】** 非自然年会计年度。
- **【评估结论】** `backend/src/entities/company.entity.ts:85-90` 定义 `fiscal_start_month`（默认 1）；grep `fiscalStartMonth` 全仓仅命中 `setup.service.ts:60`、`:139` 与 `seed.service.ts:231`、`:281`（仅赋值/读取展示），**账簿、结账、报表模块零引用**；`date.util.ts` 的 `periodToYear`（`:55-57`，`Math.floor(period/100)`）、`yearStartDate`（`:49-52`）、`getYearToDateAmounts`（`books.service.ts:709-715`）全部按自然年 1 月起算。
- **【问题类型】** 不合理（字段存在但语义未被实现，形成误导）
- **【财务影响】** 若企业会计年度为 4 月-次年 3 月（部分外资、部分行业惯例），系统无法正确结账：结转、期初结转、利润表年度口径全部按 1 月切分，产出的年度报表不符合《企业会计准则》对会计年度的定义（公历 1 月 1 日至 12 月 31 日，但企业可依法自定）。更实际的风险是：用户在 setup 时填了 `fiscalStartMonth=4`，系统接受了但行为不变，**用户以为已生效**。
- **【修改建议】** 要么实现（`periodToYear` 等全部改为基于 `fiscalStartMonth` 计算「会计年度」与「会计期间序号」），要么从实体与 setup 表单中移除该字段并在 UI 上说明「本系统仅支持自然年会计年度」。**不能保留一个不生效的配置项**。
- **【优先级】** **中**
- **【证据等级】** 【事实】

---
## 7. 模块：备份与恢复

### SEC-42 · 明文导出可生成完全无密钥的完整财务库

- **【功能点】** 备份下载的 `format=plain` 选项。
- **【评估结论】** `backend/src/vault/vault-backup.ts:120-190` 的 `exportPlainDatabase()`：先用明文连接按 `sqlite_master.sql` 建 schema，再用密文连接 `ATTACH DATABASE target AS plain KEY ''` 搬数据，产出**无密钥即可用任意 SQLite 工具打开的完整财务库**。该能力经 `GET /system/backups/download?format=plain` 暴露（`system.controller.ts:107-109`，权限 `system:backup:download`）。`system.service.ts:291-313` 的 `openBackupStream()` 会先把明文导出到 `os.tmpdir()/boki-vault-export`，流关闭后删除。
- **【问题类型】** 不合理（能力本身风险过高，缺少必要约束）
- **【财务影响】** 这一能力等价于「一键导出全部账务明文」。加密库的全部价值在于静态保护，而明文导出把它一次性归零。临时文件落在系统 temp 目录，若进程异常退出未被清理，明文库会残留在磁盘上，成为长期泄露源。
- **【修改建议】** ① 默认移除 `format=plain`；若为数据可移植性必须保留，则要求独立权限点 `system:backup:export-plain`（默认不授给任何人）+ 二次确认 + 必填导出原因 + 审计事件（含文件哈希与下载人）+ 导出文件加密（如带口令的 zip）。② 临时文件改为随机子目录并显式清理，优先改为流式导出避免落盘。③ 前端对该操作给出明确的红色警告（当前仅普通确认框）。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-43 · 恢复链路不校验备份的业务完整性，只校验「能否打开」

- **【功能点】** 备份恢复的校验。
- **【评估结论】** `vault-backup.ts:62-106` 的 `checkBackupCompatibility()`：明文库要求备份也能明文打开，密文库要求 `openDatabase(backupFile, { readonly: true, keyHex })` 能读 `sqlite_master`。**仅验证「能打开」，不校验表结构版本、不校验凭证条数、不校验期初余额是否平衡、不校验公司标识是否匹配**。`pending-restore.ts:90-123` 的 `applyPendingRestore()` 在启动期直接 `renameSync(staged, dbPath)`，**同样无完整性/版本/时效校验**（不校验 plan 的 `createdAt` 是否过期）。对照：`restorePlainDatabase()`（`system.service.ts:393-500`）反而更严格——校验含 `sys_company/fin_voucher/fin_voucher_entry` 三表，并在 rekey 后比对凭证条数。
- **【问题类型】** 遗漏（密文恢复路径的校验弱于明文路径）
- **【财务影响】** 恢复一个旧版本 schema 的备份、或属于另一家公司的备份（同名文件、误选）会成功，导致：表结构缺列（运行期报错）、数据串账（把 A 客户账恢复成 B 客户）、凭证条数与预期不符而无告警。恢复是破坏性最强的操作，其校验强度却是全系统最低的之一。
- **【修改建议】** ① 恢复前统一走 `validateBackup(file)`：schema 版本、必需表存在、`fin_voucher` 条数 > 0、`sys_company` 公司标识与当前库一致（或明确提示「将切换账套」）、期初余额借贷平衡。② 恢复后自动自检（凭证条数、试算平衡、期初平衡），不通过则 UI 顶部告警。③ `pending-restore` 的 plan 增加过期时间（如 30 分钟）。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-44 · 恢复动作的证据随旧库一起被覆盖

- **【功能点】** 恢复操作的复核与留痕。
- **【评估结论】** `POST /system/backups/restore` 与 `/restore-plain` 均声明 `system:backup:restore`（`system.controller.ts:129-143`），`accountant` 角色不含该权限，但 `admin` 硬编码全通（SEC-12）。恢复会触发自重启（`scheduleSelfRestart`）；**恢复完成后系统不向任何人发送通知，恢复动作的日志记录在旧库中，恢复后即被覆盖**。
- **【问题类型】** 不合理（破坏性操作无复核、无事后通知、无独立留痕）
- **【财务影响】** 恢复完成后，恢复动作本身的证据消失。若恢复是误操作或恶意操作（如回滚到「账还没做」的备份以掩盖挪用），事后无法从系统内发现。这是审计链上的一个断点。
- **【修改建议】** ① 恢复前的安全备份文件名、恢复来源、操作人、时间写入**库外**独立审计文件（如 `logs/restore-history.log`），不随库恢复被覆盖。② 恢复完成后在 UI 显著位置展示「本账套于 X 时间从 Y 备份恢复」的横幅，直到管理员确认。③ 恢复需双人授权。
- **【优先级】** **中**　**【证据等级】** 【事实】（库外无留痕已确认）；日志被覆盖为【推断】

### SEC-45 · 备份与主库同目录、同密钥，无异地/离线副本、无自动调度

- **【功能点】** 备份的存放与调度策略。
- **【评估结论】** `system.service.ts:267-283` 的 `createBackup()` 用 `VACUUM INTO` 写到 `backupDir`（与主库同目录下的 `backup/`），文件名 `financial-YYYY-MM-DD-HH-mm-ss.db`；`vault-backup.ts:45-47` 的 `createBackupSnapshot()` 用同一密钥——**备份仍是密文，但密钥就是同一个 `vault.key`**。全仓无定时任务用于备份，`createBackup` 仅由 `POST /system/backups` 手动触发；前端备份页无「自动备份」配置项。
- **【问题类型】** 不合理（备份无法抵御主要风险场景）+ 遗漏（无自动调度）
- **【财务影响】** 备份与主库同盘：磁盘损坏、勒索软件加密、误删目录会**同时摧毁主库与全部备份**。备份用同一密钥：`vault.key` 丢失则主库与所有备份一起不可用。无自动调度：实际使用中往往长期不备份，可恢复点可能是数月前。三者叠加使备份只能防「误操作」，不能防「灾难」——而防灾难才是备份的主要目的。
- **【修改建议】** ① 支持配置异地/外接盘备份路径，并提供「导出备份包（含 vault.key 的独立加密副本）」功能。② 内置调度：启动时若距上次备份 > 24h 则自动备份，每日/每周定时，保留最近 N 份，失败在 UI 顶部告警。③ 文档与 UI 明确「vault.key 必须与备份分开保存」。
- **【优先级】** **中**　**【证据等级】** 【事实】

---

## 8. 模块：加密库与密钥管理

### SEC-46 · 主密钥为纯随机 32 字节，无口令派生、无口令保护，与数据同机

- **【功能点】** 数据库加密的密钥体系。
- **【评估结论】** `backend/src/sdk/vault-kdf.ts`（47 行）：MK 为 32 字节随机数，存于程序根目录 `vault.key`（hex 文本）；`deriveSubKey(mk, info)` 用 HKDF-SHA256（salt `boki/vault/v1`，info 为 `boki/db/v1`、`boki/attachment/v1`、`boki/verify/v1`）派生 DB 密钥、附件密钥、校验密钥。**MK 不来自用户口令，无 KDF 迭代，无口令保护**。`vault.controller.ts` 文件头注释亦写明「无任何口令/解锁接口」。`key-file.ts:20-30` 的 `vaultKeyFilePath()` 优先取 `process.env.VAULT_KEY_FILE`（桌面壳传安装根目录），否则按 cwd 推断——**与数据库同机同盘**。
- **【问题类型】** 不合理（密钥与数据同机，加密只防「拷走 .db 文件」）
- **【财务影响】** 实际威胁模型是：**能读到 `vault.key` 的攻击者获得全部明文**。加密库能防的是「只拷走 data 目录」（离职员工拷贝数据文件、备份盘丢失），**不能防**「整机失陷」「管理员账号被控」「远程命令执行」。对《数据安全法》等对重要数据加密存储的要求，属**部分满足**而非满足。若产品对外宣称「数据库加密」，用户会高估其保护能力。
- **【修改建议】** ① 提供可选的口令保护模式：`vault.key` 用用户口令经 Argon2id（≥ 64MB 内存、≥ 3 次迭代）派生的密钥加密存储，启动时要求输入口令，口令不落盘。② 桌面壳场景优先用 OS 级密钥保护：Windows DPAPI（`CryptProtectData`，绑定当前用户）或 TPM 封装 `vault.key`，启动时由 OS 解密。③ 明确文档化威胁模型（防什么、不防什么），避免过度承诺。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-47 · 无「锁定」状态，密钥进程内常驻，无空闲自动锁库

- **【功能点】** 密钥的生命周期。
- **【评估结论】** `backend/src/vault/keystore.ts`（45 行）为模块级单例：`masterKey`、`dbKeyHex`、`attachmentKey` 三个模块变量，`setMasterKey()` 写入、`clearMasterKey()` 置 null。文件头注释（`:8`）明确「生命周期是进程启动时写入、进程退出即消失，**不存在『锁定』中间态**」。`global-auth.guard.ts:8-10` 注释亦确认「运行期不存在『锁定』状态，因此这里只保留登录校验」。
- **【问题类型】** 不合理（无会话级密钥保护）
- **【财务影响】** 用户离开工位未锁屏时，任何人可直接操作账套（叠加 SEC-16 的 8 小时 token）。对代账机构（多人共用一机、客户在场），缺少「离开即锁」意味着**物理接近即等于完全授权**。
- **【修改建议】** 引入「锁定账套」：`clearMasterKey()` + 关闭 DB 连接，需重新输入口令（若启用 SEC-46 的口令模式）或至少重新登录才能解锁；支持空闲 N 分钟自动锁定。
- **【优先级】** **中**　**【证据等级】** 【事实】

### SEC-48 · 密钥文件读写逻辑稳健（正例），但缺少密钥托管引导，误删即数据永久丢失

- **【功能点】** 密钥文件的读写与损坏处理。
- **【评估结论】** **值得肯定的部分**：`key-file.ts:37-44` 的 `readVaultKeyFile()` 在文件存在但内容不是 64 位 hex 时**抛错绝不覆盖**（正则 `/^[0-9a-fA-F]{64}$/`）；`writeVaultKeyFile()`（`:47-56`）先写 `.tmp` 再 `rename`，`mode 0o600`；文件头注释（`:9-11`）明确「绝不因为密钥文件损坏或丢失就静默换一把新钥匙」；`main.ts:158-316` 的 `prepareVault()` 在 verifier 不匹配时 `exitVaultError` 退出而非重建库。**这套「宁可拒绝启动也不静默换钥匙」的设计是正确的**。
  **缺口**：`ensureVaultKeyFile()`（`:66-74`）在文件不存在时生成新密钥，而系统**没有任何密钥备份/托管引导**——用户不知道 `vault.key` 的重要性，误删后数据永久不可恢复（无任何恢复途径，包括厂商）。
- **【问题类型】** 遗漏（缺少密钥托管引导）
- **【财务影响】** 数据永久损失级别风险，且完全可通过引导避免。这是本产品最容易被低估的运营风险：一次磁盘清理、一次「重装系统」，账套即永久消失。
- **【修改建议】** ① 首次初始化时强制走「密钥托管」流程：展示密钥指纹、要求用户抄写/导出到指定位置、确认已完成才能继续。② 每次创建备份时提示「备份需与 vault.key 一同保存」，并在伴随文件中写入密钥指纹（不含密钥本身）。③ 提供「导出密钥包」（密钥 + 说明 + 校验值）。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-49 · `@Public()` 的 `/vault/status` 泄露 `vault.key` 绝对路径

- **【功能点】** 加密状态查询接口。
- **【评估结论】** `backend/src/vault/vault.controller.ts:12-31`：`@Public() @Get('status')` 返回 `{ enabled, legacy, migrating, keyFile }`，其中 `keyFile: vaultKeyFilePath()` **是该密钥文件的绝对路径**，无需登录即可访问。
- **【问题类型】** 错误（不必要的信息泄露）
- **【财务影响】** 攻击者无需认证即可获知「系统使用加密库」+「密钥文件的确切位置」，直接指向攻击目标（配合 SEC-46，拿到该文件即拿到全部数据）。本机部署下攻击者通常也能自己找，但这是零成本的信息馈赠；若存在远程/多用户部署，危害更大。
- **【修改建议】** 移除 `keyFile` 字段，或改为仅在已认证且具备 `system:backup` 权限时返回；`enabled/legacy/migrating` 三个布尔值保留（前端启动判定需要）。
- **【优先级】** **中**　**【证据等级】** 【事实】

### SEC-50 · 加密启用迁移的回退依赖人工，明文备份默认删除且无密钥托管前置

- **【功能点】** 明文库升级为加密库。
- **【评估结论】** `vault-migrate.ts:83-185` 的 `enableVaultEncryption()`：写 `enabled: migrating` → 清 WAL → `copyFileSync(dbPath, dbPath + '.pre-encrypt.bak')` → `PRAGMA rekey` → 用新密钥重开校验凭证条数 → 先写 `vault.key` 再写 `enabled: true` → **默认删除明文备份**（`keepPlainBackup` 默认 false）。`settleVaultMigration()`（`:192-233`）：情况 A 库已密文则补写 key + enabled；情况 B 有 `.pre-encrypt.bak` 则覆盖回明文并删 `vault.json`；否则抛错要求人工介入。
- **【问题类型】** 不合理（关键路径的自动回退不完整）
- **【财务影响】** 迁移在「rekey 成功但写 vault.key 失败」这类极端情况下进入需人工介入状态，不熟悉流程的用户可能误操作导致数据不可用。删除明文备份虽是正确的安全选择（避免明文残留），但与「无密钥托管引导」（SEC-48）叠加后，一旦 `vault.key` 后续丢失，数据即永久不可恢复。
- **【修改建议】** 迁移前强制要求完成密钥托管；迁移完成后展示「密钥指纹 + 备份位置」并要求用户确认；保留 `.pre-encrypt.bak` 一段时间（如 7 天）后再自动删除，期间在 UI 提示。
- **【优先级】** **中**　**【证据等级】** 【事实】

### SEC-51 · 无主密钥轮换机制

- **【功能点】** 密钥轮换。
- **【评估结论】** `vault-kdf.ts` 用同一 MK 派生 `INFO_ATTACHMENT = 'boki/attachment/v1'` 子密钥；`main.ts:131-142` 的 `encryptAttachmentsOnce()` 首次加密后把历史明文附件就地加密一次（幂等）。**全仓无运行期密钥轮换（rekey/rotate）流程**。
- **【问题类型】** 遗漏（无密钥轮换）
- **【财务影响】** 若怀疑密钥泄露，唯一处置手段是「换新钥匙 + 重新加密全库」，系统未提供该流程，用户只能重建账套。密钥一旦泄露即永久有效。
- **【修改建议】** 提供「更换主密钥」流程：生成新 MK → 重新派生 → `PRAGMA rekey` → 全部附件重新加密 → 原子切换 `vault.key` 与 `vault.json` → 保留旧密钥一段时间用于回滚。
- **【优先级】** **低**　**【证据等级】** 【事实】

### SEC-52 · 旧库转换壳的限流可被 `X-Forwarded-For` 绕过，静态目录校验未规范化路径

- **【功能点】** `/vault/convert` 转换服务的防护。
- **【评估结论】** `vault-bootstrap.ts:54-59` 的 `clientIp(req)` **只认 `X-Forwarded-For` 首段**，可被请求头伪造，从而绕过 `vault-throttle.ts` 的 IP 限流（`UNLOCK_MAX_FAILURES_PER_WINDOW = 5`、`UNLOCK_LOCK_AFTER_FAILURES = 20`、`UNLOCK_LOCK_MS = 300000`）。静态文件服务（`:223-255`）用 `file.startsWith(webDir)` 做前缀比较，**未做 `path.resolve` 规范化**，理论上存在兄弟目录 `webDir-xxx` 绕过的风险。限流状态存内存 Map，进程重启即清零。
- **【问题类型】** 错误（限流可绕过）+ 潜在路径穿越
- **【财务影响】** 转换壳处理「旧版主密码库 → 新加密库」的一次性迁移，此阶段需输入旧主密码。限流可绕过意味着**旧主密码可被无限次暴力尝试**，一旦猜中即可完成转换并取得数据。该壳虽仅在迁移期短暂运行，但正是数据最脆弱的时刻。
- **【修改建议】** ① `clientIp` 仅在配置了可信代理时采信 XFF。② 静态路径改用 `path.resolve` 后比较，并校验 `resolved.startsWith(webDir + path.sep)`。③ 限流状态持久化，或改为「失败 N 次后锁定需人工重置」。
- **【优先级】** **中**　**【证据等级】** 【事实】（XFF 与 startsWith 已确认）；路径穿越可利用性【待确认】

---

## 9. 模块：账簿与报表口径（内控视角）

### SEC-53 · `includeUnapproved` 为客户端可控参数，账簿与报表可含未审核凭证

- **【功能点】** 账簿、科目余额表、试算平衡表的取数口径。
- **【评估结论】** `backend/src/modules/books/books.service.ts:134-140`：`if (!query.includeUnapproved) status = APPROVED else status IN (APPROVED, DRAFT)`。该参数来自 `BooksQueryDto.includeUnapproved`（`backend/src/modules/books/dto/books.dto.ts:37-40`），是**客户端可自由传的查询参数**。前端在总账、科目余额表、试算平衡表、明细账四个页面各有一个「含未审核」复选框（`frontend/src/views/books/{ledger,balance,trial-balance,sub-ledger}/index.vue`）。
- **【问题类型】** 不合理（口径可被静默切换，且无任何标记）
- **【财务影响】** 同一份「科目余额表」，勾选与不勾选得到两个不同结果，而**导出的 Excel 与打印件上不标注当前口径**（前端未见「含未审核」水印）。若把含草稿的报表交给老板或客户，会被误认为正式账务数据。草稿凭证未经复核即进入报表，实质绕过了审核环节的报表影响。
- **【修改建议】** ① 默认关闭，且开启时在页面顶部与导出文件表头强制加「本表含 N 张未审核凭证，仅供内部核对，不可对外」的显著标识。② 把该能力限制为独立权限点（如 `books:view-draft`），默认只给会计本人。③ 导出接口记录是否含草稿到审计日志。
- **【优先级】** **中**　**【证据等级】** 【事实】

### SEC-54 · 科目「余额方向」可随时修改，历史账簿方向整体翻转且不留痕

- **【功能点】** 会计科目维护。
- **【评估结论】** `backend/src/modules/accounts/accounts.service.ts:193-214` 的 `update()`：`if (dto.direction !== undefined) account.direction = dto.direction`（`:198-200`）——**不校验该科目是否已有凭证分录或期初余额，不记录修改人**。前端会计科目页的「余额方向」是普通单选组，可随时切换（`frontend/src/views/settings/accounts/index.vue:132-133`、`:343`）。而账簿的余额方向完全依赖该字段推导：`books.service.ts:169-180` 按 `direction` 计算 `closeDebit/closeCredit`；`ledger()` 的 `running` 初值与累计方向亦按 `direction` 解释（`:252-254`、`:266`、`:276-277`）。
- **【问题类型】** 错误（可破坏历史数据的一致性）
- **【财务影响】** 把一个累计有余额的科目从「借」改为「贷」，该科目在总账、明细账、科目余额表中的**方向与余额符号会整体翻转**，试算平衡表随即不平衡，而系统不会告警、也不记录是谁改的。这是「一次误操作即摧毁全账平衡」的典型场景。
- **【修改建议】** ① 已有分录或期初余额的科目，禁止修改 `direction`；确需修改时要求先清理数据并二次确认 + 记录审计。② 前端把该字段改为只读（新建时可选）。③ 试算平衡表增加「不平衡即告警」而非仅返回 `balanced: false`。
- **【优先级】** **中**　**【证据等级】** 【事实】

### SEC-55 · 科目与往来单位均为物理删除，禁用非明细科目不校验子科目

- **【功能点】** 基础资料的生命周期。
- **【评估结论】** `accounts.service.ts:228-254` 的 `remove()`：有下级/有分录/有期初/被资金账户引用则拒绝，否则 `accountRepo.delete({ id })` **物理删除**。`accounts.service.ts:216-226` 的 `updateStatus()`：**仅当 `status === 0 && isLeaf` 时才校验该科目是否已有分录**，禁用非明细科目不校验子科目状态。`partners.service.ts:161-173` 的 `remove()` 同样物理删除。全库无 `deletedAt` 软删除字段。
- **【问题类型】** 遗漏（基础资料无软删除与历史留痕）
- **【财务影响】** 科目编码一旦被删除，历史报表中该编码的含义即永久丢失（即使当期无分录，往年报表引用过该科目也无法解释）。往来单位物理删除后，历史凭证上的 `partnerId` 成为悬空引用（分录保存了 `partnerName` 快照，但辅助核算查询会失效）。禁用父科目而子科目仍启用，会导致「父科目已禁用但子科目仍可记账」的不一致状态。
- **【修改建议】** ① 科目与往来单位改软删除（`deletedAt`），列表默认过滤，历史查询仍可解析。② 禁用非明细科目时校验全部子孙科目状态，或级联禁用。③ 删除前生成「影响面报告」（历史分录数、期初余额数、报表引用年份）。
- **【优先级】** **低**　**【证据等级】** 【事实】

### SEC-56 · 账簿明细按科目全表取回后在内存过滤，随数据增长退化为全表扫描

- **【功能点】** 明细账查询性能。
- **【评估结论】** `books.service.ts:246-259`：`entryRepo.find({ where: { accountId: account.id } })` **取该科目全部分录（不限期间）**，再在内存按 `voucherMap` 过滤 `startPeriod ~ endPeriod`。`closing.service.ts:639-663` 的 `findClosingVoucher/findClosingVouchers/findLaterClosingPeriods` 亦为 `voucherRepo.find({ where: { sourceType: CLOSING } })` **全表取回**后内存过滤。
- **【问题类型】** 不合理（性能随账龄线性退化）
- **【财务影响】** 非直接财务错误，但会间接影响内控：代账账套累积 3-5 年后，明细账打开可能需要数十秒，用户倾向于缩小查询范围或干脆不查，**削弱了「定期核对账簿」这一基础控制**。结转相关查询在全表扫描下也可能超时，导致结账操作失败。
- **【修改建议】** 明细账改为 SQL 层按期间与科目过滤（`JOIN fin_voucher ON period BETWEEN ...`）；结转查询增加 `sourceId` 索引并直接 `where sourceId = :period`。
- **【优先级】** **低**　**【证据等级】** 【事实】

---

## 10. 模块：认证与会话（内控前置条件）

### SEC-57 · 内置账号默认口令全部为 `123456`

- **【功能点】** 初始化账号。
- **【评估结论】** `backend/src/db/seeds/permission.seed.ts:1241-1251`：`admin`、`accountant`、`cashier`、`viewer` 四个默认账号，`password` **全部为 `'123456'`**。
- **【问题类型】** 不合理（默认弱口令）
- **【财务影响】** 若用户在 setup 后未立即修改（系统是否强制改密【待确认】），任何知道产品默认口令的人可登录 admin 账号，进而改账、删日志、导出明文库（SEC-42）。这是**外部可预测的完全接管路径**。对代账场景，若安装后未改密即交付客户，风险外溢到客户账套。
- **【修改建议】** ① 首次登录强制改密（`mustChangePassword` 标志 + 前端拦截全部路由）。② 默认口令改为安装时随机生成并一次性展示。③ 密码强度校验（长度 ≥ 10、非常见弱口令字典）。
- **【优先级】** **高**　**【证据等级】** 【事实】（默认值已确认）；是否强制改密【待确认】

### SEC-58 · 登录无失败计数、无锁定、无验证码

- **【功能点】** 登录防护。
- **【评估结论】** `backend/src/modules/auth/auth.service.ts:36-66` 的 `login()`：bcrypt 校验后直接签发 token，**无失败次数统计、无账号/IP 锁定、无验证码、无渐进延迟**；失败统一抛「用户名或密码错误」（`:46`、`:54`）。且登录不进操作日志（SEC-22）。
- **【问题类型】** 遗漏（无暴力破解防护）
- **【财务影响】** 结合 SEC-57（默认弱口令）与 SEC-11（可枚举用户名），攻击者可离线/在线批量尝试。**全过程在日志中无任何痕迹**，事后无法判断账号是否被爆破成功。
- **【修改建议】** ① 按账号 + IP 双维度失败计数，5 次后锁定 15 分钟，20 次后锁定需管理员解锁（可复用 `vault-throttle.ts` 的思路但需持久化）。② 记录全部失败登录（用户名、IP、时间、UA）。③ 连续失败达阈值时向管理员告警。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-59 · JWT 密钥在未配置时静默回退到硬编码值

- **【功能点】** JWT 签名密钥。
- **【评估结论】** `backend/src/config/jwt.config.ts:8`：`const DEV_FALLBACK_SECRET = 'boki-dev-secret'`；`getJwtSecret()`（`:11-24`）在未设置 `JWT_SECRET` 环境变量时 **warn 后返回该硬编码字符串**。
- **【问题类型】** 不合理（静默降级到不安全的默认值）
- **【财务影响】** 若生产部署漏配 `JWT_SECRET`（安装包/桌面壳场景极可能），攻击者可用公开可知的密钥**自行签发任意用户的 token**（含 `admin`），完全绕过认证与全部权限控制。这比弱口令更彻底。
- **【修改建议】** 与 `vault.key` 同策略：**没有密钥就拒绝启动**（`exitVaultError` 式），绝不回退。首次启动时自动生成随机密钥并持久化到与 `vault.key` 同级的受保护文件（`mode 0o600`）。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-60 · CORS 默认 `*` 且允许携带凭据

- **【功能点】** 跨域策略。
- **【评估结论】** `backend/src/main.ts:88-91`：`const corsOrigin = process.env.CORS_ORIGIN || '*'`，`app.enableCors({ origin: corsOrigin, credentials: true, ... })`。
- **【问题类型】** 不合理（默认配置不安全）
- **【财务影响】** 若 token 存于 cookie（【待确认】前端存储方式），`*` + `credentials: true` 组合在浏览器规范下会被拒绝，实际可能失效或依赖浏览器兼容行为；若 token 存于 localStorage（更可能），则 CORS `*` 允许任意站点发起带 token 的请求（前提是攻击者能取得 token，如通过 XSS）。本机部署下风险有限，但属**默认配置不安全**，一旦部署到局域网/远程即成为实际问题。
- **【修改建议】** 默认改为 `http://127.0.0.1:<port>` + 桌面壳 origin 白名单；`credentials` 仅在确有必要时开启。
- **【优先级】** **低**（本机部署）/ 中（远程部署）　**【证据等级】** 【事实】

### SEC-61 · 管理员重置他人密码无需旧密码、无强制改密、不使旧会话失效

- **【功能点】** 密码重置。
- **【评估结论】** `boki-market/plugins/iam/server/modules/users/users.service.ts:162-166`：`resetPassword(id, dto)` 直接 `this.userRepo.update(id, { password: await hashPassword(dto.password) })` —— **无需旧密码、无强制下次登录改密、无通知被重置人、旧 token 不失效**（SEC-16）。
- **【问题类型】** 遗漏（账号接管路径）
- **【财务影响】** 持有 `user:reset-password` 的人可重置任意账号（含其他管理员）密码，**以自己的密码登录对方账号操作**，而所有操作日志都记在对方名下——这是**完美的栽赃路径**。审计上完全无法区分「本人操作」与「被重置后冒充」。
- **【修改建议】** ① 重置后强制下次登录改密（`mustChangePassword = true`）。② 重置动作使该用户全部 token 失效。③ 重置事件写入审计并向被重置人（若有联系方式）与全体管理员告警。④ 重置其他 admin 账号需双人授权。
- **【优先级】** **高**　**【证据等级】** 【事实】

---

## 11. 模块：插件通道与 AI 通道的安全强度对比

### SEC-62 · 三条写入通道安全强度不一致，最弱的是最常用的两条（正例对比）

- **【功能点】** 凭证写入通道的安全策略。
- **【评估结论】** 系统存在三条写入凭证的通道，其内控强度呈明显倒挂：

| 通道 | 自动审核 | 权限粒度 | 证据 |
| --- | --- | --- | --- |
| **AI 通道**（ai-bridge） | **显式禁止** | 草稿闸门 `assertDraftOnly` 扫描结果中的 `status/state/approveStatus` 等键与 `approved/audited/posted` 等值；`autoApprove/autoAudit === true` 被强制改写（`backend/src/modules/ai-bridge/landing.ts:15-35`、`:82`）；`AI_LANDINGS` 故意不含 `direct`（`protocol.ts:51`） | 最强 |
| **MCP 通道**（只读） | 不适用（无写工具） | 逐工具声明权限，`tools/call` 前 `assertPermission`（`mcp.controller.ts:119-150`）；6 个工具全部只读（`core-mcp-tools.ts`） | 强 |
| **业务插件通道** | **默认 `true`** | 单据权限点（如 `payroll:approve`）与凭证权限点（`voucher:approve`）完全解耦；6 处硬编码 `autoApprove: true` | 最弱 |
| **人工 HTTP 通道** | **可自助开启**（`approveNow`） | `POST/PUT /vouchers` 只校验 `voucher:create`/`voucher:update` | 最弱 |

  值得肯定的是：**AI 通道的草稿闸门设计（`landing.ts` 文件头注释「开放的是意图，收紧的是落点」）是本系统内控设计的最佳实践**，它证明团队理解并实现了「AI 不得直接落账」的原则。问题在于同一原则**未贯彻到人工与插件通道**。
- **【问题类型】** 不合理（安全策略不一致，形成短板效应）
- **【财务影响】** 攻击者/内部人不需要攻破最强的 AI 通道，只需走最弱的人工或插件通道即可绕过全部审核控制。安全投入被短板抵消。
- **【修改建议】** ① 把 `landing.ts` 的约束下沉到 `vouchersService.create()` 内部：**任何通道**（除显式的 `source: CLOSING` 与受控的系统结转）都不得由调用方决定 `autoApprove`，改为读取公司级策略 `Company.auto_post_enabled`。② 建立「通道能力矩阵」文档，任何新增通道必须对齐现有最严策略。③ 对 AI 通道的做法予以保留并在团队内推广。
- **【优先级】** **高**　**【证据等级】** 【事实】

### SEC-63 · MCP 工具未声明权限时直接放行（fail-open）

- **【功能点】** MCP 工具的权限校验。
- **【评估结论】** `backend/src/modules/mcp/mcp.controller.ts:142-150` 的 `assertPermission()`：`if (!code) return` —— **工具未声明 `permission` 字段时直接放行**；`if (roles.includes('admin')) return`。当前 6 个内置工具均已声明权限（`core-mcp-tools.ts`），故现状安全；但**未来新增工具忘记声明即自动对所有登录用户开放**。
- **【问题类型】** 不合理（fail-open 默认值）
- **【财务影响】** 与 SEC-11 同源：默认放行的设计在扩展时必然产生漏洞。MCP 通道面向 AI 客户端，一旦开放写工具且漏声明权限，AI 可直接改账。
- **【修改建议】** 改为 fail-closed：未声明 `permission` 的工具在注册期抛错，拒绝启动；`admin` 绕过同样改为权限表驱动（与 SEC-12 一致）。
- **【优先级】** **中**　**【证据等级】** 【事实】

---

## 12. 问题汇总与优先级

### 12.1 按优先级统计

| 优先级 | 数量 | 编号 |
| --- | --- | --- |
| **高** | 28 | SEC-01、02、03、04、05、07、11、15、22、24、25、26、31、32、35、36、37、38、40、42、43、46、48、57、58、59、61、62 |
| **中** | 30 | SEC-06、08、09、10、12、13、14、16、17、18、19、20、21、23、27、28、29、30、33、39、41、44、45、47、49、50、52、53、54、63 |
| **低** | 5 | SEC-34、51、55、56、60 |
| **合计** | **63** | — |

> 场景敏感项：SEC-15、SEC-18、SEC-24 在代账场景为「高」，纯自记账场景可降为「中」；SEC-60 本机部署为「低」，远程部署为「中」；SEC-18 小微企业单人记账可降为「低」。
### 12.2 按模块汇总

| 模块 | 条目 | 核心结论 |
| --- | --- | --- |
| 职责分离 | SEC-01~10 | 制单/审核/记账/结账四权在默认配置下由一人完成；无「已记账/已锁账」态；审核痕迹可被清除 |
| 权限角色模型 | SEC-11~17 | 守卫 fail-open；admin 硬编码全权；无公司级角色（代账不可最小权限）；JWT 权限固化 8h |
| 审批流 | SEC-18~21 | 无审批流；单据审核即凭证入账；审核只有「通过/作废」二态 |
| 操作日志与审计 | SEC-22~28 | 非全量采集；无账套维度；无前后快照；可物理删除；无防篡改；IP 可伪造 |
| 凭证编号与防篡改 | SEC-29~34 | MAX+1 无并发保护；断号不留痕；物理删除；无库层校验；金额无上限 |
| 反结账/反记账 | SEC-35~41 | 期间锁只覆盖已结转期间；取消结转物理删除；结转非事务；口径与语义不符；跨年查询错配 |
| 备份与恢复 | SEC-42~45 | 可导出明文库；恢复校验最弱；恢复证据随旧库消失；备份同盘同密钥无调度 |
| 加密库与密钥 | SEC-46~52 | MK 无口令保护且与数据同机；无锁库；无托管引导（误删即永久丢失）；/vault/status 泄露路径；无轮换 |
| 账簿报表口径 | SEC-53~56 | 可含未审核凭证且无标注；科目方向可随意改；基础资料物理删除；查询性能退化 |
| 认证与会话 | SEC-57~61 | 默认口令 123456；无爆破防护；JWT 密钥可回退硬编码；重置密码可栽赃 |
| 通道一致性 | SEC-62~63 | AI 通道最严、插件与人工通道最弱；MCP fail-open |

### 12.3 三条最高风险路径（供决策层快速理解）

**路径 A —— 无痕改账（内部人）**
```
登录（默认口令 123456，无日志，无锁定）
  → 打开未结转的历史月份（无期间锁，SEC-35）
  → 反审核目标凭证（审核人痕迹被清空，SEC-07）
  → 修改金额或直接删除（物理删除，号段断号无记录，SEC-31）
  → 自己重新制单并 approveNow 自审（SEC-01）
  → 操作日志无前后快照（SEC-25），可被 cleanLogs 清理（SEC-26）
```
结果：账面数据被改写，系统内**不留任何可指认的证据链**。

**路径 B —— 资金舞弊（出纳）**
```
出纳导入银行流水（bank-stmt:import）
  → 生成资金单据，凭证 autoApprove 默认 true 直接入账（SEC-03）
  → 出纳本就有总账查看权（SEC-06），自行核对「账实相符」
  → 会计从未参与该笔凭证的审核
```
结果：资金侧形成闭环，缺少独立复核。

**路径 C —— 数据外泄（离职/外部）**
```
用任意 admin 权限 → GET /system/backups/download?format=plain（SEC-42）
  → 得到无密钥即可打开的完整财务库
  → 或直接拷贝 vault.key + data 目录（SEC-46，密钥与数据同机）
```
结果：加密库的全部价值被一次操作或一次文件拷贝抵消。

---

## 13. 待确认问题清单（需补充信息才能定论）

| 编号 | 问题 | 影响条目 | 需要的材料 |
| --- | --- | --- | --- |
| Q1 | 生产部署是否配置 `JWT_SECRET`？桌面壳/安装包是否生成？ | SEC-59 | `desktop/installer.nsi`、`desktop/shell` 的环境变量注入逻辑；实际 `C:\ProgramData\BOKI\config.json` 结构（只读，不写入） |
| Q2 | 初始化后是否强制修改默认口令？ | SEC-57 | `setup` 模块流程、前端首次登录拦截逻辑 |
| Q3 | `role:assign-permission`、`user:reset-password` 在默认部署中由谁持有？ | SEC-14、SEC-61 | IAM 插件权限种子（`boki-market/plugins/iam` 的 seed）、生产库 `sys_role_permission` 快照 |
| Q4 | 前端 token 存储在 localStorage 还是 cookie？是否有 XSS 防护（CSP）？ | SEC-60 | `frontend/src/stores/user.ts`、`frontend/index.html`、`serveWebDist` 的响应头（`main.ts:381-412`） |
| Q5 | `vault-bootstrap.ts` 静态目录前缀比较是否可实际穿越？ | SEC-52 | 实际 `webDir` 的绝对路径形态（是否以分隔符结尾、是否存在兄弟目录） |
| Q6 | 多用户并发录入凭证的实际频率与冲突率？ | SEC-29 | 生产 `sys_log` 中 `SQLITE_CONSTRAINT` 相关错误记录 |
| Q7 | `GET /vouchers/next-no`、`GET /vouchers/:id/copy` 的多权限声明，作者意图是「或」还是「且」？ | SEC-13 | 前端调用点与业务语义确认 |
| Q8 | 是否已有客户在非自然年会计年度下使用？ | SEC-41 | 生产 `sys_company.fiscal_start_month` 分布 |
| Q9 | 系统是否有「已过账」概念的其他实现（如插件侧）？ | SEC-05 | 插件市场中是否有 post/ledger 类插件 |
| Q10 | `restore` 后的日志覆盖是否真的发生（日志表是否在恢复前已写入且无库外副本）？ | SEC-44 | 实际恢复演练记录 |

---

## 14. 财务与准则依据索引

本报告引用依据与对应问题：

| 依据 | 要点 | 对应问题 |
| --- | --- | --- |
| 《中华人民共和国会计法》第三十七条 | 会计机构内部应当建立稽核制度；出纳人员不得兼任稽核、会计档案保管和收入、支出、费用、债权债务账目的登记工作 | SEC-01、02、03、06 |
| 《会计基础工作规范》第五十一条 | 记账凭证应当连续编号 | SEC-29、30、31、36 |
| 《会计基础工作规范》第五十五条 | 记账凭证的填制、审核、记账须由不同人员签章 | SEC-01、02、07、08 |
| 《会计档案管理办法》（财政部、国家档案局令第 79 号） | 会计档案（含电子会计档案）保管期限：月度/季度财务报告 10 年，年度财务报告永久 | SEC-26、27 |
| 《企业内部控制基本规范》第二十八条 | 不相容职务分离控制：授权批准、业务经办、会计记录、财产保管、稽核检查等职务相互分离 | SEC-01~05、15 |
| 《企业内部控制应用指引第 18 号——信息系统》 | 系统开发、变更、运行维护、访问控制、数据备份与恢复的控制要求 | SEC-05、16、43、45、46 |
| 《企业内部控制应用指引第 7 号——采购业务》/第 16 号——合同管理 | 分级授权审批 | SEC-18 |
| 《代理记账管理办法》（财政部令第 98 号） | 代理记账机构对委托人资料的保密与访问限制义务 | SEC-15、24、42 |
| 《企业会计准则——基本准则》第六条 | 会计年度自公历 1 月 1 日起至 12 月 31 日止（企业可依法自定，但须一贯） | SEC-41 |
| 《数据安全法》第二十七条、第三十条 | 重要数据的加密存储与安全保护义务 | SEC-46 |
| 《电子签名法》第八条 | 数据电文作为证据的真实性、完整性、可靠性要求 | SEC-27 |
| OWASP ASVS v4.0 V2（认证）、V4（访问控制）、V7（日志与监控）、V8（数据保护） | 认证防护、最小权限、日志完整性、密钥管理 | SEC-11、16、22、26、27、46、57~61 |
| OWASP Top 10 2021 A01（访问控制失效）、A09（日志与监控失效） | fail-open 与审计缺失 | SEC-01、11、22~28 |
| NIST SSDF / ISO 27001 A.9（访问控制）、A.12.4（日志） | 访问控制与审计追踪 | 全局 |

---

## 15. 建议的落地顺序（按投入产出比）

### 第一批（1-2 周，堵住可直接利用的缺口）

1. **删除 `approveNow`**（SEC-01）—— 删字段 + 删 `isApproveNow()`，一处改动消除最严重的自审后门。
2. **`approve()` 增加「制单人 ≠ 审核人」硬校验**（SEC-01/02）—— 代码层强制，不依赖角色配置。
3. **`createFromSystem` 默认值改为 `false`**（SEC-03）—— 一行改动，同时去掉 6 处硬编码 `true`。
4. **`JWT_SECRET` 缺失即拒绝启动**（SEC-59）—— 消除可伪造 token 的风险。
5. **默认口令强制改密 + 登录日志**（SEC-57、22）—— 消除默认口令接管路径，并让后续一切有迹可循。
6. **`unapprove` 不清空 `approvedBy/approvedAt`**（SEC-07）—— 改为追加 `unapprovedBy/unapprovedAt`。

### 第二批（2-6 周，建立内控骨架）

7. **引入 `period_status` 期间锁表**（SEC-35）—— 与结转解耦，月度关账即锁。
8. **引入 `audit_event` 审计事件表**（SEC-25、27）—— 关键实体 before/after 快照 + 哈希链。
9. **`sys_log` 增加 `companyId`**（SEC-24）—— 代账场景的前提。
10. **结转改用 `create(..., source: CLOSING)` 单事务**（SEC-37）—— 消除孤儿凭证。
11. **取消结转改为反向凭证**（SEC-36）—— 保留痕迹。
12. **修正结转口径**（SEC-38）+ **禁止跳月结转**。
13. **凭证软删除 + 断号表**（SEC-30、31）—— 恢复编号连续性可解释性。
14. **角色拆分**（SEC-02）+ **公司级角色**（SEC-15）。

### 第三批（1-3 月，提升可验证性）

15. **`POSTED` 状态 + 记账岗**（SEC-05）。
16. **审批流引擎**（SEC-18）。
17. **密钥口令保护 / DPAPI 封装 + 密钥托管引导**（SEC-46、48）。
18. **移除或严管明文导出**（SEC-42）+ **恢复校验与库外留痕**（SEC-43、44）。
19. **自动备份调度 + 异地路径**（SEC-45）。
20. **守卫 fail-closed 改造 + 路由权限覆盖扫描**（SEC-11、13、63）。

---

## 16. 值得肯定的设计（不应在重构中丢失）

1. **AI 草稿闸门**（`backend/src/modules/ai-bridge/landing.ts`）——「开放的是意图，收紧的是落点」，注册期校验 landing、执行期扫描结果状态键，显式禁止 `autoApprove`。这是全系统内控设计的标杆。
2. **MCP 通道严格只读 + 逐工具权限**（`backend/src/modules/mcp/core-mcp-tools.ts`）—— 6 个工具全部只读，权限逐一声明。
3. **密钥文件「宁可不启动也不静默换钥匙」**（`backend/src/vault/key-file.ts:37-56`）—— 原子写 + 格式校验 + 绝不覆盖。
4. **数据库恢复的启动期换文件链路**（`backend/src/vault/pending-restore.ts`）—— 文件头注释明确记录了 2026-11-14 线上因运行期覆盖主库导致 `database disk image is malformed` 的教训，并以此约束设计。这是从事故中提炼约束的正面案例。
5. **多公司隔离的 Repository 层实现**（`backend/src/common/company/company.repository.ts`）—— 通过劫持 `qb.where()` 保证业务代码重置条件后仍带公司过滤，思路正确。
6. **金额用整数分运算**（`backend/src/common/utils/money.util.ts`）—— 规避浮点误差。
7. **`UserCompany` 的成员校验每次实时查库**（`company-scope.interceptor.ts:80-86`）—— 撤销授权后旧 token 立即失去公司访问权（虽仍保留全局权限，见 SEC-16）。
8. **借贷平衡、科目可用性、辅助核算必填的规范化校验**（`vouchers.service.ts:851-974`）—— 引擎层质量尚可。

---

## 附录 A：本报告引用的文件清单

**后端内核**
- `backend/src/modules/vouchers/{vouchers.controller.ts, vouchers.service.ts, dto/voucher.dto.ts}`
- `backend/src/modules/closing/{closing.controller.ts, closing.service.ts}`
- `backend/src/modules/books/{books.controller.ts, books.service.ts, dto/books.dto.ts}`
- `backend/src/modules/initial-balance/{initial-balance.controller.ts, initial-balance.service.ts, dto/initial-balance.dto.ts}`
- `backend/src/modules/accounts/{accounts.controller.ts, accounts.service.ts}`
- `backend/src/modules/partners/{partners.controller.ts, partners.service.ts}`
- `backend/src/modules/system/{system.controller.ts, system.service.ts}`
- `backend/src/modules/auth/{auth.controller.ts, auth.service.ts, jwt.strategy.ts}`
- `backend/src/modules/mcp/{mcp.controller.ts, core-mcp-tools.ts}`
- `backend/src/modules/ai-bridge/landing.ts`
- `backend/src/entities/{voucher.entity.ts, voucher-entry.entity.ts, account.entity.ts, initial-balance.entity.ts, sys-log.entity.ts, company.entity.ts, user-company.entity.ts, base.entity.ts, role.entity.ts, permission.entity.ts, user.entity.ts}`
- `backend/src/common/{guards/permissions.guard.ts, guards/roles.guard.ts, guards/global-auth.guard.ts, interceptors/log.interceptor.ts, company/company.repository.ts, company/company-scope.interceptor.ts, company/company-context.ts, utils/money.util.ts, utils/date.util.ts, utils/crypto.util.ts, enums.ts}`
- `backend/src/vault/{vault.controller.ts, key-file.ts, keystore.ts, db-open.ts, pending-restore.ts, vault-backup.ts, vault-migrate.ts, vault-throttle.ts, vault-bootstrap.ts}`
- `backend/src/sdk/vault-kdf.ts`
- `backend/src/config/{jwt.config.ts, database.config.ts}`
- `backend/src/main.ts`
- `backend/src/db/seeds/permission.seed.ts`

**插件市场**
- `boki-market/plugins/iam/server/modules/{users,roles,permissions}/*`
- `boki-market/plugins/cash-bank/server/modules/cash-bank/*`
- `boki-market/plugins/income-expense/server/modules/{income-expense,fixed-expense}/*`
- `boki-market/plugins/ar-ap/server/modules/ar-ap/*`
- `boki-market/plugins/hr/server/modules/{payroll,loans,expense-claims}/*`

**前端**
- `frontend/src/router/{menus.ts, routes.ts}`
- `frontend/src/directives/permission.ts`
- `frontend/src/views/voucher/{create,list}/index.vue`
- `frontend/src/views/books/{ledger,balance,sub-ledger,trial-balance,closing}/index.vue`
- `frontend/src/views/settings/{accounts,initial-balance}/index.vue`
- `frontend/src/views/system/{logs,backup}/index.vue`
- `frontend/src/components/common/PeriodPicker.vue`

---

## 附录 B：报告边界声明

1. 本报告为**静态代码审阅**结论，未进行运行时渗透测试、未构造并发场景、未验证任何漏洞的可利用性。标注【推断】的条目需实测确认。
2. **未修改、未提交任何代码**，未写入 `C:\ProgramData\BOKI`。
3. 评估基于 `D:\wwwroot\boki` 当前工作区快照；`AGENTS.md` 中记载的开发环境路径为 `D:\wwwroot\financial`，与实际路径不一致，可能存在版本差异。
4. 插件侧仅覆盖 `boki-market/plugins/` 下与凭证生成相关的 5 个插件；市场中其他插件（报表、报表包、语音等）未逐行审阅，其权限声明与实际行为【待确认】。
5. 本报告不构成法律意见；涉及《会计法》《代理记账管理办法》的条款引用为技术性对照，具体合规结论应由法律/审计专业人士确认。

