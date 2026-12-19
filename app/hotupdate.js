/* ============================================================================
   hotupdate.js —— 热更新引擎（纯 Node，不依赖 Electron，方便单测）
   ----------------------------------------------------------------------------
   一次热更新 = 下载 300KB 的 payload zip → 校验 → 解到临时目录 → 改名成正式版本
                → 把「当前版本.txt」指过去。整个过程不碰 exe、不需要管理员权限。

   目录约定（%APPDATA%\配网物料编辑器\运行文件\）：
       当前版本.txt      "1.08"          ← bootstrap 读它决定用哪份代码
       上一版本.txt      "1.07"          ← 回滚用
       启动中.json       启动标记（bootstrap 管）
       1.08\             app.html / main.js / …
       1.07\             上一版（留着兜底）
       已下载.json       最近一次下好的版本

   校验三道，任何一道不过就当没下过，绝不让半截包上线：
     ① 整个 zip 的 SHA-256（来自 version.json，传输完整性）
     ② 包内 清单.json 里的版本号必须和清单写的一致（防张冠李戴）
     ③ 每个文件的 SHA-256 + 大小（防解包残缺、防被杀软改文件）

   ★ 只写 base 目录，不写注册表、不写系统目录 —— 装在哪都能用，U 盘也能用。
   ============================================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const zlib = require("zlib");
const http = require("http");
const https = require("https");

/* 一份完整代码必须有这些（少一个 bootstrap 就不认） */
const FILES = ["app.html", "login.html", "main.js", "preload.js", "preload-login.js",
               "auth.js", "updater.js", "accounts.js", "hotupdate.js", "icon_512.png"];

const MAX_ZIP = 60 * 1024 * 1024;      /* 正常 300KB，留足余量，超了直接判异常 */
/* ★ 解压总量上限（防 zip bomb）：一个 300KB 的包可以声明成几个 GB 的展开体积。
   以前只在"inflate 之后"比对 header 里声明的 usize，而且声明成 0 就能跳过检查 ——
   等于完全没有防护。现在两道：① 先扫中心目录，累计声明体积超限直接拒绝；
   ② inflate 时带 maxOutputLength，实际输出超限立刻中断。 */
const MAX_UNZIP_TOTAL = 120 * 1024 * 1024;
const MAX_UNZIP_ONE = 40 * 1024 * 1024;
const IDLE_MS = 30000;                 /* 30 秒没有任何数据就放弃 */
const REDIRECT_MAX = 5;

/* ---------------- 地址校验：只走 HTTPS + 只认自家域名 ----------------
   以前 http:// 也照下，等于把"执行任意代码"的入口开在明文通道上：
   谁能在网络中间替换 payload，谁就能在客户机上跑任意主进程代码。
   本地回环放行（开发/自动化测试要起本地 http 服务）。 */
const ALLOW_HOSTS = [
  "gitee.com", "www.gitee.com", "gitee.io",
  "github.com", "raw.githubusercontent.com", "objects.githubusercontent.com", "codeload.github.com"
];
/* ★ Gitee / GitHub 的 raw 地址会 302 跳到自家 CDN：
     https://gitee.com/<repo>/raw/master/version.json
       → https://raw.giteeusercontent.com/<repo>/raw/master/version.json?signature=...
   落点域名和仓库域名不是同一个。只放行仓库域名的话，请求会被自己的白名单拦死，
   现场表现就是「发了新版，客户端一点反应都没有」——v1.13 就栽在这。
   所以 CDN 域必须一起放行（仍然是 HTTPS、仍然只认自家体系）。 */
const ALLOW_SUFFIX = ["gitee.com", "giteeusercontent.com", "github.com", "githubusercontent.com"];
function hostAllowed(host) {
  if (ALLOW_HOSTS.indexOf(host) >= 0) return true;
  for (let i = 0; i < ALLOW_SUFFIX.length; i++) {
    const sfx = ALLOW_SUFFIX[i];
    if (host === sfx || host.slice(-(sfx.length + 1)) === "." + sfx) return true;
  }
  return false;
}
function checkUrl(u) {
  const host = String(u.hostname || "").toLowerCase();
  const local = /^(127\.0\.0\.1|localhost|::1|\[::1\])$/.test(host);
  if (local) return "";
  if (u.protocol !== "https:") return "更新地址必须是 HTTPS（当前：" + u.protocol + "//" + host + "）";
  if (!hostAllowed(host)) return "更新地址不在允许的域名内：" + host;
  return "";
}

