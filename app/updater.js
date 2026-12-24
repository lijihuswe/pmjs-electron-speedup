/* ============================================================================
   updater.js —— "是不是最新版" 判定（纯 Node，不依赖 Electron）
   ----------------------------------------------------------------------------
   目标：单机软件也要知道外面有没有新版，并且【自己把小更新装上】。
         v1.08 起：小更新走热更新（300KB，见 hotupdate.js），
                    大更新（换内核）仍然线下发整包。

   怎么做：
     ① 启动后（24 小时最多一次）去读一个几百字节的 version.json；
     ② 拿它和本机版本比：
          · 本机 < min      → 立即停用（这个版本已经不支持了）
          · 本机 < latest   → 从【第一次发现新版那一刻】起算 5 天（120 小时），
                              这 5 天里照常用 + 后台把热更新包下好；
                              满 5 天才停用（断网期间这个倒计时暂停，见 evaluate）
          · 取不到（没网/内网/地址挂了）→ 什么都不做，照常用
     ③ 再叠一条纯离线兜底：超过 BUILD_UNTIL 这天，一次网都没连上也停用，
        防止"拔网线一直用老版本"。

   为什么判定放在主进程：
     页面里的 JS 用户能改，停用必须由主进程在执行登录前就拦下来。
     网页版没有主进程，只能在页面里判定（见 app.html / build_html.py 里的同名逻辑）。

   ★ 每次发新版：APP_VER 加 0.01（1.01 → 1.02 → 1.03 …），APP_BUILD 改成发版那天。
     version.json 里的 latest 用同样的写法（"1.02"），不要写成 "1.0.2"。
   ============================================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const http = require("http");
const https = require("https");

/* ---------------- 1. 版本与策略 ---------------- */
const APP_VER = "2.0.6";
const APP_BUILD = "2026-12-24";

/* 可用期限：★ 空串 = 永久，没有到期这回事（客户为一次性买断）。
   留空时下面的到期判定整段自动失效（daysBetween 拿不到日期 → 返回 null）：
   不会只读、不会挂黄条、不会因为"太久没联网"停用。
   只有将来改回订阅制、要重新上时间锁时，才在这里写 "YYYY-MM-DD"。 */
const BUILD_UNTIL = "";

/* ★ 优化C2：策略常量与判定核统一来自 update_logic.js（网页版共用同一份实现）。
   这里只保留别名引用，宿主差异（本机版本号/到期日）经 EVAL_DEF 注入 evaluate。 */
const UL = require("./update_logic.js");
const GRACE_HOURS = UL.GRACE_HOURS;
const SOON_DAYS = UL.SOON_DAYS;
const CLOCK_JUMP_MS = UL.CLOCK_JUMP_MS;
const clockJump = UL.clockJump;
const parseVer = UL.parseVer;
const cmpVer = UL.cmpVer;
const toMs = UL.toMs;
const dayStr = UL.dayStr;
const dayMs = UL.dayMs;
const daysBetween = UL.daysBetween;
const normPayload = UL.normPayload;
const needHot = UL.needHot;
/* evaluate 缺省值由宿主注入：本机版本 / 离线兜底到期日 / 宽限小时 */
const EVAL_DEF = { current: APP_VER, until: BUILD_UNTIL, graceHours: GRACE_HOURS };
function evaluate(o) { return UL.evaluate(o, EVAL_DEF); }

/* ---------------- 1.1 版本清单地址 ----------------
   两个地址指向同一个文件，用法不同：

   UPDATE_URL  —— 原始文件（raw）。Gitee 会 302 跳到 raw.giteeusercontent.com 并带上
                  一次性签名，所以这里必须写【不带 signature 的固定地址】，由程序自己跟跳转。
                  不带频率限制，主进程首选它。

   UPDATE_API  —— Gitee 开放接口，返回 base64 包装的 JSON。唯一的好处是带
                  Access-Control-Allow-Origin: *（允许跨域），网页版只能走这条。
                  匿名有频率限制，24 小时才查一次，够用。

   ★ 以后换仓库：只改 REPO / BRANCH 两行，另加 app.html、build_html.py 里的同名常量。
   调试时可用环境变量 PMJS_UPDATE_URL 临时覆盖（正式包里没人会设）。 */
const REPO = "zouyiii/pmjs-version";
const BRANCH = "master";
const UPDATE_URL = process.env.PMJS_UPDATE_URL ||
  ("https://gitee.com/" + REPO + "/raw/" + BRANCH + "/version.json");
