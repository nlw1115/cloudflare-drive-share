const DRIVE_API_BASE_URL = "https://www.googleapis.com/drive/v3/files";
const OAUTH_TOKEN_URL = "https://oauth2.googleapis.com/token";
const FOLDER_MIME_TYPE = "application/vnd.google-apps.folder";
const DRIVE_READONLY_SCOPE = "https://www.googleapis.com/auth/drive.readonly";
const CACHE_TTL_MS = 60_000;
const textEncoder = new TextEncoder();

const transientCache = {
  children: new Map(),
  metadata: new Map(),
  pathLookups: new Map(),
  tokens: new Map()
};

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return handleOptions();
    }

    if (request.method !== "GET") {
      return responseWithHtml(
        405,
        "Method Not Allowed",
        renderMessagePage({
          title: "Only GET is supported",
          message: "This worker serves read-only previews from Google Drive."
        })
      );
    }

    try {
      assertConfig(env);

      const url = new URL(request.url);
      const auth = await getDriveAuth(env);
      const pathSegments = decodePathSegments(url.pathname);
      const cacheNamespace = getCacheNamespace(env, auth.mode);
      const node = await resolveNodeByPath(env, auth, pathSegments, cacheNamespace);

      if (!node) {
        return responseWithHtml(
          404,
          "Not Found",
          renderMessagePage({
            title: "File or folder not found",
            message: `Nothing matched ${escapeHtml(url.pathname)} inside the configured Drive folder.`
          })
        );
      }

      if (isFolder(node)) {
        if (pathSegments.length > 0 && !url.pathname.endsWith("/")) {
          url.pathname = `${url.pathname}/`;
          return Response.redirect(url.toString(), 308);
        }

        const children = await listChildren(env, auth, node.id, cacheNamespace);
        return responseWithHtml(
          200,
          "OK",
          renderDirectoryPage({
            currentUrl: url,
            env,
            folder: node,
            pathSegments,
            children
          }),
          {
            "Cache-Control": "no-store"
          }
        );
      }

      if (url.pathname.endsWith("/")) {
        url.pathname = url.pathname.replace(/\/+$/, "");
        return Response.redirect(url.toString(), 308);
      }

      return proxyDriveFile(request, env, auth, node);
    } catch (error) {
      if (error instanceof DriveRequestError) {
        const status = error.status === 403 ? 403 : error.status === 404 ? 404 : 502;
        const title =
          status === 403
            ? "Drive access was denied"
            : status === 404
              ? "Drive object not found"
              : "Google Drive API request failed";

        const hint =
          status === 403
            ? "If you are using a service account, share the target folder to that service account email. If you are using an API key, the folder and files must already be public."
            : error.message;

        return responseWithHtml(
          status,
          title,
          renderMessagePage({
            title,
            message: hint
          })
        );
      }

      return responseWithHtml(
        500,
        "Internal Server Error",
        renderMessagePage({
          title: "Worker configuration error",
          message: error instanceof Error ? error.message : "Unknown error"
        })
      );
    }
  }
};

function assertConfig(env) {
  if (!env.DRIVE_ROOT_FOLDER_ID?.trim()) {
    throw new Error("Missing DRIVE_ROOT_FOLDER_ID.");
  }

  const hasApiKey = Boolean(env.GOOGLE_API_KEY?.trim());
  const hasServiceAccount =
    Boolean(env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim()) &&
    Boolean(env.GOOGLE_PRIVATE_KEY?.trim());

  if (!hasApiKey && !hasServiceAccount) {
    throw new Error(
      "Set GOOGLE_API_KEY for a public folder, or GOOGLE_SERVICE_ACCOUNT_EMAIL plus GOOGLE_PRIVATE_KEY for a private shared folder."
    );
  }
}

function handleOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "GET, OPTIONS",
      "Access-Control-Allow-Headers": "Range, Content-Type"
    }
  });
}

async function resolveNodeByPath(env, auth, pathSegments, cacheNamespace) {
  const rootFolderId = env.DRIVE_ROOT_FOLDER_ID.trim();
  let current = await getFileMetadata(env, auth, rootFolderId, cacheNamespace);

  if (!isFolder(current)) {
    throw new Error("DRIVE_ROOT_FOLDER_ID does not point to a folder.");
  }

  if (pathSegments.length === 0) {
    return current;
  }

  const pathKey = `${cacheNamespace}:path:${pathSegments.join("/")}`;
  const cached = getCached(transientCache.pathLookups, pathKey);
  if (cached) {
    return cached;
  }

  for (const segment of pathSegments) {
    if (!isFolder(current)) {
      return null;
    }

    current = await findChildByName(env, auth, current.id, segment, cacheNamespace);
    if (!current) {
      return null;
    }
  }

  setCached(transientCache.pathLookups, pathKey, current);
  return current;
}

