# 掘金博客发布台（Linux Web 服务）

一个部署在 Ubuntu 服务器上的 Web 服务：浏览本地 Markdown 博客仓库，调用本机大模型生成摘要和标签，然后通过服务器端 Playwright 浏览器保存草稿或发布到掘金。

- 前端：Vue 3 + Vite + TypeScript
- 后端：Fastify 5 + Node.js 22 内置 `node:sqlite` + `gray-matter` + `markdown-it` + `highlight.js`
- 自动化：Playwright（Chromium 在服务器上运行，登录二维码/验证码画面转发到网页）
- 鉴权：单密码登录 + HMAC 签名 HttpOnly Cookie，登录接口带失败限流

源码目录与运行数据目录分离：

| 用途 | 默认位置 |
| --- | --- |
| 源码 / 构建产物 | `/opt/blog-publisher` |
| 运行数据（SQLite、掘金登录态、失败截图） | `/var/lib/blog-publisher` |
| 环境配置 | `/etc/blog-publisher/blog-publisher.env` |
| 博客仓库（Markdown） | 通过 `BLOG_REPO_DIR` 配置，例如 `/root/nodews/doc/article` |

## 功能

- **密码登录**：`APP_PASSWORD` 登录后台；会话 Cookie 为 `httpOnly`、`sameSite=lax`，有效期可配置。
- **浏览仓库**：列出 `BLOG_REPO_DIR` 下的 `.md/.mdx/.markdown`，支持搜索、直接输入路径打开；标题优先取 frontmatter `title` 或正文第一个 H1（不要求在文件最开头），并显示每篇文章“已发布 / 未发布”状态（发布任务成功后自动更新）。
- **Markdown 预览**：显示 frontmatter 元数据（标题、分类、标签、摘要、封面）和发布状态，本地相对图片自动重写并代理展示。
- **AI 生成摘要和标签**：调用 OpenAI 兼容的本地模型接口（`/chat/completions`），默认要求 100 字以内摘要和 3～5 个标签。
- **掘金登录**：
  - 主方式：在服务器上启动 Chromium 打开掘金登录页，前端轮询截图，可直接在截图上点击、输入验证码、刷新登录页；登录成功后自动保存 `storageState`。
  - 备用方式：上传本机的 `storage-state.json`。
  - 登录态保存在 `DATA_DIR/juejin-state.json`（权限 600）。
- **发布队列**：任务持久化到 SQLite，内存队列串行执行；支持“保存草稿”和“发布文章”，前端轮询显示每一步进度。
- **图片上传**：发布时把正文中的本地图片通过编辑器上传到掘金，并把 Markdown 中的本地图片地址替换为掘金 CDN 地址。
- **仓库同步**：当 `BLOG_GIT_SYNC=true` 且配置目录位于 Git 仓库内时，刷新文件列表会先 `git fetch`，再把仓库 `reset --hard FETCH_HEAD` 到 `BLOG_BRANCH`（服务器副本视为只读）。`BLOG_REPO_DIR` 可以是 Git 仓库根目录，也可以是仓库子目录。

## 配置

所有配置都来自环境变量。本地开发可复制 `.env.example` 为 `.env`；生产环境建议使用 `/etc/blog-publisher/blog-publisher.env`（`chmod 600`）。

关键配置项：

| 变量 | 说明 |
| --- | --- |
| `HOST` / `PORT` | 监听地址与端口，默认 `0.0.0.0:3000` |
| `DATA_DIR` | 运行数据目录 |
| `BLOG_REPO_DIR` | Markdown 博客仓库目录（必填，配置项） |
| `BLOG_BRANCH` | Git 同步分支，默认 `main` |
| `BLOG_GIT_SYNC` | 是否开启 Git 自动同步，默认 `false` |
| `BLOG_SYNC_TTL_MS` | 列表接口触发自动同步的最小间隔，默认 `30000` |
| `APP_PASSWORD` | 后台登录密码（必填）。推荐填 scrypt 哈希，也兼容明文 |
| `SESSION_SECRET` | 会话签名密钥（必填，至少 16 位，可用 `openssl rand -hex 32`） |
| `CREDENTIAL_KEY_FILE` | 凭据加密密钥文件，用于解密 `enc:v1:` 密文，默认 `/etc/blog-publisher/credential.key` |
| `SESSION_TTL_HOURS` | 会话有效期小时数，默认 `168` |
| `COOKIE_SECURE` | 通过 HTTPS 访问时设为 `true` |
| `LLM_BASE_URL` | 本地大模型 OpenAI 兼容地址，例如 `http://127.0.0.1:8080/v1` |
| `LLM_MODEL` | 模型名，例如 `qwen4-35b-a3b` |
| `LLM_API_KEY` / `LLM_API_KEY_FILE` | API Key 或存放 Key 的文件（文件优先） |
| `LLM_TIMEOUT_MS` | 模型请求超时，默认 `120000` |
| `JUEJIN_USERNAME` | 可选，登录页预填账号（推荐使用 `enc:v1:` 密文） |
| `JUEJIN_PASSWORD` | 可选，登录页预填密码（推荐使用 `enc:v1:` 密文） |
| `JUEJIN_AUTO_LOGIN` | 账号密码均配置后是否自动点击登录并自动识别/拖动滑块验证码，默认 `true` |
| `PLAYWRIGHT_HEADLESS` | 是否无头运行浏览器，默认 `true`；服务器建议配合 `xvfb-run` 设为 `false`，降低滑块风控概率 |
| `JUEJIN_LOGIN_URL` | 掘金登录页地址，默认 `https://juejin.cn/login`（一般无需修改） |
| `JUEJIN_EDITOR_URL` | 掘金编辑器地址，默认 `https://juejin.cn/editor/drafts/new` |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error` |

完整说明见 `.env.example`。

### 密码与掘金账号加密配置

配置文件里可以完全不出现后台密码和掘金账号密码的明文。构建后使用 `npm run credential -- <命令>`（等价于 `node build/scripts/credential.js`）：

```bash
# 1) 后台登录密码：生成不可逆的 scrypt 哈希，填入 APP_PASSWORD
printf '%s' '你的后台新密码' | npm run credential -- hash-password

