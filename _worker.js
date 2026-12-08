/**
 * _worker.js —— 把仓库里的 .md5 静态文件变成 MD5 查询接口
 *
 * 部署方式（二选一）：
 *   A. Cloudflare Pages「高级模式」：本文件放站点根目录，随 Pages 一起发布；
 *   B. Cloudflare Workers：把 ASSETS 绑定到同名 Pages 项目（或纯网络抓取，见 ASSETS_URL）。
 *
 * 路由：
 *   GET /md5/js/index.js                  → 纯文本哈希（默认）
 *   GET /md5?path=/js/index.js            → 同上
 *   GET /md5/js/index.js?format=json      → {"file":"...","md5":"...","size":123,"source":"sidecar"}
 *   GET /md5?url=https://raw.githubusercontent.com/cluntop/tvbox/main/pg.jar
 *   HEAD /md5/pg.jar                      → 只取头
 *
 * 取哈希顺序：
 *   1) 先读同目录已有的 <文件>.md5（仓库 Actions 已生成，命中就直接返回，几乎零成本）
 *   2) 没有 sidecar 就现算（纯 JS MD5，支持 .json 等未生成 md5 的文件）
 */

const HASH_RE = /^[0-9a-f]{32}$/;
const MAX_BYTES = 48 * 1024 * 1024;          // 超过 48MB 不现算，避免 Worker 超时
const ALLOW_HOSTS = [                         // 允许外部抓取的域名，按需增删
  "clun.top",
  "raw.githubusercontent.com",
  "github.com",
];
const CACHE_SECONDS = 300;                    // 浏览器缓存
const EDGE_CACHE_SECONDS = 86400;             // 边缘缓存

const edgeCache =
  globalThis.caches && globalThis.caches.default ? globalThis.caches.default : null;

/* ------------------------------ 纯 JS MD5 ------------------------------ */
const SHIFT = [
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
];
const K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 4294967296) >>> 0;
}

export function md5Hex(input) {
  const bytes = input instanceof Uint8Array ? input : new TextEncoder().encode(String(input));
  const n = bytes.length;
  const total = (((n + 8) >> 6) + 1) << 6;      // 补位后长度（64 的倍数）
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[n] = 0x80;

  const view = new DataView(buf.buffer);
  const bitLen = n * 8;
  view.setUint32(total - 8, bitLen >>> 0, true);
  view.setUint32(total - 4, Math.floor(bitLen / 4294967296), true);

  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  const M = new Uint32Array(16);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) M[i] = view.getUint32(off + i * 4, true);

    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F, g;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      F = (F + A + K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      const s = SHIFT[i];
      B = (B + ((F << s) | (F >>> (32 - s)))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, a0, true);
  ov.setUint32(4, b0, true);
  ov.setUint32(8, c0, true);
  ov.setUint32(12, d0, true);
  return Array.from(out, (b) => b.toString(16).padStart(2, "0")).join("");
}

/* ------------------------------ 工具函数 ------------------------------ */
function json(obj, status = 200, extra = {}) {
  return new Response(JSON.stringify(obj, null, 2) + "\n", {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      ...extra,
    },
  });
}

function text(body, status = 200, extra = {}) {
  return new Response(body, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "access-control-allow-origin": "*",
      ...extra,
    },
  });
}

/** 判断目标是否是允许抓取的外部地址 */
function externalAllowed(targetHost) {
  return ALLOW_HOSTS.some((h) => targetHost === h || targetHost.endsWith("." + h));
}

/** 取文件内容：优先同站静态资源（Pages ASSETS），否则走网络 */
async function loadResource(srcUrl, env, origin) {
  const sameSite = new URL(srcUrl).origin === origin;
  if (sameSite && env && env.ASSETS) {
    return env.ASSETS.fetch(new Request(srcUrl, { method: "GET" }));
  }
  return fetch(srcUrl, {
    headers: { "user-agent": "md5-api/1.0" },
    cf: { cacheTtl: 600 },
  });
}

/** 读同目录 sidecar 的 <file>.md5 */
async function readSidecar(srcUrl, env, origin) {
  try {
    const res = await loadResource(srcUrl + ".md5", env, origin);
    if (!res.ok) return null;
    const body = (await res.text()).trim().toLowerCase();
    const first = body.split(/\s+/)[0];
    return HASH_RE.test(first) ? first : null;
  } catch {
    return null;
  }
}