const UPDATE_API = process.env.PMJS_UPDATE_API ||
  ("https://gitee.com/api/v5/repos/" + REPO + "/contents/version.json");

/* 两次联网检查的最小间隔。
   原来是 24 小时 —— 结果"刚发新版，客户打开软件一点提示都没有"，
   要等第二天才看得见。version.json 只有 500 字节，一小时一次毫无压力。 */
const CHECK_INTERVAL_MS = 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 6000;
const MAX_BODY = 64 * 1024;

/* 版本号比较 / 时间工具 / 判定核 / 包校验 / 热更判定：全部来自 update_logic.js（见文件头部）。 */

/* ---------------- 5. 本地状态文件（记录上次检查和"第一次发现新版"的时刻） ---------------- */
function stateFile(dir) { return path.join(dir, "更新状态.json"); }

function readState(dir) {
  try {
    const o = JSON.parse(fs.readFileSync(stateFile(dir), "utf8"));
    return (o && typeof o === "object" && !Array.isArray(o)) ? o : {};
  } catch (e) { return {}; }
}

function writeState(dir, o) {
  try {
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    const f = stateFile(dir);
    const tmp = f + ".tmp";
    const text = JSON.stringify(o, null, 1);
    fs.writeFileSync(tmp, text, "utf8");
    fs.renameSync(tmp, f);
  } catch (e) { /* 写不进去也不该影响使用 */ }
}

/* 用缓存里的信息算一次判定（不联网，同步，登录时用） */
function stateFromCache(dir, st) {
  st = st || readState(dir);
  /* 防系统时间往回拨：已经见过的最晚时刻说了算，把表调回去也续不了命 */
  const real = Date.now();
  const seenMax = toMs(st.maxTs);
  /* 超前半年以上的 maxTs 是老版本留下的坑（那时不判时钟），不能采信 */
  const usableMax = (seenMax != null && seenMax > real && !clockJump(real, seenMax)) ? seenMax : null;
  const now = usableMax != null ? usableMax : real;

  const out = evaluate({
    current: APP_VER,
    latest: st.latest, minVer: st.minVer,
    firstSeenTs: st.firstSeenTs, firstSeen: st.firstSeen,
    now: now, msg: st.msg,
    graceHours: st.graceHours, until: st.until,
    payload: st.payload || null, offlineSince: st.offlineSince,
    sigFail: st.sigFail || "", unsigned: st.unsigned || 0,
    clockSkew: clockJump(toMs(st.lastCheck), now)
  });
  /* 把最近一次联网的结果带出来：点版本号时如果这次没联上，
     界面必须说清楚"这是上次联网的结果"，不能拿旧缓存冒充"已是最新版本"。 */
  out.lastError = st.lastError || "";
  out.lastCheck = st.lastCheck || "";
  return out;
}

/* 同步取当前状态（读缓存，毫秒级，不阻塞登录） */
function state(dir) { return stateFromCache(dir); }

/* ---------------- 6. 联网取 version.json ----------------
   Gitee 的 raw 地址会 302 到另一个域名（带签名），所以这里必须自己跟跳转：
   Node 的 http.get 不像浏览器会自动跟，不处理就永远只拿到 302 的空响应。
   最多跳 3 次，防止被恶意地址绕圈。
   ------------------------------------------------------------------------ */
/* ---------------- 地址校验 ---------------- */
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