async function getFileMetadata(env, auth, fileId, cacheNamespace) {
  const cacheKey = `${cacheNamespace}:meta:${fileId}`;
  const cached = getCached(transientCache.metadata, cacheKey);
  if (cached) {
    return cached;
  }

  const metadata = await driveJson(env, auth, `/${encodeURIComponent(fileId)}`, {
    fields: "id,name,mimeType,size,modifiedTime,parents",
    supportsAllDrives: "true"
  });

  setCached(transientCache.metadata, cacheKey, metadata);
  return metadata;
}

async function findChildByName(env, auth, parentId, fileName, cacheNamespace) {
  const cacheKey = `${cacheNamespace}:child:${parentId}:${fileName}`;
  const cached = getCached(transientCache.pathLookups, cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const query = `'${escapeDriveQueryValue(parentId)}' in parents and name = '${escapeDriveQueryValue(
    fileName
  )}' and trashed = false`;

  const result = await driveJson(env, auth, "", {
    q: query,
    pageSize: "2",
    fields: "files(id,name,mimeType,size,modifiedTime,parents)",
    includeItemsFromAllDrives: "true",
    supportsAllDrives: "true",
    spaces: "drive"
  });

  const match = result.files?.[0] ?? null;
  setCached(transientCache.pathLookups, cacheKey, match);

  if (match) {
    setCached(transientCache.metadata, `${cacheNamespace}:meta:${match.id}`, match);
  }

  return match;
}

async function listChildren(env, auth, folderId, cacheNamespace) {
  const cacheKey = `${cacheNamespace}:children:${folderId}`;
  const cached = getCached(transientCache.children, cacheKey);
  if (cached) {
    return cached;
  }

  const children = [];
  let pageToken = "";

  do {
    const result = await driveJson(env, auth, "", {
      q: `'${escapeDriveQueryValue(folderId)}' in parents and trashed = false`,
      pageSize: "1000",
      pageToken,
      fields: "nextPageToken,files(id,name,mimeType,size,modifiedTime,parents)",
      includeItemsFromAllDrives: "true",
      supportsAllDrives: "true",
      spaces: "drive"
    });

    children.push(...(result.files ?? []));
    pageToken = result.nextPageToken ?? "";
  } while (pageToken);

  children.sort((left, right) => {
    if (isFolder(left) !== isFolder(right)) {
      return isFolder(left) ? -1 : 1;
    }

    return left.name.localeCompare(right.name, undefined, {
      numeric: true,
      sensitivity: "base"
    });
  });

  setCached(transientCache.children, cacheKey, children);
  return children;
}

async function proxyDriveFile(request, env, auth, file) {
  if (file.mimeType?.startsWith("application/vnd.google-apps.")) {
    return responseWithHtml(
      415,
      "Unsupported Media Type",
      renderMessagePage({
        title: "Google Workspace native files are not streamed by this worker",
        message: `The file ${escapeHtml(file.name)} uses ${escapeHtml(
          file.mimeType
        )}. Upload plain HTML, MP4, images, CSS, JS, or other binary files instead.`
      })
    );
  }

  const headers = new Headers();
  const rangeHeader = request.headers.get("Range");
  if (rangeHeader) {
    headers.set("Range", rangeHeader);
  }

  const driveResponse = await driveFetch(env, auth, `/${encodeURIComponent(file.id)}`, {
    alt: "media",
    supportsAllDrives: "true"
  }, headers);

  if (!driveResponse.ok) {
    throw await DriveRequestError.fromResponse(driveResponse);
  }

  const responseHeaders = new Headers();
  copyHeader(driveResponse.headers, responseHeaders, "content-type");
  copyHeader(driveResponse.headers, responseHeaders, "content-length");
  copyHeader(driveResponse.headers, responseHeaders, "content-range");
  copyHeader(driveResponse.headers, responseHeaders, "accept-ranges");
  copyHeader(driveResponse.headers, responseHeaders, "etag");
  copyHeader(driveResponse.headers, responseHeaders, "last-modified");

  if (!responseHeaders.has("Content-Type") && file.mimeType) {
    responseHeaders.set("Content-Type", file.mimeType);
  }

  responseHeaders.set("Access-Control-Allow-Origin", "*");
  responseHeaders.set(
    "Access-Control-Expose-Headers",
    "Content-Length, Content-Range, Accept-Ranges, ETag, Last-Modified"
  );
  responseHeaders.set(
    "Content-Disposition",
    `inline; filename*=UTF-8''${encodeRFC5987ValueChars(file.name)}`
  );

  if (isHtmlFile(file)) {
    responseHeaders.set("Content-Security-Policy", buildHtmlSandboxPolicy());
  }

  return new Response(driveResponse.body, {
    status: driveResponse.status,
    statusText: driveResponse.statusText,
    headers: responseHeaders
  });
}

async function getDriveAuth(env) {
  if (env.GOOGLE_SERVICE_ACCOUNT_EMAIL?.trim() && env.GOOGLE_PRIVATE_KEY?.trim()) {
    return {
      mode: "service-account",
      accessToken: await getServiceAccountAccessToken(env)
    };
  }

  return {
    mode: "api-key",
    apiKey: env.GOOGLE_API_KEY.trim()
  };
}

async function getServiceAccountAccessToken(env) {
  const serviceAccount = env.GOOGLE_SERVICE_ACCOUNT_EMAIL.trim();
  const subject = env.GOOGLE_IMPERSONATE_USER?.trim() || "";
  const cacheKey = `${serviceAccount}:${subject}`;
  const cached = getCached(transientCache.tokens, cacheKey);

  if (cached) {
    return cached.accessToken;
  }

  const nowSeconds = Math.floor(Date.now() / 1000);
  const payload = {
    iss: serviceAccount,
    scope: DRIVE_READONLY_SCOPE,
    aud: OAUTH_TOKEN_URL,
    iat: nowSeconds,
    exp: nowSeconds + 3600
  };

  if (subject) {
    payload.sub = subject;
  }

  const unsignedToken = `${base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${base64UrlEncode(
    JSON.stringify(payload)
  )}`;

  const privateKey = await importPrivateKey(env.GOOGLE_PRIVATE_KEY);
  const signature = await crypto.subtle.sign(
    "RSASSA-PKCS1-v1_5",
    privateKey,
    textEncoder.encode(unsignedToken)
  );

  const assertion = `${unsignedToken}.${base64UrlEncode(new Uint8Array(signature))}`;

  const tokenResponse = await fetch(OAUTH_TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded"
    },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion
    })
  });

  if (!tokenResponse.ok) {
    throw await DriveRequestError.fromResponse(tokenResponse);
  }

  const tokenData = await tokenResponse.json();
  setCached(transientCache.tokens, cacheKey, {
    accessToken: tokenData.access_token
  }, (Number(tokenData.expires_in) || 3600) * 1000 - 60_000);

  return tokenData.access_token;
}

