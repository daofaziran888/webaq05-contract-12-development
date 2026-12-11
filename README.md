# 合同审阅编辑台

编辑合同条款，批注风险点与修改建议，保存后可按版本对照审阅结果。

界面使用 Vue 3 + Vite + TypeScript。业务数据由
`frontend/src/data/` 下的本地数据层提供：首次打开用示例数据播种，之后的登记、筛选与状态流转
结果都持久化在浏览器 `localStorage` 里，刷新或重开浏览器都还在。dev server 已关掉自动打开页面，
启动后按终端打印的地址手工打开。

## 目录结构

```text
.
├── frontend/                 Vue 3 + Vite + TypeScript 前端（唯一运行单元）
│   ├── src/views/WorkbenchView.vue|tsx  全部模块共享工作台
│   ├── src/domain/           每个模块独立数据计算与状态逻辑
│   ├── src/api/local-service.ts   本地数据服务：列表、筛选、动作流转、导出
│   ├── src/data/             模块元数据 / 示例数据 / localStorage 持久化
│   └── vite.config.ts        dev server 配置（open: false，无 /api 代理）
├── .gitignore
└── docker-compose.yml
```

## 启动

使用 Node.js 22.22.2 或更高的 22.x 版本。

```bash
cd frontend
npm ci
npm run dev
```

前端默认监听 `http://127.0.0.1:5173/`，dev server 不会自动打开浏览器，需要自己访问。

生产构建：

```bash
cd frontend
npm run build
```

## 业务模块

| 模块 | 目录 | 业务对象 | 主要字段 |
| --- | --- | --- | --- |
| 条款编辑 | `clause` | 条款编辑 | 条款标题、条款正文、文档编号 |
| 风险标注 | `risk` | 风险标注 | 条款编号、风险等级、风险说明 |
| 修改建议 | `revision` | 修改建议 | 条款编号、原条款摘录、修改后文本 |
| 版本对照 | `diff` | 版本对照 | 文档编号、旧版编号、新版编号 |
| 签约主体 | `party` | 签约主体 | 主体名称、统一信用代码、法定代表人 |
| 审批流转 | `approval` | 审批流转 | 文档编号、审批节点、审批意见 |
| 合同模板 | `template` | 合同模板 | 模板名称、适用类型、默认条款 |
| 谈判记录 | `negotiation` | 谈判记录 | 文档编号、对方立场、我方回复 |
| 签署登记 | `signing` | 签署登记 | 文档编号、签署方式、签署日期 |
| 归档管理 | `archive` | 归档管理 | 归档编号、保存期限、归档位置 |
| 补充协议 | `amend` | 补充协议 | 主合同编号、补充内容、生效条件 |
| 到期提醒 | `expiry` | 到期提醒 | 文档编号、到期日期、续约意向 |
| 争议记录 | `dispute` | 争议记录 | 文档编号、争议条款、当前状态 |
| 见证记录 | `witness` | 见证记录 | 见证编号、见证人、见证日期 |
| 合规审查 | `compliance` | 合规审查 | 文档编号、审查结论、审查日期 |
| 用印登记 | `seal` | 用印登记 | 印章类型、用印日期、用印事由 |
| 案件交接 | `handover` | 案件交接 | 文档编号、交接律师、接手律师 |
| 审阅汇总 | `summary` | 审阅汇总 | 总体评价、关键风险、汇总结论 |

## 约定

- 所有模块共享 `frontend/src/views/WorkbenchView.vue|tsx`，读写统一走
  `frontend/src/api/local-service.ts`。
- 字段、状态、动作与流转目标集中在 `frontend/src/data/modules.ts`；示例数据在
  `frontend/src/data/seed.ts`。
- 状态流转由 `local-service.ts` 统一落盘，模块级字段校验和动作规则在
  `frontend/src/domain/<模块>.ts`，共享页面不写业务判断。
- 想回到初始数据：清掉浏览器里 `contract-review-desk:entries` 这一项，或调用 `resetModule(模块)`。

## 合同材料流转

从侧栏进入“合同材料流转”。可从条款编辑里整理已核准条款，也可载入示例、粘贴 JSON 或选择本地文件。材料由合同编号、版本、交付对象和带阅览范围的段落组成。审阅记录同时保存经办原件和交付预览；签发后从“签发和归档”下载独立交付件、登记收件回执及归档。交付件只保留明确标为“对方可阅”的段落。当前工作台使用同一浏览器保存经办台账，交付件通过下载交接。收件人可在“交付件查验”中打开下载件并生成回执文件。经办人将回执载入对应签发记录后，可核对回执是否对应同一份正文再归档。收件人也可以选中交付件的一段正文并回传修订。经办人将回传载入原签发件，可创建待审阅的后续版本。已签发件仍供回查。同一交付对象的多份签发件可登记为交接批次。收件人从交接包选择其中一份查阅，回执仍对应具体签发件。

