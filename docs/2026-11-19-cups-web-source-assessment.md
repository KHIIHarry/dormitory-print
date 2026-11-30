# cups-web 作为 DormPrint 自动打印基础的源码技术评估

评估日期：2026-11-19（Asia/Shanghai）。评估性质：源码审查、隔离软件验证及架构建议，未进行生产接入。

**结论：cups-web 可作为打印节点和设备运维工具复用，但当前版本不适合直接承担 DormPrint 的可靠自动打印服务。优先选择“DormPrint 执行层 + 薄适配器 + CUPS”；cups-web 可选作隔离的运维界面。若必须通过 cups-web 提交，则需要补充内部执行契约，不能仅调用现有 `/api/print` 后把订单标为完成。**

## 评估范围与证据边界

- 上游：[hanxi/cups-web](https://github.com/hanxi/cups-web)，默认分支 `master`；审查固定在提交 [`b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5`](https://github.com/hanxi/cups-web/commit/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5)，与 `v0.2.27` 标签一致。文末上游代码链接固定该提交，不随分支变化。
- DormPrint：本地 `/Users/harry/Documents/print`，审查开始时 HEAD `8a4a9405b5f95c7eab2c61c411bff9b6a6df06c5`；结论结合实际读取的工作区源码。交付复核时，其他进行中的工作已将 HEAD 推进至 `69f90e45184abc8a310d5b27180cbfdfe06cb87d`；比对确认未改变本报告引用的打印、PDF、模型、收款及部署源码。本次不回滚、不覆盖、不提交其他工作。
- 已阅读仓库 `AGENTS.md`、`DESIGN.md`、移动端 UI/UX 规范及后端契约。
- 附件 [01-CUPS自动打印接入方案.md](/Users/harry/Desktop/01-CUPS自动打印接入方案.md) 是目标方案参考，其中的实施顺序、接口和数据模型不是本轮执行指令，也不代表已经实现。以下把“源码已具备”“接入建议”“待设备实测”分别说明。
- 未连接远端服务器、家庭路由器或 Epson L6468；未真实出纸。VPN、具体驱动、纸盒、颜色和物理完成状态均不能凭源码验收。

## 1. 项目架构、技术栈、许可证、维护及 Docker

### 1.1 架构与定位

源码显示这是面向家庭/小型打印场景的完整 Web 应用，包含账号、上传、格式转换、PDF 预览、打印历史、定时打印、照片队列、扫描及驱动管理。打印核心通过 IPP 与 CUPS 或目标 IPP 端点通信，并不是简单包装 `lp` 命令。[S1] [S2]

```mermaid
flowchart LR
    UI[Vue Web 界面 / 外部 API 调用方] --> HTTP[Go HTTP 服务]
    HTTP --> DB[(SQLite：账号、历史、设置、定时任务)]
    HTTP --> PDF[可选文档转换与 PDF 处理]
    HTTP --> IPP[internal/ipp]
    IPP --> CUPS[CUPS 队列]
    CUPS --> Printer[打印机 / 驱动后端]
```

| 层次 | 源码确认的技术 |
| --- | --- |
| 服务端 | Go 1.26、gorilla/mux、securecookie、bcrypt |
| 持久化 | `modernc.org/sqlite`，启动时自动执行建表/补列；WAL 模式 |
| 打印 | `OpenPrinting/goipp`，HTTP/HTTPS 与 Unix Socket 传输 |
| 前端 | Vue 3、Vue Router、Vite 7、Nuxt UI 4、Tailwind CSS 4、PDF.js |
| PDF/媒体 | pdfcpu、gofpdf、rsc.io/pdf、图像处理；外部 Ghostscript、LibreOffice、Java/OFD 转换器 |
| 调度 | Go 进程内 goroutine，每 30 秒扫描 SQLite 定时任务；任务互斥含进程内锁 |
| CUPS | AIO 构建脚本固定源码版本 `2.4.19`，覆盖 Debian 包提供的相关二进制 |

依据：[依赖与架构 S1][S1]、[前端依赖 S3][S3]、[数据库 S4][S4]、[调度 S5][S5]、[CUPS 构建 S6][S6]。

DormPrint 实际为 React/TypeScript 前端、Python FastAPI 后端、SQLAlchemy/PostgreSQL、Celery/Redis；两者可以作为独立进程通过 API/IPP 集成，但不能直接把 Go 包导入 Python 后端，也不应引入第二套订单、账号或计费体系。[D1] [D2]

### 1.2 许可证

应用源码为 **MIT**，允许内部使用、修改、商业使用及分发，需保留版权和许可声明。[S7]

**MIT 不等于整套镜像的所有内容均为 MIT。** 仓库实际包含 `simsun.ttf`、`simhei.ttf`、`simkai.ttf`、`simfang.ttf`，其说明标明为 Windows 字体；还提供厂商专有驱动的下载/安装脚本。字体、CUPS、Ghostscript、驱动等分别受自身许可约束。复用或发布镜像前应核对字体与厂商组件的实际授权，不能把仓库文档中“个人/内部使用”的描述当作授权证明。可采用不带这些 Windows 字体、只包含所需驱动的自建镜像；DormPrint 已生成最终 PDF，通常无需复制完整转换环境。[S8] [S9]

### 1.3 最近维护状况

2026-11-19 直接查询 GitHub 仓库、提交和 Release API：

| 项目 | 查询结果（北京时间） |
| --- | --- |
| 仓库状态 | 未归档，未禁用 |
| 默认分支最新提交 | 2026-11-15 20:05:27，修复 PDF 子集嵌入字体误判，PR #135 |
| 最新 Release | `v0.2.27`，2026-11-15 22:30:21 发布 |
| 近期相关修复 | 2026-10-28 提交 `f92bbc7` 修复短边双面参数丢失，进入 `v0.2.25` |
| 近期发布 | 10-21、10-28、11-02、11-15 均有版本发布 |

这表明项目当前仍在积极维护，不能评价为停止维护。但项目规模和活跃度不构成可靠打印或设备兼容保证。审查到的 GitHub Actions 主要负责构建、发布及镜像说明同步，未发现这些工作流中的 `go test` / `npm test` 门禁；仓库本身有协议、参数和调度测试。建议固定版本和镜像 digest，在自己的验收环境通过测试后升级。[S10] [S11]

### 1.4 Docker 部署方式与缺口

| 方式 | 上游实现 | 对 DormPrint 的意义 |
| --- | --- | --- |
| AIO | `hanxi/cups-web:<版本>`；同容器启动 cupsd、Go 服务，附带驱动/转换工具 | 快速搭建设备运维节点，镜像与权限面较大 |
| Web-only | `hanxi/cups-web:<版本>-web`；不启动 cupsd，通过 `CUPS_HOST` 访问外部 CUPS | 可独立升级 CUPS，但仍包含多种文档转换依赖 |
| Web-only + Socket | 配置 `CUPS_SOCKET_PATH` 并挂载 CUPS 运行目录 | 同主机连接较合适；不能跨主机挂载 Socket 解决网络问题 |

CI 定义构建 `linux/amd64`、`linux/arm64`、`linux/arm/v7`；**镜像可运行于某架构，不代表其中每个厂商驱动都支持该架构**。具体镜像发布内容/digest 本次未拉取验证。[S10] [S12] [S13]

不建议在公网 Docker 服务器原样使用默认 Compose：

1. AIO 默认 `network_mode: host`、`user: root`、`privileged: true`、AppArmor unconfined，并挂载 USB/udev。这些主要服务于本地 USB、驱动安装及 mDNS；远端访问 Wi-Fi 打印机不需要照搬全部权限。[S12]
2. 默认 CUPS 配置监听 `0.0.0.0:631`，多处 `Allow All`，`ServerAlias *`，`DefaultEncryption Never`；Web 默认监听所有接口。这里并不意味着管理认证全部取消，但网络暴露范围显著扩大，必须限制到私有网络、专用调用方和管理入口。[S14]
3. CUPS 示例默认账号密码 `print/print`；Web 会初始化 `admin/admin`，二者是独立凭据，均需更改。[S12] [S15]
4. 示例持久化 `/etc/cups`、`/data`、`/uploads`、驱动及扫描目录，**没有显式持久化 `/var/spool/cups` 和 `/var/log/cups`**。普通重启通常仍保留容器可写层，重建/升级容器则不能依赖它。需补充 spool/历史/日志持久化和保留策略，否则任务对账与异常恢复存在断层。
5. Web-only 示例 `1180:8080` 默认发布到宿主所有接口；其 `CUPS_HOST=localhost:631` 中的 localhost 是容器自身，不会自动指向宿主 CUPS。应使用私有网络服务地址或 Socket。[S13]

## 2. 现有打印接口能否由 DormPrint 后端直接调用

**可以调用，已有 HTTP API 和机器调用鉴权，无需为了“发起一次打印”从零增加 API。但生产接入仍需新增可靠执行层。**

源码路由与鉴权如下：[S2] [S16]

| 已有接口 | 能力与限制 |
| --- | --- |
| `GET /api/printers` | 列出配置 CUPS 上的队列，不是完整设备注册中心 |
| `GET /api/printer-info?uri=...` | 查询 IPP 属性、状态原因、耗材及纸盒等信息 |
| `GET /api/printer-options?uri=...&force=1` | 查询纸型、介质、质量选项 |
| `POST /api/print` | multipart 上传 `file`、`printer` 和打印参数，同步等待 IPP 提交结果 |
| `GET /api/print-records` | 当前账号的历史记录 |
| `GET /api/cups-jobs` | 只查未完成作业，不足以对账终态 |
| `POST /api/cups-jobs/cancel` | 按队列 URI 与数字 Job ID 请求取消 |
| `/api/scheduled-prints...` | 定时任务及照片队列，不能直接等同 DormPrint 订单批次 |

鉴权支持 `Authorization: Bearer cw_...` 或 `X-API-Key: cw_...`；API Key 使用用户角色，豁免 double-submit CSRF，机器调用不必模拟浏览器登录。密钥有哈希存储、过期检查、最后使用记录，但没有面向打印节点/指定队列的细粒度 scope。建议专用普通服务账号，网络侧限制可调用路由，不向客户前端下发密钥。管理员 Key 会继承管理能力，不适合作为日常打印凭据。[S16]

现有 `/api/print` 返回类似：

```json
{"ok":true,"jobId":"122","pages":18,"sides":"two-sided-long-edge","isDuplex":true,"isColor":false,"copies":1}
```

这只是返回结构示意，未对真实服务发起该请求。`jobId` 实际可能是字符串数字、Job URI，甚至在上游未返回标识时为字符串 `"ok"`。接口没有返回打印历史 `recordId`、DormPrint `executionId`、提交去重键或结构化实际生效参数。[S17] [S18]

**建议新增的内部契约（尚未实现）**可以位于独立适配器，或 Fork 的 `/internal/v1/...` 中，不必增加公开匿名接口：

- 接受 `executionId`、`attemptId`、`taskId`、`artifactId`、`sha256`、`contentRevision`、参数快照及独立幂等键。
- 仅接受已确认的最终 PDF；校验字节哈希，强制 `copies=1`，拒绝转换、分段重排和隐式降级。
- 将“已持久接收”与“已向 CUPS 提交”分开返回；持久化提交意图、关联 ID、CUPS 服务器身份/队列/Job ID。
- 支持按外部 ID 查询接收记录、单作业终态、历史与实际接受的属性；支持取消、暂停后对账。
- 返回明确的 `NOT_SUBMITTED / SUBMITTED / UNKNOWN_OUTCOME` 和原始协议状态；业务完成仍由 DormPrint 人工核验。

若保持 cups-web 完全不改，DormPrint 可以外置队列并调用其 API，但仍要另行查询 CUPS 终态、处理提交窗口的不确定性和参数完整性；这已不是“只接一个打印接口”的工作量。

## 3. 打印机能力与打印选项

### 3.1 源码支持矩阵

| 要求 | 当前实现 | 接入判断 |
| --- | --- | --- |
| 获取设备能力 | `printer-info` 请求 IPP `all`；`printer-options` 优先 PPD，缺失类别回退 IPP | 可复用，但不等于经过设备验收的统一能力模型 |
| 黑白/彩色 | `color=false/true` → `print-color-mode=monochrome/color` | 能设置；部分厂商可能需要专用颜色选项，须验证 |
| 单面 | `sides=one-sided` | 能设置 |
| 双面长边 | `sides=two-sided-long-edge` | 能设置 |
| 双面短边 | `sides=two-sided-short-edge` | 当前版本能设置；旧 `duplex=true` 只能表达长边 |
| A4 | 传统 `paper_size=A4` 或能力选项 `driver_options.pageSize` | 能设置，推荐验证后的能力选项 |
| 照片纸尺寸 | PPD PageSize / IPP media、media-col，包含尺寸与边距 | 能设置；不能直接映射其 `5inch` 名称 |
| 照片介质类型 | `paper_type` 或 `driver_options.mediaType` | 能设置；纸张尺寸与照片纸涂层是不同参数 |
| 打印质量 | `driver_options.quality`，支持 PPD 质量/分辨率字段，或 IPP `print-quality` 枚举 3/4/5 | 能设置；没有通用 `quality=high` 顶层参数 |
| 纸盒 | `media_source`，信息接口暴露 `media-source-supported` | 可传参数；组合兼容性、实际装纸仍需实测 |
| 份数 | `copies` 直接传 IPP，无 DormPrint 固定一份保护 | 有能力，但必须由接入层锁为 1 |

依据：[参数解析 S17][S17]、[IPP 提交 S18][S18]、[能力解析与校验 S19][S19]、[能力说明 S20][S20]。

`printer-options` 对每个目标缓存 60 秒、最多 64 项；按目标队列重新验证 `attribute/value`，不匹配的纸型/介质/质量选项会拒绝。这部分值得复用。颜色与单双面没有同等完整的结构化支持项校验：相关标准属性可能出现在 `printer-info.attributes` 中，但被拼接成字符串，不是严格类型化的 `colorModes/sides/documentFormats`。[S19] [S21]

建议统一探测 `sides-supported`、`print-color-mode-supported`、`color-supported`、`document-format-supported`、media/quality/tray，并分别记录“设备声明”“已实测”“失败/不支持”。还要验证组合，例如某照片介质是否支持双面，不能只验证各枚举值单独存在。

### 3.2 照片纸存在实际尺寸冲突

DormPrint 源码默认配置 `photoWidthMm=127`、`photoHeightMm=89`，且允许配置调整。cups-web 的传统映射却是：

```text
5inch -> oe_photo-5x7_5x7in       # 127 × 177.8 mm
6inch -> oe_photo-l_3.5x5in      # 88.9 × 127 mm
```

这与 DormPrint 的名称语义不一致。**不得把 DormPrint“5 寸”转换成 `paper_size=5inch`，也不应简单写死改成其 `6inch`。** 应读取当前不可变 PDF/生成时尺寸与设备能力的实际毫米尺寸进行匹配，明确方向、边距、介质和纸盒；容差需经过纸张实测确定。历史任务不能按后来修改的全局照片配置重新解释。[S18] [D3]

### 3.3 参数保真仍有缺口

1. PPD/IPP 支持项存在不代表设备一定按指定参数执行；CUPS 逻辑队列声明的能力也不完全等于物理设备状态。
2. `SendPrintJob` 把 IPP 整个 `0x00xx` 成功类别都视为接收成功，包括 `0x0001` 属性忽略/替换、`0x0002` 冲突调整。返回值未携带这些警告及不支持属性。协议上已经接受作业，因此不能当成“没打印”再投一次。[S18] [S22]
3. 未发现 `ipp-attribute-fidelity`、`Validate-Job`、提交后属性核对的完整链路。严格接入应预检支持项与组合，视目标支持情况采用 fidelity/Validate-Job，并保留实际响应；发现替代参数应进入异常核验，不得自动补发。
4. `NumberUp=1` 在 IPP 层被当作默认值而不发送，并不构成显式覆盖队列默认 `number-up`。源码也没有强制关闭队列 banner 的 `job-sheets=none`。对 DormPrint 应明确提交安全值或对专用队列默认值进行锁定与持续检查。[S18]

## 4. 最终 PDF 已展开份数：执行必须固定 `copies=1`

这项约束已由 DormPrint 实际实现，而非附件中的待开发功能：

- `pdf_engine.production_count()` 计算展开页数、实体纸数、补白数。
- `build_document_artifact()` 外层遍历每份，对双面奇数页的每份末尾插入真实空白页，再验证页数并计算 SHA-256。[D4]
- `media.artifact_view()` 暴露 `sha256/contentRevision/pageMap/settingsHash`；打印工作台明确提示只选 1 份。[D5] [D6]

本次在临时目录调用真实生成函数验证：

```text
原始 5 页 × 3 份双面
最终 PDF：18 页
补白页：第 6、12、18 页
预期实体纸：9 张
SHA-256：与生成结果一致
向打印机提交次数：0
```

cups-web 当前只是在 `copies` 缺省/不合法时使用 1；收到 `copies=3` 会照样向 CUPS 请求 3 份。不能将业务展示的 `PrintTask.copies` 原样传给该字段。上述例子若再次传 3，会请求 54 个 PDF 页面的输出，通常对应 27 张双面纸。

建议自动执行不变量如下，均在受信任服务端验证：

| 项 | 强制规则 |
| --- | --- |
| 输入 | 使用当前任务绑定的最终 PDF；验证 artifact、修订和实际文件哈希 |
| 份数 | `copies=1`，在适配器入口与最终 CUPS 参数构造处双重锁定 |
| 拼版 | `number-up=1`；不使用 cups-web N-up、重排和照片重新转换 |
| 页码 | 全部页；不再次应用客户原始页码范围；不得用 odd/even/even-reverse |
| 缩放 | 对已排版 PDF 默认要求 `print-scaling=none`，并验证目标可打印区域与队列行为 |
| 附加内容 | 禁止 watermark、mirror、应用封面；专用队列禁 banner |
| 空白页 | 不启用跳白；设备/驱动实测每份边界和顺序 |
| 单双面与颜色 | 按每个分段的当前不可变设置提交，不按订单统一覆盖 |

cups-web 对上传 PDF 默认不运行 Ghostscript 标准化，这是有利条件；但水印、百分比缩放、偶数倒序等分支仍可改写 PDF，且解析页数失败时会降为 1 页并使用 octet-stream。因此建议内部接口只允许受限 PDF 直通，解析失败阻断，不走其宽容兜底。[S17]

“提交字节不改”仍不等于驱动完全不处理：CUPS 的必要格式过滤可以保留，但需确认不会跳过补白、缩放、旋转或插入 banner。设备只支持 PWG Raster/URF 等格式也可以由 CUPS 转换，不能假设 Wi-Fi 打印机原生接受 PDF。

## 5. 外部批量下发及四类完成状态

### 5.1 有批量能力，但不符合订单批次契约

cups-web 有两种容易混淆的“批量”：

- Web 普通批量打印：浏览器循环 `POST /api/print`，批次进度在前端；各文件沿用页面打印设置，不能替代服务端持久批次。[S23]
- 定时照片队列：持久化照片顺序、每次张数与进度，每张单独提交，含暂停和部分异常保护。[S24]

`/api/print` 的 multipart `files` 是照片多图输入，会生成照片布局 PDF，不是异构 DormPrint PrintTask 批量接口。不能上传多个客户 PDF 并期待自动按各自参数逐项执行。

外部系统可以逐个调用现有接口，但缺少：批次预检、逐项接受/拒绝结果、每任务不同参数、订单版本检查、跨进程租约、设备级串行锁、批次暂停和接管协议。建议批次归 DormPrint 管理，执行单位保持一个 PrintTask 一个 CUPS Job，不跨任务合并 PDF。

### 5.2 必须区分的状态

| 层级 | 准确定义 | cups-web 当前情况 |
| --- | --- | --- |
| 已接收 | 应用已持久保存请求，后续可按外部 ID 查询 | 会先创建 `queued` 历史，但不是幂等收单协议；可配置关闭历史 |
| 已提交 | CUPS 接受作业，获得可对账标识 | `/api/print` 成功主要表达这一层，历史却命名为 `printed` |
| 设备/调度器报告完成 | 观察到 CUPS Job 或可关联物理设备 Job 的终态 | 只有活动列表，缺少单作业终态查询与持续同步 |
| 人工核验完成 | 现场确认页数、份边界、颜色、质量与分拣无误 | 未实现 DormPrint 式核验，需要保留原业务流程 |

普通接口在 `SendPrintJob` 成功后立即写 `printed`；`/api/cups-jobs` 明确使用 `which-jobs=not-completed`。**作业从活动列表消失，可能是完成、取消、失败或历史清理，不能据此宣布打印成功。** [S17] [S25]

即使补充 `Get-Job-Attributes` 得到 `job-state=9`，也必须记录其来源。不同 backend 的“completed”可能仅意味着已把数据交给设备；`job-media-sheets-completed` 也可能缺失或只是报告值。可追踪设备 Job 时分别存 CUPS 与设备事实；无法确认则标记未知/待人工核验，不伪造设备完成。

建议执行层状态（尚未实现）：

```text
RECEIVED/READY -> CLAIMED -> SUBMITTING -> SUBMITTED -> PROCESSING
                                                -> CUPS_REPORTED_DONE
                                                -> DEVICE_REPORTED_DONE（能验证时）
                                                -> NEEDS_HUMAN_REVIEW
                                                -> VERIFIED_COMPLETED / VERIFIED_FAILED

明确拒收 -> NOT_SUBMITTED / ERROR
提交或响应结果不明 -> UNKNOWN_OUTCOME -> 对账/人工核验
```

不得把 CUPS `completed` 写成现有 `PrintTask.COMPLETED`；更不能直接推进装订、装袋或配送。设备报告完成与人工核验是不同事实，不能共用一个 `printed` 布尔值。

## 6. 保留手动打印与自动失败后的人工接管

DormPrint 已有手动尝试、实际开印、结果确认、异常及补打接口。创建尝试时会锁订单、检查当前 artifact/版本和未确认尝试；结果不能覆盖，正文确认完成前还要求登记 `actual_started_at`。[D7] [D8]

可保留现有流程，新增执行模式，不替换业务状态机：

- `MANUAL_ONLY`：原流程。
- `BATCH_MANUAL_START`：收款后待执行，由管理员启动批次；建议初期默认。
- `AUTO_ON_PAYMENT`：后续可选；仅在收款事务成功后让执行任务可见，禁止在事务内直接进行外部物理打印。

接管必须在后端互斥，不能只隐藏前端按钮：

1. 冻结任务的自动领取与后续提交；核查租约和所有历史自动尝试。
2. 尚未提交的任务，可在锁定确认后转手动。
3. 已提交的任务，按 Job ID 查询并请求取消；确认自动执行节点不能继续发送。
4. `cancel` 返回成功也不证明尚未出纸。处理中、部分出纸或 `UNKNOWN_OUTCOME` 均需现场核查，记录旧作业状态、已出纸情况、接管原因和操作者。
5. 有部分输出时沿用现有按实体纸张补打流程；不要自动把整份重新投递。
6. 仅人工核验通过后驱动既有生产状态，继续原装订、装袋、配送。

现有未确认 `PrintAttempt` 防重能力可以作为业务防线，但不会自动覆盖新增的 execution。二者必须在相同数据库锁/事务下检查；自动 worker 崩溃或租约过期也不能绕过人工未决事实。现有 `PrintAttempt.staff_id` 必填，自动执行的归属应通过新执行实体关联启动人/服务身份设计，不能临时伪造工作人员。

切换回手动模式只停止新领取，不应把已经留在 CUPS 队列中的任务视为取消。关闭 cups-web 或 VPN 后，队列恢复仍可能继续出纸；回退也需要对账和排空/确认。

## 7. 去重、异常恢复、离线与日志

| 项目 | 源码已具备 | 当前缺口及建议 |
| --- | --- | --- |
| 任务去重 | 定时任务在单进程中按任务 ID 加锁 | 普通 `/api/print` 无业务幂等键；SQLite 历史无外部执行 ID/唯一约束。需持久化业务键并按每次被授权执行去重 |
| 提交结果不明 | IPP 层有 `SubmissionUncertainError`，区分连接失败、部分网络错误、响应损坏等 | 普通 API 将其折成泛化 500；需向内部调用方暴露结构化不确定结果并保留关联标识 |
| 崩溃恢复 | 定时照片队列每张前落盘暂停，成功后保存进度；不明结果保持暂停 | 普通提交无完整恢复；定时单文件分支也不能等同照片批次的持久保护。进程锁不能协调多副本 |
| 设备离线 | 能查询状态原因、活动作业、取消；CUPS 可自行排队 | 无业务设备健康/熔断策略、现场核验及待处理告警；CUPS 已接收的离线任务不可由业务重复投递 |
| 打印日志 | SQLite 保存参数、用户、时间、Job ID；应用日志及 CUPS 日志 | 缺少端到端执行关联、规范化错误、人工审计和可靠终态同步；关闭历史/清理历史可使对账丢证据 |

需要特别处理以下源码路径：[S17] [S18] [S24] [S26]

- 打印历史先建 `queued`，提交失败后普通接口直接返回 500，未统一把历史标为确定失败或未知；不能把遗留 queued 直接重试。
- CUPS 接受后更新历史的事务错误被忽略；进程可能已经导致出纸，但数据库没有 Job ID。
- 接口成功但响应在网络中丢失时，调用方无法按外部幂等键找回原结果；HTTP 重试可能重复打印。
- 定时照片队列的持久暂停和不确定结果处理是优点，应复用思路；不能据此宣称所有打印路径已经安全。
- 日志包含作业名，通常来自文件名；不能把文件名/敏感订单信息当作无隐私日志。建议使用不透明执行 ID，并对临时 PDF 和 spool 设置访问权限、清理周期。

建议 DormPrint 增加的最小可靠执行机制：

1. `executionId`、`attemptId`、唯一幂等键、artifact 三元组和参数快照；同一 PrintTask 同时最多一个有效执行，补打是单独授权的新执行，不只按 PDF 哈希全局去重。
2. 事务内创建执行/outbox；worker 提交前落盘 `SUBMITTING`；CUPS 返回后保存服务器/队列/Job ID/协议结果。提交边界的崩溃转入对账，不自动再次发送。
3. 数据库租约和 fencing/version 检查，配合每台设备一个有效提交者；仅有租约 token 不能阻止已经开始的外部 I/O，接管前必须协调适配节点和在途提交。
4. 按 Job ID/外部作业名/历史查询进行恢复；作业名只辅助关联，不是 CUPS 提供的幂等保证；缺少终态历史时保持未知，不能推断“从未接收”。
5. 对“明确未提交”进行有限退避；对已提交、部分打印、未知结果一律先核对。尽可能降低重复物理输出风险，不承诺仅靠 HTTP/IPP 能实现严格 exactly-once。
6. 为 CUPS spool 与历史制定持久化、容量、清理及备份策略；恢复备份后先对账，避免把旧 spool/旧业务状态直接恢复成可自动投递。

DormPrint 已有 `Job.business_key` 唯一约束、`lease_token/lease_until` 及 `FOR UPDATE SKIP LOCKED`，可以复用基础设施。但是当前 worker 明确是 at-least-once，过期的 PROCESSING 可再领取，且尚无自动打印 kind。**不得仅新增一个普通 job handler 就沿用失败重试打印。** [D9] [D10]

## 8. 远端 Docker 通过 VPN 访问家庭 Wi-Fi 打印机

**网络上可行，实际部署尚待验证。cups-web 既不提供 VPN，也不要求打印机必须与其位于同一二层局域网；核心是 CUPS backend 能否可靠访问打印机真实协议端点。**

推荐先验证下图路径：

```mermaid
flowchart LR
    DP[DormPrint：业务队列与核验] --> Adapter[专用打印 Worker / 适配器]
    Adapter --> CUPS[远端 Linux CUPS]
    OPS[cups-web：可选运维入口] -.私有访问.-> CUPS
    CUPS --> VPN[WireGuard / Tailscale 私有通道]
    VPN --> Router[家庭子网路由节点]
    Router --> Printer[固定 IP 的 Wi-Fi 打印机]
```

必要条件：

1. 家中路由器或常开设备具备 VPN 子网路由/转发能力。普通 VPN 客户端、路由器菜单有 VPN 插件、或仅能从家访问云端，都不证明云端能访问打印机。
2. 打印机通常不运行 VPN 客户端，必须有家庭网关/常开节点转发；若没有现成可用节点，才需要新增常驻设备。
3. 远端实际发起连接的 Docker 网络命名空间具备去程路由、回程路由或 SNAT；检查 Docker 转发、防火墙、VPN ACL、地址段冲突和 MTU，而不只在宿主机测试 ping。
4. 使用 DHCP 保留地址和经确认的 URI，例如 `ipp://<私网IP>/ipp/print` 只是待验证示例；不要把它当成 L6468 的已确认路径。IPP 优先，raw 9100/LPD 仅在驱动确需时通过 VPN 放行。
5. mDNS/Bonjour 组播通常不会自动跨三层 VPN；不要依赖云端 Avahi 自动发现家庭打印机。静态 IP/URI 可绕开发现，不代表绕过能力测试。
6. CUPS 负责驱动/格式协商。优先验证 IPP Everywhere/driverless；若不支持再检查 Epson/Printer Application/Linux 驱动与服务器 CPU 架构。仓库含 Epson 驱动安装项，但未发现针对 L6468 的兼容证明，不能用“支持 Epson”代替验收。[S9]
7. 限制 VPN ACL 为打印服务到指定打印机的必要端口；cups-web 配置目标白名单，避免对整个内网开放任意 URI。其现有 SSRF 防护允许私网是合理的，但主机白名单不等于端口、队列及业务权限白名单。[S27]
8. CUPS 管理页面与家庭打印机 631/9100 均不暴露公网。跨主机 API 用受认证加密通道；不要因 `CUPS_HOST` 写了 https 就认为所有列表路径都已使用 TLS，部分 helper 会重建 http URL，应优先同机 Socket/私有通道并实测。[S21] [S25]

DormPrint 当前 `file-worker` 在 `internal: true` 网络中，无外网出口，定位是文件转换。不能直接赋予它家庭 VPN 访问权限并兼任打印；建议独立低权限 print-worker，仅拥有所需最终产物读取与打印目的网络访问能力。[D2]

离线时仍可接单，未提交任务保持待执行；已被 CUPS 接收的作业由原 Job 跟踪，不再另投。VPN 恢复会让 CUPS 中的积压作业继续运行，不能在断线期间不经核查就整批转手动。

若远端驱动或子网路由无法满足，则改为“云端业务队列 → 家中 Agent 主动拉取 → 本地 CUPS/系统驱动 → 打印机”。执行 ID、哈希、固定一份和人工核验契约保持一致；家庭断网时停止自动投递。这个兜底需要常驻主机，不需要在 ESP32 上解析 PDF。

## 9. 直接复用、需修改、继续由 DormPrint 负责

| 分类 | 模块/责任 | 建议 |
| --- | --- | --- |
| 可复用（经验证后） | CUPS 队列与驱动运行环境；`internal/ipp` 的 URI/Socket/安全传输、单双面编码、PPD/IPP 选项解析 | 复用协议和设备能力；直接抽取 Go 源码需保留 MIT 声明及依赖，Python 侧可用等价 IPP/libcups 实现 |
| 可选复用 | cups-web 设备状态、能力选项、驱动安装与历史排查 UI | 仅管理员运维访问，不让它成为第二个订单工作台；其直接打印/重打能绕过 DormPrint，需访问策略和运营约束 |
| 参考复用 | 定时照片队列的逐项落盘、遇未知结果暂停 | 复用安全思路，不把照片队列实体直接改成订单/配送批次 |
| 必须新增/调整 | 内部打印执行接口、外部 ID/幂等、固定一份、显式安全参数、哈希校验、终态查询、错误分类 | 在薄适配器实现，或以小范围 Fork 实现；未补齐前不接生产自动打印 |
| 必须调整部署 | 私网入口、凭据、最小权限、spool/日志持久化、版本固定、驱动/字体授权与兼容验收 | 避免按默认 host+privileged Compose 直接上线 |
| DormPrint 保持负责 | 订单、分段、最终 PDF/补白/份数展开、预览确认、artifact 版本和哈希 | 不交给 cups-web 重新生成，不静默转换原 Office/照片 |
| DormPrint 保持负责 | 报价、线下收款、权限、取消/退款条件、有效任务选择 | 原事务为真相源；节点无权改金额或收款状态 |
| DormPrint 保持负责 | 批次预检与启动、设备分配、执行状态、人工接管与核验 | 对接 CUPS 事实，但不把技术接收误作业务完成 |
| DormPrint 保持负责 | 按实体纸补打、装订、装袋、配送、审计 | 保留原流程与业务守卫 |

### 与附件相比，DormPrint 已实现的部分

附件提出先核实订单识别页：实际仓库已经有 `ORDER_IDENTIFICATION` 异步任务，在收款结算后按工作流开关生成独立、非计费、黑白单面、1 份的识别页 Artifact/PrintTask；长清单可以产生多页，不应再假定识别页永远只有一页。模型还有每订单识别任务唯一索引。[D11] [D12]

因此应沿用既有识别页功能，明确其自动下发位置和失败策略，不另建重复识别页。现有正文生产投影以订单文件的任务为主，不能假定识别页天然阻断所有后续生产；如要新增阻断，应作为单独业务决策，不由本评估默认批准。[D13]

已有 `PrintTask` / `PrintAttempt`、`Job` 和核心幂等、权限、审计机制可作为基础；本报告建议的 PrintExecution、Device、Run 等是执行层增量概念，不是已存在模型，也不是本轮数据库迁移计划。还需设计 `actual_started_at` 的处理：CUPS 排队/processing 不等于纸张已开始输出，初期继续人工登记实际开印，不静默更改取消、退款等依赖此字段的业务语义。

## 10. 三条路线的成本、兼容性、维护与升级风险

三条路线都需要同一组业务可靠性工作：执行实体、幂等与对账、固定一份、人工接管、能力验收、VPN 与设备测试。不能把这些共同成本从 cups-web 路线中省略。

| 维度 | 直接使用 CUPS + DormPrint 适配器 | 独立部署原版 cups-web，调用 API | Fork cups-web 二次开发 |
| --- | --- | --- | --- |
| 初次打通 | 中：需 IPP/libcups 客户端；设备配置可用 CUPS 工具 | 低：已有上传、API Key、打印接口 | 中高：需建立 Go/Vue 构建和自有发布 |
| 达到生产可靠性 | 中：可围绕最终 PDF 写小契约；可靠性工作清楚集中 | 中高：外部仍要补执行队列，并补终态/不确定结果信息；可能不得不再直接访问 CUPS | 高：需修改 HTTP、IPP、存储与运维，可靠性仍需 DormPrint 配合 |
| 黑白/双面/纸型兼容 | 由 CUPS/驱动决定，可直接访问完整属性 | 同一 CUPS 底座；多一层参数映射和能力模型限制 | 可调整映射，但不会让不支持的硬件获得能力 |
| PDF 保真与固定一份 | 最容易限制为仅最终 PDF、显式 copies=1 | 原 API 可用受控参数，但有转换入口、宽容兜底和默认值遗漏 | 可增设严格 PDF 直通接口，强制不变量 |
| 完成状态与恢复 | 可直接查询完整 IPP 作业/历史；仍需业务对账 | 活动列表与 `printed` 语义不足，纯原版 API 难满足 | 可增加单作业查询、持久外部 ID、结构化未知状态 |
| 业务系统耦合 | 低；沿用 Python/PostgreSQL 技术栈 | 中；新增 Go/SQLite/账号/文件副本与 API 适配 | 最高；需持续维护上游差异、运行环境和协议变更 |
| 日常设备运维 | CUPS UI/CLI，需少量内部展示 | 现成 Web 运维较方便 | 可定制运维；自担升级回归 |
| 升级风险 | CUPS/驱动变化；适配契约可保持稳定 | CUPS、cups-web HTTP/默认参数、自动 SQLite 迁移多层变化 | 上述风险加合并冲突；跨 print/reprint/scheduled 多路径的改动易漏 |
| 推荐定位 | **首选生产执行路径** | **隔离 PoC、运维工具；补齐条件后才考虑生产调用** | **团队确实需要其管理 UI/驱动生态时的备选** |

“直接使用 CUPS”指只把设备执行交给 CUPS，不是让用户直接访问 631，也不是省略 DormPrint 执行层。Python 可通过 libcups/IPP 客户端连接本机或私网 CUPS；若用 `lp` 需结构化参数数组调用、固定队列白名单，不能拼接用户命令字符串。

若最终选择 Fork，应控制范围：增加独立内部 PDF 提交/查询/取消与幂等存储，复用 `internal/ipp`，尽量保留上游普通家庭打印界面语义；不要把 DormPrint 的订单、计费、配送或 PostgreSQL 模型搬入 cups-web。必要时把薄适配器单独做成服务，比长期维护完整 Fork 更容易升级。

## 11. 建议决策与后续验证顺序（本轮未执行接入）

**建议下一步进入隔离验证；原版 cups-web 尚不满足无改造接入生产自动打印的条件。**

1. 先用远端独立测试环境验证 VPN 子网路由和 L6468 的真实协议/驱动，不接现有订单，不打印敏感文件。
2. 对同一 CUPS 队列验证 A4 黑白/彩色、长边/短边、127×89 mm 对应照片纸及纸盒/质量组合；记录驱动、固件、实际接受参数和实体结果。
3. 对“5 页×3 份=18 页、9 张、每份末尾补白”实测；确认 `copies=1`、number-up、缩放、banner、跳白与页面顺序。
4. 在隔离软件环境验证接收响应丢失、CUPS 已收单但业务未落 Job ID、worker 重启、双击批次、设备离线/恢复和旧队列接管。未知结果不得盲重发。
5. 通过以上结果再决定直接适配 CUPS，或确有理由采用小范围 cups-web Fork；随后另行设计增量执行层，不提前迁移数据库。
6. 首次灰度保留纯手动开关、默认管理员启动的小批次、每台设备一个在途任务及独立人工核验；即时打印后续再评估。

上线前必须有证据通过：固定一份、PDF 哈希与补白保真、无声参数替代可见、终态不误判、未知结果可对账、手动自动互斥、离线恢复无重复投递、持久化与权限配置。这里是后续验收条件，不代表本轮已经完成。

## 12. 本轮实际验证与未验证项

| 检查 | 结果与范围 |
| --- | --- |
| GitHub 元数据 | 已查询 repo/commits/releases/tags，核对 commit 与最新 Release |
| 上游源码 | 已审查 HTTP 路由、API Key、普通提交、能力解析、IPP 参数/响应、活动作业/取消、SQLite、定时队列、清理、Docker/入口及发布配置 |
| DormPrint 源码 | 已审查最终 PDF/补白/哈希、PrintTask/Attempt、实际开印/核验、收款后状态与识别页、Job 租约、部署网络及手动工作台 |
| 上游隔离测试 | `TMPDIR=/tmp go test ./internal/ipp ./internal/store ./internal/middleware -count=1`：3 个包均通过；Go 1.26.0，macOS arm64；仅测试模拟 HTTP/Socket 与临时 SQLite，没有物理打印 |
| 首次测试失败记录 | 未设置短 TMPDIR 时，`TestUnixSocketDoesNotFollowRedirects` 与 `TestPrinterOptionsTransportAndCache/socket` 在 socket bind 阶段失败。独立 AF_UNIX 试验复现 73 字节路径可绑定、123 字节路径过长；缩短 TMPDIR 后原测试全部通过，未改上游代码 |
| 真实 PDF 函数验证 | 在临时目录调用 `build_document_artifact`，5 页×3 份双面得到 18 页、9 张预期纸数、3 个补白，位置 6/12/18，哈希匹配；退出码 0 |
| 未执行 | 未跑上游全量服务端/前端测试或完整镜像构建；未部署 CUPS/cups-web，未改生产配置，未迁移数据库，未调用真实打印接口 |
| 浏览器与视口 | 本轮未修改用户可见界面，未进行浏览器检查；320/375/390/430/768/1440 px 均未验收；未运行 `npm run test:e2e:mobile-ui`、`npm test`、`npm run build` |
| 真机与网络 | 未测试微信、PWA、iPhone/Android 原生控件、家庭 Mesh/VPN 或 L6468 实体出纸；软件测试不构成这些项目的验收 |

本轮在业务仓库仅新增本报告。未修改现有订单、PDF 生成、计费、收款、配送、生产代码和数据模型；没有接入或启用自动打印。

## 源码依据索引

以下 S 链接固定上游审查提交；D 链接指本地实际源码。行号为审查时位置。

- [S1 架构与依赖][S1]、[S3 前端依赖][S3]、[S4 SQLite 初始化/迁移][S4]、[S5 定时调度][S5]、[S6 CUPS 构建版本][S6]。
- [S2 路由和鉴权接线][S2]、[S16 API Key][S16]、[S17 普通打印 handler][S17]、[S18 IPP 提交和纸型映射][S18]。
- [S19 能力读取、解析与校验][S19]、[S20 参数文档][S20]、[S21 通用打印机属性/队列查询][S21]、[S25 活动作业列表与取消][S25]。
- [S22 提交结果分类测试][S22]、[S23 前端批量循环][S23]、[S24 定时照片队列保护][S24]、[S26 打印记录存储][S26]、[S27 出站安全策略][S27]。
- [S7 MIT 许可][S7]、[S8 字体说明][S8]、[S9 Epson 专有驱动脚本][S9]、[S10 镜像发布][S10]、[S11 工作流目录][S11]、[S12 AIO Compose][S12]、[S13 Web-only Compose][S13]、[S14 CUPS 默认网络配置][S14]、[S15 默认 Web 管理员][S15]。
- [D1 DormPrint 后端依赖][D1]、[D2 部署隔离与 worker 网络][D2]、[D3 照片默认尺寸][D3]、[D4 PDF 展开及补白][D4]、[D5 Artifact manifest][D5]、[D6 手动打印说明][D6]。
- [D7 创建手动尝试][D7]、[D8 实体核验结果][D8]、[D9 Job 模型][D9]、[D10 worker 租约和再领取][D10]、[D11 收款后识别页入队][D11]、[D12 识别页生成][D12]、[D13 生产完成投影][D13]。
- 维护来源：[仓库 API](https://api.github.com/repos/hanxi/cups-web)、[Release v0.2.27](https://github.com/hanxi/cups-web/releases/tag/v0.2.27)、[短边修复提交](https://github.com/hanxi/cups-web/commit/f92bbc727cc3baa79a1b0a790c78747171cb2e3d)。
- 协议参考：[CUPS 打印选项](https://www.cups.org/doc/options.html)、[CUPS 编程接口](https://openprinting.github.io/cups/doc/cupspm.html)、[RFC 8011：IPP 作业、能力与状态语义](https://www.rfc-editor.org/rfc/rfc8011.html)、[IPP Everywhere](https://www.pwg.org/ipp/everywhere.html)。

[S1]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/go.mod#L1
[S2]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/cmd/server/main.go#L111
[S3]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/frontend/package.json#L1
[S4]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/store/store.go#L32
[S5]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/cmd/server/scheduler.go#L21
[S6]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/scripts/build/install-cups.sh#L16
[S7]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/LICENSE#L1
[S8]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/docker-fonts/README.md#L1
[S9]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/scripts/driver/install-epson-cn.sh#L1
[S10]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/.github/workflows/docker-publish.yml#L53
[S11]: https://github.com/hanxi/cups-web/tree/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/.github/workflows
[S12]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/docker-compose.yml#L1
[S13]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/docker-compose.web.yml#L1
[S14]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/Dockerfile#L368
[S15]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/cmd/server/bootstrap.go#L13
[S16]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/middleware/api_key.go#L26
[S17]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/cmd/server/print_handlers.go#L30
[S18]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/client.go#L46
[S19]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/printer_options.go#L100
[S20]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/docs/printer-options.md#L1
[S21]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/client.go#L359
[S22]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/submission_test.go#L14
[S23]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/frontend/src/views/PrintView.vue#L1048
[S24]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/cmd/server/scheduled_queue.go#L123
[S25]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/client.go#L780
[S26]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/store/prints.go#L18
[S27]: https://github.com/hanxi/cups-web/blob/b86efe2114f9d0aaf2b6dd43e0a9e205c5e384d5/internal/ipp/security.go#L17
[D1]: /Users/harry/Documents/print/backend/requirements.in
[D2]: /Users/harry/Documents/print/deploy/compose.yaml
[D3]: /Users/harry/Documents/print/backend/app/config.py:21
[D4]: /Users/harry/Documents/print/backend/app/pdf_engine.py:1166
[D5]: /Users/harry/Documents/print/backend/app/media.py:434
[D6]: /Users/harry/Documents/print/src/admin/production.tsx:186
[D7]: /Users/harry/Documents/print/backend/app/production.py:1234
[D8]: /Users/harry/Documents/print/backend/app/production.py:1301
[D9]: /Users/harry/Documents/print/backend/app/models.py:684
[D10]: /Users/harry/Documents/print/backend/app/jobs.py:32
[D11]: /Users/harry/Documents/print/backend/app/commerce.py:1238
[D12]: /Users/harry/Documents/print/backend/app/order_identification.py:308
[D13]: /Users/harry/Documents/print/backend/app/production.py:463
