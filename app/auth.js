/* ============================================================================
   账号安全模块（auth.js）—— 被 main.js 引用
   ----------------------------------------------------------------------------
   设计目标：
     ① 任何电脑、任何网络环境打开就能登录（账号打包在程序里，不需要服务器）
     ② 别人拿到软件也用不了：
          · 密码只存 SHA-256 加盐散列，文件里看不到明文
          · 连续错误 5 次锁定 5 分钟（防试密码）
          · 设备绑定：非授权电脑即使密码正确也进不去（需管理员发授权码）
          · 账号可设到期日，到期自动失效
     ③ 权限限制沿用 app.html 里的 14 项权限（按角色/个人逐项勾选）
   ============================================================================ */
"use strict";
const crypto = require("crypto");
const fs = require("fs");
const { execFileSync } = require("child_process");
const path = require("path");
const os = require("os");

/* ---------------- 1. 密码散列 ----------------
   两种格式并存：
     ① 新：pbkdf2$120000$盐(base64)$散列(base64)   —— 迭代 12 万次，每人独立随机盐
     ② 旧：64 位十六进制 = sha256(固定盐 + 密码)   —— 老账号文件里都是这个

   为什么必须加 PBKDF2：账号清单要放到公网仓库里（见 accounts.js），
   哪怕是散列，公开之后旧的"一次 sha256 + 全局固定盐"可以被彩虹表几秒跑完，
   等于把所有人的密码明文挂网上。PBKDF2 迭代 12 万次 + 每用户独立盐，单个密码
   爆破成本抬到秒级/分钟级，十几位密码基本跑不出来。

   旧格式仍然认（不能把老用户锁在外面），下次改密码时自动升级成新格式。 */
const SALT = "pmjs::wuliao::calc::v2";
const PBKDF2_ITER = 120000;
const PBKDF2_ALGO = "sha256";
const PBKDF2_LEN = 32;

function hashPass(p) {
  return crypto.createHash("sha256").update(SALT + String(p == null ? "" : p)).digest("hex");
}
/* 生成新格式散列（盐可传，测试用） */
function pwHash(p, salt) {
  const s = salt || crypto.randomBytes(16);
  const h = crypto.pbkdf2Sync(String(p == null ? "" : p), s, PBKDF2_ITER, PBKDF2_LEN, PBKDF2_ALGO);
  return "pbkdf2$" + PBKDF2_ITER + "$" + s.toString("base64") + "$" + h.toString("base64");
}
/* 比对：自动识别新旧格式；解析失败一律不通过（不抛异常） */
function pwCheck(p, stored) {
  const s = String(stored == null ? "" : stored);
  if (!s) return false;
  if (s.indexOf("pbkdf2$") === 0) {
    const parts = s.split("$");
    if (parts.length !== 4) return false;
    const iter = parseInt(parts[1], 10);
    if (!iter || iter < 1000 || iter > 5000000) return false;
    let salt, want;
    try {
      salt = Buffer.from(parts[2], "base64");
      want = Buffer.from(parts[3], "base64");
    } catch (e) { return false; }
    if (!salt.length || !want.length) return false;
    let got;
    try { got = crypto.pbkdf2Sync(String(p == null ? "" : p), salt, iter, want.length, PBKDF2_ALGO); }
    catch (e) { return false; }
    try { return crypto.timingSafeEqual(got, want); } catch (e) { return false; }
  }
  /* 旧格式 */
  const h = hashPass(p);
  if (!/^[0-9a-f]{64}$/.test(s)) {
    /* 万一还有明文（极老的包），按明文比，且要求完全相等 */
    return s === String(p == null ? "" : p);
  }
  try { return crypto.timingSafeEqual(Buffer.from(h, "utf8"), Buffer.from(s, "utf8")); }
  catch (e) { return h === s; }
}
/* 判断一条账号记录里的密码是否已是散列（新格式或旧格式都算） */
function isHashed(v) {
  return typeof v === "string" && (/^[0-9a-f]{64}$/.test(v) || v.indexOf("pbkdf2$") === 0);
}

/* 把用户表里的明文密码统一转成散列（就地修改并返回是否改动过） */
function hashAll(users) {
  let changed = false;
  for (const u of users) {
    if (u && u.pass !== undefined && !isHashed(u.pass)) {
      u.pass = pwHash(u.pass);
      changed = true;
    }
  }
  return changed;
}