## 生产发布交接

在 `frontend` 中从同一次生产构建拆出公开目录、私有调试资料和交接清单。交接目录可放在项目外。

```bash
INTERNAL_DEBUG=1 npm run build
node scripts/release-set.mjs pack R1 dist ../out/R1
node scripts/release-set.mjs verify ../out/R1
```

部署人员将 `../out/R1/public/` 交给静态站点，两处入口为 `index.html` 和 `desk.html`。`release.json` 与 `private/` 随内部交接保存。排障人员先核对交接清单，再使用 `node scripts/release-set.mjs sources ../out/R1 <公开脚本相对路径>` 查看本次发布的源码清单。故障单已有生产脚本路径及从 1 开始的行列时，用 `node scripts/release-set.mjs trace <交接目录> <公开脚本相对路径> <行> <列>` 核对私有源码位置。`dist/` 是构建中间目录。

内部值班员可用 `compare` 对比两次已校验的发布交接，清单分别显示同路径公开文件和私有映射的增删与变化。用 `locate` 在交接目录的上级目录按生产文件路径及 SHA-256 找候选版本。同一脚本可出现于多个版本，命令会返回所有匹配交接，供值班员结合故障来源核对。

值班员完成公开站点部署后，可用 `deploy` 登记一份指向该交接目录的发布回执。故障单用 `report` 登记实际部署回执、公开脚本及行列，再用 `resolve` 读取私有调试资料并保存定位结果。用一次独立的发布回执区分同一交接包在两个渠道的运行记录。

## 现场简报故障受控交班（单故障交班）

`scripts/release-set.mjs` 在整包发布交接之上新增了**按一张故障单**的受控交班，实现见 `scripts/handover.mjs`。交班资格只绑定简报原号对应的那一个公开脚本、行列与发布摘要，接班人只能取得这张单所需的私有源码坐标；不再需要把整套 `private/` 映射目录交出去，同批工作台（`index.html` / `assets/app-*.js`）的私有定位不会随简报交班外泄。工作台与简报的公开正文、静态服务和“公开目录不含映射/源码”的约束保持不变。

### 角色与身份

所有交班动作都用 `--as <账号>` 表明窗口身份（也可用 `DUTY_ACTOR` / `RELEASE_SET_ACTOR` / `ACTOR` 环境变量；缺省为 `duty`）。账号与资格上的绑定关系共同决定权限，常见账号名同时识别中文角色别名：

| 角色 | 约定账号 | 别名 | 权限 |
| --- | --- | --- | --- |
| 原值班人（原岗） | `duty` | `original`、`原值班人`、`值班员`、`原岗` | 登记联合交班、联合核准并交出位置、撤回临时交班、接回委派并重新确认 |
| 主管 | `supervisor` | `主管`、`manager` | 当班另行登记/撤回委派 |
| 继任者 | `successor` | `继任者`、`接班人` | 从获派原号发起办理、委派路线下独立领取位置与凭据；**不能代联合路线签核**，且永远不能打开工作台故障位置 |
| 授权查验人 | `checker` | `verifier`、`查验人`、`授权查验人` | 凭实发凭据核回简报原号（持有凭据即可校验，名册用于登记查验角色） |

可选名册：`node scripts/release-set.mjs ho-roster <值班档案目录> add <账号> verifier|original|supervisor|successor`，`ho-roster <root> list`。

### 固定场景：同次发布的两张故障

```bash
cd frontend
INTERNAL_DEBUG=1 npm run build            # 产出带 hidden sourcemap 的 dist/
node scripts/release-set.mjs pack R1 dist /tmp/lab/R1

ROOT=/tmp/lab/duty
node scripts/release-set.mjs deploy $ROOT dep-wb workbench  /tmp/lab/R1   # 工作台渠道（index.html）
node scripts/release-set.mjs deploy $ROOT dep-br bulletin   /tmp/lab/R1   # 简报渠道（desk.html）
# 行列用 trace/sourcemap 选取真实可映回源码的位置（哈希随构建内容而定）
node scripts/release-set.mjs report $ROOT INC-WB dep-wb assets/app-<hash>.js 31 36810
node scripts/release-set.mjs report $ROOT INC-BR dep-br assets/desk-<hash>.js 1 400
node scripts/release-set.mjs resolve $ROOT INC-WB           # 工作台单已办结
node scripts/release-set.mjs ho-roster $ROOT add checker verifier
```

