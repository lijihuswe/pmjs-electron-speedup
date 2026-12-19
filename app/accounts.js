/* ============================================================================
   accounts.js —— 云端账号清单（只读下发 + 数字签名验签）
   ----------------------------------------------------------------------------
   解决什么：
     以前每台电脑各有一份「账号.json」，加个人、改个权限要挨台机器改。
     现在管理员在自己电脑上用【账号管理工具】编辑账号 → 导出一份带签名的
     accounts.json → 传到 Gitee → 所有客户端启动时自动拉一次，统一生效。

   ★ 为什么客户端不写回仓库：
     写 Gitee 必须带私人令牌，令牌只能硬编码在 EXE 里。而 EXE 用 asar 一解包
     就是明文（我们自己在发布前就是这么校验文件的），等于把仓库钥匙发给所有人。
     所以这里只做【读】。要改账号 → 管理员改完重新上传，一次改动全员生效。

   ★ 为什么签名：
     清单放在公开仓库，谁都能看、谁都能 fork 一份放到自己的地址上。
     如果客户端只"下载并信任"，那攻击者只要改 hosts 或者塞一个同名文件，
     就能给自己发一个 edit 账号。签名保证：内容改一个字节，验签就不过，整份作废。

   ★ 什么时候拉：
     v1.20 起改为【登录时同步】：点【登录】先拉一次清单，拉到就用最新的校验，
     所以管理员改完仓库、上传，下一次有人登录就生效 —— 不用等重启、不用等 24 小时。
     另外后台每 30 分钟仍会试一次（用户开着软件不动时也能跟上变化）。

   ★ 验签失败 / 下载失败怎么办：
     保留本地上一份有效账号（不动），记录错误，照常让用户登录。
     只有「连续 N 天没成功校验」（默认 7 天，清单可改但不会被配到 7 以下）才拦登录，
     避免现场没网直接干不了活；7 天是实测出来"能撑过一段连续无网施工"的下限。

   ★ 设备白名单也可以由仓库下发：
     清单里带 devices 字段 → 完全以仓库为准（加机器、踢机器都改仓库）；
     不带这个字段 → 保持本机原来的白名单不动（老清单传上去不会让所有人掉授权）。

   密钥：P-256（ECDSA + SHA-256）。公钥写死在下面；私钥只在管理员的
   【账号管理工具.html】里，不进 EXE。
   ★ 换密钥 = 换公钥 = 重新打包客户端，别随便换。
   ============================================================================ */
"use strict";
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

/* ---------------- 1. 地址与公钥 ---------------- */
const REPO = "zouyiii/pmjs-version";
const BRANCH = "master";
const FILE = "accounts.json";
const ACCOUNTS_URL = process.env.PMJS_ACCOUNTS_URL ||
  ("https://gitee.com/" + REPO + "/raw/" + BRANCH + "/" + FILE);
const ACCOUNTS_API = process.env.PMJS_ACCOUNTS_API ||
  ("https://gitee.com/api/v5/repos/" + REPO + "/contents/" + FILE);

/* 验签公钥（对应私钥在《账号管理工具.html》里，不在本文件）。v1.49 换新密钥对：旧私钥遗失，工具与公钥同步更换 */
const PUB_JWK = {
  kty: "EC", crv: "P-256",
  x: "QuBEhJ1jzSajSVM3VKrlykcypkORF6-OXDTEdgxCgys",
  y: "OYyv8OJmS7OfBG4qKY31VVZv__X9ppHZhwcR0h0A0zY"
};

/* 后台多久试一次（用户开着软件不动时的节奏）。
   v1.20 由 24 小时缩短到 30 分钟：清单才 1.5KB，拉一次的开销可以忽略，
   换来的是"改了仓库，最迟半小时生效"——不用等第二天开机。 */
const SYNC_INTERVAL_MS = 30 * 60 * 1000;
/* 登录触发同步的最小间隔：手快连点两下【登录】不必拉两次 */
const LOGIN_GAP_MS = 15 * 1000;
const FETCH_TIMEOUT_MS = 6000;
/* 登录时不能让人干等：4.5 秒拉不到就先放行，用本机上一份账号 */
const LOGIN_TIMEOUT_MS = 4500;
const DEFAULT_OFFLINE_DAYS = 7;
/* ★ 宽限期下限。清单里写 1 也不低于这个值 ——
   线上真出现过 offlineDays: 1，等于"昨天同步过、今天没网就全员进不去"，
   现场连续几天没网是常态，这个值必须有一道代码兜底，不能全靠配置写对。 */