/* ---------------- 小工具 ---------------- */
function readTxt(f) {
  try { return String(fs.readFileSync(f, "utf8")).replace(/^\uFEFF/, "").trim(); } catch (e) { return ""; }
}
function writeTxt(f, s) {
  const tmp = f + ".tmp";
  fs.writeFileSync(tmp, s, "utf8");
  try { fs.unlinkSync(f); } catch (e) {}
  fs.renameSync(tmp, f);
}
function readJson(f, dflt) {
  try { return JSON.parse(fs.readFileSync(f, "utf8")) || dflt; } catch (e) { return dflt; }
}
function sha256(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }
function fileSha(f) { return sha256(fs.readFileSync(f)); }
function rmrf(p) { try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) { try { fs.rmdirSync(p, { recursive: true }); } catch (e2) {} } }
function mkdirp(p) { try { fs.mkdirSync(p, { recursive: true }); } catch (e) {} }
function safeVer(v) { return /^\d+(\.\d+){1,2}$/.test(String(v || "")) ? String(v) : ""; }

/* ---------------- 路径 ---------------- */
function paths(base) {
  return {
    base: base,
    cur: path.join(base, "当前版本.txt"),
    prev: path.join(base, "上一版本.txt"),
    done: path.join(base, "已下载.json"),
    part: path.join(base, "下载中.zip.part")
  };
}
function curVer(base) { return readTxt(paths(base).cur); }
function prevVer(base) { return readTxt(paths(base).prev); }
function verDir(base, ver) { return path.join(base, safeVer(ver)); }

/* 已经下好、等下次启动生效的版本（没有就返回 ""） */
function installed(base) {
  const o = readJson(paths(base).done, {});
  const v = safeVer(o && o.ver);
  if (!v) return "";
  if (!isComplete(verDir(base, v))) return "";
  return v;
}

/* ★ v1.47 同号热更：最近一次热更落盘的包校验值（没有或格式不对返回 ""）。
   同版本号重发时，客户端拿它和云端清单里的 sha256 对比：不一样才重装。 */
function installedSha(base) {
  const o = readJson(paths(base).done, {});
  const s = String((o && o.sha256) || "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(s) ? s : "";
}

/* ★ v1.50h：老版本落盘时不写 sha256（v1.47 的 bug），同号热更因此每次都判"内容变了"，
   每小时重下一遍、还连带自动重启。现场升上来第一晚会反复重启就是这个。
   兜底：done 里的版本号 == 当前正在跑的版本号，且包大小和云端一致 → 认作"已经装了这一包"。
   只在 sha256 缺失时才走这条，新落盘的包永远以 sha256 为准。 */
function samePackAlready(base, ver, cloudSize) {
  if (installedSha(base)) return false;          /* 有精确校验值就不猜 */
  const o = readJson(paths(base).done, {});
  if (!o || String(o.ver) !== String(safeVer(ver))) return false;
  if (String(o.ver) !== curVer(base)) return false;
  if (!cloudSize || Number(o.size) !== Number(cloudSize)) return false;
  return true;
}

function isComplete(dir) {
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    return FILES.every(n => fs.existsSync(path.join(dir, n)));
  } catch (e) { return false; }
}

/* ---------------- CRC32（zip 自带的完整性校验） ---------------- */
let CRC_TAB = null;
function crc32(buf) {
  if (!CRC_TAB) {
    CRC_TAB = new Int32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      CRC_TAB[n] = c;
    }
  }
  let c = -1;
  for (let i = 0; i < buf.length; i++) c = CRC_TAB[(c ^ buf[i]) & 0xFF] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
}

/* ---------------- 解压 ----------------
   只支持 zip（store / deflate 两种，发版脚本用的是 deflate），文件必须都在根目录。
   没有引入任何第三方库：node 自带的 zlib 就够。 */