/* 出厂账号版本号：每次改 BUILTIN_USERS 就把这个数字 +1。
   老电脑的 账号.json 里记着上次用的版本，程序启动时发现版本不同会自动换新版账号
   （备份原文件 → 补齐/覆盖出厂账号 → 保留用户自建账号与设备白名单）。
   不改这个数字，老电脑就会一直用旧的 admin/design/edit。
   rev3：新增 tpl_out / tpl_in 两个模板文件权限。
   rev4：lh123 增加「锁定/解锁格子」（lock）权限。
   rev5：edit 增加「设置文字样式」（text_style）权限 —— v1.47 文字工具。
   rev6：文字样式对全员开放 —— tl123 / lh123 也补上 text_style（v1.48）。 */
const BUILTIN_REV = 6;

/* 换版时要「补」给老账号的权限（只加不减）。
   为什么需要它：下面 syncBuiltin 里权限以老账号文件为准（保护用户在【用户管理】
   里勾过的自定义权限），于是新加的权限永远进不到老电脑 —— rev3 时就踩过这个坑。
   这里按 rev 列出「从这一版起，某某账号必须多出这些权限」，换版时合并进去。
   ★ 只在换版那一次生效；之后用户在界面上取消勾选，不会再被反复加回来。 */
const PERM_GRANTS = {
  3: { edit: ["tpl_out", "tpl_in"] },
  4: { lh123: ["lock"] },
  6: { tl123: ["text_style"], lh123: ["text_style"] }   /* v1.48：文字样式全员开放 */
};

/* 历代"退役"的出厂账号：换版时从老账号文件里清掉，避免它们一直躺在用户列表里。
   （rev1 的 admin / design；如果用户改过密码则视为自用账号，会保留） */
const LEGACY_BUILTIN_NAMES = ["admin", "design"];
/* ★ 这里以前存的是两个退役账号的【明文初始密码】：解包 app.asar 就能看到，
   密码散列等于白做。现在只留散列，判断"是否还是出厂原样"直接比散列。 */
const LEGACY_BUILTIN_HASH = {
  admin:  "e6d6aa76c9d4235f63425cf780e3451a299bf671bcd2f93c227d667e4245bbb9",
  design: "e2d64f87e23cfb8e637e5395e40332cb863c7e98f54daba8fb5490ad51237a86"
};

/* ---------------- 2. 内置账号（打包进程序，任意电脑可用） ----------------
   *** 这是唯一一份"出厂账号"，改这里等于改所有电脑的初始账号。***
   密码写成散列，源码里不出现明文。要改密码，运行 tools/mkpass.js 生成散列。

   perms 就是这套账号的"出厂权限"：在网页端勾权限时用的键名完全一致，
   这里的 perms 会被当成账号的 perms 字段写进账号文件，登录后立即生效。
   注意：用户自己在【用户管理】里改过的权限存在账号文件里，不会被这里的默认值覆盖
   （只有账号文件不存在 / 没有这个账号时，才会用到下面的出厂权限）。 */
const BUILTIN_USERS = [
  /* edit：全部权限（16 项全开） */
  { name: "edit",  pass: "72c1203ef09e17fafb5ea45c4d3623712ab55d16ea4bed90c600c298e4d6ed0e",
    role: "editor", label: "编辑员", expire: "", perms: {
      view_all:1, fill_data:1, edit_text:1, formula:1, rows:1, lock:1,
      csv:1, erp:1, save_file:1, open_file:1, new_project:1,
      users:1, tpl_out:1, tpl_in:1, add_sheet:1, text_style:1 } },

  /* tl123：查看 + 填黄色格 + 存取项目 + 导出CSV + 导入模板 + 文字样式（8 项）
     —— 只能把改好的模板搬进来，不能把自己这边的模板导出去。 */
  { name: "tl123", pass: "b90e34545b65a14c71a9bf19b74c6a661e8f584adaad1e7786437ae0418f5ad5",
    role: "admin", label: "设计员", expire: "", perms: {
      view_all:1, fill_data:1, save_file:1, csv:1,
      open_file:1, new_project:1, tpl_in:1, text_style:1 } },

  /* lh123：在 tl123 基础上，多给 改文字格 / 公式 / 增删行列 / 导出模板 / 添加删除表 /
     锁定解锁格子（13 项）—— 添加表只给 edit 与 lh123，其余账号不给。 */
  { name: "lh123", pass: "96f6e3bfb854f8edcdfb08e513f7361a9eb1400db69b36aa2fbb462aef9df8fe",
    role: "admin", label: "设计员", expire: "", perms: {
      view_all:1, fill_data:1, save_file:1, csv:1,
      open_file:1, new_project:1, tpl_in:1,
      edit_text:1, formula:1, rows:1, lock:1, tpl_out:1, add_sheet:1, text_style:1 } }
];