const MIN_OFFLINE_DAYS = 7;
const MAX_USERS = 200;
const MAX_DEVICES = 500;

let updater = null;
try { updater = require("./updater.js"); } catch (e) { updater = null; }

/* ---------------- 2. 时间小工具 ---------------- */
function toMs(v) {
  if (v == null || v === "") return null;
  if (typeof v === "number") return isFinite(v) ? v : null;
  const t = Date.parse(String(v));
  return isNaN(t) ? null : t;
}
function dayStr(ms) {
  const d = new Date(ms == null ? Date.now() : ms);
  if (isNaN(d.getTime())) return "";
  const p = n => (n < 10 ? "0" : "") + n;
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate());
}
function daysSince(fromMs, nowMs) {
  if (fromMs == null) return 0;
  return Math.floor(Math.max(0, nowMs - fromMs) / 86400000);
}

/* ---------------- 3. 验签 ----------------
   信封格式（accounts.json 的内容）：
     { "v": 1, "payload": "<base64 的 UTF-8 JSON>", "sig": "<base64 的 P1363 签名>" }
   签名对象是 payload 解码后的【原始字节】，所以不存在"JSON 键顺序不同导致验不过"的问题。
   P1363 = r||s 各 32 字节（WebCrypto 用的就是这种），Node 要显式指定，否则默认 DER。
   ------------------------------------------------------------------------ */
function pubKey() {
  return crypto.createPublicKey({ key: PUB_JWK, format: "jwk" });
}

function verifyEnvelope(env) {
  if (!env || typeof env !== "object") return { ok: false, error: "清单格式不对" };
  if (typeof env.payload !== "string" || !env.payload) return { ok: false, error: "缺少 payload" };
  if (typeof env.sig !== "string" || !env.sig) return { ok: false, error: "缺少签名" };

  let data, sig;
  try {
    data = Buffer.from(env.payload.replace(/[\r\n\t ]/g, ""), "base64");
    sig = Buffer.from(env.sig.replace(/[\r\n\t ]/g, ""), "base64");
  } catch (e) { return { ok: false, error: "内容不是合法 base64" }; }
  if (!data.length) return { ok: false, error: "清单内容为空" };
  if (sig.length !== 64) return { ok: false, error: "签名长度不对" };

  let good = false;
  try {
    good = crypto.verify("sha256", data, { key: pubKey(), dsaEncoding: "ieee-p1363" }, sig);
  } catch (e) { return { ok: false, error: "验签出错：" + (e && e.message || e) }; }
  if (!good) return { ok: false, error: "签名校验不通过（清单被改过，或不是本软件签发的）" };

  let body;
  try { body = JSON.parse(data.toString("utf8")); }
  catch (e) { return { ok: false, error: "清单内容不是合法 JSON" }; }

  const bad = checkBody(body);
  if (bad) return { ok: false, error: bad };
  return { ok: true, body: body, issued: String(body.issued || "") };
}

/* 结构校验：宁可拒绝一份"奇怪但签过名"的清单，也不要把人锁在外面 */
function checkBody(b) {
  if (!b || typeof b !== "object") return "清单不是对象";
  if (!Array.isArray(b.users) || !b.users.length) return "清单里没有账号";
  if (b.users.length > MAX_USERS) return "账号数量异常";
  for (const u of b.users) {
    if (!u || typeof u !== "object") return "账号记录格式不对";
    if (!u.name || typeof u.name !== "string") return "有账号缺少用户名";
    if (!u.pass || typeof u.pass !== "string") return "账号 " + u.name + " 没有密码散列";
    if (u.perms != null && (typeof u.perms !== "object" || Array.isArray(u.perms))) {
      return "账号 " + u.name + " 的权限格式不对";
    }
  }
  /* 一条稳妥线：至少留一个能用「用户管理」的账号，否则管理员再也进不去改 */
  const hasAdmin = b.users.some(u => u.perms && u.perms.users);
  if (!hasAdmin) return "清单里没有具备【用户管理】权限的账号，已拒绝（会把管理员锁在外面）";

  /* ---- 设备白名单（可选字段） ----
     不带 devices  = 本次不动本机白名单（向后兼容，老清单传上去不会让全员掉授权）
     带 devices    = 以清单为准
     ★ 空数组 + 没开 devOpen = "任何电脑都不许用"，一旦落地全员进不去。
       这种多半是管理工具里误删，直接拒绝，比事后挨台救火强。 */
  if (b.devices != null) {
    if (!Array.isArray(b.devices)) return "设备白名单格式不对（devices 必须是数组）";
    if (b.devices.length > MAX_DEVICES) return "设备数量异常（超过 " + MAX_DEVICES + " 台）";
    for (const d of b.devices) {
      const id = (typeof d === "string") ? d : (d && d.id);
      if (!id || typeof id !== "string" || !id.trim()) return "设备白名单里有无效的设备码";
    }
    if (!b.devices.length && b.devOpen !== true) {
      return "设备白名单是空的，且没有开启「不限制电脑」——落地后所有电脑都无法登录，已拒绝";
    }
  }
  return "";
}