`ho-list $ROOT` 是值班端总览：`INC-WB` 显示 `已办结`，`INC-BR` 显示交班状态；`ho-open $ROOT <原号> --as <账号>` 让不同账号分别打开原号，返回按身份投影的资格、尝试与交付。

### 同一简报原号的两种交班资格

```bash
# 路线 A：原值班人联合复核（原岗核准并交出位置，继任者只核回凭据）
node scripts/release-set.mjs ho-grant $ROOT INC-BR joint \
  --as duty --original duty --successor successor
#  -> HG-INC-BR-joint-1

# 路线 B：主管当班另行委派继任者独立办理（可在本班撤回）
node scripts/release-set.mjs ho-grant $ROOT INC-BR delegate \
  --as supervisor --supervisor supervisor --original duty --successor successor
#  -> HG-INC-BR-delegate-1
```

路线也支持第三个位置参数（`ho-grant $ROOT INC-BR joint ...`）或 `--route joint|delegate`；同一原号可同时持有两种资格，动作可用资格号或 `--route` 消歧。只为现场简报入口（构建产物中 `<title>` 含“简报”的 `desk.html`）登记交班；对 `INC-WB`（工作台 `index.html`）登记会被拒绝，继任者 `ho-open INC-WB --as successor` 同样被拒。

### 路线 A：联合复核

```bash
node scripts/release-set.mjs ho-start  $ROOT HG-INC-BR-joint-1 --as successor  # 值班端出现 dutyState="办理中"
node scripts/release-set.mjs ho-open   $ROOT INC-BR --as duty                 # 另一窗口可见“办理中”
node scripts/release-set.mjs ho-approve $ROOT HG-INC-BR-joint-1 --as successor # 拒绝：接班人不能代签
node scripts/release-set.mjs ho-approve $ROOT HG-INC-BR-joint-1 --as duty     # 原岗确认位置并交付
# 输出含 position（私有源码坐标）、credentialToken（hc1.<凭据号>.<密钥>）与完整 credential 收据
node scripts/release-set.mjs ho-verify $ROOT '<credentialToken>' --as checker # 核回 incidentId=INC-BR
```

交付只写 `handover/deliveries/` 与 `handover/credentials/`（`wx` 新建、不可改写），**不写 `resolved/INC-BR.json`**：接班人领到凭据时值班端不会收到办结提示。

联合路线也可能在“办理中、位置交付前”被另一窗口撤回临时交班：`ho-withdraw` 对 joint 资格只撤销继任者的临时办理窗口并中止其在途尝试（之后继任者不能重新 `ho-start`，更不能代签），但**位置交付权始终属于仍持原岗权限的原值班人**——原岗随后直接 `ho-approve` 即可核准交出，不需要接回。撤回事件与状态都留在资格档案里。

### 路线 B：主管委派、撤回与原岗接回

```bash
node scripts/release-set.mjs ho-start    $ROOT HG-INC-BR-delegate-1 --as successor  # 办理中
node scripts/release-set.mjs ho-withdraw $ROOT HG-INC-BR-delegate-1 --as supervisor \
  --reason "本班撤下委派"            # 另一窗口撤回；running 尝试置 aborted，未出具的位置停止交付
node scripts/release-set.mjs ho-deliver  $ROOT HG-INC-BR-delegate-1 --as successor # 拒绝：资格已撤回
node scripts/release-set.mjs ho-takeback $ROOT HG-INC-BR-delegate-1 --as successor # 拒绝：只有原岗能接回
node scripts/release-set.mjs ho-takeback $ROOT HG-INC-BR-delegate-1 --as duty      # 原岗接回
node scripts/release-set.mjs ho-deliver  $ROOT HG-INC-BR-delegate-1 --as successor # 拒绝：接回后须原岗重新确认
node scripts/release-set.mjs ho-confirm  $ROOT HG-INC-BR-delegate-1 --as duty      # 原岗重新确认本次交付
node scripts/release-set.mjs ho-verify   $ROOT '<新凭据令牌>' --as checker
```

