/* ============================================================================
   bootstrap.js —— 程序入口（package.json 的 main 指向这里）
   ----------------------------------------------------------------------------
   它只做一件事：决定这一次运行用哪一份代码。

   为什么要有它（v1.08 起）：
     以前 app.html / main.js 全在 app.asar 里，改一行公式也得让客户重下 55MB 的包。
     现在业务代码可以放在可写目录：
         %APPDATA%\配网物料编辑器\运行文件\<版本>\
     这里检查有没有"当前版本"，有就用它，没有就用 asar 里出厂的那份。
     于是小更新只要下 300KB 的新代码，重启即生效 —— 不碰 exe、不要管理员、杀软也不拦。

   出问题必须能自己退回去（整个方案的安全底线）：
     ① 版本目录必须文件齐全（app.html / main.js / preload.js 一个不能少），缺了就不用；
     ② 启动前写「启动中」标记，真正起来了才消掉；
        下次启动还看到它 → 说明上次是崩的，连崩 2 次自动退回上一版；
     ③ 上一版也起不来 → 直接用 asar 出厂版，并把原因写进 更新日志.txt。

   ★ 这个文件要尽可能"死不了"：只 require electron / fs / path，不 require 业务代码。
     它一变，热更新就换不掉了，所以除了修 bug 别再动它。
   ============================================================================ */
"use strict";
const { app, dialog } = require("electron");
const path = require("path");
const fs = require("fs");

const BUILTIN = __dirname;              /* asar 里的出厂代码 */
const HOT_BASE = (() => {
  const env = process.env.PMJS_HOT_DIR;  /* 排查问题 / 自动化测试用 */
  if (env) { try { fs.mkdirSync(env, { recursive: true }); return env; } catch (e) {} }
  try { return path.join(app.getPath("userData"), "运行文件"); }
  catch (e) {
    const base = process.env.APPDATA || process.env.HOME || "";
    return base ? path.join(base, "配网物料编辑器", "运行文件") : path.join(BUILTIN, "运行文件");
  }
})();
/* 演练模式：把"下载 → 校验 → 解包"整套走一遍，但不落地、不切换、不重启。
   发给客户前先在自己机器上跑：配网物料编辑器.exe --update-dry-run */
const DRY = process.argv.some(a => /^--update-dry-run$/i.test(String(a || "")));
const CUR_FILE = path.join(HOT_BASE, "当前版本.txt");
const PREV_FILE = path.join(HOT_BASE, "上一版本.txt");
const MARK_FILE = path.join(HOT_BASE, "启动中.json");
const LOG_FILE = path.join(HOT_BASE, "更新日志.txt");

function log(msg) {
  try {
    fs.mkdirSync(HOT_BASE, { recursive: true });
    fs.appendFileSync(LOG_FILE, "[" + new Date().toISOString().slice(0, 19).replace("T", " ") + "] " + msg + "\r\n");
  } catch (e) {}
}

function readTxt(f) {
  try { return String(fs.readFileSync(f, "utf8")).replace(/^\uFEFF/, "").trim(); } catch (e) { return ""; }
}
function writeTxt(f, s) {
  try {
    const tmp = f + ".tmp";
    fs.writeFileSync(tmp, s, "utf8");
    if (fs.existsSync(f)) { try { fs.unlinkSync(f); } catch (e) {} }
    fs.renameSync(tmp, f);
    return true;
  } catch (e) { return false; }
}

/* 一份代码目录算不算"完整"：缺任何一个都不用，避免半包把软件搞成白屏 */
const NEED = ["app.html", "init.json", "main.js", "preload.js", "preload-login.js", "auth.js", "updater.js", "accounts.js", "hotupdate.js"];
function dirOk(dir) {
  if (!dir) return false;
  try {
    if (!fs.statSync(dir).isDirectory()) return false;
    return NEED.every(n => fs.existsSync(path.join(dir, n)));
  } catch (e) { return false; }
}

function readJson(f) {
  try { return JSON.parse(fs.readFileSync(f, "utf8")) || {}; } catch (e) { return {}; }
}
function writeJson(f, o) {
  writeTxt(f, JSON.stringify(o, null, 1));
}

