<p align="center">
  <img src="public/assets/logo.svg" width="72" height="72" alt="DormPrint 标志" />
</p>

<h1 align="center">DormPrint · 宿舍打印</h1>

<p align="center">从在线上传到楼栋交付，让校园打印成为简单的事。</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-C67C4E" alt="Apache 2.0 许可证" /></a>
  <img src="https://img.shields.io/badge/React-19-149ECA?logo=react&logoColor=white" alt="React 19" />
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?logo=typescript&logoColor=white" alt="TypeScript 5.9" />
  <img src="https://img.shields.io/badge/Python-3.12-3776AB?logo=python&logoColor=white" alt="Python 3.12" />
  <img src="https://img.shields.io/badge/Docker-Compose-2496ED?logo=docker&logoColor=white" alt="Docker Compose" />
</p>

<p align="center">
  <a href="#产品预览">产品预览</a> ·
  <a href="#核心功能">核心功能</a> ·
  <a href="#快速开始">快速开始</a> ·
  <a href="#生产部署">生产部署</a> ·
  <a href="#已有环境升级">已有环境升级</a> ·
  <a href="#本地开发">本地开发</a> ·
  <a href="#文档导航">文档导航</a>
</p>

DormPrint 是面向校园打印服务的自托管系统，将**用户下单、后台生产与配送履约**放在同一套应用中。学生上传文件、确认最终 PDF 并选择自取或预约配送；管理员核对线下收款、组织打印与装袋；配送员按校区、时段和楼栋完成交付。

一份订单可以包含多个文件和不同打印设置，以提取码贯穿整个流程。收款与实际打印结果由运营人员确认，系统保留对应的订单、任务及交付记录。

