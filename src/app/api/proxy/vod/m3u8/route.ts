/* eslint-disable no-console,@typescript-eslint/no-explicit-any */

import { NextResponse } from "next/server";

import { getConfig } from "@/lib/config";
import { getBaseUrl, resolveUrl } from "@/lib/live";
import { validateProxyUrlServerSide } from '@/lib/server/ssrf';
import { buildProxyM3u8Headers, buildProxyStreamHeaders } from '@/lib/server/proxy-headers';

export const runtime = 'nodejs';

// 上游取流超时：默认 12s。机房 IP 被 CDN 黑洞（只挂连接不回包）时，
// 宁可早点退回直连，也别让播放器干等默认的几百秒。
const PROXY_FETCH_TIMEOUT_MS = Number(process.env.PROXY_FETCH_TIMEOUT_MS) || 12000;

export async function GET(request: Request) {
  const { searchParams } = new URL(request.url);
  const url = searchParams.get('url');
  const source = searchParams.get('source'); // 视频源key

  if (!url) {
    return NextResponse.json({ error: 'Missing url' }, { status: 400 });
  }

  if (!source) {
    return NextResponse.json({ error: 'Missing source' }, { status: 400 });
  }

  // 检查该视频源是否启用了代理模式
  const config = await getConfig();
  const videoSource = config.SourceConfig?.find((s: any) => s.key === source);

  if (!videoSource) {
    return NextResponse.json({ error: 'Source not found' }, { status: 404 });
  }

  if (!videoSource.proxyMode) {
    return NextResponse.json({ error: 'Proxy mode not enabled for this source' }, { status: 403 });
  }

  let response: Response | null = null;
  let responseUsed = false;

  try {
    const decodedUrl = decodeURIComponent(url);

    // 安全校验：防 SSRF 拦截请求内网或非法 URL
    const isSafeUrl = await validateProxyUrlServerSide(decodedUrl);
    if (!isSafeUrl) {
      return NextResponse.json({ error: 'Proxy request to local or invalid network is forbidden' }, { status: 403 });
    }

    response = await fetch(decodedUrl, {
      cache: 'no-cache',
      redirect: 'follow',
      credentials: 'same-origin',
      // 上游卡死时不要无限等：超时按「取不到」处理，走下面的直连回退
      signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS),
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Referer': decodedUrl,
      },
    });

    if (!response.ok) {
      // 上游明确拒绝（403 / 444 之类最常见：CDN 只放行家宽或特定地区 IP）。
      // 直接 500 只会让人看到一句 Failed to fetch m3u8，什么线索都没有；
      // 这里改成 302 直连，并把上游状态码放进响应头 —— 播放器能再试一次，
      // F12 里也能立刻看出是谁拒绝的。
      console.warn(`[proxy/m3u8] upstream ${response.status} for ${decodedUrl}`);
      const fallback = NextResponse.redirect(decodedUrl, 302);
      fallback.headers.set('X-Proxy-Fallback', 'upstream');
      fallback.headers.set('X-Proxy-Upstream-Status', String(response.status));
      fallback.headers.set('Cache-Control', 'no-store');
      return fallback;
    }

    const contentType = response.headers.get('Content-Type') || '';
    // rewrite m3u8
    if (contentType.toLowerCase().includes('mpegurl') || contentType.toLowerCase().includes('octet-stream') || decodedUrl.includes('.m3u8')) {
      // 获取最终的响应URL（处理重定向后的URL）
      const finalUrl = response.url;
      const m3u8Content = await response.text();
      responseUsed = true; // 标记 response 已被使用

      // 使用最终的响应URL作为baseUrl，而不是原始的请求URL
      const baseUrl = getBaseUrl(finalUrl);

      // 重写 M3U8 内容
      const modifiedContent = rewriteM3U8Content(m3u8Content, baseUrl, request, source);

      const headers = buildProxyM3u8Headers(contentType || undefined);
      return new Response(modifiedContent, { headers });
    }
    // just proxy
    const headers = buildProxyStreamHeaders(
      response.headers.get('Content-Type') || 'application/vnd.apple.mpegurl'
    );
    headers.set('Cache-Control', 'no-cache');

    // 直接返回视频流
    return new Response(response.body, {
      status: 200,
      headers,
    });
  } catch (error) {
    // 网络层失败（DNS 解析不到、TLS 握手失败、超时被 abort、响应不是合法 playlist…）
    // 同样退回 302 直连，并把原因塞进响应头。
    const reason = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    console.warn(`[proxy/m3u8] fetch failed: ${reason} (${url})`);
    try {
      const fallback = NextResponse.redirect(decodeURIComponent(url), 302);
      fallback.headers.set('X-Proxy-Fallback', 'error');
      fallback.headers.set('X-Proxy-Error', reason.slice(0, 200));
      fallback.headers.set('Cache-Control', 'no-store');
      return fallback;
    } catch {
      return NextResponse.json({ error: 'Failed to fetch m3u8', reason }, { status: 500 });
    }
  } finally {
    // 确保 response 被正确关闭以释放资源
    if (response && !responseUsed) {
      try {
        response.body?.cancel();
      } catch (error) {
        // 忽略关闭时的错误
        console.warn('Failed to close response body:', error);
      }
    }
  }
}