/* 进程还活着吗（用来分辨"上次崩了"和"另一个实例正开着"） */
function alive(pid) {
  if (!pid || pid === process.pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; }
}

/* ---------------- 选代码目录 ---------------- */
/* 出厂（exe 内 asar）代码的版本号：直接从 app.html 头部读一行常量。
   不 require 业务代码（那会执行），只读文件前 64KB 正则匹配。 */
function builtinVer() {
  try {
    /* 不能只读前 64KB：app.html 里 INIT 那行超长，APP_VER 在它后面 */
    const s = fs.readFileSync(path.join(BUILTIN, "app.html"), "utf8");
    const m = s.match(/const APP_VER\s*=\s*"([\d.]+)"/);
    return m ? m[1] : "";
  } catch (e) { return ""; }
}
/* "1.17" → 10017，只比大小，够用 */
function verKey(v) {
  const a = String(v || "").split(".");
  return (parseInt(a[0], 10) || 0) * 10000 + (parseInt(a[1], 10) || 0);
}
function pick() {
  const ver = readTxt(CUR_FILE);
  if (!ver) return { dir: BUILTIN, ver: "", why: "没有热更新" };

  const dir = path.join(HOT_BASE, ver);
  if (!dirOk(dir)) {
    log("当前版本 " + ver + " 目录不完整，忽略，改用出厂代码：" + dir);
    writeTxt(CUR_FILE, "");
    return { dir: BUILTIN, ver: "", why: "热更新目录不完整" };
  }
  /* ★ v1.18：出厂代码比运行文件新时，必须用出厂代码。
     以前只要「运行文件\当前版本.txt」里记着一个完整目录就直接用，从不看 exe 有多新 ——
     结果用户换了新安装包（1.17）启动，程序仍然加载 AppData 里残留的 1.13，
     界面上永远是 1.13、永远"更新不了"。换包失效就是这么来的。 */
  const bv = builtinVer();
  if (bv && verKey(ver) < verKey(bv)) {
    log("出厂代码 v" + bv + " 比运行文件 v" + ver + " 新，本次用出厂代码（并清掉过期的当前版本标记）");
    writeTxt(CUR_FILE, "");
    return { dir: BUILTIN, ver: "", why: "出厂更新 (" + ver + "→" + bv + ")" };
  }
  return { dir: dir, ver: ver, why: "热更新" };
}

function rollback(reason) {
  const prev = readTxt(PREV_FILE);
  if (prev && dirOk(path.join(HOT_BASE, prev))) {
    writeTxt(CUR_FILE, prev);
    log("连续启动失败 2 次，已退回上一版 " + prev + "（" + reason + "）");
    return { dir: path.join(HOT_BASE, prev), ver: prev, rolled: true };
  }
  writeTxt(CUR_FILE, "");
  log("连续启动失败 2 次且没有可用的上一版，已退回出厂代码（" + reason + "）");
  return { dir: BUILTIN, ver: "", rolled: true };
}

let picked = pick();
let rolled = false;

/* 上次是不是崩在这版上 */
try {
  const mk = readJson(MARK_FILE);
  if (mk && mk.ver && mk.ver === picked.ver && !alive(mk.pid)) {
    const fails = (parseInt(mk.fails, 10) || 0) + 1;
    log("检测到 " + mk.ver + " 上次未正常启动（第 " + fails + " 次）");
    if (fails >= 2) {
      picked = rollback("新版本连续两次未起来");
      rolled = true;
      try {
        if (!process.env.PMJS_QUIET) dialog.showErrorBox("新版本未能启动",
          "刚刚更新的版本 v" + mk.ver + " 启动失败，已自动退回可用版本，数据没有受影响。\n" +
          "请把这个问题反馈给管理员；下次发布的修复版可以直接覆盖安装。");
      } catch (e) {}
    } else {
      writeJson(MARK_FILE, { ver: picked.ver, pid: process.pid, fails: fails, at: new Date().toISOString() });
    }
  }
} catch (e) {}