/* ---------------- 4. 本地状态 ---------------- */
function stateFile(dir) { return path.join(dir, "账号同步状态.json"); }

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
  } catch (e) {}
}

/* ---------------- 5. 取清单 ---------------- */
function fetchEnv(timeout) {
  const ms = timeout || FETCH_TIMEOUT_MS;
  const get = u => {
    if (!updater || !updater.fetchJson) return Promise.resolve({ ok: false, error: "缺少网络模块" });
    return updater.fetchJson(u, ms);
  };
  return get(ACCOUNTS_URL).then(r => {
    if (r && r.ok && r.data && r.data.payload) return { ok: true, data: r.data };
    return get(ACCOUNTS_API).then(r2 => {
      if (r2 && r2.ok && r2.data) {
        /* Gitee 接口把文件内容包成 base64：解出来再当信封 */
        if (typeof r2.data.content === "string" && r2.data.content) {
          try {
            const txt = Buffer.from(r2.data.content.replace(/[\r\n\t ]/g, ""), "base64").toString("utf8");
            if (!txt.trim()) return { ok: false, error: "清单是空文件" };
            return { ok: true, data: JSON.parse(txt) };
          } catch (e) { return { ok: false, error: "接口返回的内容无法解析" }; }
        }
        if (r2.data.payload) return { ok: true, data: r2.data };
      }
      const e1 = (r && r.ok) ? "清单格式不对" : ((r && r.error) || "下载失败");
      const e2 = (r2 && r2.ok) ? "接口内容无法解析" : ((r2 && r2.error) || "下载失败");
      return { ok: false, error: e1 + " / " + e2 };
    });
  });
}

/* 重新读一份状态（不联网） */
function state(dir, nowMs) {
  const st = readState(dir);
  const now = nowMs || Date.now();
  /* ★ 下限兜底：清单里写 1 天也按 7 天算（见 MIN_OFFLINE_DAYS 注释） */
  const offlineDays = (st.offlineDays == null || isNaN(+st.offlineDays))
    ? DEFAULT_OFFLINE_DAYS : Math.max(MIN_OFFLINE_DAYS, Math.min(365, +st.offlineDays));

  /* 从没成功同步过：从"这台机器第一次打开软件"起算，同样给满宽限 */
  const base = toMs(st.lastOk) != null ? toMs(st.lastOk) : toMs(st.firstRun);
  const days = daysSince(base, now);
  const leftDays = base == null ? offlineDays : Math.max(0, offlineDays - days);
  const lastOkMs = toMs(st.lastOk);

  return {
    enabled: true,               /* 预留：以后想关掉云端账号改这里 */
    inUse: !!(st.lastOk),        /* 是否真的在用云端清单（曾经成功校验过） */
    lastOk: st.lastOk || "",
    lastTry: st.lastTry || "",
    issued: st.issued || "",
    offlineDays: offlineDays,
    days: days,
    leftDays: leftDays,
    locked: base != null && days > offlineDays,
    userCount: st.userCount || 0,
    /* ---- v1.20 新增：登录流程要用到的几个判断依据 ---- */
    online: !st.error,                       /* 最近一次拉取是否成功 */
    ageDays: lastOkMs == null ? null : daysSince(lastOkMs, now),   /* 距上次成功校验几天 */
    stale: lastOkMs != null && daysSince(lastOkMs, now) > 0,       /* 不是今天校验的 */
    names: Array.isArray(st.names) ? st.names : [],                /* 当前清单里的账号（小写） */
    prevNames: Array.isArray(st.prevNames) ? st.prevNames : [],    /* 上一份清单里的账号 */
    deviceCount: st.deviceCount == null ? null : st.deviceCount,   /* null = 本机白名单不受云端管 */
    error: String(st.error || "")
  };
}