function unzipTo(buf, outDir) {
  let eocd = -1;
  const low = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= low; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error("不是有效的 zip 包");

  const count = buf.readUInt16LE(eocd + 10);
  let off = buf.readUInt32LE(eocd + 16);
  if (!count) throw new Error("zip 包是空的");

  /* 第一遍：只读中心目录，统计"声明的展开体积"。
     zip bomb 的典型特征就是总量畸大，这一步在解压前就能拦住。 */
  {
    let o = off, total = 0;
    for (let i = 0; i < count; i++) {
      if (o + 46 > buf.length || buf.readUInt32LE(o) !== 0x02014b50) throw new Error("zip 目录损坏");
      const usize0 = buf.readUInt32LE(o + 24);
      const nlen0 = buf.readUInt16LE(o + 28), elen0 = buf.readUInt16LE(o + 30), clen0 = buf.readUInt16LE(o + 32);
      if (usize0 > MAX_UNZIP_ONE) throw new Error("包内单个文件过大（" + Math.round(usize0 / 1048576) + "MB），拒绝解压");
      total += usize0;
      if (total > MAX_UNZIP_TOTAL) throw new Error("更新包展开后过大（超过 " + Math.round(MAX_UNZIP_TOTAL / 1048576) + "MB），拒绝解压");
      o += 46 + nlen0 + elen0 + clen0;
    }
  }

  const names = [];
  for (let i = 0; i < count; i++) {
    if (off + 46 > buf.length || buf.readUInt32LE(off) !== 0x02014b50) throw new Error("zip 目录损坏");
    const method = buf.readUInt16LE(off + 10);
    const crc = buf.readUInt32LE(off + 16);
    const csize = buf.readUInt32LE(off + 20);
    const usize = buf.readUInt32LE(off + 24);
    const nlen = buf.readUInt16LE(off + 28);
    const elen = buf.readUInt16LE(off + 30);
    const clen = buf.readUInt16LE(off + 32);
    const lho = buf.readUInt32LE(off + 42);
    const name = buf.slice(off + 46, off + 46 + nlen).toString("utf8");
    off += 46 + nlen + elen + clen;

    if (!name || /\/$/.test(name)) continue;                 /* 目录项跳过 */
    if (name.indexOf("\\") >= 0 || name.indexOf("/") >= 0) throw new Error("包内有子目录：" + name);
    if (name === "." || name === ".." || /^[a-zA-Z]:/.test(name)) throw new Error("包内文件名不安全：" + name);
    if (lho + 30 > buf.length || buf.readUInt32LE(lho) !== 0x04034b50) throw new Error("zip 数据头损坏：" + name);

    const lnlen = buf.readUInt16LE(lho + 26);
    const lelen = buf.readUInt16LE(lho + 28);
    const start = lho + 30 + lnlen + lelen;
    if (start + csize > buf.length) throw new Error("zip 数据被截断：" + name);
    const raw = buf.slice(start, start + csize);

    let data;
    if (method === 0) {
      if (raw.length > MAX_UNZIP_ONE) throw new Error("包内文件过大：" + name);
      data = raw;
    } else if (method === 8) {
      /* maxOutputLength：真解出来超过上限就直接抛错，不会先把内存吃满 */
      try { data = zlib.inflateRawSync(raw, { maxOutputLength: MAX_UNZIP_ONE }); }
      catch (e) { throw new Error("解压失败或体积超限：" + name); }
    } else throw new Error("不支持的压缩方式 " + method + "：" + name);

    if (usize && data.length !== usize) throw new Error("解压后大小不对：" + name);
    if (crc32(data) !== crc) throw new Error("文件校验失败（CRC）：" + name);

    mkdirp(outDir);
    fs.writeFileSync(path.join(outDir, name), data);
    names.push(name);
  }
  return names;
}

