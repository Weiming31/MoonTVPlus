#!/usr/bin/env node
/**
 * 自愈补丁：让 m3u8 代理的子链始终是「站点根相对路径」。
 *
 * 背景
 *   上游 src/app/api/proxy/vod/m3u8/route.ts 的 rewriteM3U8Content() 用 Referer
 *   推断协议、缺省 'http'，再用 Host 拼绝对地址：
 *
 *     const referer = req.headers.get('referer');
 *     let protocol = 'http';
 *     const proxyBase = `${protocol}://${host}/api/proxy/vod`;
 *
 *   而 src/app/play/page.tsx 会往播放页插 <meta name="referrer" content="no-referrer">，
 *   于是 Referer 必为空 → https 站点生成的 ts 子链是 http://… → 浏览器按混合内容拦截，
 *   这就是「MoonTV 自带代理不代理 ts」的根因。
 *
 * 修法
 *   改由请求 URL 的 pathname 推挂载路径，子链写 /api/proxy/vod/segment?…：
 *   浏览器按 playlist 自身 URL 解析，协议/主机自动继承；反代改写 Host、
 *   站点挂 basePath 也一并解决。
 *
 * 为什么要这个脚本
 *   route.ts 是上游文件，上游一改我们就可能被同步覆盖（或者 merge 冲突时被
 *   「取上游版本」一键丢掉）。这个脚本是幂等的：跑一次就把补丁写回去，
 *   已经修过则原样退出。它被挂在
 *     - scripts/skin-overlay.mjs（本地/EdgeOne/Docker 每次构建前）
 *     - .github/workflows/sync-upstream.yml（合并上游之后，自动提交并推送）
 *   两个入口上，所以「同步上游」不会再把修复抹掉。
 *
 * 用法
 *   node scripts/ensure-m3u8-proxy-base.mjs           # 需要时改写文件
 *   node scripts/ensure-m3u8-proxy-base.mjs --check   # 只检查，不改写（CI 用）
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const TARGET = join(ROOT, 'src', 'app', 'api', 'proxy', 'vod', 'm3u8', 'route.ts');

const MARK = 'proxyBaseFromRequest';

const HELPER = `/**
 * 推出本代理的挂载路径（形如 \`/api/proxy/vod\`），用于生成 playlist 子链。
 *
 * 子链一律写成「站点根相对路径」：浏览器、hls.js、原生 HLS 都按 playlist
 * 自身的 URL 去解析相对路径，协议与主机名自动继承，不需要任何推断。
 *
 * 旧实现用 Referer 猜协议、缺省 'http'、再用 Host 拼绝对地址，结果是：
 * 播放页强制 \`referrer: no-referrer\` 时 Referer 必为空 → https 站点生成
 * \`http://…/segment?…\` 子链 → 被浏览器当混合内容拦掉，ts 根本不发请求。
 * 另外用路径还顺带解决反代改写 Host、站点挂子路径（basePath）两种错拼。
 */
function ${MARK}(req: Request): string {
  try {
    const pathname = new URL(req.url).pathname;
    const base = pathname.replace(/\\/m3u8\\/?$/, '');
    return base || '/api/proxy/vod';
  } catch {
    return '/api/proxy/vod';
  }
}

`;

const OLDBLOCK = /\/\/ 从 referer 头提取协议信息[\s\S]*?const proxyBase = `\$\{protocol\}:\/\/\$\{host\}\/api\/proxy\/vod`;\n/;
const NEWLINE = `  const proxyBase = ${MARK}(req);\n`;

const args = new Set(process.argv.slice(2));
const CHECK_ONLY = args.has('--check');

function log(msg) {
  console.log(`[proxy-base] ${msg}`);
}

function fail(msg) {
  console.error(`[proxy-base] ✗ ${msg}`);
  process.exit(1);
}

let src;
try {
  src = readFileSync(TARGET, 'utf8');
} catch (error) {
  fail(`读不到 ${TARGET}（${error.message}）`);
}

// 已经修好：幂等退出
if (src.includes(`${MARK}(req)`)) {
  log('已是相对路径版，无需改动');
  process.exit(0);
}

if (!src.includes('function rewriteM3U8Content(')) {
  fail('route.ts 结构与预期不符（找不到 rewriteM3U8Content），请人工检查');
}

if (!OLDBLOCK.test(src)) {
  fail('route.ts 里既没有旧版 Referer 拼址，也没有新版路径推断 —— 上游可能重写了这段，请人工检查');
}

if (CHECK_ONLY) {
  fail('需要重新应用补丁（--check 模式不改写）');
}

// 1) 在 rewriteM3U8Content 之前插入 helper（若上游已带同名函数则跳过）
let out = src;
if (!out.includes(`function ${MARK}(`)) {
  out = out.replace('function rewriteM3U8Content(', `${HELPER}function rewriteM3U8Content(`);
}

// 2) 用路径推断替换整段 Referer/host 拼址
out = out.replace(OLDBLOCK, NEWLINE);

writeFileSync(TARGET, out, 'utf8');
log('已写回：playlist 子链改用站点根相对路径（proxyBaseFromRequest）');