function fetchJson(url, timeoutMs, depth) {
  depth = depth || 0;
  return new Promise(resolve => {
    let done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    let u;
    try { u = new URL(String(url)); }
    catch (e) { return finish({ ok: false, error: "地址不合法" }); }
    /* 只走 HTTPS + 只认自家域名：version.json 决定了"从哪下、下什么"，
       明文通道等于把升级入口交给中间人。本地回环放行（测试用）。 */
    const _bad = checkUrl(u);
    if (_bad) return finish({ ok: false, error: _bad });
    const mod = (u.protocol === "http:") ? http : https;
    let req;
    try {
      req = mod.get(u, {
        timeout: timeoutMs || FETCH_TIMEOUT_MS,
        headers: {
          "User-Agent": "Mozilla/5.0 pmjs-updater/" + APP_VER,
          "Accept": "application/json, text/plain, */*",
          "Cache-Control": "no-cache",
          "Pragma": "no-cache"
        }
      }, res => {
        /* 302 / 301 / 307：跟着 Location 再请求一次 */
        const sc = res.statusCode || 0;
        if (sc >= 300 && sc < 400 && res.headers.location) {
          res.resume();
          if (depth >= 3) return finish({ ok: false, error: "跳转次数过多" });
          let next;
          try { next = new URL(res.headers.location, u).toString(); }
          catch (e) { return finish({ ok: false, error: "跳转地址不合法" }); }
          return fetchJson(next, timeoutMs, depth + 1).then(finish);
        }
        if (sc !== 200) {
          res.resume();
          return finish({ ok: false, error: "HTTP " + sc });
        }
        let buf = "", size = 0;
        res.setEncoding("utf8");
        res.on("data", c => {
          size += Buffer.byteLength(c, "utf8");
          if (size > MAX_BODY) { try { req.destroy(); } catch (e) {} return finish({ ok: false, error: "内容过大" }); }
          buf += c;
        });
        res.on("end", () => {
          try {
            const data = JSON.parse(buf);
            if (!data || typeof data !== "object") return finish({ ok: false, error: "内容不是对象" });
            finish({ ok: true, data: data });
          } catch (e) { finish({ ok: false, error: "内容不是合法 JSON" }); }
        });
        res.on("error", e => finish({ ok: false, error: String(e && e.message || e) }));
      });
    } catch (e) { return finish({ ok: false, error: String(e && e.message || e) }); }

    req.on("timeout", () => { try { req.destroy(); } catch (e) {} finish({ ok: false, error: "连接超时" }); });
    req.on("error", e => finish({ ok: false, error: String(e && e.message || e) }));
  });
}

/* 返回体归一化：两种来源、两种形状，统一成"版本清单对象"
   ① 原始文件：{"latest":"1.02", ...}                      → 直接用
   ② Gitee API：{"content":"eyJsYXRlc3Qi...","encoding":"base64"}
                                                            → 解 base64 再 parse
   空文件 / 纯文本 / 认不出的结构 → null（当作"读不到"，照常使用） */
function normalizeVersionData(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) return null;
  /* ① 已经是清单本身 */
  if (data.latest != null || data.version != null || data.min != null || data.minVer != null) {
    return data;
  }
  /* ② API 包装 */
  if (typeof data.content === "string" && String(data.encoding || "").toLowerCase() === "base64") {
    try {
      const txt = Buffer.from(data.content.replace(/[\r\n\t ]/g, ""), "base64").toString("utf8");
      if (!txt.trim()) return null;              /* 空文件：不是有效清单 */
      const o = JSON.parse(txt);
      return (o && typeof o === "object" && !Array.isArray(o)) ? o : null;
    } catch (e) { return null; }
  }
  return null;
}

/* 先 raw（无限流），不通再走 API（有跨域头）。
   两边都拿不到就把两个错误拼起来记进缓存，方便排查。 */
/* ---------------- 版本清单签名 ----------------
   光有 SHA-256 不够：SHA-256 是"包和清单里那个哈希对得上"，而清单本身谁都能改。
   仓库被改、HTTPS 被代理替换，攻击者只要把清单换成"新版本 + 他的包 + 他的哈希"，
   客户端就会老老实实下载并执行。所以清单必须签名，公钥内置在客户端（改不了）。
   签名算法：ECDSA P-256 / SHA-256，签名对象是 canonManifest() 的规范字符串。
   私钥只在发版机上（update_priv.pem，不进安装包）。 */