async function importPrivateKey(rawPrivateKey) {
  const normalized = rawPrivateKey.trim().replace(/\\n/g, "\n");
  const pemBody = normalized
    .replace("-----BEGIN PRIVATE KEY-----", "")
    .replace("-----END PRIVATE KEY-----", "")
    .replace(/\s+/g, "");

  const binary = Uint8Array.from(atob(pemBody), (char) => char.charCodeAt(0)).buffer;

  return crypto.subtle.importKey(
    "pkcs8",
    binary,
    {
      name: "RSASSA-PKCS1-v1_5",
      hash: "SHA-256"
    },
    false,
    ["sign"]
  );
}

async function driveJson(env, auth, path, params) {
  const response = await driveFetch(env, auth, path, params);
  if (!response.ok) {
    throw await DriveRequestError.fromResponse(response);
  }

  return response.json();
}

async function driveFetch(env, auth, path, params = {}, headers = new Headers()) {
  const url = new URL(`${DRIVE_API_BASE_URL}${path}`);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null && value !== "") {
      url.searchParams.set(key, String(value));
    }
  }

  if (auth.mode === "api-key") {
    url.searchParams.set("key", auth.apiKey);
  }

  const requestHeaders = new Headers(headers);
  if (auth.mode === "service-account") {
    requestHeaders.set("Authorization", `Bearer ${auth.accessToken}`);
  }

  return fetch(url, {
    method: "GET",
    headers: requestHeaders
  });
}