/**
 * 推出本代理的挂载路径（形如 `/api/proxy/vod`），用于生成 playlist 子链。
 *
 * 子链一律写成「站点根相对路径」：浏览器、hls.js、原生 HLS 都按 playlist
 * 自身的 URL 去解析相对路径，协议与主机名自动继承，不需要任何推断。
 *
 * 旧实现用 Referer 猜协议、缺省 'http'、再用 Host 拼绝对地址，结果是：
 * 播放页强制 `referrer: no-referrer` 时 Referer 必为空 → https 站点生成
 * `http://…/segment?…` 子链 → 被浏览器当混合内容拦掉，ts 根本不发请求。
 * 另外用路径还顺带解决反代改写 Host、站点挂子路径（basePath）两种错拼。
 */
function proxyBaseFromRequest(req: Request): string {
  try {
    const pathname = new URL(req.url).pathname;
    const base = pathname.replace(/\/m3u8\/?$/, '');
    return base || '/api/proxy/vod';
  } catch {
    return '/api/proxy/vod';
  }
}

function rewriteM3U8Content(content: string, baseUrl: string, req: Request, source: string) {
  const proxyBase = proxyBaseFromRequest(req);

  const lines = content.split('\n');
  const rewrittenLines: string[] = [];

  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();

    // 处理 TS 片段 URL 和其他媒体文件
    if (line && !line.startsWith('#')) {
      const resolvedUrl = resolveUrl(baseUrl, line);
      const proxyUrl = `${proxyBase}/segment?url=${encodeURIComponent(resolvedUrl)}&source=${source}`;
      rewrittenLines.push(proxyUrl);
      continue;
    }

    // 处理 EXT-X-MAP 标签中的 URI
    if (line.startsWith('#EXT-X-MAP:')) {
      line = rewriteMapUri(line, baseUrl, proxyBase, source);
    }

    // 处理 EXT-X-KEY 标签中的 URI
    if (line.startsWith('#EXT-X-KEY:')) {
      line = rewriteKeyUri(line, baseUrl, proxyBase, source);
    }

    // 处理嵌套的 M3U8 文件 (EXT-X-STREAM-INF)
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      rewrittenLines.push(line);
      // 下一行通常是 M3U8 URL
      if (i + 1 < lines.length) {
        i++;
        const nextLine = lines[i].trim();
        if (nextLine && !nextLine.startsWith('#')) {
          const resolvedUrl = resolveUrl(baseUrl, nextLine);
          const proxyUrl = `${proxyBase}/m3u8?url=${encodeURIComponent(resolvedUrl)}&source=${source}`;
          rewrittenLines.push(proxyUrl);
        } else {
          rewrittenLines.push(nextLine);
        }
      }
      continue;
    }

    rewrittenLines.push(line);
  }

  return rewrittenLines.join('\n');
}

function rewriteMapUri(line: string, baseUrl: string, proxyBase: string, source: string) {
  const uriMatch = line.match(/URI="([^"]+)"/);
  if (uriMatch) {
    const originalUri = uriMatch[1];
    const resolvedUrl = resolveUrl(baseUrl, originalUri);
    const proxyUrl = `${proxyBase}/segment?url=${encodeURIComponent(resolvedUrl)}&source=${source}`;
    return line.replace(uriMatch[0], `URI="${proxyUrl}"`);
  }
  return line;
}

function rewriteKeyUri(line: string, baseUrl: string, proxyBase: string, source: string) {
  const uriMatch = line.match(/URI="([^"]+)"/);
  if (uriMatch) {
    const originalUri = uriMatch[1];
    const resolvedUrl = resolveUrl(baseUrl, originalUri);
    const proxyUrl = `${proxyBase}/key?url=${encodeURIComponent(resolvedUrl)}&source=${source}`;
    return line.replace(uriMatch[0], `URI="${proxyUrl}"`);
  }
  return line;
}