# 2) 生成凭据加密密钥文件（只需一次；妥善保管，丢失后需重新加密账号密码）
npm run credential -- keygen --key-file /etc/blog-publisher/credential.key
chmod 600 /etc/blog-publisher/credential.key

# 3) 加密掘金账号与密码，把输出的 enc:v1:... 分别填入 JUEJIN_USERNAME / JUEJIN_PASSWORD
#    （注意使用单引号，避免 shell 展开特殊字符）
printf '%s' '掘金手机号或邮箱' | npm run credential -- encrypt --key-file /etc/blog-publisher/credential.key
printf '%s' '掘金密码' | npm run credential -- encrypt --key-file /etc/blog-publisher/credential.key

# 4) 需要查看明文时（仅在服务器本机执行）
printf '%s' 'enc:v1:...' | npm run credential -- decrypt --key-file /etc/blog-publisher/credential.key
```

规则：

- `APP_PASSWORD` 支持 `scrypt$...` 哈希或明文；配置为哈希后服务端只做单向校验，无法从配置文件还原密码。
- `JUEJIN_USERNAME` / `JUEJIN_PASSWORD` 以 `enc:v1:` 开头时，服务启动时会用 `CREDENTIAL_KEY_FILE` 指向的 32 字节密钥按 AES-256-GCM 解密；明文值仍兼容，但建议不要使用。
- 密钥文件与配置文件应分开放置且权限均为 `600`；`CREDENTIAL_KEY_FILE` 只保存密钥。`JUEJIN_AUTO_LOGIN=true`（默认）时，打开登录页后会自动点击登录；如果掘金弹出滑块验证码，会读取 `getBoundingClientRect()` 得到的实际显示尺寸/相对位置，用滑块 PNG 的 alpha 轮廓在背景暗区中匹配阴影缺口并换算 CSS 拖动距离，再用接近真人的连续轨迹拖动滑块：随机采样间隔、先加速后减速、轻微纵向漂移和短暂停顿、多数情况下轻微超过目标再缓慢回拉、到达后轻抖再松手，不再分段长时间死停。遇到掘金明确返回“操作过快[5014][502]”时会停止自动重试并保留页面供手动拖动或扫码；若滑块已离开起点则不会再按初始位置重复自动拖动。
- 修改 `APP_PASSWORD`、`JUEJIN_*` 或密钥后需要执行 `systemctl restart blog-publisher`。

## 本地开发

要求 Node.js >= 22。

```bash
npm install
cp .env.example .env
# 编辑 .env：至少填入 APP_PASSWORD、SESSION_SECRET、BLOG_REPO_DIR

# 构建并启动（生产模式，前端由后端托管）
npm run build
npm start

# 开发模式（两个终端）
npm run dev:server
npm run dev:web
```

`dev:web` 默认监听 `http://localhost:5173`，并把 `/api` 代理到 `http://127.0.0.1:3000`。

### 安装 Playwright Chromium

```bash
npx playwright install chromium
npx playwright install-deps chromium
```

Ubuntu 26.04 上如果 Playwright 提示 `does not support chromium on ubuntu26.04-x64`，使用兼容平台覆盖下载：

```bash
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install chromium
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install-deps chromium
```

## API 概览

除 `GET /api/health`、`POST /api/auth/login` 外，所有 `/api/*` 接口都需要登录 Cookie。