首次体验可用 [Docker 在本机启动](#在本机启动)，跟随向导创建超级管理员、配置价格和领取方式，再开启营业。只提供 A4 黑白单面打印和自取时，可以跳过配送与邮件配置。已有实例请先[备份并升级](#已有环境升级)，沿用原有账号和营业设置。

## 产品预览

以下为当前界面的演示／验收数据截图，不包含真实用户资料。生产初始化不会写入这些示例订单或价目。

**用户端 · 服务首页**

![DormPrint 用户端首页：文档打印、照片打印与校园配送](docs/images/home-desktop.webp)

**管理端 · 订单列表**

![订单管理：游客与账号标识、校区筛选、订单状态与收款操作](docs/images/orders-desktop.webp)

**移动端 · 游客订单与配送交付**

<p align="center">
  <img src="docs/images/guest-order-mobile.webp" width="300" alt="游客订单页：访问期限、倒计时、账号关联引导与订单进度" />
  <img src="docs/images/courier-mobile.webp" width="300" alt="配送订单页：身份标识、提取码、目标楼栋、电话与交付入口" />
</p>

## 核心功能

| 工作区 | 能做什么 |
| --- | --- |
| 用户端 | 文档／照片上传、断点续传、转换与最终 PDF 预览、打印参数与报价、自取或按校区／楼栋预约配送、订单查询与售后 |
| 管理端 | 首次设置与营业检查、人工收款与零元结算、打印／装订／装袋任务、订单识别页、批次调度、客户管理、优惠与员工权限、邮件配置 |
| 配送端 | 查看分配的批次、按楼栋交付、拨号联系、照片与定位凭证、同楼栋共照批量送达、配送异常与定位例外 |
| 经营管理 | 追加费用及异议、退款与重做、配送工资核算与发放、纸张／墨水／其他采购支出、月度及累计收支 |

- **一个账号，多个工作区**：普通账号统一登录，管理员按账号授予管理或配送权限；一个 PWA 按权限进入对应工作区。
- **账号订单与游客订单**：账号订单按当前归属访问；游客每单仅有一个有效访问链接，默认 14 天，界面显示倒计时。管理员可关闭或重置为 1–14 天，重置使旧链接失效。游客可在满足身份校验后明确关联账号，后续从「我的订单」查看。
- **一致的身份标识**：灰色「游」与账号小人按当前订单归属切换。后台有权限时可进入客户详情；配送端只显示图标。
- **可核对的文件输出**：支持 PDF、Word、Excel、PowerPoint 及常见图片／HEIC；通过 LibreOffice、PyMuPDF 等处理，确认最终 PDF 后进入生产。订单识别页独立统计进度，预览支持首页／末页跳转。
- **私有文件与后台作业**：原件、最终 PDF、交付照片和导出通过授权接口访问；文件转换与业务任务分别使用 Celery 队列，备份使用 restic 加密。

<details>
<summary>近期修复 · 订单与配送</summary>

- **批量送达**成功后，表单自动收起，列表立即显示送达状态和本次确认单数。提交时若连接中断，系统会逐单核对结果，避免重复提交。
- **游客联系文案**支持在原下单浏览器的新标签页复制当前有效的订单链接，无需填写备注。无法核验链接时，文案只附网站入口。
- **「我的订单」状态栏**在窄屏上可横向滚动，标签文字、数量和选中线不再重叠。打开靠后的筛选项时，页面会自动将它滚动到可见区域。

[查看修复提交](https://github.com/KHIIHarry/dormitory-print/commit/f8dd8fd6a6c8d3fa1086f22fb6e6548a5701e3db)

</details>

## 快速开始

### 在本机启动

准备 Git、Bash、OpenSSL、已启动的 Docker Engine 或 Docker Desktop，以及 Docker Compose ≥ 2.24.4。前后端和转换工具均在容器中构建。本机默认只监听回环地址，使用 HTTP，备份服务默认关闭。

```bash
git clone https://github.com/KHIIHarry/dormitory-print.git
cd dormitory-print
bash deploy/local.sh up
```

启动脚本会生成并保留 `deploy/.env.local`、构建镜像、等待数据库与 Redis、迁移数据库、启动服务并检查依赖。**全新实例**会在终端末尾显示设置地址和取码命令。若只显示管理工作区，请直接登录已有账号，见[已有环境升级](#已有环境升级)。

### 首次创建超级管理员

1. 在运行部署的受控交互终端执行 `bash deploy/local.sh issue-code`。只在这里显示一次明文。不要录屏、重定向、粘贴到网址或分享终端日志。
2. 打开终端给出的地址，默认是 [http://localhost:8080/manage/setup](http://localhost:8080/manage/setup)。点击「开始设置」，填写激活码、工作用户名、自己控制并已核验的邮箱、密码和确认密码。
3. 创建后用**邮箱和密码**统一登录。工作用户名用于内部记录。无需 SMTP，也没有默认密码。若提交时断网，重新打开设置地址即可核对是否已经关闭创建入口。

激活码 15 分钟有效，只能使用一次。过期、遗失或累计输错 8 次时，重新执行取码命令，旧码立即失效。成功创建后，网页认领永久关闭。若未做过任何创建操作却发现已关闭，先核对实例和审计记录。

**CLI 备用路径**。也可以直接在部署终端执行以下命令，把邮箱换成已核验的实际地址，按提示输入两次密码。两种创建方式只选一种。CLI 创建后，从 [账号中心](http://localhost:8080/u/account) 登录并进入管理工作区，会直接继续营业配置。

```bash
bash deploy/local.sh init-admin --username admin --email owner@example.com
```

### 从营业设置到第一笔订单

| 步骤 | 仅做黑白单面和自取时怎么填 |
| --- | --- |
| 营业信息 | 确认服务名称和展示名称。微信号、联系电话或微信二维码至少提供一项。营业后会公开显示，建议写清线下付款办法。 |
| 服务与价格 | 保留 PDF，勾选 A4 黑白单面并按元填写每张价格。留空表示未配置，填 0 表示免费。不要勾选尚未提供的服务。 |
| 订单规则 | 设置待付款自动关闭时间，范围为 5 至 10080 分钟。核对上传上限、份数和边距，可先保留默认值。 |
| 领取方式 | 打开自取，关闭配送，填写详细自取地址。时间和现场照片可选，无需校区地图。 |
| 邮件服务 | 可跳过。游客仍可下单，新用户邮箱验证和找回密码会受限。 |
| 检查与完成 | 查看阻断、警告和未检测项，点击「去修改」补齐并重新检查。确认准备好后点击「开启营业」。 |

每步保存到服务器。退出后用同一账号登录可继续。选择「暂不开启，进入后台」会保留配置，顾客仍看到「服务筹备中」。稍后由超级管理员打开后台「营业检查」。已经营业的店铺可在领取方式设置里关闭「开放接单」。恢复前先核对手动暂停项和领取方式，再重新开启接单。

若增加双面，需同时配置同色单面价。照片纸需定价和实机校准，角订和侧订需定价及每册张数上限。增加配送时，在向导内设置开放选点的校区、可用楼栋、每单配送费及同一校区的可预约时段。尚未开放、已满或已截单时，自取仍可独立提供。优惠、员工工资和识别页都可以稍后配置。

**验证第一单**。另开无痕窗口访问 [用户首页](http://localhost:8080/u/)，上传真实 PDF，确认最终预览、纸张数和报价后提交自取订单。回到后台，用同一提取码核对金额。仅用于隔离测试的例子见[向导验收记录](docs/qa/first-run/README.md)，3 页文档单面 2 份共 6 张，按每张 0.10 元计算应付 0.60 元。系统不会预填该价格。

### 入口和常用命令

| 入口 | 默认地址 | 用途 |
| --- | --- | --- |
| 用户首页 | `/u/` | 上传、报价、自取或预约配送 |
| 账号中心 | `/u/account` | 统一登录与工作区切换 |
| 首次设置 | `/manage/setup` | 网页创建超管或继续设置 |
| 管理工作区 | `/manage/` | 日常业务与超管营业检查 |
| 配送工作区 | `/courier/` | 获授权的配送任务 |

```bash
bash deploy/local.sh ps
bash deploy/local.sh doctor
bash deploy/local.sh doctor python -m app.cli setup-status
bash deploy/local.sh logs --tail=100 api file-worker business-worker
bash deploy/local.sh down
```

`down` 保留命名卷。再次启动用 `up`。保留原凭据、主密钥和卷，勿使用 `down -v` 清理业务实例。本机项目名默认为 `dormprint-local`，自定义管理路径可在首次启动前 `export VITE_ADMIN_BASE_PATH=/desk`，随后使用 `/desk/setup`。在同一主机另建测试栈时，请在独立终端同时指定未使用的项目名、镜像标签、凭据文件、端口和独立网段，后续所有操作保持这些变量一致。

```bash
# 先检查 docker compose ls、docker network ls 和端口占用，再选用空闲值
export DORMPRINT_LOCAL_PROJECT=dormprint-lab DORMPRINT_LOCAL_TAG=lab
export DORMPRINT_LOCAL_ENV_FILE="$PWD/deploy/.env.lab"
export DORMPRINT_HTTP_PORT=18080 DORMPRINT_INTERNAL_SUBNET=172.29.180.0/24
export DORMPRINT_PROXY_IP=172.29.180.254 VITE_ADMIN_BASE_PATH=/desk
bash deploy/local.sh up
```

## 技术架构

| 层次 | 技术 |
| --- | --- |
| 前端 | React 19、TypeScript、Vite、React Router、TanStack Query、PDF.js、PWA |
| API | Python 3.12、FastAPI、Pydantic、SQLAlchemy、Alembic |
| 数据与队列 | PostgreSQL 16、Redis 7、Celery |
| 文件处理 | LibreOffice、PyMuPDF、Ghostscript、Pillow／HEIF、中文字体 |
| 部署与备份 | Docker Compose、Nginx、restic |

```mermaid
flowchart LR
  UI[用户端 / 管理端 / 配送端] --> Nginx[Nginx · 同源入口]
  Nginx --> API[FastAPI]
  API --> PG[(PostgreSQL)]
  API --> Redis[(Redis)]
  Redis --> Files[文件 worker · 转换与 PDF]
  Redis --> Business[业务 worker · 邮件与维护]
  Files --> Storage[(私有文件卷)]
  API --> Storage
  Beat[Celery Beat] --> Redis
  PG --> Backup[restic · 加密备份]
  Storage --> Backup
```

API 不负责执行文件转换，文件 worker 无外网出口。Nginx 只提供前端静态产物并反代 API，不公开私有文件目录；数据库、Redis 和 API 的端口不对公网发布。

## 生产部署

### 1. 准备主机和配置

准备 Linux、Docker Compose、Bash、Git、Node.js 20.19+ 或 22.12+、域名和受信任的 HTTPS 入口。推荐由主机 Caddy 或 Nginx 终止 TLS，反代到 `127.0.0.1:8080`。仅对外开放所需的 HTTPS 入口。不要发布数据库、Redis、API 或私有文件目录。代理不得缓存 `/api/` 或记录请求体。直接使用容器 TLS 时按[部署手册第 6 节](docs/DEPLOYMENT.md)配置证书和 overlay。

首次获取代码并创建配置文件，已有部署请保留原文件。

```bash
git clone https://github.com/KHIIHarry/dormitory-print.git
cd dormitory-print
(umask 077 && cp -n deploy/.env.example deploy/.env)
chmod 600 deploy/.env
```

编辑 `deploy/.env`，替换示例值。使用 `openssl rand -hex 32` 分别生成三项独立随机值。只把公开构建参数传给前端。

| 变量 | 配置要求 |
| --- | --- |
| `POSTGRES_PASSWORD`、`REDIS_PASSWORD` | 各自使用随机值，建议十六进制，避免 URL 特殊字符 |
| `DORMPRINT_SECRET_KEY` | 至少 32 字符，独立安全保管，升级和恢复时保持不变 |
| `DORMPRINT_PUBLIC_ORIGIN`、`DORMPRINT_PUBLIC_HOST` | 浏览器实际 HTTPS 源和域名，例如 `https://print.example.com` 和 `print.example.com`。源不带路径或尾斜杠 |
| `VITE_ADMIN_BASE_PATH` | 默认 `/manage`，自定义时构建、部署、登录和向导使用同一路径 |
| `DORMPRINT_INTERNAL_SUBNET`、`DORMPRINT_PROXY_IP` | 选择无冲突网段及其中空闲的固定地址，默认 `172.30.0.0/24` 和 `172.30.0.254` |
| `RESTIC_REPOSITORY`、`RESTIC_PASSWORD` 等 | 配置加密备份目标与凭据。未配置时会报告 `BACKUP_UNAVAILABLE`，上线前需验证实际恢复 |
| `DORMPRINT_MAIL_ALLOWED_HOSTS` | 使用 SMTP 时设置主机白名单，发信账号和密码在后台保存 |
| `DORMPRINT_INITIAL_ADMIN_USERNAME`、`DORMPRINT_INITIAL_ADMIN_EMAIL` | 仅 CLI 备用路径需要，网页创建跳过这两项 |

### 2. 构建和启动

从仓库根目录在同一 Bash 会话执行。下面的子 shell 会读取部署者审核过的 `deploy/.env`，请使用兼容 Bash 和 Compose 的简单变量赋值。确保当前终端没有其他项目导出的同名变量。任一步失败先排查，迁移失败时保持停写。

```bash
dp_compose() { docker compose --env-file deploy/.env -f deploy/compose.yaml "$@"; }
dp_compose config --quiet
npm ci --legacy-peer-deps
VITE_ADMIN_BASE_PATH="$(. deploy/.env && printf '%s' "${VITE_ADMIN_BASE_PATH:-/manage}")" VITE_DEMO_MODE=false npm run build
(set -a && . deploy/.env && bash deploy/scripts/preflight.sh)
dp_compose build api backup
dp_compose up -d --wait postgres redis
dp_compose run --rm --no-deps volume-init
dp_compose run --rm --no-deps migrate
dp_compose run --rm --no-deps doctor
dp_compose up -d --wait api file-worker business-worker beat proxy
dp_compose up -d backup
dp_compose run --rm --no-deps doctor python -m app.cli setup-status
dp_compose ps
curl -fsS http://127.0.0.1:8080/api/v1/health/live
curl -fsS http://127.0.0.1:8080/api/v1/health/ready
```

工具、worker 和 beat 复用 API 镜像。Nginx 只读挂载正式构建的 `dist/`，确认 UID 101 能读取公开产物和模板。更改端口后同步修改检查地址。健康检查通过仅说明相关依赖可用，需另行检查营业条件、实际文件转换及备份结果。

### 3. 通过 HTTPS 创建并验收

确认正式域名与证书有效。只有 `setup-status` 提示首次设置时，才在受控终端执行取码命令。重签也使用这条命令。

```bash
dp_compose run --rm --no-deps issue-code
```

打开提示中的 HTTPS 地址，按[首次创建超级管理员](#首次创建超级管理员)和[营业设置](#从营业设置到第一笔订单)完成操作。选择 CLI 方式时，填好上表最后两项，改用 `dp_compose run --rm --no-deps init-admin` 交互创建，再统一登录。

上线前从正式域名完成一笔受控订单，检查文件转换、线下收款、生产、自取或交付。执行一次隔离恢复演练。真实邮件、摄像头、定位、微信、已安装 PWA 和实体出纸按实际启用的功能在目标环境验证。

### 已有环境升级

1. 核对原 Compose 项目名、管理路径、数据卷、环境文件、主密钥和当前版本。工作区无未处理修改时按发布策略更新代码，例如 `git pull --ff-only origin main`。
2. 安排维护窗口，暂停入口写入。使用原 Compose 配置和上文函数执行 `dp_compose stop proxy beat file-worker business-worker api`，按[备份与恢复](docs/BACKUP-RESTORE.md)创建并验证可恢复的数据库和私有文件备份点。较早版本还需核对[游客订单迁移](docs/incremental/2026-11-18-guest-order-access.md)和[校区配送迁移](docs/incremental/2026-11-03-campus-delivery.md)。
3. 使用原部署参数执行第 2 节构建、迁移和同步启动。已有本机 Docker 实例也应先停写和备份，再用原配置执行 `bash deploy/local.sh up`。**已有部署无需重新取码或创建超管。**
4. 本次迁移 `b246b7791ca0 → ed2612100001` 增加安装记录。只有从明确的空 schema 一次迁移到当前版本才开放认领。已有迁移表的空库也按旧库处理。旧配置、暂停、权限和历史订单保持原样。缺失联系方式仅提示，不强制旧店重新初始化。
5. 核对迁移版本、旧账号登录、历史订单、价格和接单开关。刷新浏览器和 PWA 后恢复入口。异常时保持停写，优先前向修复。旧迁移 `ce72aa117014` 降级会作废游客链接及会话，并可能拒绝降级。

**灾备恢复**必须使用独立目标并完成[恢复后撤权](docs/BACKUP-RESTORE.md)。恢复脚本会废止旧激活码并关闭网页认领。旧超管不会自动复职，核实确无在职超管时才由受控终端使用 CLI 备用路径。请勿删除安装记录、重置账号或清空数据卷来重跑向导。

## 本地开发

需要 Node.js 20.19+ 或 22.12+、Python 3.12、独立的开发 PostgreSQL／Redis，以及可用的 LibreOffice、Ghostscript 和中文字体。

**前端**

```bash
npm ci --legacy-peer-deps
cp -n .env.example .env.local
npm run dev
```

访问 `http://localhost:5173`。Vite 默认把 `/api/v1` 代理到 `http://127.0.0.1:8000`，可通过 `.env.local` 中的 `DORMPRINT_DEV_API_TARGET` 调整。

**后端**

```bash
cd backend
python3.12 -m venv .venv
.venv/bin/pip install -r requirements.txt
cp -n .env.example .env.local
```

编辑 `backend/.env.local`：环境改为 `development`、源改为 `http://localhost:5173`、`DORMPRINT_SECURE_COOKIES=false`；数据库／Redis URL 指向开发实例，存储路径改为 `.data`，主密钥使用固定随机值，Office／Ghostscript 路径按本机安装位置填写。示例文件默认是生产配置，需要修改后再运行。

```bash
# 在 backend/ 中执行
.venv/bin/python -m app.cli migrate
.venv/bin/python -m app.cli setup-status
# 仅全新环境执行，激活码请直接填入网页
.venv/bin/python -m app.cli issue-code
.venv/bin/uvicorn app.main:create_app --factory --host 127.0.0.1 --port 8000
```

另开终端，在 `backend/` 分别运行 worker 和调度器：

```bash
.venv/bin/celery -A app.jobs:celery_app worker -Q files,business --concurrency=2
.venv/bin/celery -A app.jobs:celery_app beat
```

本机合并队列仅用于联调；生产使用 Compose 中独立的文件与业务 worker。仅浏览前端演示可执行 `npm run dev -- --mode demo`，使用虚构数据；正式构建使用 `npm run build`，真实 API 模式不会自动回退到演示。

## 测试与契约

移动 UI 配置中的 Chromium 项目使用本机 Google Chrome，请先安装 Chrome；以下命令另行安装 Playwright 的浏览器资源。

```bash
npm test
npm run build
npm run test:e2e:install
npm run test:e2e:install-webkit
npm run test:e2e:mobile-ui
```

移动布局回归覆盖 Chromium／WebKit 和 320、375、390、430、768、1440 px；桌面浏览器模拟不等于 iPhone Safari、微信或已安装 PWA 的真机验收。

后端测试只使用独立测试数据库。默认连接 `127.0.0.1:55432` 的 DormPrint 测试库，也可通过 `DORMPRINT_TEST_DATABASE_URL` 指定；测试会创建并清理隔离 schema，不能指向业务数据库。

```bash
cd backend
.venv/bin/pytest -q
```

向导端到端验收从仓库根目录执行 `npm run test:e2e:setup`。需要 `backend/.venv`、独立测试 PostgreSQL、可用的 Redis 与本机文件处理依赖、上述两款 Playwright 浏览器。请事先设置测试专用的 `DORMPRINT_TEST_DATABASE_URL` 与 `DORMPRINT_REDIS_URL`，不要与其他 Vite 测试并行运行。测试会在随机 schema 中迁移、签发临时凭证、启动真实 API 和文件任务处理循环，验证网页首单、双面 PDF 以及 CLI 重启续填。截图位于 `output/setup-qa/`。

修改接口后，在仓库根目录生成契约；以 FastAPI OpenAPI 为源，不手改生成文件：

```bash
npm run contract:generate
```

本机 Docker 配置回归：`node --test tests/deploy/local-docker.test.mjs`。已启动本机栈后，可执行 `node --test tests/deploy/local-docker.smoke.mjs` 检查真实入口。

## 项目结构

```text
src/
├── customer/       # 用户端：上传、订单与账号
├── admin/          # 管理端：订单、生产与调度
├── courier/        # 配送任务与交付
├── components/     # 共用界面组件
├── growth/         # 身份、客户、优惠与演示适配
└── lib/            # 状态、类型、接口与文件工具
backend/
├── app/            # FastAPI 业务模块与 Celery 作业
├── alembic/        # 数据库迁移
└── tests/          # PostgreSQL 集成与浏览器验收
deploy/             # Docker、Nginx、备份与启动脚本
docs/               # 部署、业务说明与产品截图
tests/              # 前端单元、浏览器与部署测试
```

## 文档导航

| 文档 | 内容 |
| --- | --- |
| [首次部署验收](docs/qa/first-run/README.md) | 真实调试记录、测试结果、移动端与桌面截图 |
| [生产部署](docs/DEPLOYMENT.md) | 环境变量、镜像、初始化、TLS、可信代理与运维 |
| [备份与恢复](docs/BACKUP-RESTORE.md) | restic、保留策略、锁恢复、主密钥与恢复演练 |
| [账号归属与游客链接升级](docs/incremental/2026-11-18-guest-order-access.md) | 14 天访问、关联账号、迁移与回退限制、三端身份图标 |
| [校区配送升级](docs/incremental/2026-11-03-campus-delivery.md) | 校区独立时段、历史容量与引用迁移 |
| [V1 业务范围](docs/superpowers/specs/2026-10-30-dormprint-v1-scope.md) | 已确认业务规则与功能边界 |
| [API 契约](docs/openapi.yaml) | 由实际 FastAPI 应用生成的 OpenAPI |
| [界面设计](DESIGN.md) · [移动端规范](docs/UIUX-移动端布局规范.md) | 字体、间距、触控区域与浏览器验收要求 |

## 参与贡献

欢迎通过 [Issues](https://github.com/KHIIHarry/dormitory-print/issues) 报告问题或提出建议，通过 Pull Request 提交修改。问题反馈请附复现步骤、版本、浏览器及视口；界面修改遵循仓库 `AGENTS.md`、设计与移动端规范，并运行对应测试。请勿提交真实账号、订单资料、上传文件或环境密钥。

## 许可证

项目采用 [Apache License 2.0](LICENSE)。