function renderDirectoryPage({ currentUrl, env, folder, pathSegments, children }) {
  const currentPath = ensureTrailingSlash(currentUrl.pathname);
  const previewId = currentUrl.searchParams.get("preview");
  const previewFile = children.find((item) => item.id === previewId) ?? null;
  const previewMarkup = renderPreviewPanel(previewFile, currentPath);
  const siteTitle = env.SITE_TITLE?.trim() || folder.name || "Drive Share";
  const breadcrumbs = renderBreadcrumbs(pathSegments, siteTitle);

  const childRows = children.length
    ? children
        .map((item) => {
          const href = buildChildHref(currentPath, item);
          const modified = item.modifiedTime ? formatDate(item.modifiedTime) : "-";
          const size = isFolder(item) ? "-" : formatBytes(item.size);
          const previewLink =
            !isFolder(item) && isPreviewableInPanel(item)
              ? `<a class="action" href="${escapeHtml(currentPath)}?preview=${encodeURIComponent(
                  item.id
                )}">Preview</a>`
              : "";

          return `
            <tr>
              <td class="name-cell">
                <a class="entry-link" href="${escapeHtml(href)}">${escapeHtml(item.name)}${isFolder(item) ? "/" : ""}</a>
                <span class="kind-badge">${escapeHtml(labelForItem(item))}</span>
              </td>
              <td>${escapeHtml(size)}</td>
              <td>${escapeHtml(modified)}</td>
              <td class="actions">
                ${previewLink}
                <a class="action" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">Open</a>
              </td>
            </tr>
          `;
        })
        .join("")
    : `
      <tr>
        <td colspan="4" class="empty-row">This folder is empty.</td>
      </tr>
    `;

  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(siteTitle)}</title>
    <style>${baseStyles()}</style>
  </head>
  <body>
    <main class="layout">
      <section class="hero">
        <p class="eyebrow">Cloudflare + Google Drive</p>
        <h1>${escapeHtml(folder.name || siteTitle)}</h1>
        <p class="subtle">This page is generated directly from the configured Google Drive folder. HTML files are sandboxed for safer previewing, and MP4 files are streamed with range support.</p>
        <div class="breadcrumbs">${breadcrumbs}</div>
      </section>
      <section class="panel">
        <div class="panel-header">
          <h2>Folder Listing</h2>
          <span>${children.length} item${children.length === 1 ? "" : "s"}</span>
        </div>
        <div class="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Name</th>
                <th>Size</th>
                <th>Modified</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>${childRows}</tbody>
          </table>
        </div>
      </section>
      <section class="panel">
        <div class="panel-header">
          <h2>Preview</h2>
          <span>${previewFile ? escapeHtml(previewFile.name) : "Select an HTML or MP4 file"}</span>
        </div>
        ${previewMarkup}
      </section>
    </main>
  </body>
</html>`;
}

function renderPreviewPanel(file, currentPath) {
  if (!file) {
    return `<div class="preview-shell preview-empty">Pick an HTML or MP4 file from the listing to preview it here.</div>`;
  }

  const href = buildChildHref(currentPath, file);
  if (isHtmlFile(file)) {
    return `
      <div class="preview-shell">
        <iframe
          class="preview-frame"
          src="${escapeHtml(href)}"
          title="${escapeHtml(file.name)}"
          sandbox="allow-scripts allow-forms allow-popups allow-downloads"
        ></iframe>
      </div>
    `;
  }

  if (isVideoFile(file)) {
    return `
      <div class="preview-shell">
        <video class="preview-video" src="${escapeHtml(href)}" controls playsinline preload="metadata"></video>
      </div>
    `;
  }

  return `
    <div class="preview-shell preview-empty">
      This file type is not previewed inline here.
      <a class="inline-link" href="${escapeHtml(href)}" target="_blank" rel="noreferrer">Open it directly</a>.
    </div>
  `;
}

function renderBreadcrumbs(pathSegments, siteTitle) {
  const crumbs = [`<a href="/">${escapeHtml(siteTitle)}</a>`];
  let builtPath = "";

  for (const segment of pathSegments) {
    builtPath += `/${encodeURIComponent(segment)}`;
    crumbs.push(`<a href="${escapeHtml(`${builtPath}/`)}">${escapeHtml(segment)}</a>`);
  }

  return crumbs.join("<span class=\"divider\">/</span>");
}

function renderMessagePage({ title, message }) {
  return `<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>${escapeHtml(title)}</title>
    <style>${baseStyles()}</style>
  </head>
  <body>
    <main class="layout">
      <section class="hero hero-message">
        <p class="eyebrow">Cloudflare + Google Drive</p>
        <h1>${escapeHtml(title)}</h1>
        <p class="subtle">${escapeHtml(message)}</p>
      </section>
    </main>
  </body>