- `GET /api/health`：健康检查
- `POST /api/auth/login` / `POST /api/auth/logout` / `GET /api/auth/me`
- `GET /api/meta`：分类列表与字段长度限制
- `GET /api/repo/status`、`POST /api/repo/sync`
- `GET /api/files`、`GET /api/files/detail?path=`、`GET /api/assets?path=`
- `POST /api/ai/summary`：`{ path, title? }`
- `POST /api/publish`：`{ path, title, category, tags, summary, cover, mode }`，`mode` 为 `draft` 或 `publish`
- `GET /api/jobs`、`GET /api/jobs/:id`
- 掘金登录：`GET /api/juejin/status`、`POST /api/juejin/check`、`POST /api/juejin/login/start`、`GET /api/juejin/login/status`、`GET /api/juejin/login/screenshot`、`POST /api/juejin/login/click|drag|type|key|scroll|refresh|cancel|captcha`、`POST /api/juejin/state`

所有仓库文件路径都在 `BLOG_REPO_DIR` 内解析并检查 realpath，只读 Markdown 和图片，防止目录穿越与符号链接逃逸。

## 生产部署（Ubuntu + systemd）

假设源码放在 `/opt/blog-publisher`：

```bash
# 1. 拉取源码并构建
git clone -b linux-service git@github.com:huangfeng19820712/mcp-juejin-server.git /opt/blog-publisher
cd /opt/blog-publisher
npm ci
npm run build
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install chromium
PLAYWRIGHT_HOST_PLATFORM_OVERRIDE=ubuntu24.04-x64 npx playwright install-deps chromium
# 真实掘金登录建议在 Xvfb 中以有界面模式运行 Chromium
apt-get install -y xvfb

# 2. 数据目录
install -d -m 700 /var/lib/blog-publisher

# 3. 配置文件
install -d -m 750 /etc/blog-publisher
cp .env.example /etc/blog-publisher/blog-publisher.env
chmod 600 /etc/blog-publisher/blog-publisher.env
# 编辑 /etc/blog-publisher/blog-publisher.env：
#   APP_PASSWORD、SESSION_SECRET、DATA_DIR、BLOG_REPO_DIR、LLM_* 等
#   并将 PLAYWRIGHT_HEADLESS 设为 false
# 按“密码与掘金账号加密配置”生成 scrypt 哈希、credential.key 和 enc:v1: 密文

# 4. 安装 systemd 服务
cp deploy/blog-publisher.service /etc/systemd/system/blog-publisher.service
# 如 node 路径不同，修改 ExecStart 中的 node 绝对路径
systemctl daemon-reload
systemctl enable --now blog-publisher
systemctl status blog-publisher

# 5. 验证
curl http://127.0.0.1:3000/api/health
journalctl -u blog-publisher -f
```

访问 `http://<服务器IP>:3000`，使用 `APP_PASSWORD` 登录。若服务器启用了防火墙，需要放行对应端口。

## 使用说明

1. 右上角点击“登录掘金”，等待服务器浏览器打开登录页后，在弹窗画面中扫码或输入验证码；如果配置了 `JUEJIN_USERNAME` / `JUEJIN_PASSWORD`，登录页会自动切到“密码登录”、预填账号密码、自动点击登录并自动识别拖动滑块验证码（`JUEJIN_AUTO_LOGIN=true`，默认开启）。也可以直接在弹窗画面中**按住鼠标拖动滑块**，或点击弹窗里的“自动验证滑块”按钮再次尝试自动识别。登录成功后弹窗自动关闭并保存登录态。
2. 在左侧选择 Markdown 文件。
3. 检查/修改标题、分类、标签、摘要和封面，可点击“✨ AI 生成摘要和标签”。
4. 点击“保存草稿”或“发布文章”，右下角任务面板会显示每一步进度。失败时会保存页面截图到 `DATA_DIR/screenshots/`，任务错误信息里会给出路径。
5. 已填写过的分类、标签、摘要、封面会按文章路径记住，下次打开自动回填。

## 注意事项

- 掘金页面结构可能变化。如果发布任务或自动登录/滑块识别在某个步骤失败，请查看任务面板错误、登录弹窗中的提示和 `DATA_DIR/screenshots/` 中的失败截图；滑块识别的背景图、滑块图、候选框调试图和参数会保存在 `DATA_DIR/captcha-samples/`（权限 `700`/`600`，仅保留最近 30 次），便于离线排查或回归。必要时调整 `src/core/juejin.ts` 或 `src/core/captcha.ts` 中的选择器/匹配参数。
- 服务器上的博客仓库副本会被 `git reset --hard` 同步，请勿在服务器副本上手动改文件。
- 本服务面向个人使用，登录态和发布能力都较高，请不要把端口暴露到公网；如需公网访问，请放在 HTTPS 反向代理和额外访问控制之后，并设置 `COOKIE_SECURE=true`。