/* ---------------- 3. 设备指纹（设备绑定用） ----------------
   取 MAC 地址 + 主机名 + 系统类型，散列成 12 位短码给用户看。
   换网卡/改主机名会变，这是有意的：设备变了要重新授权。 */
/* ---- 设备码 ----
   ★ v1.14 改：老算法用「MAC 前 3 个 + 主机名 + 平台」。
     MAC 一换（换网卡、插 USB 网卡/扩展坞、装 VPN 虚拟网卡）设备码就变，
     客户当场被锁在外面 —— 这是审计点名的"软授权反而锁死人"。
   新算法优先读 Windows 的 MachineGuid：它是装系统时生成的 GUID，
   换硬件、改主机名、插网卡都不变，只有重装系统才变。
   读不到再退主板型号，最后才退回老算法。
   ★ 老设备码继续认（devState 两个都比），已授权的机器升级后不用重新发码。 */
function regGet(key, val) {
  if (process.platform !== "win32") return "";
  const tries = [key, "HKLM\\SOFTWARE\\WOW6432Node" + key.replace(/^HKLM\\SOFTWARE/i, "")];
  for (const k of tries) {
    try {
      const out = execFileSync("reg", ["query", k, "/v", val], {
        encoding: "utf8", timeout: 5000, windowsHide: true, stdio: ["ignore", "pipe", "ignore"]
      });
      const m = String(out || "").match(/REG_SZ\s+([^\r\n]+)/i);
      if (m && m[1].trim()) return m[1].trim();
    } catch (e) { /* 键不存在 / 没权限：换下一个 */ }
  }
  return "";
}
function machineSeed() {
  const guid = regGet("HKLM\\SOFTWARE\\Microsoft\\Cryptography", "MachineGuid");
  if (guid) return "guid:" + guid.toUpperCase();
  const p1 = regGet("HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "SystemProductName");
  const p2 = regGet("HKLM\\HARDWARE\\DESCRIPTION\\System\\BIOS", "BaseBoardProduct");
  if (p1 || p2) return "bios:" + p1 + "|" + p2;
  return "";
}
/* 老算法原样保留：只用来"认"以前的授权，不再生成新授权 */
function legacyRaw() {
  const parts = [];
  try {
    const ifs = os.networkInterfaces();
    for (const k of Object.keys(ifs)) {
      for (const a of ifs[k] || []) {
        if (!a.internal && a.mac && a.mac !== "00:00:00:00:00:00") parts.push(a.mac.toLowerCase());
      }
    }
  } catch (e) {}
  parts.sort();
  return parts.slice(0, 3).join("|") + "|" + os.hostname() + "|" + (os.platform() + os.arch());
}
function fmtId(h) { return h.slice(0, 12).replace(/(.{4})/g, "$1-").replace(/-$/, ""); }
function deviceIdLegacy() {
  return fmtId(crypto.createHash("sha256").update(legacyRaw()).digest("hex").toUpperCase());
}
function deviceId() {
  const seed = machineSeed();
  if (!seed) return deviceIdLegacy();   /* 读不到机器标识：与老码一致，不会把老客户甩掉 */
  const h = crypto.createHash("sha256").update("pmjs-dev-v2|" + seed).digest("hex").toUpperCase();
  return fmtId(h);
}
/* 本机认哪几个码（新码 + 老码），已授权的老机器升级后照样进得去 */
function deviceIdList() {
  const a = deviceId(), b = deviceIdLegacy();
  return a === b ? [a] : [a, b];
}
/* 授权码 = 设备码 + 固定密钥 的散列前 8 位（大写，按 4 位分组）
   管理员在 tools/授权码生成器.html 里输入设备码即可算出同一结果 */
const LIC_SALT = "pmjs-license-2024";
/* 授权码：设备码 + 盐 的散列。
   ★ v1.14 从 8 位加长到 12 位（48 位空间）：8 位只有 4 字节，手工/脚本试码成本太低。
     老客户手里 8 位的老码继续认，不用重发；新发的码是 12 位。
     12 位码请用 tools/授权码生成器.html 算，算法必须和这里逐字节一致。 */
function licCodeLen(devId, n) {
  const h = crypto.createHash("sha256").update(LIC_SALT + String(devId).replace(/[^0-9A-F]/gi, "").toUpperCase())
    .digest("hex").toUpperCase();
  return h.slice(0, n);
}
function licCode(devId) {
  return licCodeLen(devId, 12).replace(/(.{4})(?=.)/g, "$1-");
}
/* ================= 签名式授权（v1.18） =================
   短码 = SHA256(内置盐 + 设备码)：盐就在 exe 里，拿到安装包就能为任意设备算码 ——
   这是离线短码的固有缺陷，加长位数、换散列都堵不住。
   签名式授权换了个方向：授权由发版机的私钥签发，客户端只内置公钥验签。
   没有私钥（不在任何安装包里），任何人都算不出新码。
   格式（一行为文本，可粘进授权码框）：
     PMJS-LIC1.<base64url(设备码|到期日|备注)>.<base64url(签名)>
   老短码继续认，不影响已授权的机器。 */
const LIC_PUB_KEY = `-----BEGIN PUBLIC KEY-----
MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAE/SWDB1xeqztixsvcZPDIjzuZ4JpI
CoZCjO22rs9b+FjvfndJmebyiT9PPgsoJv9BY5Pax3ULI2M1HJ0qahf9aQ==
-----END PUBLIC KEY-----`;
function b64u2buf(s) {
  const b = String(s || "").replace(/-/g, "+").replace(/_/g, "/");
  return Buffer.from(b + "===".slice((b.length + 3) % 4), "base64");
}
/* 返回 null = 不是签名式授权（让调用方走短码）；否则返回 {ok, until, note, error} */
function licFileCheck(devId, text) {
  const s = String(text || "").replace(/\s+/g, "");
  const m = /^PMJS-LIC1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(s);
  if (!m) return null;
  try {
    const body = b64u2buf(m[1]).toString("utf8");
    const parts = body.split("|");
    const dev = String(parts[0] || "").toUpperCase();
    const until = String(parts[1] || "");
    const note = String(parts[2] || "");
    const okSig = crypto.verify("sha256", Buffer.from(body, "utf8"),
      { key: LIC_PUB_KEY, dsaEncoding: "ieee-p1363" }, b64u2buf(m[2]));
    if (!okSig) return { ok: false, error: "授权文件签名校验失败（文件可能被改过）" };
    const mine = String(devId).replace(/[^0-9A-F]/gi, "").toUpperCase();
    if (dev.replace(/[^0-9A-F]/gi, "").toUpperCase() !== mine)
      return { ok: false, error: "这份授权不是本机的（设备码对不上）" };
    if (until) {
      const t = new Date(until + "T23:59:59").getTime();
      if (isFinite(t) && Date.now() > t)
        return { ok: false, error: "这份授权已于 " + until + " 到期" };
    }
    return { ok: true, until: until, note: note };
  } catch (e) {
    return { ok: false, error: "授权文件解析失败：" + (e.message || e) };
  }
}
/* ★ v1.19：短码授权全部作废，只认 PMJS-LIC1。
   原因很直接：短码 = SHA256(内置盐 + 设备码)，盐就写在这份 auth.js 里、
   跟着安装包一起发出去，谁拿到 exe 都能给任意设备算码 —— 那等于没有授权。
   加长位数只是把暴力枚举变慢一点，并不解决问题。
   签名式授权是唯一方向：私钥只在发版机，客户端只有公钥，算不出来。
   ★ 已经授权过的机器不受影响：设备名单里记着这台机器，之后不再验码。
     只有"新授权 / 换机 / 重装"才需要新码。 */
function licOk(devId, code) {
  const f = licFileCheck(devId, code);
  if (f) return !!f.ok;          /* 签名式：只认签名结果 */
  return false;                  /* 短码（8/12 位）一律拒收 */
}
/* 判断用户填的是不是"已作废的短码"，只为了给出准确提示 */
function licLooksLegacy(code) {
  /* 带不带横线都算：客户可能手输、也可能从旧文档里连横线一起复制 */
  const s = String(code || "").trim().replace(/\s+/g, "").replace(/-/g, "");
  return /^[0-9A-F]{8}$/i.test(s) || /^[0-9A-F]{12}$/i.test(s);
}

/* ---------------- 4. 锁定（防暴力破解） ---------------- */
const MAX_FAIL = 5;
const LOCK_MS = 5 * 60 * 1000;

/* ---------------- 5. 账号存储 ----------------
   账号文件：文档\配网物料计算器\账号.json （只存散列，可安全拷贝/共享）
   设备状态：同目录 设备授权.json （每台电脑各自一份，记录本机设备码是否已授权） */
function createStore(docsDir) {
  const dir = docsDir;
  try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
  const accFile = path.join(dir, "账号.json");
  const devFile = path.join(dir, "设备授权.json");
  const failFile = path.join(dir, "登录失败记录.json");

  const readJson = f => { try { return JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return null; } };
  const writeJson = (f, o) => {
    const text = JSON.stringify(o, null, 1);
    const tmp = f + ".tmp";
    fs.writeFileSync(tmp, text, "utf8");
    if (fs.readFileSync(tmp, "utf8") !== text) throw new Error("写入校验失败");
    fs.renameSync(tmp, f);
  };

  /* ---- 账号文件签名（防"手工改 账号.json 给自己加账号 / 把电脑塞进白名单"） ----
     做法：把 users + devices + devOpen 规范化后算 HMAC，结果存进 sig 字段；
           读的时候对不上就整份不认，accStatus().tampered = true，登录一律拒绝。
     ★ 必须说清的局限：密钥打包在程序里，肯反编译的人仍能算出正确签名。
       离线软件没有可信第三方，做不到绝对防篡改；要彻底去掉这个口子只能加联网激活。
     ★ 老版本的 账号.json 没有 sig 字段：第一次读到会认下来并补签，不会把人锁在外面。 */
  const FILE_KEY = "e667731c0297d319323a79e1f62b86ac25959bba340802cead3a24af22488ce3";

  function acctBody(o) {
    return JSON.stringify({
      users: Array.isArray(o && o.users) ? o.users : [],
      devices: Array.isArray(o && o.devices) ? o.devices : [],
      devOpen: !!(o && o.devOpen)
    });
  }
  function acctSig(o) {
    return crypto.createHmac("sha256", FILE_KEY).update(acctBody(o)).digest("hex");
  }
  function sameSig(a, b) {
    const x = Buffer.from(String(a == null ? "" : a), "utf8");
    const y = Buffer.from(String(b == null ? "" : b), "utf8");
    if (x.length !== y.length) return false;
    try { return crypto.timingSafeEqual(x, y); } catch (e) { return false; }
  }
  /* 读账号文件：签名不对 → 当作不存在（内容一概不用） */
  function readAcct() {
    const o = readJson(accFile);
    if (!o) return null;
    if (typeof o.sig === "string" && o.sig) {
      if (!sameSig(o.sig, acctSig(o))) return null;
    }
    return o;
  }
  /* 写账号文件：写之前补签 */
  function writeAcct(o) {
    const out = Object.assign({}, o);
    delete out.sig;
    out.sig = acctSig(out);
    writeJson(accFile, out);
    return out;
  }
  /* 给登录流程看：文件在不在、有没有被改过 */
  function accStatus() {
    const raw = readJson(accFile);
    if (!raw) return { exists: false, tampered: false, signed: false };
    if (typeof raw.sig !== "string" || !raw.sig) return { exists: true, tampered: false, signed: false };
    return { exists: true, tampered: !sameSig(raw.sig, acctSig(raw)), signed: true };
  }

  /* ---- 账号 ---- */
  function loadUsers() {
    const o = readAcct();
    if (o && Array.isArray(o.users) && o.users.length) {
      if (hashAll(o.users) || !o.sig) {
        /* 老文件：明文密码升级成散列；没签过名的补上签名 */
        try { writeAcct(o); } catch (e) {}
      }
      return o.users;
    }
    return JSON.parse(JSON.stringify(BUILTIN_USERS));
  }
  function saveUsers(users) {
    if (!Array.isArray(users) || !users.length) throw new Error("账号数据不正确");
    const o = readAcct() || {};
    hashAll(users);
    /* 设备白名单与开关必须一起保留，否则一保存账号就把授权清空了 */
    writeAcct({ format: "ACCOUNTS", version: 4, hashed: true,
                builtinRev: BUILTIN_REV, users: users,
                devices: Array.isArray(o.devices) ? o.devices : [],
                devOpen: !!o.devOpen });
    return users;
  }

  /* ---- 出厂账号换版：把旧机器的账号文件升级成新版 ----
     场景：程序升级后，老电脑文档目录里还留着上一版的 账号.json（admin/design/edit），
     直接读它就用不上新的 edit / tl123 / lh123。
     规则：
       · 文件里的 builtinRev 已经等于当前版本 → 什么都不做（用户改过的账号一律不动）
       · 升级前先把原文件备份成 账号.json.bak.rev旧号
       · 新账号（带出厂 perms、散列密码）补齐/覆盖同名的旧出厂账号
       · 用户自己新增的账号原样保留；设备白名单原样保留
       · 用户改过密码的老出厂账号（散列不一致）会提示一次，避免"密码突然变了" */
  function syncBuiltin() {
    /* 用 readAcct：被外部改过的文件一律不动（accStatus 会在登录时拦下来） */
    const o = readAcct();
    if (!o || !Array.isArray(o.users) || !o.users.length) return { ok: true, changed: false };
    const oldRev = o.builtinRev || 0;
    if (oldRev === BUILTIN_REV) return { ok: true, changed: false };

    const builtinNames = BUILTIN_USERS.map(u => u.name);
    const touched = [];
    const kept = [];
    const users = [];

    /* 自建账号 = 名字既不在新出厂清单、也不在历代出厂清单里。
       历代出厂账号（admin/design）要随换版一起清掉，否则会一直挂在用户列表里。
       但如果用户把某个旧出厂账号当自己的账号在用（改过密码），就保留下来。 */
    const allBuiltinNames = builtinNames.concat(LEGACY_BUILTIN_NAMES);
    const oldByName = {};
    o.users.forEach(u => {
      if (!u || !u.name) return;
      if (!allBuiltinNames.includes(u.name)) { users.push(u); return; }   // 真正自建 → 原样保留
      if (!builtinNames.includes(u.name)) {
        /* 旧版出厂账号但已改名/改密码 → 当作用户自己的账号保留 */
        const legacyOld = LEGACY_BUILTIN_HASH[u.name];
        if (legacyOld && isHashed(u.pass) && u.pass !== legacyOld) { users.push(u); return; }
        return;   // 还是出厂原样 → 退役
      }
      oldByName[u.name] = u;
    });

    BUILTIN_USERS.forEach(b => {
      const old = oldByName[b.name];
      const next = JSON.parse(JSON.stringify(b));
      if (!old) { users.push(next); touched.push(b.name + "(新增)"); return; }
      /* 老账号改过密码：以老密码为准，不覆盖 */
      if (isHashed(old.pass) && old.pass !== b.pass) {
        next.pass = old.pass;
        kept.push(b.name);
        touched.push(b.name + "(保留了原密码)");
      } else {
        touched.push(b.name);
      }
      /* ★ 权限以老文件为准：用户在【用户管理】里勾过的权限不能被换版冲掉。
         以前这里写成"新账号没有 perms 时才补"，而 next 是出厂账号的克隆、
         perms 一定存在 —— 等于每次换版都把自定义权限覆盖回出厂值，
         和上面注释写的"用户改过的权限不会被覆盖"完全相反。 */
      if (old.perms && typeof old.perms === "object" && !Array.isArray(old.perms)) {
        next.perms = Object.assign({}, old.perms);
      }
      /* ★ 换版新增的权限必须显式补上：上面"权限以老文件为准"会把新增项挡在门外，
         rev3 的 tpl_out/tpl_in 就因此漏发过。这里按 PERM_GRANTS 只加不减，
         且只有老版本号小于该 rev 时才补 —— 升级一次就够，之后不再干预用户设置。 */
      if (!next.perms || typeof next.perms !== "object") next.perms = {};
      let granted = [];
      Object.keys(PERM_GRANTS).forEach(rev => {
        if (Number(rev) <= oldRev) return;
        const g = PERM_GRANTS[rev][b.name];
        if (!g) return;
        g.forEach(k => { if (!next.perms[k]) { next.perms[k] = 1; granted.push(k); } });
      });
      if (granted.length) touched.push(b.name + "(补权限:" + granted.join("/") + ")");
      if (old.expire) next.expire = old.expire;
      users.push(next);
    });

    try {
      fs.copyFileSync(accFile, accFile + ".bak.rev" + oldRev);
    } catch (e) {}
    saveUsers(users);
    return { ok: true, changed: true, rev: BUILTIN_REV, from: oldRev, touched, kept };
  }

  function builtinRev() { return BUILTIN_REV; }

  /* ---- 设备授权 ----
     授权名单存在账号文件里（随账号一起走），所以管理员只需在一台电脑上
     把自己常去的电脑逐个加进白名单，之后这些电脑打开即可登录、无需再授权；
     别人拿到的电脑不在名单里，输对密码也进不去。 */
  function devList() {
    const o = readAcct();
    return (o && Array.isArray(o.devices)) ? o.devices : [];
  }
  function devState() {
    const d = deviceId();
    const ids = deviceIdList();
    const list = devList();
    /* 老机器上存的是老码：两个都认，否则升级一次就把客户关在门外 */
    const hit = list.find(x => x && ids.indexOf(x.id) >= 0);
    return { id: d, licensed: !!hit, at: (hit && hit.at) || "", note: (hit && hit.note) || "",
             total: list.length, openMode: !!(readAcct() || {}).devOpen, ids: ids };
  }
  /* 授权本机 */
  function licenseDevice(code, note) {
    const ids = deviceIdList();
    /* 新码、老码都能用来授权（管理员按哪个码算都行） */
    let d = "";
    for (const id of ids) { if (licOk(id, code)) { d = id; break; } }
    if (!d) {
      if (licLooksLegacy(code))
        return { ok: false, error: "老式短授权码已停止使用（v1.19 起统一换新码）。请把设备码发给管理员，索取 PMJS-LIC1 授权码。" };
      return { ok: false, error: "授权码不正确，请核对设备码后重新签发" };
    }
    const o = readAcct() || { format: "ACCOUNTS", version: 4, hashed: true, users: BUILTIN_USERS };
    const list = Array.isArray(o.devices) ? o.devices : [];
    if (!list.find(x => ids.indexOf(x.id) >= 0)) {
      const f = licFileCheck(d, code);
      list.push({ id: d, at: new Date().toISOString(), note: String(note || f && f.note || "").slice(0, 40),
                  until: (f && f.until) || "" });
    }
    o.devices = list;
    writeAcct(o);
    return { ok: true, id: d };
  }
  /* 解除某台设备（管理员在用户管理里用） */
  function unlicense(id) {
    const o = readAcct();
    if (!o || !Array.isArray(o.devices)) return { ok: true };
    o.devices = o.devices.filter(x => x.id !== id);
    writeAcct(o);
    return { ok: true };
  }

  /* ---- 失败计数：★ 按账号分开算 ----
     以前只有一个全局计数器：任何人在登录框里随便输 5 次错密码，
     所有人的账号一起被锁 5 分钟 —— 现场就是"整个班组干不了活"。
     现在按用户名（小写）分桶，锁住的只是那个账号；
     输错一个不存在的用户名更不会影响任何人。
     文件格式：{ users: { "张三": {count, lockUntil} } }，兼容旧的单条格式（当作空）。 */
  function readFails() {
    const o = readJson(failFile) || {};
    return (o && o.users && typeof o.users === "object") ? o.users : {};
  }
  function failState(name) {
    const all = readFails();
    const k = String(name || "").toLowerCase();
    const o = all[k] || {};
    const now = Date.now();
    if (o.lockUntil && o.lockUntil > now) return { locked: true, ms: o.lockUntil - now, count: o.count || 0 };
    if (o.lockUntil && o.lockUntil <= now) return { locked: false, ms: 0, count: 0 };
    return { locked: false, ms: 0, count: o.count || 0 };
  }
  function bumpFail(name) {
    const all = readFails();
    const k = String(name || "").toLowerCase();
    const s = failState(k);
    const count = s.count + 1;
    if (count >= MAX_FAIL) {
      all[k] = { count: 0, lockUntil: Date.now() + LOCK_MS };
      writeJson(failFile, { users: all });
      return { locked: true, ms: LOCK_MS, left: 0 };
    }
    all[k] = { count: count, lockUntil: 0 };
    /* 顺手清掉一天前的旧记录，文件不会越攒越大 */
    const now = Date.now();
    for (const kk in all) {
      const v = all[kk] || {};
      if (!v.count && !v.lockUntil) delete all[kk];
      else if (v.lockUntil && v.lockUntil < now - 86400000) delete all[kk];
    }
    writeJson(failFile, { users: all });
    return { locked: false, ms: 0, left: MAX_FAIL - count };
  }
  function clearFail(name) {
    if (!name) { try { fs.unlinkSync(failFile); } catch (e) {} return; }
    const all = readFails();
    delete all[String(name).toLowerCase()];
    writeJson(failFile, { users: all });
  }

  /* 设备校验总开关：管理员可在用户管理里关闭（关闭后任意电脑都能登录） */
  function setDevOpen(v) {
    const o = readAcct() || { format: "ACCOUNTS", version: 4, hashed: true, users: BUILTIN_USERS };
    o.devOpen = !!v;
    if (!Array.isArray(o.devices)) o.devices = [];
    writeAcct(o);
    return { ok: true, devOpen: !!o.devOpen };
  }
  function setDevList(list) {
    const o = readAcct() || { format: "ACCOUNTS", version: 4, hashed: true, users: BUILTIN_USERS };
    o.devices = Array.isArray(list) ? list : [];
    writeAcct(o);
    return { ok: true, devices: o.devices };
  }

  /* ---- 账号包：导出 / 导入（多台电脑同步账号用） ---- */
  function exportPackage() {
    const o = readAcct() || { users: BUILTIN_USERS, devices: [] };
    const users = (Array.isArray(o.users) && o.users.length) ? o.users : BUILTIN_USERS;
    hashAll(users);                      /* 确保导出的也是散列 */
    return {
      format: "PMJS-ACCOUNT-PACK",
      version: 2,
      exportedAt: new Date().toISOString(),
      from: deviceId(),
      users: users,
      devices: Array.isArray(o.devices) ? o.devices : [],
      devOpen: !!o.devOpen
    };
  }
  function importPackage(obj) {
    if (!obj || obj.format !== "PMJS-ACCOUNT-PACK") {
      throw new Error("不是本软件的账号包文件");
    }
    if (!Array.isArray(obj.users) || !obj.users.length) throw new Error("账号包里没有账号");
    /* 逐条校验，防止导进来一个坏账号把大家锁在外面 */
    for (const u of obj.users) {
      if (!u || !u.name || !String(u.name).trim()) throw new Error("账号包里有空用户名");
      if (typeof u.pass !== "string" || !u.pass.length) throw new Error("账号【" + u.name + "】密码为空");
    }
    hashAll(obj.users);
    /* 导入前先备份当前账号文件，导错了还能手工恢复 */
    try { fs.copyFileSync(accFile, accFile + ".bak"); } catch (e) {}
    writeAcct({
      format: "ACCOUNTS", version: 4, hashed: true, builtinRev: BUILTIN_REV,
      users: obj.users,
      devices: Array.isArray(obj.devices) ? obj.devices : [],
      devOpen: !!obj.devOpen
    });
    return { ok: true, users: obj.users.length, devices: (obj.devices || []).length };
  }

  return { accFile, devFile, loadUsers, saveUsers, devState, licenseDevice, unlicense,
           devList, setDevOpen, setDevList, exportPackage, importPackage,
           syncBuiltin, builtinRev, accStatus,
           failState, bumpFail, clearFail, hashPass, pwHash, pwCheck, isHashed, deviceId,
           deviceIdLegacy, deviceIdList, machineSeed, licCode, licOk, licLooksLegacy,
           /* 下面几个给"云端账号清单"用：整份替换时要保留设备白名单 */
           readAcct, writeAcct, acctFile: accFile };
}

module.exports = { createStore, hashPass, pwHash, pwCheck, hashAll, isHashed,
                   deviceId, deviceIdLegacy, deviceIdList, machineSeed,
                   licCode, licOk, licLooksLegacy, BUILTIN_USERS, BUILTIN_REV,
                   PBKDF2_ITER, PBKDF2_ALGO, PBKDF2_LEN };