/* ---------------- 解包 + 三重校验 ---------------- */
function installZip(base, zipBuf, ver, log, dry) {
  const v = safeVer(ver);
  if (!v) throw new Error("版本号不合法：" + ver);
  mkdirp(base);

  const tmp = path.join(base, "_tmp_" + v);
  rmrf(tmp);
  mkdirp(tmp);
  let names;
  try { names = unzipTo(zipBuf, tmp); }
  catch (e) { rmrf(tmp); throw e; }

  /* ② 清单 */
  let man;
  try { man = JSON.parse(fs.readFileSync(path.join(tmp, "清单.json"), "utf8")); }
  catch (e) { rmrf(tmp); throw new Error("更新包里没有清单.json"); }
  if (!man || String(man.ver) !== v) {
    rmrf(tmp);
    throw new Error("更新包版本对不上（清单写的是 " + (man && man.ver) + "，应为 " + v + "）");
  }
  /* ③ 逐文件校验 */
  const want = man.files || {};
  for (const n of FILES) {
    const m = want[n];
    if (!m || !m.sha256) { rmrf(tmp); throw new Error("更新包缺少文件：" + n); }
  }
  for (const n of Object.keys(want)) {
    const f = path.join(tmp, n);
    let buf;
    try { buf = fs.readFileSync(f); } catch (e) { rmrf(tmp); throw new Error("更新包缺少文件：" + n); }
    if (Number(want[n].size) !== buf.length) { rmrf(tmp); throw new Error("文件大小不对：" + n); }
    if (sha256(buf).toLowerCase() !== String(want[n].sha256).toLowerCase()) {
      rmrf(tmp); throw new Error("文件内容被改动过：" + n);
    }
  }

  if (dry) {
    /* 演练模式：校验全过就算成功，但什么都不落地 */
    rmrf(tmp);
    if (log) log("演练模式：v" + v + " 校验通过（" + (zipBuf.length / 1024).toFixed(0) + "KB），未安装");
    return { ver: v, dir: "", bytes: zipBuf.length, dry: true };
  }

  /* 改成正式目录名。
     ★ v1.50h 同号热更：v === 当前正在跑的版本时，dst 就是进程正在用的代码目录，
       不能先 rmrf 再改名 —— 删一半改名失败就两头落空（旧目录残缺、新目录没到位）。
       做法：先把旧目录整体改名让开（原子操作，失败就中止，旧目录完好），
       新目录就位后再删旧目录。 */
  const dst = path.join(base, v);
  let oldDir = "";
  if (fs.existsSync(dst)) {
    if (curVer(base) === v) {
      oldDir = path.join(base, "_prev_" + v + "_" + Date.now());
      try { fs.renameSync(dst, oldDir); }
      catch (e) {
        rmrf(tmp);
        throw new Error("当前版本目录正被占用，暂时无法替换（请关闭软件后重启再更新）：" + (e && e.message || e));
      }
    } else {
      rmrf(dst);
    }
  }
  try { fs.renameSync(tmp, dst); }
  catch (e) {
    if (oldDir) { try { fs.renameSync(oldDir, dst); } catch (e2) {} }   /* 回滚，别把旧版弄丢 */
    rmrf(tmp);
    throw new Error("更新包落地失败：" + (e && e.message || e));
  }
  if (oldDir) rmrf(oldDir);

  /* ★ v1.50h：把整包 sha256 记下来 —— 同号重发靠它判断"这一包装过没有"。
     以前只写 ver/at/size，installedSha 永远读空，等于每次都当成新包。 */
  writeTxt(paths(base).done, JSON.stringify({
    ver: v, at: new Date().toISOString(), size: zipBuf.length, sha256: sha256(zipBuf)
  }, null, 1));
  if (log) log("已下载 v" + v + "（" + (zipBuf.length / 1024).toFixed(0) + "KB，校验通过）");
  cleanup(base, v);
  return { ver: v, dir: dst, bytes: zipBuf.length };
}

/* ---------------- 清掉太老的版本目录（只留当前 + 上一版 + 刚下好的） ---------------- */
function cleanup(base, keepVer) {
  const keep = {};
  [curVer(base), prevVer(base), installed(base), keepVer].forEach(v => { if (v) keep[v] = 1; });
  let list = [];
  try { list = fs.readdirSync(base); } catch (e) { return; }
  for (const n of list) {
    if (!safeVer(n)) {
      if (/^_(tmp|prev)_/.test(n)) rmrf(path.join(base, n));
      continue;
    }
    if (keep[n]) continue;
    rmrf(path.join(base, n));
  }
}

/* ---------------- 下载 ---------------- */
function fetchToFile(url, file, info, hooks, depth) {
  depth = depth || 0;
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    const total = Number(info && info.size) || 0;
    const expectSha = String((info && info.sha256) || "").replace(/\s/g, "").toLowerCase();

    let u;
    try { u = new URL(String(url)); } catch (e) { return finish({ ok: false, error: "下载地址不合法" }); }
    const _bad = checkUrl(u);
    if (_bad) return finish({ ok: false, error: _bad });

    const mod = (u.protocol === "http:") ? http : https;
    const req = mod.get(u, {
      timeout: IDLE_MS,
      headers: {
        "User-Agent": "Mozilla/5.0 pmjs-hotupdate/1.0",
        "Accept": "*/*",
        "Cache-Control": "no-cache",
        "Pragma": "no-cache"
      }
    }, res => {
      const sc = res.statusCode || 0;
      if (sc >= 300 && sc < 400 && res.headers.location) {
        res.resume();
        if (depth >= REDIRECT_MAX) return finish({ ok: false, error: "跳转次数过多" });
        let next;
        try { next = new URL(res.headers.location, u).toString(); } catch (e) { return finish({ ok: false, error: "跳转地址不合法" }); }
        return fetchToFile(next, file, info, hooks, depth + 1).then(finish);
      }
      if (sc !== 200) { res.resume(); return finish({ ok: false, error: "HTTP " + sc }); }

      const len = Number(res.headers["content-length"]) || total;
      const chunks = [];
      let got = 0, lastEmit = 0;
      res.on("data", c => {
        got += c.length;
        if (got > MAX_ZIP) { try { req.destroy(); } catch (e) {} return finish({ ok: false, error: "更新包过大（超过 60MB）" }); }
        chunks.push(c);
        const now = Date.now();
        if (hooks && hooks.onProgress && (now - lastEmit > 200 || got === len)) {
          lastEmit = now;
          try { hooks.onProgress({ stage: "download", got: got, total: len, pct: len ? Math.min(99, Math.floor(got * 100 / len)) : 0 }); } catch (e) {}
        }
      });
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        if (!buf.length) return finish({ ok: false, error: "下载到的是空文件" });
        if (total && buf.length !== total) return finish({ ok: false, error: "大小不符（下到 " + buf.length + "，应为 " + total + "）" });
        const got = sha256(buf);
        if (expectSha && got !== expectSha) return finish({ ok: false, error: "校验值不符，已丢弃" });
        finish({ ok: true, buf: buf, bytes: buf.length });
      });
      res.on("error", e => finish({ ok: false, error: String(e && e.message || e) }));
    });
    req.on("timeout", () => { try { req.destroy(); } catch (e) {} finish({ ok: false, error: "连接超时" }); });
    req.on("error", e => finish({ ok: false, error: String(e && e.message || e) }));
  });
}