/* 正常情况：打上"启动中"，起来了再清掉 */
if (picked.ver) {
  const old = readJson(MARK_FILE);
  const same = old && old.ver === picked.ver && !alive(old.pid);
  writeJson(MARK_FILE, {
    ver: picked.ver, pid: process.pid,
    fails: same ? (parseInt(old.fails, 10) || 0) : 0,
    at: new Date().toISOString()
  });
}

let booted = false;
function bootOk() {
  if (booted) return;
  booted = true;
  const v = (global.__pmjsHot && global.__pmjsHot.ver) || picked.ver;
  if (v) {
    writeJson(MARK_FILE, { ver: v, pid: process.pid, fails: 0, at: new Date().toISOString() });
    log("v" + v + " 启动正常");
  }
}
/* 兜底：进程活过 25 秒也算起来了（业务代码万一忘了回调也不至于误判崩溃） */
try { const t = setTimeout(bootOk, 25000); if (t && t.unref) t.unref(); } catch (e) {}

/* 给 main.js / hotupdate.js 用：它们在哪个目录、出厂目录在哪 */
global.__pmjsHot = {
  base: HOT_BASE, dir: picked.dir, ver: picked.ver, builtin: BUILTIN, dryRun: DRY,
  rolled: rolled, bootOk: bootOk, log: log,
  files: { cur: CUR_FILE, prev: PREV_FILE, mark: MARK_FILE, log: LOG_FILE }
};
global.__pmjsBootOk = bootOk;

/* 单实例锁在这里抢：抢不到就走人，绝不去碰"启动中"标记，
   否则第二个实例会把标记写成"崩溃现场"，连开两次就被误判回滚。 */
let locked = false;
try { locked = app.requestSingleInstanceLock(); } catch (e) { locked = true; }
if (!locked) { app.quit(); return; }
global.__pmjsLocked = true;

log("启动：" + (picked.ver ? ("热更新 v" + picked.ver + " → " + picked.dir) : ("出厂代码 → " + BUILTIN)) +
    (DRY ? "【演练模式：只验不装】" : ""));

/* 自动化测试里没有真人点"确定"，原生错误框会把进程挂住，所以给一个静音开关 */
function die(msg, detail) {
  log("致命：" + msg + (detail ? " / " + detail : ""));
  if (!process.env.PMJS_QUIET) {
    try { dialog.showErrorBox(msg, detail || ""); } catch (x) {}
  }
  try { app.quit(); } catch (x) {}
}

/* 依次尝试：选中的版本 → 上一版 → 出厂代码。
   业务代码一 require 就抛（语法错、文件被杀软删了）时当场换，别留一个黑屏。 */
function tryBoot(dir, ver) {
  require(path.join(dir, "main.js"));
  if (global.__pmjsHot) { global.__pmjsHot.dir = dir; global.__pmjsHot.ver = ver; }
  if (ver) writeTxt(CUR_FILE, ver);
}

try {
  tryBoot(picked.dir, picked.ver);
} catch (e) {
  log("加载 " + picked.dir + " 失败：" + (e && (e.stack || e.message) || e));

  const prev = readTxt(PREV_FILE);
  if (prev && prev !== picked.ver && dirOk(path.join(HOT_BASE, prev))) {
    try {
      tryBoot(path.join(HOT_BASE, prev), prev);
      log("已退回上一版 v" + prev);
    } catch (e2) {
      log("上一版也起不来：" + (e2 && (e2.stack || e2.message) || e2));
      writeTxt(CUR_FILE, "");
      try { tryBoot(BUILTIN, ""); log("已退回出厂代码"); }
      catch (e3) { die("程序无法启动", "程序文件损坏或不完整，请重新获取安装包。\n" + (e3 && e3.message || e3)); }
    }
  } else {
    writeTxt(CUR_FILE, "");
    try { tryBoot(BUILTIN, ""); log("已退回出厂代码"); }
    catch (e2) { die("程序无法启动", "程序文件损坏或不完整，请重新获取安装包。\n" + (e2 && e2.message || e2)); }
  }
}
