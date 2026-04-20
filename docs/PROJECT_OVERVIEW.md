# 项目说明

## 项目目标

这个项目把一个公开的 Google Drive 文件夹映射成一个 Cloudflare Worker 站点，用来做内容展示与下载入口。

当前能力：

- 浏览 Google Drive 文件夹目录
- 直接打开和预览 HTML 文件
- 直接在线播放 MP4 等视频文件
- 直接下载文件
- 保留 HTML 内相对路径资源访问能力

## 当前架构

请求链路如下：

1. 用户访问 Cloudflare Worker 地址
2. Worker 根据 URL 路径把请求映射到 Google Drive 中的文件夹或文件
3. Worker 通过 Google Drive API v3 查询文件元数据或目录内容
4. 如果是文件夹，Worker 返回目录页
5. 如果是普通文件，Worker 直接代理文件内容
6. 如果是 HTML，浏览器直接渲染
7. 如果是 MP4，浏览器通过 `Range` 请求在线播放

## 使用的技术与组件

运行环境：

- Cloudflare Workers
- Wrangler CLI `4.83.0`
- JavaScript ESM

外部服务：

- Google Drive API v3
- Google Cloud API Key 鉴权

前端输出：

- Worker 直接返回 HTML
- 原生 CSS
- `iframe` 做 HTML 预览
- `video` 标签做 MP4 预览

项目内的关键实现：

- 路径解析与 Drive 文件查找：[src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js#L146)
- 文件代理与视频流支持：[src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js#L265)
- Google Drive 鉴权选择：[src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js#L327)
- 目录页渲染：[src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js#L453)
- HTML sandbox 策略：[src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js#L734)

## 配置项说明

当前项目使用公开分享模式，只需要这些变量：

- `DRIVE_ROOT_FOLDER_ID`：Google Drive 根文件夹 ID
- `SITE_TITLE`：页面标题
- `GOOGLE_API_KEY`：Google Drive API Key

本地开发配置文件：

- [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars)

部署时的 Worker 配置：

- [wrangler.jsonc](d:\ali_download\cloudflare-drive-share\wrangler.jsonc#L1)

## 项目目录

- [src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js)：
  Worker 主逻辑
- [README.md](d:\ali_download\cloudflare-drive-share\README.md)：
  快速部署说明
- [docs/PROJECT_OVERVIEW.md](d:\ali_download\cloudflare-drive-share\docs\PROJECT_OVERVIEW.md)：
  项目说明和维护指南
- `docs/DEPLOYMENT.local.md`：
  当前环境和运维记录，本地保存，不提交仓库

## 日常维护

### 1. 更新网盘内容

这个项目的数据源就是 Google Drive 文件夹本身，所以最常见的维护动作不是改代码，而是改 Drive 内容：

- 新增 HTML、MP4、图片、CSS、JS 等文件
- 删除旧文件
- 调整文件夹层级
- 修改文件名

注意：

- 同一文件夹下不要放重名文件
- 文件名不要包含 `/`
- HTML 依赖的静态资源最好和 HTML 放在同一路径体系下

### 2. 修改页面标题

编辑 [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars#L1) 中的 `SITE_TITLE`，然后重新部署：

```powershell
npx wrangler deploy --secrets-file .dev.vars
```

### 3. 更换 Google Drive 文件夹

编辑 [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars#L1) 里的 `DRIVE_ROOT_FOLDER_ID`，然后重新部署。

### 4. 更换 API Key

编辑 [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars#L1) 里的 `GOOGLE_API_KEY`，然后重新部署。

建议：

- 尽量不要把完整 API Key 写进文档或代码
- 以 [`.dev.vars`](d:\ali_download\cloudflare-drive-share\.dev.vars#L1) 和 Cloudflare Secret 为准

### 5. 修改 Worker 逻辑

改完 [src/index.js](d:\ali_download\cloudflare-drive-share\src\index.js) 后，先做本地检查：

```powershell
npm run check
```

检查通过后重新部署：

```powershell
npx wrangler deploy --secrets-file .dev.vars
```

### 6. 查看线上版本

```powershell
npx wrangler deployments list
```

### 7. 查看实时日志

```powershell
npx wrangler tail
```

## 风险与注意事项

- 这是公开分享模式，所以 Google Drive 文件夹本身必须公开可读
- 即使有 Worker 页面，底层文件仍属于公开内容
- 如果未来要做“只有指定用户能访问”，需要再加一层访问控制，例如 Cloudflare Access
- 当前缓存是 Worker 进程内的短期内存缓存，不是持久缓存；进程重启后会自动丢失，这是预期行为
- HTML 预览带 sandbox，某些强依赖同源能力的页面可能需要额外调整策略

## 后续可扩展项

- 绑定自定义域名
- 增加站点密码或 Cloudflare Access
- 增加首页说明或搜索
- 增加文件类型图标和排序能力
- 将短期缓存换成 KV 或 Cache API