/* ---------------- 6. 同步（下载 → 验签 → 落地） ----------------
   check(dir, store, force, opts) → Promise<state>
     force=true          ：无条件拉（老调用方式，等价 opts.mode="force"）
     opts.mode="login"   ：登录时拉，15 秒内不重复，超时 4.5 秒
     opts.mode="bg"      ：后台拉，24 小时内不重复
     opts.gap / opts.timeout：覆盖上面的间隔与超时（测试用）
   落地时：
     · 先备份当前 账号.json 到 账号.json.bak.cloud
     · 用 store.saveUsers（会重新算文件 HMAC、保留设备白名单）
     · 清单带 devices 时，用 setDevList/setDevOpen 覆盖本机白名单
     · 失败一律不碰现有账号
   ------------------------------------------------------------------------ */
function check(dir, store, force, opts) {
  const o = opts || {};
  const mode = o.mode || (force ? "force" : "bg");
  const gap = (mode === "force") ? 0
    : (mode === "login" ? (o.gap == null ? LOGIN_GAP_MS : o.gap) : SYNC_INTERVAL_MS);
  const timeout = o.timeout || (mode === "login" ? LOGIN_TIMEOUT_MS : FETCH_TIMEOUT_MS);

  const st = readState(dir);
  const now = Date.now();
  if (!st.firstRun) st.firstRun = new Date(now).toISOString();

  const lastTry = toMs(st.lastTry);
  if (gap > 0 && lastTry != null && (now - lastTry < gap)) {
    return Promise.resolve(state(dir, now));
  }

  return fetchEnv(timeout).then(r => {
    const next = Object.assign({}, st);
    next.lastTry = new Date(now).toISOString();

    if (!r.ok) {
      next.error = String(r.error || "下载失败");
      next.failCount = (+next.failCount || 0) + 1;
      writeState(dir, next);
      return state(dir, now);
    }

    const v = verifyEnvelope(r.data);
    if (!v.ok) {
      next.error = String(v.error || "验签失败");
      next.failCount = (+next.failCount || 0) + 1;
      writeState(dir, next);
      return state(dir, now);
    }

    /* 验签通过 → 落地 */
    let applied = false, applyErr = "";
    try {
      let users = v.body.users.map(u => {
        const o = {
          name: String(u.name).trim(),
          pass: String(u.pass),
          role: u.role ? String(u.role) : "",
          label: u.label ? String(u.label) : "",
          expire: u.expire ? String(u.expire) : ""
        };
        if (u.perms && typeof u.perms === "object") {
          o.perms = {};
          Object.keys(u.perms).forEach(k => { if (u.perms[k]) o.perms[k] = 1; });
        }
        return o;
      }).filter(u => u.name);

      /* ★ 保留"本机自己改过的密码"
         场景：用户在登录窗点【修改密码】改了自己的密码，但管理员并没有动这个人。
         直接拿云端清单覆盖，他下次启动又变回老密码 —— 白改了。

         ★ 不能用"散列是否相同"来判断密码有没有变：PBKDF2 每次生成都带新随机盐，
           同一个密码两次算出来的散列也不一样。所以清单里每个账号带一个 pid
           （密码标识，管理工具在"改密码"时换一个新的），用它判断管理员动没动过：
             · pid 没变（管理员没改）且本机现值和上次落地值不同（本机改过）→ 保留本机
             · pid 变了（管理员重置）→ 用云端
             · 清单没给 pid（老清单/手工拼的）→ 一律用云端（安全优先）
         appliedPass 记的是"上次真正写进账号文件的散列"，拿它当"有没有被本机改过"的基准。 */
      const curPass = {};
      let curUsers = [];
      try { const a = store.readAcct(); curUsers = (a && Array.isArray(a.users)) ? a.users : []; } catch (e) { curUsers = []; }
      curUsers.forEach(u => { if (u && u.name) curPass[u.name] = String(u.pass || ""); });
      const appliedPass = (st.appliedPass && typeof st.appliedPass === "object") ? st.appliedPass : {};
      const lastPid = (st.lastPid && typeof st.lastPid === "object") ? st.lastPid : {};
      const cloudPid = {};
      let kept = 0;
      /* pid 只在清单里有意义，不写进账号文件 —— 所以直接从原始清单取 */
      (v.body.users || []).forEach(x => {
        if (x && x.name && x.pid) cloudPid[String(x.name).trim()] = String(x.pid);
      });

      users = users.map(u => {
        const pid = cloudPid[u.name] || "";
        const lp = curPass[u.name];
        const ap = appliedPass[u.name];
        const samePid = !!pid && pid === lastPid[u.name];
        if (lp && ap && lp !== ap && samePid) { kept++; return Object.assign({}, u, { pass: lp }); }
        return u;
      });

      /* 老文件备份（只留最近一份，够排查就行） */
      try {
        const acc = store.acctFile;
        if (acc && fs.existsSync(acc)) fs.copyFileSync(acc, acc + ".bak.cloud");
      } catch (e) {}

      store.saveUsers(users);

      /* ---- 设备白名单：只有清单里带了 devices 才覆盖 ----
         带 → 以仓库为准（加机器、踢机器都改仓库，登录时生效）
         不带 → 保持本机原样（老清单传上去不会让所有人掉授权）
         ★ 设备码保持原样不转大小写：devState 是精确比对的，
           本地存的是什么样，从软件界面复制出来的就是什么样。 */
      /* 初值一律 null：这份清单没带 devices 就表示"本机白名单不受云端管"，
         不能沿用上一份的台数 —— 否则界面上会显示"云端管着 N 台"，
         其实这份清单根本没管，容易误判。 */
      let devCount = null;
      let devErr = "";
      if (Array.isArray(v.body.devices)) {
        try {
          const issuedAt = String(v.body.issued || new Date(now).toISOString());
          const list = v.body.devices.map(d => {
            if (typeof d === "string") return { id: d.trim(), at: issuedAt, note: "" };
            return {
              id: String(d.id || "").trim(),
              at: d.at ? String(d.at) : issuedAt,
              note: d.note ? String(d.note).slice(0, 40) : "",
              until: d.until ? String(d.until) : ""
            };
          }).filter(x => x.id);
          store.setDevList(list);
          if (typeof v.body.devOpen === "boolean") store.setDevOpen(v.body.devOpen);
          devCount = list.length;
        } catch (e) { devErr = String(e && e.message || e); }
      } else if (typeof v.body.devOpen === "boolean") {
        /* 只给了总开关：白名单不动，只翻转"是否限制电脑" */
        try { store.setDevOpen(v.body.devOpen); } catch (e) { devErr = String(e && e.message || e); }
      }

      /* 记下这次真正写进去的散列，下一次拿它判断"本机后来改没改" */
      const np = {};
      users.forEach(u => { np[u.name] = String(u.pass || ""); });
      next.appliedPass = np;
      next.lastPid = cloudPid;
      if (kept) next.keptLocalPwd = kept;

      /* ---- 账号名快照 ----
         登录失败时要能区分「密码打错了」和「这个账号被管理员停用了」：
         现在清单里没有、但上一份清单里有 → 那就是被停用，直说，别让人反复试密码。 */
      const names = users.map(u => String(u.name).toLowerCase());
      if (Array.isArray(st.names) && st.names.length) next.prevNames = st.names;
      next.names = names;
      next.deviceCount = devCount;
      if (devErr) next.devErr = devErr;
      applied = true;
    } catch (e) {
      applyErr = String(e && e.message || e);
    }

    if (applied) {
      next.error = "";
      next.failCount = 0;
      next.lastOk = new Date(now).toISOString();
      next.issued = String(v.body.issued || "");
      next.userCount = v.body.users.length;
      next.offlineDays = (v.body.offlineDays == null || isNaN(+v.body.offlineDays))
        ? DEFAULT_OFFLINE_DAYS : Math.max(MIN_OFFLINE_DAYS, Math.min(365, +v.body.offlineDays));
      next.version = Number(v.body.v || 1);
    } else {
      next.error = "清单校验通过，但写入失败：" + applyErr;
      next.failCount = (+next.failCount || 0) + 1;
    }
    writeState(dir, next);
    return state(dir, now);
  }).catch(e => {
    const next = Object.assign({}, st);
    next.lastTry = new Date(now).toISOString();
    next.error = String(e && e.message || e);
    writeState(dir, next);
    return state(dir, now);
  });
}

module.exports = {
  ACCOUNTS_URL, ACCOUNTS_API, PUB_JWK, DEFAULT_OFFLINE_DAYS, MIN_OFFLINE_DAYS,
  SYNC_INTERVAL_MS, LOGIN_GAP_MS, LOGIN_TIMEOUT_MS,
  verifyEnvelope, checkBody, state, check, stateFile, fetchEnv, daysSince
};
