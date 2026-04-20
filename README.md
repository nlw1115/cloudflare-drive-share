# Cloudflare Drive Share

这个项目会把一个 Google Drive 文件夹映射成一个 Cloudflare Worker 站点：

- 访问文件夹路径时显示目录页
- 访问 `.html` 文件时直接在浏览器里渲染
- 访问 `.mp4` 文件时直接在线播放
- HTML 里的相对路径资源也能按路径继续从 Drive 取出来

补充文档：

- 项目说明与维护指南：[docs/PROJECT_OVERVIEW.md](d:\ali_download\cloudflare-drive-share\docs\PROJECT_OVERVIEW.md)
- 当前环境运维记录：`docs/DEPLOYMENT.local.md`

## 适合的场景

- 你已经把静态内容放在 Google Drive 文件夹里
- 你想用 Cloudflare 提供一个更像站点的访问入口
- 你需要目录浏览、HTML 预览、MP4 预览

## 两种鉴权模式

Worker 支持两种模式，优先使用服务账号模式：

1. 公开文件夹模式
   你的 Drive 文件夹和文件已经设置成“知道链接的任何人可查看”，Worker 使用 `GOOGLE_API_KEY` 调 Drive API。
2. 服务账号模式
   你的文件夹不必公开。创建一个 Google Cloud service account，把目标文件夹共享给这个 service account 邮箱，Worker 用 `GOOGLE_SERVICE_ACCOUNT_EMAIL` 和 `GOOGLE_PRIVATE_KEY` 读取内容。

如果你用的是个人 Gmail 的 My Drive，共享给 service account 邮箱就可以。

## 快速开始

1. 安装依赖

```bash
npm install
```

2. 复制本地环境变量模板

```bash
copy .dev.vars.example .dev.vars
```

3. 编辑 `.dev.vars`

至少要配置：

```env
DRIVE_ROOT_FOLDER_ID=你的文件夹ID
SITE_TITLE=你的站点标题
```

公开文件夹模式再加：

```env
GOOGLE_API_KEY=你的Drive API Key
```

服务账号模式再加：

```env
GOOGLE_SERVICE_ACCOUNT_EMAIL=service-account@project.iam.gserviceaccount.com
GOOGLE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----\n...\n-----END PRIVATE KEY-----\n"
```

`DRIVE_ROOT_FOLDER_ID` 就是文件夹分享链接里 `/folders/<这里的ID>` 那段。

## 公开分享最短路径

如果你已经确定要公开分享，只做下面这些：

1. 在 Google Drive 里把目标文件夹设置成“知道链接的任何人可查看”
2. 确认这个文件夹里的 HTML、MP4 和相关静态资源也都可访问
3. 在 Google Cloud 项目里启用 Google Drive API
4. 创建一个 API Key
5. 填好 [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars) 里的这三个值

```env
DRIVE_ROOT_FOLDER_ID=你的文件夹ID
SITE_TITLE=你的站点标题
GOOGLE_API_KEY=你的API Key
```

6. 本地启动

```bash
npm run dev
```

7. 部署到 Cloudflare

```bash
npx wrangler login
npx wrangler secret put DRIVE_ROOT_FOLDER_ID
npx wrangler secret put SITE_TITLE
npx wrangler secret put GOOGLE_API_KEY
npm run deploy
```

公开模式下不需要 `GOOGLE_SERVICE_ACCOUNT_EMAIL` 和 `GOOGLE_PRIVATE_KEY`。

4. 本地调试

```bash
npm run dev
```

5. 登录 Cloudflare 并部署

```bash
npx wrangler login
npx wrangler secret put DRIVE_ROOT_FOLDER_ID
npx wrangler secret put SITE_TITLE
```

公开文件夹模式：

```bash
npx wrangler secret put GOOGLE_API_KEY
```

服务账号模式：

```bash
npx wrangler secret put GOOGLE_SERVICE_ACCOUNT_EMAIL
npx wrangler secret put GOOGLE_PRIVATE_KEY
```

最后部署：

```bash
npm run deploy
```

## Google 侧准备

### 公开文件夹模式

1. 在 Google Cloud 项目里启用 Google Drive API
2. 创建 API Key
3. 把目标 Drive 文件夹设置成“知道链接的任何人可查看”
4. 把 API Key 配进 Worker

### 服务账号模式

1. 在 Google Cloud 项目里启用 Google Drive API
2. 创建 service account
3. 生成 JSON key，取出其中的 `client_email` 和 `private_key`
4. 在 Google Drive 里把目标文件夹共享给这个 `client_email`
5. 把 `client_email` 和 `private_key` 配进 Worker

## 行为说明

- 文件夹 URL 会显示目录页，例如 `/assets/`
- 文件 URL 会直接代理文件内容，例如 `/assets/demo.html`
- 目录页里可以直接预览 HTML 和 MP4
- HTML 响应默认带 `Content-Security-Policy: sandbox ...`，这样预览更安全

## 已知限制

- 同一个 Drive 文件夹里不要放重名文件。Google Drive 允许重名，但路径路由无法区分它们。
- 文件名里不要包含 `/`，否则不适合路径映射。
- 这个 Worker 不处理 Google Docs / Sheets / Slides 这类原生 Workspace 文档流式预览，只处理普通上传文件。
- 如果你的 HTML 强依赖同源能力，比如访问 `localStorage`、cookie 或严格的同源 `fetch` 行为，默认的 sandbox 会限制它。你可以按需修改 [src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js) 里的 `buildHtmlSandboxPolicy()`。

## 建议

- 如果你只是想公开分享，并且内容本来就是给所有人看的，公开文件夹模式更省事。
- 如果你不想把整个 Drive 文件夹公开，服务账号模式更稳妥。