若撤回发生在凭据已经出具之后（继任者已用有权账号领到实际定位凭据、值班端尚无办结提示），撤回只把资格置为 `withdrawn`，**已发凭据依然有效**：`ho-verify` 仍凭实发凭据核回 `INC-BR` 与同一位置，并回报 `withdrawnAfterIssue=true`。此后用旧资格再 `ho-deliver` / `ho-confirm` / `ho-start` 一律拒绝——不能用旧交班资格补发位置，也不能改写已出具结果（交付与凭据文件内容哈希保持不变，重复核验得到同一 `resultDigest`；篡改凭据文件会因 HMAC 验签失败被拒）。需要继续办理时由主管登记**新的资格号**（`--grant HG-...-renew-1`）。

### 凭据核验

`ho-verify <root> <凭据>` 的凭据可以是：

- 签发输出里的令牌 `hc1.<CRD 号>.<随机密钥>`；
- 凭据编号 `CRD-xxxxxxxxxxxx`（读 `handover/credentials/<号>.json`）；
- 接班人转交的凭据 JSON 文件路径（即签发输出中的 `credential` 对象落盘文件）。

凭据用值班档案内 `handover/secret.key`（首次使用自动生成，0600）对规范化载荷做 HMAC-SHA256 签名，并与不可变交付记录交叉核对；核验结果包含 `incidentId`（简报原号）、`route`、`position`、签发/接收账号与资格当时状态。

### 命令速查

| 命令（均在 `node scripts/release-set.mjs` 下） | 作用 |
| --- | --- |
| `ho-grant <root> <原号> [joint\|delegate] [--route …] --as <账号> --successor <账号> [--original <账号>] [--supervisor <账号>] [--grant <号>]` | 登记单故障交班资格 |
| `ho-start <root> <资格号\|原号> [--route …] --as <账号>` | 经办开始定位，状态进入“办理中” |
| `ho-open <root> <原号> [--as <账号>]` | 按账号权限打开原号与资格/交付投影 |
| `ho-approve <root> <joint 资格号\|原号> --as <原值班人>` | 联合路线：原岗核准并交出位置 |
| `ho-deliver <root> <delegate 资格号\|原号> --as <继任者>` | 委派路线：继任者独立领取位置凭据 |
| `ho-withdraw <root> <资格号\|原号> --as <账号> [--reason …]` | 撤回临时交班/撤下委派 |
| `ho-takeback <root> <delegate 资格号\|原号> --as <原值班人>` | 原岗接回已撤回的委派单 |
| `ho-confirm <root> <delegate 资格号\|原号> --as <原值班人>` | 接回后原岗重新确认本次交付 |
| `ho-verify <root> <令牌\|凭据号\|凭据文件> [--as <查验人>]` | 凭实发凭据核回简报原号 |
| `ho-list <root>` | 值班端总览两张故障状态 |
| `ho-roster <root> add\|list\|remove <账号> [角色…]` | 角色名册 |

`scripts/handover.mjs` 也可直接作为入口（`node scripts/handover.mjs ho-list <root>`），并导出全部领域函数（`createHandoverGrant`、`startHandling`、`approveJointDelivery`、`deliverDelegatedPosition`、`withdrawHandover`、`takeBackDelegation`、`confirmOriginalDelivery`、`openIncident`、`verifyCredential`、`listDutyBoard` 等）供测试或其他值班工具复用。等价别名包括 `handover`/`ho` 命名空间、`grant/start/open/show/approve/deliver/withdraw/takeback/confirm/verify-credential/board/roster` 以及部分中文动作名。

### 自检

`node scripts/handover-acceptance.mjs`（或 `npm run handover:check`）会现场执行 `INTERNAL_DEBUG` 构建、打包真实 R1、搭建工作台/简报两单，并把上面的完整叙述（两种资格、办理中撤回、联合撤回后原岗仍可核准与代签拒绝、委派撤回/接回/重确认、撤回前凭据、核回、工作台隔离、旧资格不可补发、结果不可改写、公开两入口在服且无映射）跑成 78 项断言；`npm test` 中的 `scripts/handover.test.mjs` 另有 10 项状态机单测。

档案布局：

```text
<值班档案目录>/
├── deployments/<回执号>.json      # 既有：渠道发布回执
├── incidents/<故障号>.json        # 既有：report 登记的原号与行列
├── resolved/<故障号>.json        # 既有：resolve 办结结果（工作台 INC-WB）
└── handover/
    ├── roster.json               # 可选角色名册
    ├── secret.key                # 凭据 HMAC 密钥（0600，自动生成）
    ├── events.jsonl              # 只追加审计事件
    ├── grants/<资格号>.json      # 交班资格聚合（状态机 + 尝试 + 交付摘要）
    ├── deliveries/<交付号>.json  # 不可变定位结果
    └── credentials/<凭据号>.json # 实发凭据收据（含令牌与签名）
```