/* ------------------------------ 主入口 ------------------------------ */
export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    // 非 /md5 路径：静态资源优先；.md5 后缀在文件缺失时自动现算
    if (!/^\/md5(\/|$)/.test(url.pathname)) {
      const isMd5Path = url.pathname.toLowerCase().endsWith(".md5");
      if (!env || !env.ASSETS) {
        if (!isMd5Path) return text("Not Found", 404);
        return this.fetch(new Request(url.origin + "/md5" + url.pathname.slice(0, -4), request), env);
      }

      const res = await env.ASSETS.fetch(request);
      if (!isMd5Path) return res;

      const ctype = (res.headers.get("content-type") || "").toLowerCase();
      // 仓库里真实存在 .md5 文件，直接返回
      if (res.ok && !ctype.includes("text/html")) return res;

      // 不存在：去掉 .md5 现算，先试 /name（pg.jar.md5 这种），再试 /name.json（fun.md5 这种）
      const base = url.pathname.slice(0, -4);
      let r = await this.fetch(new Request(url.origin + "/md5" + base + url.search, request), env);
      if (r.status !== 404) return r;
      return this.fetch(new Request(url.origin + "/md5" + base + ".json" + url.search, request), env);
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return json({ ok: false, error: "method_not_allowed" }, 405, { allow: "GET, HEAD" });
    }

    // 目标：?path= / ?url= / /md5/xxx
    let target =
      url.searchParams.get("path") ||
      url.searchParams.get("url") ||
      decodeURIComponent(url.pathname.replace(/^\/md5\/?/, ""));

    if (!target) {
      return json(
        {
          ok: false,
          error: "missing_param",
          usage: [
            "/md5/js/index.js",
            "/md5?path=/js/index.js",
            "/md5?url=https://raw.githubusercontent.com/cluntop/tvbox/main/pg.jar",
            "追加 &format=json 返回结构化结果",
          ],
        },
        400
      );
    }

    // 组装真实地址
    let srcUrl;
    try {
      if (/^https?:\/\//i.test(target)) {
        const t = new URL(target);
        if (!externalAllowed(t.hostname)) {
          return json({ ok: false, error: "host_not_allowed", host: t.hostname }, 403);
        }
        srcUrl = t.toString();
      } else {
        srcUrl = new URL(target.startsWith("/") ? target : "/" + target, url.origin).toString();
      }
    } catch {
      return json({ ok: false, error: "bad_target" }, 400);
    }

    const wantJson =
      url.searchParams.get("format") === "json" ||
      (request.headers.get("accept") || "").includes("application/json");

    const noCache = url.searchParams.get("nocache") === "1";

    const cacheKey = new Request(
      `${url.origin}/__md5cache?target=${encodeURIComponent(srcUrl)}`,
      { method: "GET" }
    );

    if (edgeCache && !noCache) {
      const hit = await edgeCache.match(cacheKey);
      if (hit) {
        const payload = await hit.json();
        return wantJson ? json({ ...payload, cached: true }) : text(payload.md5 + "\n", 200, {
          "cache-control": `public, max-age=${CACHE_SECONDS}`,
          etag: `"${payload.md5}"`,
          "x-md5-source": payload.source,
        });
      }
    }

    let md5 = await readSidecar(srcUrl, env, url.origin);
    let source = "sidecar";
    let size = null;

    if (!md5) {
      let res;
      try {
        res = await loadResource(srcUrl, env, url.origin);
      } catch (e) {
        return json({ ok: false, error: "fetch_failed", detail: String(e) }, 502);
      }
      if (!res.ok) {
        return json({ ok: false, error: "source_not_found", status: res.status, target: srcUrl }, 404);
      }
      // 站点开了单页回落（SPA）时，不存在的路径也会返回 200 + index.html，
      // 这里拦掉，免得把首页的哈希当成目标文件的哈希返回
      const ctype = (res.headers.get("content-type") || "").toLowerCase();
      const tpath = new URL(srcUrl).pathname.toLowerCase();
      const htmlTarget = tpath.endsWith(".html") || tpath.endsWith(".htm") || tpath.endsWith("/");
      if (ctype.includes("text/html") && !htmlTarget) {
        return json(
          { ok: false, error: "source_not_found", hint: "目标返回 HTML（疑似站点回落页），文件可能不存在", target: srcUrl },
          404
        );
      }
      const len = Number(res.headers.get("content-length") || 0);
      if (len > MAX_BYTES) {
        return json({ ok: false, error: "file_too_large", size: len, limit: MAX_BYTES }, 413);
      }
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > MAX_BYTES) {
        return json({ ok: false, error: "file_too_large", size: buf.byteLength, limit: MAX_BYTES }, 413);
      }
      size = buf.byteLength;
      md5 = md5Hex(buf);
      source = "computed";
    }

    const payload = { ok: true, file: srcUrl, md5, size, source, cached: false };

    if (edgeCache && !noCache) {
      const toCache = new Response(JSON.stringify(payload), {
        headers: { "content-type": "application/json; charset=utf-8" },
      });
      toCache.headers.set("cache-control", `public, max-age=${EDGE_CACHE_SECONDS}`);
      await edgeCache.put(cacheKey, toCache.clone()).catch(() => {});
    }

    if (wantJson) {
      return json(payload, 200, { "cache-control": `public, max-age=${CACHE_SECONDS}` });
    }

    return text(md5 + "\n", 200, {
      "cache-control": `public, max-age=${CACHE_SECONDS}`,
      etag: `"${md5}"`,
      "x-md5-source": source,
      "x-md5-file": srcUrl,
    });
  },
};