const UPDATE_PUB_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAEyc5Rv0Q+lXOyP+OpsqpZiqbKbxLG
atJBcbDWKFvPtNlvy0bxDYPsYoxZ3AWauqnlWawnoEVVOqKygkYbUKjCYg==
-----END PUBLIC KEY-----`;
/* 规范字符串：字段顺序固定、payload 只取这四个 —— 发版脚本用同一套规则拼，
   任何一边多一个空格都会导致验签失败（宁可失败也不能放过）。
   v1.17 起支持 legacy 模式：1.13 老客户端的规范串里没有 until（当时还没有这个字段），
   发版端可以用老规范串签名让 1.13 机器也能通过验签。 */
function canonManifest(d, legacy) {
  const o = {};
  /* ★ until 也必须在签名范围内：它是"可用期限"，改短一天就能让全部客户立刻进只读。
     只延长是善意，改短就是攻击，两者都要挡住。
     （legacy 模式除外——那是给 1.13 老客户端的兼容签法，见 verifyManifest 注释） */
  (legacy ? ["latest", "min", "minVer", "graceHours", "msg"]
          : ["latest", "min", "minVer", "graceHours", "msg", "until"]).forEach(k => {
    if (d[k] !== undefined && d[k] !== null && d[k] !== "") o[k] = d[k];
  });
  if (d.payload && typeof d.payload === "object") {
    const p = d.payload, po = {};
    ["url", "sha256", "size", "ver"].forEach(k => {
      if (p[k] !== undefined && p[k] !== null && p[k] !== "") po[k] = p[k];
    });
    o.payload = po;
  }
  return JSON.stringify(o);
}
/* 返回 "" 表示通过；否则返回失败原因。
   没签名的清单：老版本上传的那份 —— 允许使用，但标记 unsigned（界面会提示）。
   v1.17 双规范串：新算法（含 until）验不过时，按 1.13 老算法（不含 until）再验一遍。
   背景：1.13 客户端只认老规范串，新清单在它那里永远"签名校验失败"→ 收不到更新。
   兼容的代价：legacy 签名管不住 until 字段（可被改短），所以界面把这类清单
   标成 legacySig 提示；等全部机器升到 1.17+，发版端应回到新算法签名。 */
function verifyManifest(d) {
  const sig = String((d && d.sig) || "").replace(/\s/g, "");
  if (!sig) {
    /* ★ v1.18：未签名不再等于"放行"。
       以前 `if (!sig) return { ok:true, unsigned:true }` —— 攻击者只要把清单里的
       sig 字段删掉，验签就被整段绕过，payload 照旧带下来、照旧自动下载执行，
       签名等于白做。现在 1.17 及以上客户端一律按"验签失败"处理（不自动下载）。
       过渡例外：本机低于 1.17 的老客户端（它们还没有这段代码，且靠未签名清单
       才能收到更新）继续放行 —— 等现场全部升到 1.17+，这条 if 可以直接删掉。 */
    if (cmpVer(APP_VER, "1.17") < 0) return { ok: true, unsigned: true };
    return { ok: false, error: "更新清单没有签名（未签名清单已停止放行，可能被篡改）" };
  }
  const opt = { key: UPDATE_PUB_KEY, dsaEncoding: "ieee-p1363" };
  try {
    const buf = Buffer.from(canonManifest(d), "utf8");
    if (crypto.verify("sha256", buf, opt, Buffer.from(sig, "base64")))
      return { ok: true, unsigned: false };
    if (d.until !== undefined && d.until !== null && d.until !== "") {
      const buf2 = Buffer.from(canonManifest(d, true), "utf8");
      if (crypto.verify("sha256", buf2, opt, Buffer.from(sig, "base64")))
        return { ok: true, unsigned: false, legacySig: true };
    }
    return { ok: false, error: "版本清单签名校验失败（清单可能被篡改）" };
  } catch (e) {
    return { ok: false, error: "版本清单验签出错：" + (e.message || e) };
  }
}

function fetchList() {
  return fetchJson(UPDATE_URL, FETCH_TIMEOUT_MS).then(r => {
    let d = r.ok ? normalizeVersionData(r.data) : null;
    if (d) {
      const vs = verifyManifest(d);
      if (!vs.ok) {
        /* ★ 验签失败不能再"整份作废、一声不响"。
           v1.13 现场事故：清单里 msg 被人手改过、签名没重签，客户端把整份
           清单丢掉，界面什么都不显示 —— 用户以为"没有新版本"，其实是拒绝。
           现在的做法：内容照样带上去，但打上 sigFail 标记：
             · 不自动下载、不自动安装（签名就是干这个的，这条不能松）
             · 顶栏要明确提示"检测到新版但清单未通过校验，请手动索取安装包"
           这样既守住了"不许执行未签名代码"，又不会让人两眼一抹黑。 */
        d.sigFail = vs.error;
        return { ok: true, data: d, via: "raw", sigFail: vs.error };
      }
      if (vs.unsigned) d.unsigned = 1;
      return { ok: true, data: d, via: "raw" };
    }
    return fetchJson(UPDATE_API, FETCH_TIMEOUT_MS).then(r2 => {
      let d2 = r2.ok ? normalizeVersionData(r2.data) : null;
      if (d2) {
        const vs2 = verifyManifest(d2);
        if (!vs2.ok) {
          d2.sigFail = vs2.error;
          return { ok: true, data: d2, via: "api", sigFail: vs2.error };
        }
        if (vs2.unsigned) d2.unsigned = 1;
        return { ok: true, data: d2, via: "api" };
      }
      const e1 = r.ok ? "清单内容无效" : (r.error || "");
      const e2 = r2.ok ? "清单内容无效" : (r2.error || "");
      return { ok: false, error: (e1 + " / " + e2).replace(/^ \/ | \/ $/g, "") };
    });
  });
}

/* ---------------- 7. 检查并落盘 ----------------
   check(dir, force) → Promise<state>
     force=false：距上次检查不到 24 小时就直接用缓存，不发请求
     force=true ：立即联网（顶栏版本号点一下 / 登录后点"检查更新"）
   任何失败都只是把错误记进缓存，不改变"能不能用"的结论。
   ------------------------------------------------------------------------ */
function check(dir, force) {
  const st = readState(dir);
  const real = Date.now();
  const seenMax = toMs(st.maxTs);
  const now = (seenMax != null && seenMax > real) ? seenMax : real;

  const last = toMs(st.lastCheck);
  /* ★ 只要本机版本号跟缓存里记的不一样（= 刚升级过 / 刚换了版本目录），
     就必须重新联网：否则新装的机器会拿"上一版看到的 latest"当结论，
     在节流窗口内再也不查，表现出来就是"发了新版，客户完全没收到提示"。 */
  const upgraded = !!st.appVer && st.appVer !== APP_VER;
  const fresh = !upgraded && last != null && (now - last < CHECK_INTERVAL_MS);
  if (!force && fresh) return Promise.resolve(stateFromCache(dir, st));

  return fetchList().then(r => {
    const next = Object.assign({}, st);
    next.appVer = APP_VER;                 /* 记下"这次是哪个版本查的"，升级后据此强制重查 */
    next.lastCheck = new Date(now).toISOString();
    /* 记住见过的最晚时刻：把系统时间往回调也续不了命。
       ★ 但"往前跳半年"的不记 —— 那是时钟坏了，记下来这台机器就永久停在未来了。 */
    if (!clockJump(toMs(st.lastCheck), now)) next.maxTs = new Date(now).toISOString();

    if (r.ok && r.data) {
      const d = r.data;
      next.failCount = 0;
      next.lastError = "";
      /* 联网成功：把断网那段时间从"5 天倒计时"里扣掉（断网不计时） */
      if (next.offlineSince) {
        const since = toMs(next.offlineSince);
        const seen = toMs(next.firstSeenTs);
        if (since != null && seen != null && now > since) {
          next.firstSeenTs = new Date(seen + (now - since)).toISOString();
        }
        next.offlineSince = "";
      }
      next.latest = String(d.latest || "");
      next.minVer = String(d.min || d.minVer || "");
      next.msg = String(d.msg || d.note || "");
      /* 热更新包（没有就留空 → 客户端只会提示，不会自己下） */
      next.payload = normPayload(d.payload, next.latest);
      /* 清单没签名：仍然接受（老发版流程），但标记出来供界面提示 */
      next.unsigned = d.unsigned ? 1 : 0;
      /* 验签失败的清单：只留 latest/msg 用于提示。
         payload 直接扔掉 —— 下载地址是清单里给的，既然清单不可信，
         地址也不能信，宁可让用户找管理员要安装包。 */
      next.sigFail = (r && r.sigFail) ? String(r.sigFail) : "";
      if (next.sigFail) next.payload = null;
      if (d.graceHours != null && !isNaN(+d.graceHours)) next.graceHours = Math.max(0, +d.graceHours);
      /* ★ 续期就是靠这一行：管理员在 version.json 里把 until 往后改、重新签名，
         客户联一次网就自动延到新日期，不用重装。以前这里没存，改了也没用。 */
      if (d.until) {
        const u2 = String(d.until).trim().slice(0, 10);
        if (/^\d{4}-\d{2}-\d{2}$/.test(u2)) next.until = u2;
      }
      /* 只有当"最新版本"这个值变了，5 天倒计时才重新开始 */
      if (next.latest && next.seenFor !== next.latest) {
        next.seenFor = next.latest;
        next.firstSeenTs = new Date(now).toISOString();
        next.firstSeen = dayStr(now);   /* 老字段，留着给老缓存/排查用 */
      }
    } else {
      next.failCount = (+next.failCount || 0) + 1;
      next.lastError = String((r && r.error) || "未知错误");
      /* 断网：记下断网起点，倒计时就此暂停（见 evaluate） */
      if (!next.offlineSince) next.offlineSince = new Date(now).toISOString();
    }

    writeState(dir, next);
    return stateFromCache(dir, next);
  });
}

module.exports = {
  APP_VER, APP_BUILD, BUILD_UNTIL, GRACE_HOURS, SOON_DAYS, UPDATE_URL, UPDATE_API, REPO, BRANCH,
  parseVer, cmpVer, toMs, dayStr, daysBetween, evaluate, normPayload, needHot,
  readState, writeState, state, check, stateFile,
  fetchJson, normalizeVersionData, fetchList, canonManifest, verifyManifest
};