/* 对外主入口：下 + 装（不切换当前版本，切换在 apply 时做） */
function download(base, info, hooks) {
  hooks = hooks || {};
  const v = safeVer(info && info.ver);
  if (!v) return Promise.resolve({ ok: false, error: "清单里没有合法的版本号" });
  if (!info || !info.url) return Promise.resolve({ ok: false, error: "清单里没有下载地址" });
  const sha = String(info.sha256 == null ? "" : info.sha256).replace(/\s/g, "");
  if (!/^[0-9a-fA-F]{64}$/.test(sha)) {
    return Promise.resolve({ ok: false, error: "清单里没有校验值，出于安全不下载" });
  }
  info = Object.assign({}, info, { sha256: sha.toLowerCase() });

  const P = paths(base);
  mkdirp(base);
  return fetchToFile(info.url, P.part, info, hooks).then(r => {
    if (!r.ok) return r;
    try {
      if (hooks.onProgress) hooks.onProgress({ stage: "verify", pct: 100 });
      const dry = !!(global.__pmjsHot && global.__pmjsHot.dryRun);
      const out = installZip(base, r.buf, v, global.__pmjsHot && global.__pmjsHot.log, dry);
      if (!out.dry) {
        /* ★ v1.47 同号热更：把这次装的包校验值记进「已下载.json」。
           以后版本号不变、只重发内容时，客户端靠对比这个值判断"要不要重装"。 */
        try {
          const o = readJson(P.done, {});
          if (o && String(o.ver) === out.ver) {
            o.sha256 = sha.toLowerCase();
            writeTxt(P.done, JSON.stringify(o, null, 1));
          }
        } catch (e) {}
      }
      if (hooks.onProgress) hooks.onProgress({ stage: "done", pct: 100, ver: out.ver });
      return { ok: true, ver: out.ver, dir: out.dir, bytes: out.bytes, dry: !!out.dry };
    } catch (e) {
      return { ok: false, error: String(e && e.message || e) };
    }
  });
}

/* 把「当前版本」指过去。前一版记下来，出问题能退。 */
function apply(base, ver) {
  const v = safeVer(ver);
  if (!v) return { ok: false, error: "版本号不合法" };
  if (!isComplete(verDir(base, v))) return { ok: false, error: "这个版本的目录不完整，不能切过去" };
  const cur = curVer(base);
  if (cur && cur !== v) writeTxt(paths(base).prev, cur);
  writeTxt(paths(base).cur, v);
  if (global.__pmjsHot && global.__pmjsHot.log) global.__pmjsHot.log("切换到 v" + v + (cur ? "（原 v" + cur + "）" : ""));
  return { ok: true, ver: v, prev: cur };
}

/* 退回去（界面上"更新出问题"时用，也给测试用） */
function rollback(base) {
  const p = prevVer(base);
  if (!p || !isComplete(verDir(base, p))) return { ok: false, error: "没有可用的上一版" };
  writeTxt(paths(base).cur, p);
  return { ok: true, ver: p };
}

module.exports = {
  FILES, paths, curVer, prevVer, verDir, installed, installedSha, samePackAlready, isComplete,
  unzipTo, installZip, cleanup, download, apply, rollback,
  sha256, fileSha, crc32, safeVer
};