</html>`;
}

function responseWithHtml(status, statusText, html, extraHeaders = {}) {
  return new Response(html, {
    status,
    statusText,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      ...extraHeaders
    }
  });
}

function buildChildHref(currentPath, item) {
  const base = ensureTrailingSlash(currentPath);
  const encodedName = encodeURIComponent(item.name);
  return `${base}${encodedName}${isFolder(item) ? "/" : ""}`;
}

function decodePathSegments(pathname) {
  const normalized = pathname.replace(/^\/+|\/+$/g, "");
  if (!normalized) {
    return [];
  }

  return normalized.split("/").map((segment) => decodeURIComponent(segment));
}

function ensureTrailingSlash(pathname) {
  return pathname.endsWith("/") ? pathname : `${pathname}/`;
}

function isFolder(item) {
  return item?.mimeType === FOLDER_MIME_TYPE;
}

function isHtmlFile(file) {
  return file.mimeType === "text/html" || /\.html?$/i.test(file.name);
}

function isVideoFile(file) {
  return file.mimeType?.startsWith("video/") || /\.(mp4|webm|ogg|mov)$/i.test(file.name);
}

function isPreviewableInPanel(file) {
  return isHtmlFile(file) || isVideoFile(file);
}

function labelForItem(item) {
  if (isFolder(item)) {
    return "Folder";
  }

  if (isHtmlFile(item)) {
    return "HTML";
  }

  if (isVideoFile(item)) {
    return "Video";
  }

  if (item.mimeType) {
    return item.mimeType;
  }

  return "File";
}

function formatBytes(value) {
  const bytes = Number(value);
  if (!Number.isFinite(bytes) || bytes <= 0) {
    return "-";
  }

  const units = ["B", "KB", "MB", "GB", "TB"];
  let index = 0;
  let size = bytes;

  while (size >= 1024 && index < units.length - 1) {
    size /= 1024;
    index += 1;
  }

  return `${size >= 10 || index === 0 ? size.toFixed(0) : size.toFixed(1)} ${units[index]}`;
}

function formatDate(value) {
  return new Date(value).toLocaleString("zh-CN", {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  });
}

function escapeDriveQueryValue(value) {
  return value.replace(/\\/g, "\\\\").replace(/'/g, "\\'");
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function encodeRFC5987ValueChars(value) {
  return encodeURIComponent(value)
    .replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)
    .replace(/%(7C|60|5E)/g, "%25$1");
}

function base64UrlEncode(value) {
  const bytes = value instanceof Uint8Array ? value : textEncoder.encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }

  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

function buildHtmlSandboxPolicy() {
  return "sandbox allow-scripts allow-forms allow-popups allow-downloads";
}

function baseStyles() {
  return `
    :root {
      color-scheme: light;
      --bg: #f3efe6;
      --surface: rgba(255, 255, 255, 0.74);
      --surface-strong: rgba(255, 255, 255, 0.92);
      --text: #16243a;
      --muted: #5d6d7d;
      --line: rgba(22, 36, 58, 0.14);
      --accent: #0c6b58;
      --accent-soft: rgba(12, 107, 88, 0.12);
      --shadow: 0 20px 60px rgba(22, 36, 58, 0.12);
      --radius: 24px;
    }

    * {
      box-sizing: border-box;
    }

    body {
      margin: 0;
      min-height: 100vh;
      font-family: "Avenir Next", "Segoe UI", "PingFang SC", "Noto Sans SC", sans-serif;
      color: var(--text);
      background:
        radial-gradient(circle at top left, rgba(12, 107, 88, 0.18), transparent 35%),
        radial-gradient(circle at top right, rgba(202, 129, 53, 0.18), transparent 28%),
        linear-gradient(180deg, #f6f2ea 0%, #efe8db 100%);
    }

    .layout {
      width: min(1180px, calc(100vw - 32px));
      margin: 0 auto;
      padding: 28px 0 40px;
      display: grid;
      gap: 18px;
    }

    .hero,
    .panel {
      background: var(--surface);
      backdrop-filter: blur(14px);
      border: 1px solid var(--line);
      border-radius: var(--radius);
      box-shadow: var(--shadow);
    }

    .hero {
      padding: 28px;
    }

    .hero-message {
      max-width: 720px;
      margin-top: 48px;
    }

    .eyebrow {
      margin: 0 0 10px;
      letter-spacing: 0.12em;
      text-transform: uppercase;
      font-size: 0.78rem;
      color: var(--accent);
      font-weight: 700;
    }

    h1,
    h2 {
      margin: 0;
      font-family: Georgia, "Times New Roman", serif;
      font-weight: 700;
    }

    h1 {
      font-size: clamp(2rem, 4vw, 3.5rem);
      line-height: 1.02;
    }

    h2 {
      font-size: 1.1rem;
    }

    .subtle {
      margin: 14px 0 0;
      max-width: 72ch;
      color: var(--muted);
      line-height: 1.6;
    }

    .breadcrumbs {
      margin-top: 16px;
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      color: var(--muted);
    }

    .breadcrumbs a,
    .inline-link {
      color: var(--accent);
      text-decoration: none;
    }

    .divider {
      color: rgba(22, 36, 58, 0.35);
    }

    .panel {
      padding: 18px;
    }

    .panel-header {
      display: flex;
      justify-content: space-between;
      gap: 12px;
      align-items: center;
      margin-bottom: 16px;
      color: var(--muted);
    }

    .table-wrap {
      overflow-x: auto;
    }

    table {
      width: 100%;
      border-collapse: collapse;
      min-width: 720px;
    }

    thead th {
      padding: 12px 14px;
      text-align: left;
      color: var(--muted);
      font-size: 0.85rem;
      font-weight: 700;
      border-bottom: 1px solid var(--line);
    }

    tbody td {
      padding: 14px;
      border-bottom: 1px solid var(--line);
      vertical-align: middle;
    }

    tbody tr:last-child td {
      border-bottom: 0;
    }

    .name-cell {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
    }

    .entry-link {
      color: var(--text);
      text-decoration: none;
      font-weight: 600;
    }

    .entry-link:hover,
    .action:hover,
    .breadcrumbs a:hover,
    .inline-link:hover {
      text-decoration: underline;
    }

    .kind-badge {
      display: inline-flex;
      align-items: center;
      padding: 4px 10px;
      border-radius: 999px;
      background: var(--accent-soft);
      color: var(--accent);
      font-size: 0.78rem;
      font-weight: 700;
    }

    .actions {
      display: flex;
      gap: 12px;
      flex-wrap: wrap;
    }

    .action {
      color: var(--accent);
      text-decoration: none;
      font-weight: 600;
    }

    .empty-row {
      color: var(--muted);
      text-align: center;
    }

    .preview-shell {
      min-height: 420px;
      border-radius: 20px;
      overflow: hidden;
      background: var(--surface-strong);
      border: 1px solid var(--line);
    }

    .preview-empty {
      display: flex;
      align-items: center;
      justify-content: center;
      padding: 28px;
      color: var(--muted);
      text-align: center;
      line-height: 1.6;
    }

    .preview-frame,
    .preview-video {
      display: block;
      width: 100%;
      min-height: 420px;
      border: 0;
      background: #fff;
    }

    .preview-video {
      background: #050505;
    }

    @media (max-width: 720px) {
      .layout {
        width: min(100vw - 18px, 100%);
        padding: 10px 0 18px;
      }

      .hero,
      .panel {
        border-radius: 18px;
      }

      .hero,
      .panel {
        padding: 16px;
      }

      .panel-header {
        align-items: flex-start;
        flex-direction: column;
      }
    }
  `;
}

function getCached(cache, key) {
  const entry = cache.get(key);
  if (!entry) {
    return undefined;
  }

  if (entry.expiresAt <= Date.now()) {
    cache.delete(key);
    return undefined;
  }

  return entry.value;
}

function setCached(cache, key, value, ttlMs = CACHE_TTL_MS) {
  const effectiveTtl = Math.max(5_000, ttlMs);
  cache.set(key, {
    value,
    expiresAt: Date.now() + effectiveTtl
  });
}

function getCacheNamespace(env, authMode) {
  return `${authMode}:${env.DRIVE_ROOT_FOLDER_ID.trim()}`;
}

function copyHeader(source, target, headerName) {
  const value = source.get(headerName);
  if (value) {
    target.set(headerName, value);
  }
}

class DriveRequestError extends Error {
  constructor(status, message) {
    super(message);
    this.name = "DriveRequestError";
    this.status = status;
  }

  static async fromResponse(response) {
    let message = `${response.status} ${response.statusText}`;

    try {
      const payload = await response.clone().json();
      message = payload?.error?.message || payload?.error_description || message;
    } catch {
      const text = await response.text();
      if (text) {
        message = text;
      }
    }

    return new DriveRequestError(response.status, message);
  }
}
