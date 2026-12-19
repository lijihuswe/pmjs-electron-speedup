const { app, BrowserWindow, Menu, ipcMain, dialog } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");

/* ==================================================================
   v1.51 提速：初始模板数据（原 app.html 内联 496KB）外置到 init.json。
   preload 在页面脚本前用 sendSync 取它注入 window.__INIT_DATA__。
   __dirname 是本 main.js 所在目录（bootstrap 选中的代码目录，热更新时自动指向
   当前运行版本），所以 init.json 随版本走，天然支持热更新与出厂回退。
   缓存一份，整个进程只读一次盘。 */
let __INIT_CACHE = null;
ipcMain.on("pmjs-get-init-sync", (ev) => {
  if (__INIT_CACHE === null) {
    try {
      __INIT_CACHE = JSON.parse(fs.readFileSync(path.join(__dirname, "init.json"), "utf8"));
    } catch (e) {
      try { if (global.__pmjsHot && global.__pmjsHot.log) global.__pmjsHot.log("读取 init.json 失败: " + (e && e.message || e)); } catch (e2) {}
      __INIT_CACHE = null;
    }
  }
  ev.returnValue = __INIT_CACHE;
});

/* ==================================================================
   单实例锁（必须放在最前面）
   两个实例同时开着，会同时写「文档\配网物料编辑器\账号.json」——
   都是"先写 .tmp 再改名"，后写的会把先写的整个覆盖掉，
   表现为"刚加完的账号重启就没了"。这里保证只有第一个进程能跑，
   再双击时把已有窗口叫到前面来。
   ================================================================== */
/* 单实例锁由入口 bootstrap.js 先抢（它要在写"启动中"标记之前就知道自己是不是第二个实例），
   这里只在没有 bootstrap 的场合（直接用 node/electron 跑单文件测试）自己抢。 */
if (global.__pmjsLocked !== true && !app.requestSingleInstanceLock()) {
  app.quit();
  /* CommonJS 模块顶层 return：后面的窗口/IPC 注册一律不再执行 */
  return;
}

/* 菜单栏要在【第一个窗口创建之前】就摘掉。
   以前这句写在 createMainWindow 里，登录窗那段时间还挂着 Electron 默认菜单，
   用户可以直接点「查看 → 切换开发者工具」，或者在登录窗按 F12 ——
   然后在控制台里调 pmjsLogin.submit("edit") 就把密码和设备授权全跳过了。 */
try { Menu.setApplicationMenu(null); } catch (e) {}

/* ==================================================================
   焦点说明
   Win7 + Electron 弹过原生模态框后，渲染进程键盘焦点会"假死"。
   曾经的错误做法是定时器反复 focus() 去修 —— 反而把用户打字打断。
   现在只在【窗口真的没有焦点】时处理，绝不定时干预。
   ================================================================== */

const isWin = process.platform === "win32";

function forceRefocus(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.blur();
    setTimeout(() => {
      if (win.isDestroyed()) return;
      try {
        if (isWin) {
          win.setAlwaysOnTop(true);
          win.focus();
          setTimeout(() => { try { win.setAlwaysOnTop(false); } catch (e) {} }, 60);
        } else {
          win.focus();
        }
        win.webContents.focus();
        win.webContents.send("pmjs-refocus");
      } catch (e) {}
    }, 50);
  } catch (e) {}
}

function realMinimizeRestore(win) {
  if (!win || win.isDestroyed()) return;
  try {
    win.minimize();
    setTimeout(() => {
      if (win.isDestroyed()) return;
      try {
        win.restore();
        if (isWin) {
          win.setAlwaysOnTop(true);
          win.focus();
          setTimeout(() => { try { win.setAlwaysOnTop(false); } catch (e) {} }, 60);
        }
        win.webContents.focus();
        win.webContents.send("pmjs-refocus");
      } catch (e) {}
    }, 220);
  } catch (e) {}
}

let mainWin = null;
let loginWin = null;
let allowClose = false;        // 本次关闭已被用户确认，放行
let pendingUserName = "";

/* ---------------- 登录会话（主进程是唯一可信来源） ----------------
   sessionUser  ：登录校验通过后的账号（含 perms），后面的账号读写都按它的权限判定
   sessionTicket：一次性票据，主窗口 URL 里带着；页面要拿"我是谁"必须出示它。
   以前主界面靠 URL 参数 ?u=用户名 决定当前用户，等于谁改地址栏谁就是 edit；
   现在 ?u= 只在网页版（没有主进程）里还有意义。 */
let sessionUser = null;
let sessionTicket = "";

function sameTicket(a, b) {
  const x = Buffer.from(String(a == null ? "" : a), "utf8");
  const y = Buffer.from(String(b == null ? "" : b), "utf8");
  if (!x.length || x.length !== y.length) return false;
  try { return crypto.timingSafeEqual(x, y); } catch (e) { return false; }
}
function senderIsMain(ev) {
  return !!(mainWin && !mainWin.isDestroyed() && BrowserWindow.fromWebContents(ev.sender) === mainWin);
}
function sessionHasPerm(k) {
  return !!(sessionUser && sessionUser.perms && sessionUser.perms[k]);
}

/* ---------------- 窗口加固 ----------------
   ① devTools:false —— 开发者工具彻底打不开（openDevTools 无效、快捷键不响应）
   ② 再把常见快捷键挡一遍（F12 / Ctrl+Shift+I/J/C / Ctrl+U），双保险
   ③ 禁止 window.open 和新窗口导航，避免页面被引到外部地址
   注意：加固必须对【登录窗】也生效 —— 只关主窗口的菜单是防不住的。 */
function hardenWindow(win) {
  if (!win || win.isDestroyed()) return;
  const wc = win.webContents;
  try { wc.on("devtools-opened", () => { try { wc.closeDevTools(); } catch (e) {} }); } catch (e) {}
  try {
    wc.on("before-input-event", (e, input) => {
      if (!input || input.type !== "keyDown") return;
      const k = String(input.key || "").toLowerCase();
      const ctrl = input.control || input.meta;
      if (input.key === "F12") { e.preventDefault(); return; }
      if (ctrl && input.shift && (k === "i" || k === "j" || k === "c")) { e.preventDefault(); return; }
      if (ctrl && k === "u") { e.preventDefault(); }
    });
  } catch (e) {}
  try { wc.setWindowOpenHandler(() => ({ action: "deny" })); } catch (e) {}
  try {
    wc.on("will-navigate", (e, url) => {
      /* 只允许留在程序自己的 file:// 页面里 */
      if (!/^file:\/\//i.test(String(url || ""))) e.preventDefault();
    });
  } catch (e) {}
}

/* ---------------- 登录窗口 ---------------- */
function createLoginWindow() {
  loginWin = new BrowserWindow({
    width: 880,
    height: 540,
    minWidth: 780,
    minHeight: 460,
    resizable: false,
    maximizable: false,
    minimizable: false,
    show: false,
    frame: false,
    /* v1.41 登录窗是左深蓝 / 右白的分栏，窗口底色取左栏中段色：
       首帧不会闪一块与页面无关的颜色（以前是白卡时代留下的浅灰蓝）。 */
    backgroundColor: "#123F63",
    title: "登录 - 配网物料编辑器",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      /* ★ v1.18：打开沙箱。contextIsolation + 关 Node 还不够 —— 没开 sandbox 时
         渲染进程仍跑在 Node 环境里，页面被 XSS 就等于能读文件。preload 只用
         electron 的 ipcRenderer/contextBridge，开沙箱后照常工作。 */
      sandbox: true,
      spellcheck: false,
      devTools: false,
      preload: path.join(__dirname, "preload-login.js")
    }
  });

  hardenWindow(loginWin);
  loginWin.loadFile(path.join(__dirname, "login.html"));
  try { loginWin.setIcon(path.join(__dirname, "icon_512.png")); } catch (e) {}

  /* 尺寸自适应：v1.41 起登录窗是固定比例的左右分栏，高度不再跟着内容走
     （授权区、版本停用提示都在右栏内部滚动），只需要按屏幕工作区把
     880×540 收进可见范围，避免小屏（1366×768 + 125% 缩放）被切掉底部。 */
  const fitLoginSize = () => {
    if (!loginWin || loginWin.isDestroyed()) return;
    const work = require("electron").screen.getDisplayMatching(loginWin.getBounds()).workAreaSize;
    const w = Math.max(780, Math.min(880, work.width - 60));
    const h = Math.max(460, Math.min(540, work.height - 60));
    const b = loginWin.getBounds();
    loginWin.setBounds({
      x: Math.round(b.x + (b.width - w) / 2),
      y: Math.round(b.y + (b.height - h) / 2),
      width: w,
      height: h
    });
  };
  loginWin.webContents.on("did-finish-load", () => { fitLoginSize(); setTimeout(fitLoginSize, 300); });
  loginWin.once("ready-to-show", () => { try { loginWin.center(); } catch (e) {} });

  loginWin.once("ready-to-show", () => {
    loginWin.show();
    /* 告诉 bootstrap："这一版真的起来了"，它才会把「启动中」标记消掉。
       新版本要是起不来，连崩两次就会自动退回上一版（见 bootstrap.js）。 */
    try { if (global.__pmjsBootOk) global.__pmjsBootOk(); } catch (e) {}
    setTimeout(() => {
      if (!loginWin || loginWin.isDestroyed()) return;
      try { loginWin.focus(); loginWin.webContents.focus(); } catch (e) {}
    }, 120);
  });

  loginWin.on("closed", () => {
    loginWin = null;
    if (!mainWin) app.quit();
  });
}

/* ---------------- 主窗口 ---------------- */
function createMainWindow() {
  Menu.setApplicationMenu(null);
  mainWin = new BrowserWindow({
    width: 1400,
    height: 900,
    title: "配网物料编辑器",
    /* 立即显示：app.html 有近 3 万格的表格数据，老机器上要一两秒才首帧。
       以前是等 ready-to-show 再 show，那段时间屏幕上一个窗口都没有，
       用户会以为"双击没反应"。现在先出窗口（app.html 自带启动遮罩挡住空白），
       数据就绪后遮罩自己淡出，观感上是"秒开"。 */
    show: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      /* ★ v1.18：打开沙箱。contextIsolation + 关 Node 还不够 —— 没开 sandbox 时
         渲染进程仍跑在 Node 环境里，页面被 XSS 就等于能读文件。preload 只用
         electron 的 ipcRenderer/contextBridge，开沙箱后照常工作。 */
      sandbox: true,
      spellcheck: false,
      devTools: false,
      preload: path.join(__dirname, "preload.js")
    }
  });

  hardenWindow(mainWin);

  /* 只把【一次性票据】带到页面里，不再带用户名：
     页面要问"我是谁"必须拿这张票据去主进程换，换不到就进不了编辑状态。
     这样即便有人在地址栏里拼 ?u=edit 也没有任何作用。 */
  mainWin.loadFile(path.join(__dirname, "app.html"), { query: { t: sessionTicket } });
  try { mainWin.setIcon(path.join(__dirname, "icon_512.png")); } catch (e) {}

  mainWin.once("ready-to-show", () => {
    setTimeout(() => { try { mainWin.webContents.focus(); } catch (e) {} }, 100);
  });

  /* 页面加载完再补推一次版本/热更新状态。
     启动时那次检查常常在窗口建好之前就查完了，早推的消息页面收不到，
     表现为"明明下好了更新，顶栏却不显示"。 */
  mainWin.webContents.on("did-finish-load", () => {
    try { if (updateState) mainWin.webContents.send("pmjs-update-changed", updateState); } catch (e) {}
    try { mainWin.webContents.send("pmjs-upd-progress", hotStatus()); } catch (e) {}
  });

  /* 加载失败 / 渲染进程崩溃时给个能看懂的提示，而不是留一个白窗口 */
  mainWin.webContents.on("did-fail-load", (e, code, desc, url, isMainFrame) => {
    if (!isMainFrame) return;
    try {
      mainWin.webContents.executeJavaScript(
        "document.body.innerHTML = '<div style=\"padding:40px;font:14px/1.8 Microsoft YaHei,sans-serif;color:#a00\">'" +
        " + '<b>界面加载失败</b><br>错误码 ' + " + JSON.stringify(code) + " + '（' + " + JSON.stringify(desc) + " + '）<br>'" +
        " + '请确认程序目录完整（app.html 是否被杀毒软件删掉），然后重新打开。</div>';"
      );
    } catch (err) {}
  });
  mainWin.webContents.on("render-process-gone", (e, details) => {
    try { dialog.showErrorBox("界面异常退出", "渲染进程已退出：" + (details && details.reason || "未知") + "\n请重新打开软件。"); } catch (err) {}
  });

  mainWin.on("focus", () => { try { mainWin.webContents.focus(); } catch (e) {} });

  mainWin.__lastFix = 0;
  mainWin.__askPending = false;   // 是否正在询问"是否保存"

  /* ---------------- 关闭流程 ----------------
     原则：不确定就问，绝不擅自关窗。
     ① 拦下 close，通知页面弹"保存并退出 / 直接退出 / 取消"（页面内浮层）
     ② 页面回执 choice：save / discard / cancel
     ③ save → 页面执行保存，落盘完成后回执 saved，再真正关窗
        discard → 直接关
        cancel  → 什么都不做
     ④ 页面 10 秒无响应（比如页面卡死）→ 弹原生框兜底，绝不静默关闭 */
  mainWin.on("close", (e) => {
    if (allowClose) return;

    e.preventDefault();
    if (mainWin.__askPending) return;      // 已经在问，别重复弹
    mainWin.__askPending = true;

    const self = mainWin;
    let answered = false;

    const cleanup = () => {
      ipcMain.removeListener("pmjs-close-choice", onChoice);
      if (!self.isDestroyed()) self.__askPending = false;
    };

    /* 页面回执"用户选了哪个" */
    const onChoice = (ev, choice) => {
      if (BrowserWindow.fromWebContents(ev.sender) !== self) return;
      if (answered) return;
      answered = true;
      ipcMain.removeListener("pmjs-close-choice", onChoice);
      if (!self.isDestroyed()) self.__askPending = false;

      if (choice === "cancel") return;                 // 什么都不做，窗口留着
      if (choice === "discard") {                      // 直接退出
        allowClose = true;
        if (!self.isDestroyed()) self.close();
        return;
      }
      /* save：等页面保存【真正落盘】再关 */
      const onSaveDone = (ev2, ok2) => {
        if (BrowserWindow.fromWebContents(ev2.sender) !== self) return;
        ipcMain.removeListener("pmjs-save-done", onSaveDone);
        if (!self.isDestroyed()) self.__askPending = false;
        if (ok2 === false) return;        // 保存失败：保持窗口，让用户处理
        allowClose = true;
        if (!self.isDestroyed()) self.close();
      };
      ipcMain.on("pmjs-save-done", onSaveDone);
      /* 保存失败或迟迟不回：保持窗口打开，由页面自己提示用户 */
      setTimeout(() => {
        ipcMain.removeListener("pmjs-save-done", onSaveDone);
        if (!allowClose && !self.isDestroyed()) self.__askPending = false;
      }, 120000);
    };
    ipcMain.on("pmjs-close-choice", onChoice);

    /* 请页面弹确认浮层 */
    try { mainWin.webContents.send("pmjs-ask-close"); } catch (err) {}

    /* 兜底：页面 10 秒没反应（卡死 / 未加载 preload），用原生框，但仍不静默关闭 */
    setTimeout(() => {
      if (answered) return;
      cleanup();
      answered = true;
      if (!self || self.isDestroyed()) return;
      /* 到这一步只能用原生框 —— 这也是之前"焦点假死"的来源，
         所以尽量让页面能正常应答，这条路只在异常时走。 */
      const r = dialog.showMessageBoxSync(self, {
        type: "question",
        buttons: ["退出（不保存）", "取消"],
        defaultId: 1,
        cancelId: 1,
        noLink: true,
        title: "退出确认",
        message: "界面未响应退出询问。",
        detail: "是否直接退出？未保存的修改将丢失。"
      });
      if (r === 0) {
        allowClose = true;
        if (!self.isDestroyed()) self.close();
      }
    }, 10000);
  });

  mainWin.on("closed", () => {
    /* 主窗口关掉 → 整个程序退出（登录窗已不在） */
    mainWin = null;
    if (loginWin && !loginWin.isDestroyed()) loginWin.close();
    app.quit();
  });
}

/* ---------------- 账号与安全（见 auth.js） ----------------
   · 账号打包在程序里（auth.js 的 BUILTIN_USERS），任何电脑打开即可登录，无需服务器/共享盘
   · 密码只存 SHA-256 加盐散列，文件里看不到明文
   · 连续输错 5 次锁 5 分钟
   · 设备白名单：非授权电脑即使密码正确也进不去（管理员发授权码）
   · 账号支持到期日
   数据文件：
     文档\配网物料编辑器\账号.json     （账号 + 设备白名单，可随软件一起拷贝）
     文档\配网物料编辑器\登录失败记录.json
   ★ 账号目录是"数据家"：老版本用的是 配网物料计算器，
     升级后要先认老目录，否则用户会发现账号全没了。 */
const ACCT_DIR_NAME = "配网物料编辑器";
const ACCT_DIR_OLD  = ["配网物料计算器", "配网工程物料计算器"];  // 老版本用过的目录名，按新→旧

const auth = require("./auth.js");
/* 版本与更新检测：登录放行前先过这道闸门（见 updater.js 顶部说明） */
const updater = require("./updater.js");
/* 云端账号清单：只读下载 + 验签（见 accounts.js 顶部说明） */
const accounts = require("./accounts.js");
/* 账号目录：优先沿用老目录（里面有用户已经建好的账号），
   没有老目录才用新名字建 —— 这样升级后账号不会"凭空消失"。 */
function pickAcctDir() {
  /* 允许用环境变量指定账号目录（排查问题、把账号放共享盘时用得上）。
     正常安装不会设这个，走下面的默认逻辑。 */
  const envDir = process.env.PMJS_ACCT_DIR;
  if (envDir) {
    try { fs.mkdirSync(envDir, { recursive: true }); return envDir; } catch (e) {}
  }
  let base = "";
  try { base = app.getPath("documents") || app.getPath("home"); } catch (e) { base = ""; }
  const cands = [{ dir: base, names: ACCT_DIR_OLD }];
  try { cands.push({ dir: app.getPath("userData"), names: ACCT_DIR_OLD }); } catch (e) {}
  for (const c of cands) {
    if (!c.dir) continue;
    for (const n of c.names) {
      const d = path.join(c.dir, n);
      try { if (fs.existsSync(path.join(d, "账号.json"))) return d; } catch (e) {}
    }
  }
  if (base) return path.join(base, ACCT_DIR_NAME);
  try { return path.join(app.getPath("userData"), ACCT_DIR_NAME); }
  catch (e) { return path.join(__dirname, ACCT_DIR_NAME); }
}
/* ★ 账号目录必须等 app ready 之后再算。
   以前这里在模块加载阶段就调 app.getPath("documents")，那会儿可能还没准备好，
   取到空值或抛异常时会被 catch 吞掉，然后静默落到 userData ——
   用户看到的现象就是"账号没存在文档目录里，换台电脑拷过去登不上"。
   现在改成惰性：谁用谁初始化，第一次调用一定在 whenReady 之后。 */
let store = null;
let accountsFile = "";
function initAuth() {
  if (!store) {
    store = auth.createStore(pickAcctDir());
    accountsFile = store.accFile;
  }
  return store;
}
function getStore() { return store || initAuth(); }

/* ---------------- 版本 / 更新 ----------------
   updateState：最近一次判定的结果，主窗口启动时直接取这个（不联网、不等待）。
   判定本身在 updater.js 里，这里只负责"什么时候查、把结果送到哪"。 */
let updateState = null;
let updateTimer = null;
let updateForced = false;   /* 老缓存里没有 payload 时，本会话强制补查一次 */

function acctDir() {
  try { if (accountsFile) return path.dirname(accountsFile); } catch (e) {}
  return pickAcctDir();
}

/* ==================================================================
   v1.40 记住密码
   ------------------------------------------------------------------
   要求是「下次打开软件不用再敲密码」，所以必须留下能还原的密码本身。
   三条硬约束：
     ① 不明文落盘 —— 用 Electron 的 safeStorage（Windows 上就是当前登录
        用户绑定的 DPAPI 密钥）加密，文件拷到别的电脑 / 别的 Windows 账户
        都解不开。加解密全在主进程，页面只拿到「要填的两串字」。
     ② 文件只放在账号目录（文档\配网物料编辑器\remember.json），权限 0600，
        和账号文件同级，卸载/换目录时跟着一起走。
     ③ 系统不提供加密能力时（safeStorage 不可用）**只记用户名，不记密码**，
        宁可让用户多敲一次，也不把明文密码写在磁盘上。
   什么时候清：
     · 用户取消勾选 → 立即清
     · 改密码成功、管理员改过账号 → 清（旧密码已经没用了）
     · 用它记住的密码仍然登录失败 → 清（多半是别处改过密码）
   ================================================================== */
function rememberFile() {
  try { return path.join(acctDir(), "remember.json"); }
  catch (e) { return ""; }
}
function forgetRemember() {
  const f = rememberFile();
  if (!f) return;
  try { if (fs.existsSync(f)) fs.unlinkSync(f); } catch (e) {}
}
function saveRemember(name, pass) {
  const f = rememberFile();
  if (!f) return { mode: "none" };
  let safe = null;
  try { safe = require("electron").safeStorage; } catch (e) { safe = null; }
  const canEnc = !!(safe && safe.isEncryptionAvailable && safe.isEncryptionAvailable());
  try {
    if (canEnc && pass) {
      const blob = safe.encryptString(JSON.stringify({ name: name, pass: pass, ts: Date.now() }));
      fs.writeFileSync(f, JSON.stringify({ v: 1, enc: "dpapi", data: blob.toString("base64") }),
                       { mode: 0o600 });
      try { fs.chmodSync(f, 0o600); } catch (e) {}
      return { mode: "pass" };
    }
    /* 拿不到加密能力：退化成「只记用户名」 */
    fs.writeFileSync(f, JSON.stringify({ v: 1, enc: "name", name: name }), { mode: 0o600 });
    try { fs.chmodSync(f, 0o600); } catch (e) {}
    return { mode: "name" };
  } catch (e) { return { mode: "none" }; }
}
function readRemember() {
  const f = rememberFile();
  if (!f) return null;
  let raw = null;
  try { raw = JSON.parse(fs.readFileSync(f, "utf8")); } catch (e) { return null; }
  if (!raw || raw.v !== 1) return null;
  if (raw.enc === "name") return { name: String(raw.name || ""), pass: "", mode: "name" };
  if (raw.enc !== "dpapi" || !raw.data) return null;
  let safe = null;
  try { safe = require("electron").safeStorage; } catch (e) { safe = null; }
  if (!safe || !safe.isEncryptionAvailable || !safe.isEncryptionAvailable()) return null;
  try {
    const o = JSON.parse(safe.decryptString(Buffer.from(String(raw.data), "base64")));
    if (!o || !o.name) return null;
    return { name: String(o.name), pass: String(o.pass || ""), mode: "pass" };
  } catch (e) {
    /* 换了 Windows 账户 / 系统重装 → 解不开。直接清掉，别让它一直报错 */
    forgetRemember();
    return null;
  }
}

/* 查一次（force=false 时 24 小时内直接用缓存），结果推给主窗口 */
function refreshUpdate(force) {
  let dir;
  try { dir = acctDir(); } catch (e) { return Promise.resolve(updateState); }
  return updater.check(dir, !!force).then(st => {
    const prev = updateState;
    updateState = st;
    /* 发现新版就顺手在后台把热更新包下好（300KB），失败也不打扰用户 */
    try { maybeHotUpdate(st); } catch (e) {}
    /* 从 1.07 升上来的机器，缓存里只有版本号、没有 payload（老版本只校验不下载），
       24 小时内不会重新联网，于是永远看不到热更新包。这里补一次强制查询。 */
    if (!force && !updateForced && st && st.level === "warn" && !st.payload) {
      updateForced = true;
      setTimeout(() => { try { refreshUpdate(true); } catch (e) {} }, 2500);
    }
    try {
      if (mainWin && !mainWin.isDestroyed()) {
        mainWin.webContents.send("pmjs-update-changed", st);
        /* 从"能用"变成"停用"：主窗口要当场锁住，不能让用户接着改 */
        if (st && st.canUse === false && (!prev || prev.canUse !== false)) {
          mainWin.webContents.send("pmjs-update-block", st);
        }
      }
    } catch (e) {}
    return st;
  }).catch(() => updateState);
}

/* ---------------- 热更新（v1.08 起） ----------------
   小更新（只改代码）在这里闭环：后台下 300KB → 三道校验 → 落到可写目录 →
   下次启动由 bootstrap 自动用上；用户点「立即重启」就当场换。
   大更新（换 Electron 内核）仍然线下发整包，这段代码不掺和。

   ★ 为什么敢在后台自己换代码：
     · 下载走 updater 里的 Gitee 地址，包里每个文件都有 SHA-256，对不上直接丢弃；
     · 换之前先解到临时目录、校验通过才改名，永远不存在"半个版本"；
     · 新版本连崩两次，bootstrap 会用上一版（或出厂版）起来，不会把软件弄死。 */
const hot = require("./hotupdate.js");
const HOT_BASE = (global.__pmjsHot && global.__pmjsHot.base) ? global.__pmjsHot.base : "";
let hotStat = { stage: "idle", pct: 0, ver: "", got: 0, total: 0, error: "", ready: "" };
let hotBusy = false;
let hotTried = "";           /* 本次运行正在试/试过的版本；失败后由重试机制清空再试 */
/* ★ v1.46：下载失败自动重试（现场教训：发版那一刻 Gitee CDN 有约 1 分钟同步延迟，
   客户端开软件时可能拉到"新清单 + 旧包"，校验值不符被丢弃；以前失败就不再试，
   用户必须再开一次软件才装上。现在失败后每 2 分钟自动重试，最多 5 次，
   每次重试都重新联网取清单（校验值是最新的），期间软件照常用，失败也不打扰。 */
let hotRetryLeft = 5;
let hotRetryTimer = null;
function hotRetryCancel() {
  try { if (hotRetryTimer) { clearTimeout(hotRetryTimer); hotRetryTimer = null; } } catch (e) {}
}
function scheduleHotRetry(target, why) {
  hotRetryCancel();
  if (hotRetryLeft <= 0) {
    hotLog("热更新 v" + target + " 重试次数用完，等下次打开软件再自动试");
    return;
  }
  hotRetryLeft--;
  hotLog("热更新 v" + target + " 没装上（" + why + "），2 分钟后自动重试（还剩 " + hotRetryLeft + " 次）");
  hotRetryTimer = setTimeout(() => {
    hotRetryTimer = null;
    hotTried = "";                    /* 解除"本会话不再试"标记，允许重试 */
    try { refreshUpdate(true); } catch (e) {}   /* 重取清单：校验值/地址都以云端最新为准 */
  }, 2 * 60 * 1000);
  if (hotRetryTimer && hotRetryTimer.unref) hotRetryTimer.unref();
}

function hotLog(msg) { try { if (global.__pmjsHot && global.__pmjsHot.log) global.__pmjsHot.log(msg); } catch (e) {} }

/* ==================================================================
   v1.35：区分「计划重启」和「真崩溃」
   ------------------------------------------------------------------
   现场问题：热更新点「保存并重启」，重启后弹「上次软件没有正常关闭」，
   而且跳过了选择模板，直接带着上次的工程进主界面 —— 看着像崩过一次。

   原因：重启前为了不丢草稿，故意留着"上次没正常关"的标记（v1.26 定的）；
        页面只会判断这个标记在不在，分不清"是被叫去重启的"还是"真崩了"。

   办法：重启前写一份【一次性】标记文件，下次启动读到就按"计划重启"处理，
        读完立刻删掉，绝不会残留到再下一次；另外记一份"上次运行版本"，
        用来盖住"老版本发起的重启"那一次（那时还没有标记文件）。

   任何一种失败（目录没权限、磁盘满、文件被占用）都只是"退回老样子"，
   不影响启动，也不会造成数据丢失。
   ================================================================== */
const RESTART_FLAG = HOT_BASE ? path.join(HOT_BASE, "重启标记.json") : "";
const RUNVER_FILE = HOT_BASE ? path.join(HOT_BASE, "上次运行版本.txt") : "";
let launchInfo = { planned: false, from: "", to: "", verChanged: false, prevVer: "", curVer: "" };

/* 写一份一次性的"计划重启"标记。写不进去只是退回老样子，不影响重启本身。 */
function writeRestartFlag(toVer) {
  if (!RESTART_FLAG) return false;
  try {
    fs.mkdirSync(path.dirname(RESTART_FLAG), { recursive: true });
    fs.writeFileSync(RESTART_FLAG, JSON.stringify({
      planned: true,
      from: String(updater.APP_VER || ""),
      to: String(toVer || updater.APP_VER || ""),
      ts: Date.now(),
      pid: process.pid
    }, null, 1), "utf8");
    return true;
  } catch (e) {
    hotLog("写计划重启标记失败（重启后可能仍提示恢复草稿）：" + (e && e.message || e));
    return false;
  }
}
/* 排查/自动化测试用：直接在真机主进程里验证"写标记"这条路 */
try { global.__pmjsRestartFlag = writeRestartFlag; } catch (e) {}

(function readLaunchInfo() {
  try {
    const cur = String(updater.APP_VER || "");
    let prev = "";
    try { prev = String(fs.readFileSync(RUNVER_FILE, "utf8")).replace(/^\uFEFF/, "").trim(); } catch (e) {}
    let flag = null;
    if (RESTART_FLAG) {
      try { flag = JSON.parse(fs.readFileSync(RESTART_FLAG, "utf8")) || null; } catch (e) { flag = null; }
      /* 读过就删，不管内容是否合法：这是一次性标记，
         留着只会把以后的真崩溃一起吞掉；内容坏了也该清掉，免得天天看着它。 */
      try { fs.unlinkSync(RESTART_FLAG); } catch (e) {}
    }
    /* 只认 10 分钟内的标记：放了一整天的旧文件，多半是当年没删掉的残留，不当真 */
    const fresh = !!(flag && flag.ts && Math.abs(Date.now() - Number(flag.ts)) < 10 * 60 * 1000);
    launchInfo = {
      planned: !!(flag && flag.planned && fresh),
      from: (flag && flag.from) || "",
      to: (flag && flag.to) || cur,
      verChanged: !!(prev && cur && prev !== cur),
      prevVer: prev,
      curVer: cur,
      /* 这台机器上第一次跑"记版本"这套机制（老版本从没写过这个文件）。
         这种时候 verChanged 永远是 false，光靠它盖不住"从老版本升上来"那一次；
         但只要有热更新目录，就说明这次是从"更新后的代码"起来的 —— 交给页面判。 */
      firstRun: !prev,
      hotActive: !!(global.__pmjsHot && global.__pmjsHot.ver)
    };
    hotLog("启动信息：计划重启=" + launchInfo.planned + "，上次运行 v" + (prev || "无") +
      "，本次 v" + (cur || "?") + (launchInfo.verChanged ? "（版本已变）" : ""));
    if (RUNVER_FILE) { try { fs.writeFileSync(RUNVER_FILE, cur, "utf8"); } catch (e) { console.warn("[diag] 版本标记写入失败", e && e.message); } }
  } catch (e) { hotLog("读启动信息失败：" + (e && e.message || e)); }
})();

/* 已经下好、等下次启动生效的版本（等于当前版本说明是旧的，不算） */
function hotInstalled() {
  if (!HOT_BASE) return "";
  try {
    const v = hot.installed(HOT_BASE);
    /* ★ v1.18：只有比当前出厂版本"更新"的热更新才算就绪。
       以前只要不等于就算（老版本也会被当成"可重启生效"），
       结果装了个更旧的包，重启后版本反而往回走。 */
    return (v && updater.cmpVer(v, updater.APP_VER) > 0) ? v : "";
  } catch (e) { return ""; }
}

function hotStatus() {
  return {
    ok: true,
    ver: updater.APP_VER,
    base: HOT_BASE,
    ready: hotInstalled(),
    stage: hotStat.stage,
    pct: hotStat.pct,
    got: hotStat.got,
    total: hotStat.total,
    target: hotStat.ver,
    error: hotStat.error
  };
}

function pushHot() {
  try { if (mainWin && !mainWin.isDestroyed()) mainWin.webContents.send("pmjs-upd-progress", hotStatus()); } catch (e) {}
}

function maybeHotUpdate(st) {
  /* 清单没验过签就不自动下载：签名就是为了挡住"仓库被改"这条路。
     界面照样会提示有新版本，让用户找管理员要安装包。
     ★ v1.47：level 放宽到 ok —— 同号重发（版本号没变、只换内容）时
       判定是 ok，也要能进到这里，靠 needHot 里的包校验值对比决定下不下。 */
  if (!HOT_BASE || !st || st.canUse === false || st.sigFail) return;
  if (st.level !== "warn" && st.level !== "ok") return;
  const p = st.payload;
  if (!p || !p.url) return;                      /* 清单里没放热更新包 → 只提示，不下 */
  const target = String(p.ver || st.latest || "");
  if (!target) return;
  /* ★ v1.47 同号热更：两条路 —— 云端版本更新（老行为），或版本号相同但
     包内容变了（清单 sha256 ≠ 本机上次装的 sha256，见 updater.needHot）。 */
  const why = updater.needHot(target, p.sha256, updater.APP_VER, hot.installedSha(HOT_BASE));
  if (!why) return;
  /* ★ v1.50h：老版本落盘的"已下载.json"里没有 sha256，同号热更会每次都判成新包
     （每小时重下一遍 + 自动重启，用户看到的就是反复重启）。版本号和大小都对上，
     就认作这一包装过了。只在缺 sha256 时生效，新包仍以 sha256 为准。 */
  if (why === "sameVer" && hot.samePackAlready(HOT_BASE, target, p.size)) {
    hotLog("v" + target + " 已装过同一份包（旧记录无 sha256，按版本+大小确认），不再重下");
    return;
  }
  if (why === "newer" && hotInstalled() === target) return;   /* 已经下好待生效，不重复下 */
  if (hotBusy || hotTried === target) return;
  if (hotTried !== target) hotRetryLeft = 5;     /* 换了新目标版本，重试次数重置 */
  hotTried = target;
  hotBusy = true;
  hotStat = { stage: "download", pct: 0, ver: target, got: 0, total: p.size || 0, error: "", ready: hotInstalled() };
  pushHot();
  hotLog("开始下载热更新 v" + target + "（约 " + Math.round((p.size || 0) / 1024) + "KB）");

  hot.download(HOT_BASE, p, {
    onProgress: q => {
      if (!q) return;
      if (q.stage === "download") { hotStat.pct = q.pct; hotStat.got = q.got; hotStat.total = q.total || hotStat.total; }
      else if (q.stage === "verify") { hotStat.stage = "verify"; hotStat.pct = 100; }
      else if (q.stage === "done") { hotStat.stage = "install"; }
      pushHot();
    }
  }).then(r => {
    hotBusy = false;
    if (!r || !r.ok) {
      hotStat.stage = "failed";
      hotStat.error = String((r && r.error) || "下载失败");
      hotLog("热更新下载失败：" + hotStat.error);
      pushHot();
      scheduleHotRetry(target, hotStat.error);
      return;
    }
    if (r.dry) {
      hotStat = { stage: "dry", pct: 100, ver: r.ver, got: r.bytes, total: r.bytes, error: "", ready: "" };
      hotLog("演练模式：v" + r.ver + " 校验通过，未安装");
      pushHot();
      return;
    }
    /* 落盘成功就把「当前版本」指过去：下次启动直接是新版；本次运行仍用内存里的旧代码，不受影响 */
    const a = hot.apply(HOT_BASE, r.ver);
    if (!a.ok) {
      hotStat.stage = "failed";
      hotStat.error = String(a.error || "切换失败");
      hotLog("热更新切换失败：" + hotStat.error);
      pushHot();
      return;
    }
    hotStat = { stage: "ready", pct: 100, ver: r.ver, got: r.bytes, total: r.bytes, error: "", ready: r.ver };
    hotRetryCancel();
    hotLog("v" + r.ver + " 已就绪，下次启动自动使用");
    pushHot();
  }).catch(e => {
    hotBusy = false;
    hotStat.stage = "failed";
    hotStat.error = String(e && e.message || e);
    hotLog("热更新异常：" + hotStat.error);
    pushHot();
    scheduleHotRetry(target, hotStat.error);
  });
}

/* 重启自己：必须延迟 2 秒再拉起。
   直接 app.relaunch() 会在旧进程还没退干净时就起新进程，单实例锁会把新进程顶掉，
   用户看到的现象是"点了重启，软件没了"。 */
async function relaunchLater() {
  /* ★ v1.26：重启前【保存】自动备份草稿，绝对不能清。
     ★ 血的教训（v1.24 的错）：这里原本是 flushTemplate();clearDraft()，
       本意是"不再让旧草稿静默盖掉新数据"。但 clearDraft 会把那份 20 秒一存的
       完整工程备份直接删掉，于是"更新 → 自动重启 → 打开一看一个数据都没有"。
       真实链路：用户填了一大批数据（没来得及存成 .pwprj）→ 更新自动重启 →
       草稿被删 → 下次启动是空白工程 → 数据全灭，而且没有任何提示。
       正确做法：照常保存草稿 + 保留 RUNNING_KEY（表示"没正常关"），
       下次启动时由页面的「恢复上次的编辑」弹框让用户自己决定要不要恢复
       （那个弹框 v1.24 已经加好了，本来就是为这种情况准备的）。
       另外再把当前工程原样写一份到 userData，localStorage 万一出问题也有兜底。 */
  let dump = "";
  try {
    if (mainWin && !mainWin.isDestroyed() && mainWin.webContents) {
      dump = await Promise.race([
        mainWin.webContents.executeJavaScript(
          "try{window.__pmjsRestarting=1;flushTemplate();saveDraftNow();var _t=buildProjectText();(_t&&_t.text)||''}catch(e){''}", true),
        new Promise(r => setTimeout(r, 1500))
      ]) || "";
      hotLog("重启前已保存自动备份草稿（" + Math.round((String(dump).length || 0) / 1024) + " KB）");
    }
  } catch (e) { hotLog("重启前保存草稿失败（继续重启）：" + (e && e.message || e)); }
  /* 磁盘兜底：把刚才那份工程原样写到 userData/上次更新备份/ 下，不怕 localStorage 被清 */
  try {
    if (dump && String(dump).length > 200) {
      const dir = path.join(app.getPath("userData"), "上次更新备份");
      fs.mkdirSync(dir, { recursive: true });
      const d = new Date(), p2 = n => (n < 10 ? "0" : "") + n;
      const stamp = d.getFullYear() + p2(d.getMonth() + 1) + p2(d.getDate()) + "_" + p2(d.getHours()) + p2(d.getMinutes()) + p2(d.getSeconds());
      const fp = path.join(dir, "更新前自动备份_" + stamp + ".pwprj");
      fs.writeFileSync(fp, String(dump), "utf8");
      hotLog("已写磁盘备份：" + fp);
      /* 只留最近 10 份，别把用户磁盘塞满 */
      try {
        const old = fs.readdirSync(dir).filter(f => /^更新前自动备份_.*\.pwprj$/.test(f)).sort();
        while (old.length > 10) { fs.unlinkSync(path.join(dir, old.shift())); }
      } catch (e2) {}
    }
  } catch (e) { hotLog("写磁盘备份失败：" + (e && e.message || e)); }
  /* ★ v1.35：告诉下一次启动"这是计划重启，不是崩溃"。
     写失败不要紧：下次启动还是老样子（弹恢复草稿），数据不会丢，只是多问一句。 */
  {
    const to = hotStatus().ready || updater.APP_VER;
    if (writeRestartFlag(to)) hotLog("已写计划重启标记：v" + updater.APP_VER + " → v" + to);
  }
  /* 便携版真正的 exe 是 PORTABLE_EXECUTABLE_FILE（进程自己跑在临时解压目录里，
     拿 process.execPath 去拉，会把已经被删掉的临时副本再启动一次）。 */
  const portable = process.env.PORTABLE_EXECUTABLE_FILE;
  const exe = portable || process.execPath;
  const exeDir = path.dirname(exe);
  /* 开发态（electron .）要带上原来的参数，否则拉起来的是默认窗口 */
  const extra = portable ? "" : process.argv.slice(1).map(a => '"' + String(a).replace(/"/g, "") + '"').join(" ");
  let exeOk = false;
  try { exeOk = !!exe && fs.existsSync(exe); } catch (e) {}
  hotLog("准备重启：exe=" + exe + (portable ? "（便携版）" : "（内置）") + "，存在=" + exeOk);

  let spawned = false;
  try {
    const { spawn } = require("child_process");
    if (process.platform === "win32") {
      /* ★ v1.24：这里以前是 spawn(cmd, ["/c", 'ping ... & start "" "exe"'])。
         Node 在 Windows 上会给"含空格的参数"自动加引号，并把参数里的 " 转义成 \"；
         而 cmd.exe 根本不认 \" —— 于是 start 收到的是一串带反斜杠的乱码，
         新进程压根没起来，用户看到的就是"点了重启，软件关了再没回来"。
         （装到 Program Files、桌面路径带空格的机器必踩，这也是"更新完不自动重启"的直接原因之一。）
         现在显式用 windowsVerbatimArguments，命令行由我们自己保证引号正确：
           cmd /d /s /c "ping ... & start "" "C:\路径\配网物料编辑器.exe""
         /s 让 cmd 只剥掉最外层那一对引号，内部的 "" 原样交给 start。 */
      const inner = 'ping -n 3 127.0.0.1 >nul 2>&1 & start "" "' + exe + '"' + (extra ? " " + extra : "");
      spawn(process.env.ComSpec || "cmd.exe",
        ["/d", "/s", "/c", '"' + inner + '"'],
        { detached: true, stdio: "ignore", windowsHide: true,
          windowsVerbatimArguments: true, cwd: exeOk ? exeDir : process.cwd() }).unref();
      spawned = true;
    } else {
      spawn("/bin/sh", ["-c", 'sleep 2; "' + exe + '" ' + extra + ' >/dev/null 2>&1 &'],
        { detached: true, stdio: "ignore", cwd: exeOk ? exeDir : process.cwd() }).unref();
      spawned = true;
    }
  } catch (e) {
    hotLog("拉起新进程失败：" + (e && e.message || e));
  }
  /* 兜底：命令行没拉起来（或便携版路径失效）时，退回 Electron 自带的重启。
     它启动得快、会和正在退出的自己抢单实例锁，所以放在最后才用 ——
     能用总比"软件关了没回来"强。 */
  if (!spawned || !exeOk) {
    try { hotLog("改用 app.relaunch() 兜底"); app.relaunch(); } catch (e) {}
  }
  allowClose = true;
  setTimeout(() => { try { app.exit(0); } catch (e) {} }, 120);
}

/* ---------------- 云端账号清单 ----------------
   和版本检测一样：后台查、结果缓存，登录时只读缓存（不阻塞）。
   查不到就用本地上一份有效账号，绝不清空。 */
let acctState = null;
let acctTimer = null;

function refreshAccounts(force, opts) {
  let dir, st;
  try { dir = acctDir(); st = getStore(); } catch (e) { return Promise.resolve(acctState); }
  return accounts.check(dir, st, !!force, opts || null).then(s => {
    acctState = s;
    try {
      if (loginWin && !loginWin.isDestroyed()) loginWin.webContents.send("pmjs-acct-changed", s);
    } catch (e) {}
    return s;
  }).catch(e => {
    /* 连不上不该影响登录：保留上一次的状态 */
    return acctState;
  });
}

/* 给一个 Promise 套总超时：到点就返回兜底值，不让登录卡在网络上。
   ★ 必须兜住：fetch 的 timeout 是分段的（主地址 + 接口各一次），
     两个都慢时总时长会翻倍，用户那边就是"点了登录没反应"。 */
function withTimeout(p, ms, fallback) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    try { setTimeout(() => finish(fallback), ms); } catch (e) {}
    Promise.resolve(p).then(finish).catch(() => finish(fallback));
  });
}

/* 登录窗只要这几个字段，别把状态文件里的路径之类的东西甩出去 */
function acctBrief(s) {
  if (!s) return null;
  return {
    online: !!s.online,
    error: String(s.error || ""),
    lastOk: String(s.lastOk || ""),
    ageDays: (s.ageDays == null ? null : s.ageDays),
    userCount: s.userCount || 0,
    deviceCount: (s.deviceCount == null ? null : s.deviceCount),
    leftDays: s.leftDays,
    offlineDays: s.offlineDays
  };
}

/* 归一化：全角转半角，避免中文输入法打出的账号密码对不上 */
function toHalf(v) {
  return String(v == null ? "" : v)
    .replace(/[\uFF01-\uFF5E]/g, ch => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
    .replace(/\u3000/g, " ");
}

/* 核心校验：用户名 + 密码 + 设备 + 期限。返回统一结构，登录窗照此显示 */
/* ★ 老散列自动升级（v1.14）
   v1.14 以前账号文件里存的是 sha256(固定盐 + 密码)，64 位 hex，单轮。
   账号.json 是可以随便拷的（设计上就是"拷到别的电脑就能用"），
   拷走之后 8 位纯数字/常见密码几分钟就能跑出来。
   登录成功的这一刻，明文正好在手上 —— 顺手换成 PBKDF2 12 万次迭代，
   用户完全无感，文件被拷走的代价立刻高一个数量级。
   升级失败不影响登录：这是加固，不是门槛。 */
function upgradePassHash(name, plain) {
  try {
    const users = getStore().loadUsers();
    const u = users.find(x => x && x.name === name);
    if (!u || typeof u.pass !== "string" || !/^[0-9a-f]{64}$/.test(u.pass)) return false;
    u.pass = getStore().pwHash(plain);
    getStore().saveUsers(users);
    return true;
  } catch (e) { return false; }
}

function authCheck(name, pass) {
  const n = toHalf(name).trim();
  const p = toHalf(pass);

  /* 账号文件被外部改过（签名对不上）→ 谁都不许进。
     否则"手工往 账号.json 里塞一个自己知道密码的账号"就把整套登录绕过去了。 */
  const as = getStore().accStatus();
  if (as.tampered) {
    return { ok: false, code: "TAMPERED",
             error: "账号文件被外部修改过（签名校验不通过），为安全起见已停止登录。" +
                    "处理办法：删除「文档\\配网物料编辑器\\账号.json」后重新打开软件（会回到出厂账号），" +
                    "再用管理员账号重新配置。" };
  }

  /* ★ 按账号判定：别人的账号被输错锁住，不影响这个人登录 */
  const f = getStore().failState(n);
  if (f.locked) {
    return { ok: false, code: "LOCKED", error: "密码错误次数过多，已锁定",
             waitMin: Math.ceil(f.ms / 60000) };
  }
  if (!n) return { ok: false, code: "EMPTY_NAME", error: "请输入用户名" };
  if (!p) return { ok: false, code: "EMPTY_PASS", error: "请输入密码" };

  const users = getStore().loadUsers();
  /* 先按用户名筛出候选（最多两个：完全一致 / 只有大小写不同），再逐个校验密码。
     ★ 不能对整张表跑 pwCheck —— PBKDF2 迭代 12 万次，几十个账号会明显卡登录。 */
  const cands = users.filter(x => x && x.name &&
    (x.name === n || String(x.name).toLowerCase() === n.toLowerCase()));
  let u = null;
  for (const c of cands) {
    if (getStore().pwCheck(p, c.pass)) { u = c; break; }
  }

  if (!u) {
    /* ---- 账号是不是被管理员在仓库里停用了？----
       判断依据：上一份清单里有这个人、这一份没有 → 就是被删掉了。
       ★ 要在 bumpFail 之前判断：被停用的人不该再被记一次"密码错误"，
         否则他不知道情况，连试几次还会被锁 5 分钟，越弄越乱。 */
    let acctNow = null;
    try { acctNow = accounts.state(acctDir()); } catch (e) { acctNow = null; }
    const ln = String(n).toLowerCase();
    if (acctNow && acctNow.online &&
        acctNow.prevNames.indexOf(ln) >= 0 && acctNow.names.indexOf(ln) < 0) {
      return { ok: false, code: "DISABLED",
               error: "账号「" + n + "」已被管理员停用（账号由云端统一管理，登录时会自动同步），如需恢复请联系管理员。" };
    }
    const r = getStore().bumpFail(n);
    if (r.locked) {
      return { ok: false, code: "LOCKED", error: "密码错误次数过多，已锁定 5 分钟", waitMin: 5 };
    }
    return { ok: false, code: "BAD_USER", error: "用户名或密码错误", left: r.left };
  }

  /* ★ 优化C1：登录成功后把旧格式密码静默升级为 PBKDF2（独立盐）。
     旧 sha256 固定盐散列可被彩虹表秒破；残留明文等于永久后门。
     hashAll 只迁明文（isHashed 把旧 sha256 也算"已散列"），旧 sha256 只有
     在这里能迁到新格式 —— 每人登录一次就升一次，最终全部收敛到 PBKDF2。 */
  try {
    if (String(u.pass).indexOf("pbkdf2$") !== 0) {
      u.pass = getStore().pwHash(p);
      getStore().saveUsers(users);
    }
  } catch (e) { /* 升级失败不影响本次登录，下次登录再试 */ }

  /* 期限检查 */
  if (u.expire) {
    const end = new Date(String(u.expire) + "T23:59:59");
    if (!isNaN(end.getTime()) && Date.now() > end.getTime()) {
      return { ok: false, code: "EXPIRED", error: "该账号已于 " + u.expire + " 到期，请联系管理员延期" };
    }
  }

  /* 设备白名单 —— 一律要求授权：本机不在白名单里就进不去，第一次用也一样。
     ★ 以前"还一台都没授权过"时允许本机先行登录，等于给了个后门：
       任何人拿到软件都能直接用。现在必须先授权：
       管理员用授权工具（licgen.py）按登录窗显示的设备码签一个 PMJS-LIC1 授权码，
       在登录窗里授权一次，这台电脑以后只需账号密码。 */
  const ds = getStore().devState();
  if (ds.openMode) {
    /* 管理员在用户管理里主动关掉了设备限制：任意电脑均可登录 */
  } else if (!ds.licensed) {
    return { ok: false, code: "DEVICE", error: "这台电脑未授权", devId: ds.id };
  }

  /* ---- 版本闸门 ----
     放在密码/设备都过了之后：没登录成功的人不需要知道版本信息。
     判定只用本地缓存（毫秒级，不阻塞登录），缓存由启动时的后台检查刷新。
     ★ 这里必须由主进程拦，不能只在页面上弹提示 —— 页面 JS 用户能改。
     ★ 只拦"不是最新版"的，不在这里做任何下载/跳转：升级包线下发。 */
  let up = null;
  try { up = updater.state(acctDir()); } catch (e) { up = null; }
  if (up && up.canUse === false) {
    return { ok: false, code: "NEED_UPDATE", error: up.title + "。" + up.detail,
             update: { level: up.level, current: up.current, latest: up.latest,
                       title: up.title, detail: up.detail } };
  }
  /* 到期是"只读"而不是"停用"：登录照常过，但要把 readOnly 传下去 */

  /* ---- 云端账号：离线超期闸门 ----
     管理员在仓库里停用某个账号后，那台机器只要一直不联网就还能登 —— 这是联网校验
     唯一真正防得住的东西。但现场经常没网，所以给一个宽限（默认 7 天，清单可配）：
        · 宽限内读不到清单 → 照常登录（用本地上一份有效账号）
        · 超过宽限 → 拦下来，提示联网一次
     ★ 只拦"曾经同步成功过"的机器。从没同步过的（新装、纯内网）不拦，
       否则等于把"单机可用"这条底线废了。 */
  let acct = null;
  try { acct = accounts.state(acctDir()); } catch (e) { acct = null; }
  if (acct && acct.inUse && acct.locked) {
    return { ok: false, code: "OFFLINE",
             error: "已 " + acct.days + " 天没有联网校验账号（允许 " + acct.offlineDays + " 天）。" +
                    "为确认这个账号是否仍然有效，请联网后重新打开软件。",
             acct: { days: acct.days, offlineDays: acct.offlineDays, lastOk: acct.lastOk } };
  }

  getStore().clearFail(u.name);
  upgradePassHash(u.name, p);
  let daysLeft = null;
  if (u.expire) {
    const end = new Date(String(u.expire) + "T23:59:59");
    daysLeft = Math.ceil((end.getTime() - Date.now()) / 86400000);
  }
  return { ok: true, name: u.name, role: u.role || "", label: u.label || "",
           /* perms 要给主进程自己留着做权限判定：账号读写、设备白名单这些接口
              都要求当前登录账号有【用户权限管理】，不能只靠页面上的按钮藏起来 */
           perms: u.perms || null,
           expire: u.expire || "", daysLeft: daysLeft,
           firstDevice: false };
}

/* 登录成功后的落地动作：开主窗口、关登录窗。
   用 setImmediate 让 invoke 的结果先回到渲染进程，再切窗口。 */
function openMainAfterLogin() {
  const lw = loginWin;
  if (!mainWin || mainWin.isDestroyed()) createMainWindow();
  if (lw && !lw.isDestroyed()) lw.close();
}

/* 登录窗用：一次拿全信息，决定显示什么 */
ipcMain.handle("pmjs-auth-state", () => {
  const as = getStore().accStatus();
  const ds = getStore().devState();
  /* 锁定是按账号算的，登录窗还没拿到用户名 —— 这里不谎报"已锁定"，
     等用户真正提交时再按他的账号返回（否则一个人在别处输错，
     整个登录窗会显示"已锁定 5 分钟"，把所有人都挡在门外）。 */
  const f = { locked: false, ms: 0 };
  /* 版本状态一起给登录窗：已停用的话，窗口一打开就把话说清楚，
     不用等用户输完密码才被拦。只给展示需要的几个字段。 */
  let up = null;
  try { up = updater.state(acctDir()); } catch (e) { up = null; }
  return { ok: true, devId: ds.id, licensed: ds.licensed, devCount: ds.total,
           openMode: ds.openMode, locked: f.locked, waitMin: Math.ceil(f.ms / 60000),
           tampered: as.tampered,
           update: up ? { level: up.level, canUse: up.canUse, title: up.title,
                          detail: up.detail, current: up.current, latest: up.latest,
                          leftText: up.leftText, readOnly: !!up.readOnly,
                          soonExpire: !!up.soonExpire, untilDaysLeft: up.untilDaysLeft,
                          until: up.until } : null };
});
ipcMain.handle("pmjs-auth-login", async (ev, name, pass, remember) => {
  /* 只接受登录窗发来的请求：主界面窗口不许调这个接口换人 */
  if (!loginWin || loginWin.isDestroyed() || ev.sender !== loginWin.webContents) {
    return { ok: false, code: "DENY", error: "非法的登录请求" };
  }

  /* ★ v1.20：点【登录】先联网校验一次账号清单（Gitee 仓库）
     —— 管理员改完仓库，下一次有人登录就生效，不用等重启、不用等 24 小时。
     拉不到也照常放行：4.5 秒拉不到就用本机上一份账号（离线宽限 7 天，见 authCheck）。
     外面再套 6 秒总超时：主地址和接口各超时一次会翻倍，不能让用户干等。 */
  let sync = null;
  try {
    sync = await withTimeout(refreshAccounts(true, { mode: "login" }), 6000, null);
  } catch (e) { sync = null; }
  if (!sync) {
    try { sync = accounts.state(acctDir()); } catch (e) { sync = null; }
  }

  let r;
  try { r = authCheck(name, pass); }
  catch (e) { return { ok: false, code: "ERR", error: "登录校验出错：" + e.message }; }
  if (!r.ok) return Object.assign({}, r, { acct: acctBrief(sync) });

  /* ★ 校验通过 —— 由主进程自己开主窗口，页面只需等着窗口切换。
     以前是页面回一句 pmjs-login-ok(name) 主进程就开窗，
     那条通道能被登录窗的控制台直接调用，等于密码和设备授权全不设防；
     现在这条通道已经删掉，登录成功即由主进程直接落地。 */
  sessionUser = { name: r.name, role: r.role, label: r.label, perms: r.perms };
  pendingUserName = r.name;
  sessionTicket = crypto.randomBytes(18).toString("hex");

  /* v1.40 记住密码：只在「校验通过」这一刻落盘 —— 密码错、被锁定、版本停用
     都不会写入，免得把一个错误密码记住。取消勾选则立刻清掉。 */
  let remembered = "none";
  try {
    if (remember === true) remembered = saveRemember(r.name, String(pass || "")).mode;
    else forgetRemember();
  } catch (e) { remembered = "none"; }

  setImmediate(() => { try { openMainAfterLogin(); } catch (e) {} });
  /* ★ v1.45c：登录成功这一刻就开始预读云端模板（后台进行，不挡开窗） */
  setImmediate(() => { try { tplPrefetch(); } catch (e) {} });
  return Object.assign({}, r, { acct: acctBrief(sync), remembered: remembered });
});

/* 登录窗打开时取一次：有就回填，没有就返回空（页面据此决定勾不勾） */
ipcMain.handle("pmjs-remember-get", (ev) => {
  if (!fromLogin(ev)) return { ok: false, name: "", pass: "", mode: "none" };
  /* 先确保账号目录已确定（acctDir 依赖 accountsFile），否则可能读到别的目录 */
  try { getStore(); } catch (e) {}
  const r = readRemember();
  if (!r) return { ok: true, name: "", pass: "", mode: "none" };
  return { ok: true, name: r.name, pass: r.pass, mode: r.mode };
});
/* 取消勾选 / 记住的密码失效时由页面调用 */
ipcMain.handle("pmjs-remember-clear", (ev) => {
  if (!fromLogin(ev)) return { ok: false };
  forgetRemember();
  return { ok: true };
});
/* 登录窗专用：版本停用后【没有"去下载"这条路】。
   升级包由管理员线下发（微信/共享盘/拷贝），软件只负责说清楚"请联系管理员"，
   所以原来那个"打开下载页"的通道已经整条删掉，主进程不对外开任何 URL。 */

ipcMain.handle("pmjs-auth-license", (ev, code, note) => {
  if (!loginWin || loginWin.isDestroyed() || ev.sender !== loginWin.webContents) {
    return { ok: false, error: "请在登录窗口里完成授权" };
  }
  try { return getStore().licenseDevice(code, note); }
  catch (e) { return { ok: false, error: e.message }; }
});

/* ==================================================================
   登录窗里的账号管理 / 改密码 / 云端清单
   ------------------------------------------------------------------
   为什么要单独一套接口：
     登录窗在主窗口之前，那时没有 sessionUser、没有 sessionTicket，
     但管理员恰恰是在"进不去主界面"的时候才需要改账号（比如自己把密码忘了、
     或者新机器第一次配置）。所以这里用【管理票据】代替登录态。

   三条硬规矩：
     ① 只认登录窗（ev.sender === loginWin.webContents），主窗口调不动；
     ② 管理操作必须先过 pmjs-mgr-login 拿到票据，票据 10 分钟过期、
        每次登录窗重开就作废；
     ③ 只放行有【用户管理】(perms.users) 权限的账号 —— 目前只有 edit。
        其余账号连"用户列表"都拿不到（接口直接返回拒绝，不是靠隐藏按钮）。
   ================================================================== */
let mgrTicket = "";
let mgrUser = "";
let mgrUntil = 0;
const MGR_TTL_MS = 10 * 60 * 1000;

function fromLogin(ev) {
  return !!(loginWin && !loginWin.isDestroyed() && ev.sender === loginWin.webContents);
}
function mgrOk(ticket) {
  if (!mgrTicket || !mgrUser) return false;
  if (Date.now() > mgrUntil) { mgrTicket = ""; mgrUser = ""; return false; }
  return String(ticket || "") === mgrTicket;
}
function dropMgr() { mgrTicket = ""; mgrUser = ""; mgrUntil = 0; }

/* 只核对"用户名 + 密码 + 用户管理权限"，不开主窗口、不覆盖登录态 */
function mgrCheck(name, pass) {
  const n = toHalf(name).trim();
  const p = toHalf(pass);
  const f = getStore().failState(n);
  if (f.locked) return { ok: false, code: "LOCKED", error: "密码错误次数过多，请稍后再试", waitMin: Math.ceil(f.ms / 60000) };
  if (!n) return { ok: false, code: "EMPTY_NAME", error: "请输入管理员用户名" };
  if (!p) return { ok: false, code: "EMPTY_PASS", error: "请输入管理员密码" };

  const users = getStore().loadUsers();
  const cands = users.filter(x => x && x.name &&
    (x.name === n || String(x.name).toLowerCase() === n.toLowerCase()));
  let u = null;
  for (const c of cands) {
    if (getStore().pwCheck(p, c.pass)) { u = c; break; }
  }
  if (!u) {
    const r = getStore().bumpFail(n);
    if (r.locked) return { ok: false, code: "LOCKED", error: "密码错误次数过多，已锁定 5 分钟", waitMin: 5 };
    return { ok: false, code: "BAD_USER", error: "用户名或密码错误", left: r.left };
  }
  /* ★ 优化C1：同上，管理入口登录成功后也做旧格式 → PBKDF2 静默升级 */
  try {
    if (String(u.pass).indexOf("pbkdf2$") !== 0) {
      u.pass = getStore().pwHash(p);
      getStore().saveUsers(users);
    }
  } catch (e) { /* 升级失败不影响本次登录 */ }
  if (!(u.perms && u.perms.users)) {
    return { ok: false, code: "NO_PERM", error: "这个账号没有【用户管理】权限，不能管理账号" };
  }
  if (u.expire) {
    const end = new Date(String(u.expire) + "T23:59:59");
    if (!isNaN(end.getTime()) && Date.now() > end.getTime()) {
      return { ok: false, code: "EXPIRED", error: "该账号已于 " + u.expire + " 到期" };
    }
  }
  getStore().clearFail(u.name);
  return { ok: true, user: u };
}

/* 云端清单状态（登录窗显示"已 N 天未校验"用） */
ipcMain.handle("pmjs-acct-state", (ev) => {
  if (!fromLogin(ev)) return { ok: false, error: "非法请求" };
  try { return { ok: true, state: accounts.state(acctDir()) }; }
  catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});
ipcMain.handle("pmjs-acct-sync", (ev) => {
  if (!fromLogin(ev)) return { ok: false, error: "非法请求" };
  return refreshAccounts(true).then(s => ({ ok: true, state: s }))
    .catch(e => ({ ok: false, error: String(e && e.message || e) }));
});

/* 管理员登录（拿票据） */
ipcMain.handle("pmjs-mgr-login", (ev, name, pass) => {
  if (!fromLogin(ev)) return { ok: false, error: "请在登录窗口里操作" };
  let r;
  try { r = mgrCheck(name, pass); }
  catch (e) { return { ok: false, error: "校验出错：" + (e && e.message) }; }
  if (!r.ok) return r;
  mgrTicket = crypto.randomBytes(18).toString("hex");
  mgrUser = r.user.name;
  mgrUntil = Date.now() + MGR_TTL_MS;
  return { ok: true, ticket: mgrTicket, user: mgrUser, until: mgrUntil, ttlMs: MGR_TTL_MS };
});
ipcMain.handle("pmjs-mgr-logout", (ev) => {
  if (!fromLogin(ev)) return { ok: false };
  dropMgr();
  return { ok: true };
});

/* 读用户列表：不返回密码散列，只给一个 hasPass 标记 */
ipcMain.handle("pmjs-mgr-users", (ev, ticket) => {
  if (!fromLogin(ev)) return { ok: false, error: "非法请求" };
  if (!mgrOk(ticket)) return { ok: false, code: "NO_TICKET", error: "管理会话已过期，请重新输入管理员密码" };
  try {
    const users = getStore().loadUsers().map(u => ({
      name: u.name, role: u.role || "", label: u.label || "",
      expire: u.expire || "", perms: u.perms || {}, hasPass: !!u.pass
    }));
    const st = accounts.state(acctDir());
    return { ok: true, users: users, acct: st, me: mgrUser,
             path: accountsFile, builtinRev: getStore().builtinRev() };
  } catch (e) { return { ok: false, error: String(e && e.message || e) }; }
});

/* 保存用户表
   入参里 pass 的约定：
     "*" 或空  → 保留原密码（页面拿不到散列，也不该拿）
     其他      → 当作新明文密码，服务端用 PBKDF2 存             */
ipcMain.handle("pmjs-mgr-save", (ev, ticket, list) => {
  if (!fromLogin(ev)) return { ok: false, error: "非法请求" };
  if (!mgrOk(ticket)) return { ok: false, code: "NO_TICKET", error: "管理会话已过期，请重新输入管理员密码" };
  if (!Array.isArray(list) || !list.length) return { ok: false, error: "至少要保留一个账号" };

  const old = {};
  try { getStore().loadUsers().forEach(u => { old[u.name] = u; }); } catch (e) {}

  const seen = {};
  const out = [];
  for (const it of list) {
    if (!it || typeof it !== "object") return { ok: false, error: "账号数据格式不对" };
    const name = String(it.name == null ? "" : it.name).trim();
    if (!name) return { ok: false, error: "有账号没填用户名" };
    if (!/^[\w\u4e00-\u9fa5.@-]{1,32}$/.test(name)) {
      return { ok: false, error: "用户名「" + name + "」只能用中英文、数字、下划线、点、@、减号（最长 32 字）" };
    }
    const key = name.toLowerCase();
    if (seen[key]) return { ok: false, error: "用户名「" + name + "」重复了" };
    seen[key] = 1;

    const raw = it.pass == null ? "" : String(it.pass);
    let pass;
    if (!raw || raw === "*") {
      pass = old[name] ? String(old[name].pass || "") : "";
      if (!pass) return { ok: false, error: "账号「" + name + "」还没有密码，请设置一个" };
    } else {
      if (raw.length < 6) return { ok: false, error: "账号「" + name + "」的密码至少 6 位" };
      if (raw.length > 64) return { ok: false, error: "账号「" + name + "」的密码太长了" };
      pass = getStore().pwHash(raw);
    }

    const perms = {};
    if (it.perms && typeof it.perms === "object") {
      Object.keys(it.perms).forEach(k => { if (it.perms[k]) perms[k] = 1; });
    }
    const expire = String(it.expire || "").trim();
    if (expire && !/^\d{4}-\d{1,2}-\d{1,2}$/.test(expire)) {
      return { ok: false, error: "账号「" + name + "」的到期日格式不对（应为 2027-12-31）" };
    }
    out.push({ name: name, pass: pass, role: String(it.role || "").slice(0, 20),
               label: String(it.label || "").slice(0, 20), expire: expire, perms: perms });
  }

  /* 自锁保护：一个 users 权限都不剩，以后就再也进不去用户管理了 */
  if (!out.some(u => u.perms && u.perms.users)) {
    return { ok: false, error: "至少要给一个账号勾上【用户管理】权限，否则以后没人能改账号" };
  }
  try { getStore().saveUsers(out); }
  catch (e) { return { ok: false, error: "保存失败：" + (e && e.message) }; }
  /* 改名/删掉自己 → 票据失效，强制重新登录，避免拿着旧身份继续改 */
  if (!out.some(u => u.name === mgrUser && u.perms && u.perms.users)) dropMgr();
  /* 账号清单被管理员改过（改名/重置密码/删人）→ 记住的密码可能已经对不上，清掉 */
  try { forgetRemember(); } catch (e) {}
  return { ok: true, count: out.length, stillMgr: !!mgrTicket };
});

/* 修改密码
   两种用法：
     ① 用户在登录窗点【修改密码】：自己给旧密码 → 不需要票据
     ② 管理员在用户管理里重置某人密码：走 pmjs-mgr-save（pass 给新明文）
   密码错误同样计入 5 次锁定，防止有人拿这个接口当爆破入口。 */
ipcMain.handle("pmjs-pwd-self", (ev, name, oldPass, newPass) => {
  if (!fromLogin(ev)) return { ok: false, error: "请在登录窗口里操作" };
  const n = toHalf(name).trim();
  const o = toHalf(oldPass);
  const p2 = toHalf(newPass);
  const f = getStore().failState(n);
  if (f.locked) return { ok: false, code: "LOCKED", error: "密码错误次数过多，请稍后再试", waitMin: Math.ceil(f.ms / 60000) };
  if (!n) return { ok: false, code: "EMPTY_NAME", error: "请输入用户名" };
  if (!o) return { ok: false, code: "EMPTY_PASS", error: "请输入原密码" };
  if (!p2 || p2.length < 6) return { ok: false, code: "WEAK", error: "新密码至少 6 位" };
  if (p2.length > 64) return { ok: false, code: "WEAK", error: "新密码太长了（最多 64 位）" };
  if (p2 === o) return { ok: false, code: "SAME", error: "新密码不能和原密码一样" };

  const users = getStore().loadUsers();
  const cands = users.filter(x => x && x.name &&
    (x.name === n || String(x.name).toLowerCase() === n.toLowerCase()));
  let hit = null;
  for (const c of cands) {
    if (getStore().pwCheck(o, c.pass)) { hit = c; break; }
  }
  if (!hit) {
    const r = getStore().bumpFail(n);
    if (r.locked) return { ok: false, code: "LOCKED", error: "密码错误次数过多，已锁定 5 分钟", waitMin: 5 };
    return { ok: false, code: "BAD_OLD", error: "原密码不正确", left: r.left };
  }
  hit.pass = getStore().pwHash(p2);
  try { getStore().saveUsers(users); }
  catch (e) { return { ok: false, error: "保存失败：" + (e && e.message) }; }
  getStore().clearFail(hit.name);
  /* 改过密码 → 之前记住的密码已经作废，立刻清掉，避免下次自动填一个错密码 */
  try { forgetRemember(); } catch (e) {}
  return { ok: true, name: hit.name };
});

/* 账号读写：必须"主窗口 + 已登录 + 有【用户权限管理】权限"三者齐全。
   以前 preload 直接把这两个接口摊给页面，主进程又不校验，
   页面里任何一段脚本（或一次 XSS）都能把全部密码散列读走、把账号换掉。
   注意返回给页面的只是账号列表（散列），不含任何明文。 */
ipcMain.on("pmjs-accounts-load-sync", (ev) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) {
    ev.returnValue = { ok: false, error: "没有【用户权限管理】权限" };
    return;
  }
  try {
    const users = getStore().loadUsers();
    const ds = getStore().devState();
    ev.returnValue = { ok: true, users: users, path: accountsFile, shared: false,
                       builtinRev: getStore().builtinRev(),
                       sync: global.__builtinSync || null,
                       devId: ds.id, licensed: ds.licensed, devCount: ds.total, openMode: ds.openMode };
  } catch (e) {
    ev.returnValue = { ok: false, users: [], error: e.message };
  }
});
ipcMain.on("pmjs-accounts-save-sync", (ev, text) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) {
    ev.returnValue = { ok: false, error: "没有【用户权限管理】权限" };
    return;
  }
  try {
    const o = JSON.parse(String(text || "null"));
    if (!o || !Array.isArray(o) || !o.length) throw new Error("数据格式不正确");
    getStore().saveUsers(o);
    ev.returnValue = { ok: true };
  } catch (e) { ev.returnValue = { ok: false, error: e.message }; }
});
ipcMain.on("pmjs-accounts-open-folder", (ev) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return;
  try { require("electron").shell.showItemInFolder(accountsFile); } catch (e) {}
});
/* 设备白名单管理（用户管理界面用） */
ipcMain.handle("pmjs-dev-list", (ev) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return { ok: false, error: "没有【用户权限管理】权限" };
  try {
    const ds = getStore().devState();
    return { ok: true, devices: getStore().devList(), current: ds.id, openMode: ds.openMode };
  } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle("pmjs-dev-unlicense", (ev, id) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return { ok: false, error: "没有【用户权限管理】权限" };
  try { return getStore().unlicense(String(id || "")); } catch (e) { return { ok: false, error: e.message }; }
});
ipcMain.handle("pmjs-dev-openmode", (ev, v) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return { ok: false, error: "没有【用户权限管理】权限" };
  try { return getStore().setDevOpen(!!v); } catch (e) { return { ok: false, error: e.message }; }
});

/* ---- 账号包导出 / 导入（多台电脑同步账号） ---- */
ipcMain.handle("pmjs-pack-export", async (ev) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return { ok: false, error: "没有【用户权限管理】权限" };
  try {
    const win = BrowserWindow.fromWebContents(ev.sender) || mainWin;
    const d = new Date();
    const pad = x => String(x).padStart(2, "0");
    const nm = "账号包_" + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) +
               "_" + pad(d.getHours()) + pad(d.getMinutes()) + ".json";
    const r = await dialog.showSaveDialog(win, {
      title: "导出账号包",
      defaultPath: path.join(app.getPath("documents"), nm),
      filters: [{ name: "账号包", extensions: ["json"] }]
    });
    if (r.canceled || !r.filePath) return { ok: false, canceled: true };
    const obj = getStore().exportPackage();
    const text = JSON.stringify(obj, null, 1);
    const tmp = r.filePath + ".tmp";
    fs.writeFileSync(tmp, text, "utf8");
    if (fs.readFileSync(tmp, "utf8") !== text) throw new Error("写入校验失败");
    fs.renameSync(tmp, r.filePath);
    return { ok: true, path: r.filePath, users: obj.users.length, devices: obj.devices.length };
  } catch (e) { return { ok: false, error: e.message }; }
});

ipcMain.handle("pmjs-pack-import", async (ev) => {
  if (!senderIsMain(ev) || !sessionHasPerm("users")) return { ok: false, error: "没有【用户权限管理】权限" };
  try {
    const win = BrowserWindow.fromWebContents(ev.sender) || mainWin;
    const r = await dialog.showOpenDialog(win, {
      title: "导入账号包（会覆盖本机账号，导入前自动备份）",
      properties: ["openFile"],
      filters: [{ name: "账号包", extensions: ["json"] }]
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, canceled: true };
    const obj = JSON.parse(fs.readFileSync(r.filePaths[0], "utf8"));
    const res = getStore().importPackage(obj);
    return Object.assign({ path: r.filePaths[0] }, res);
  } catch (e) { return { ok: false, error: e.message }; }
});

/* ---------------- IPC ---------------- */
/* ★ 原来的 pmjs-login-ok 通道已删除。
   它只认一个用户名参数、不认密码，登录窗的 preload 又把 submit(name) 直接摊给页面，
   于是在登录窗里打开控制台执行 pmjsLogin.submit("edit") 就能跳过密码和设备授权。
   现在登录成功由 pmjs-auth-login 内部直接开窗口，没有任何"补一句就放行"的入口。 */

/* ---------------- 版本 / 更新 IPC ----------------
   取状态：主窗口加载后第一件事就是问这个（不联网，读内存/缓存）。
   手动检查：需要票据，避免随便一个页面就能让主进程往外发请求。
   ★ 没有"打开下载页"的接口：本软件只校验版本，不下载、不跳转，
     升级包一律由管理员线下发。 */
ipcMain.handle("pmjs-update-state", (ev) => {
  if (!senderIsMain(ev)) return { ok: false, error: "非法请求" };
  let st = updateState;
  if (!st) { try { st = updater.state(acctDir()); } catch (e) { st = null; } }
  return { ok: true, ver: updater.APP_VER, build: updater.APP_BUILD,
           until: updater.BUILD_UNTIL, state: st };
});
ipcMain.handle("pmjs-update-check", (ev, ticket) => {
  if (!sessionUser || !senderIsMain(ev) || !sameTicket(ticket, sessionTicket)) {
    return { ok: false, error: "未登录或请求无效" };
  }
  return refreshUpdate(true).then(st => ({ ok: true, ver: updater.APP_VER, state: st }))
                           .catch(e => ({ ok: false, error: String(e && e.message || e) }));
});

/* ---- 热更新：查状态 / 重启生效 ----
   状态里带下载进度和"已就绪的版本"，页面据此画进度条和按钮。
   重启要票据：别让页面里随便一段脚本就能把软件重启掉。 */
ipcMain.handle("pmjs-upd-status", (ev) => {
  if (!senderIsMain(ev)) return { ok: false, error: "非法请求" };
  return hotStatus();
});
ipcMain.handle("pmjs-upd-apply", (ev, ticket) => {
  if (!sessionUser || !senderIsMain(ev) || !sameTicket(ticket, sessionTicket)) {
    return { ok: false, error: "未登录或请求无效" };
  }
  const v = hotStatus().ready;
  if (!v) return { ok: false, error: "还没有下好的更新" };
  hotLog("用户点了「立即重启」，切换到 v" + v);
  relaunchLater();
  return { ok: true, ver: v };
});

ipcMain.on("pmjs-login-quit", () => { app.quit(); });
ipcMain.on("pmjs-quit", () => { app.quit(); });

/* ==================================================================
   模板云端通道（v1.44）：清单读取 / 附件下载 / 一键上传 / 清单写回
   ------------------------------------------------------------------
   · ★ v1.49：上传凭据不再随程序分发 —— 改为管理员在软件里配置一次，
     令牌落在【本机 userData/tpl_token.txt】（不在程序目录、不在热更新包里）。
     理由：令牌随包分发等于把仓库写权限交给每个拿到 EXE 的人。上传功能照旧，
     只是首次要在「模板云端设置」里粘贴一次令牌；下载走公开 raw、不受影响。
     兼容迁移：老版本留在程序目录/版本目录/asar 里的令牌，首次启动时搬到 userData
     并删掉原文件（避免下次热更新清缓存时丢失）；迁移失败不影响新配置方式。
   · 模板完整性：清单 sha256 校验（方案 7，不做 ECDSA 签名——客户端要上传就
     必须持有私钥，等于没签；故维持 sha256 口径，与下载端比对一致）。
   · 仓库 / 分支与 updater.js 的 REPO / BRANCH 同步，换仓库要一起改。
   · 顺序规矩：上传永远「先传附件，后改清单」，反了会有空窗期。
   ================================================================== */
const https = require("https");
const TPL_REPO = "zouyiii/pmjs-version";
const TPL_BRANCH = "master";
const TPL_API = "https://gitee.com/api/v5/repos/" + TPL_REPO;

/* 令牌只放这里：本机用户目录，随软件升级不会丢，也不会进发布包 */
function tplTokenPath() {
  try { return path.join(app.getPath("userData"), "tpl_token.txt"); } catch (e) { return ""; }
}

function tplToken() {
  const p = tplTokenPath();
  if (!p) return "";
  try { return String(fs.readFileSync(p, "utf8") || "").trim(); } catch (e) { return ""; }
}

/* v1.49 兼容迁移：老包把令牌带在程序目录里，搬到 userData 后删掉，
   保证老用户升级后不用重新配置；找不到就算了（本来就没配过）。 */
function migrateTplToken() {
  const dst = tplTokenPath();
  if (!dst || tplToken()) return;                 /* 已有新令牌，不覆盖 */
  const spots = [];
  try { spots.push(path.join(__dirname, "tpl_token.txt")); } catch (e) {}
  try { if (process.resourcesPath) spots.push(path.join(process.resourcesPath, "app.asar", "tpl_token.txt")); } catch (e) {}
  for (const src of spots) {
    try {
      const t = String(fs.readFileSync(src, "utf8") || "").trim();
      if (!t) continue;
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.writeFileSync(dst, t, { mode: 0o600 });
      try { fs.unlinkSync(src); } catch (e2) {}    /* asar 里删不掉也无妨：下次读的还是 userData */
      tplLog("令牌已从旧位置迁移到 userData");
      return;
    } catch (e) {}
  }
}

/* 模板通道日志（诊断用，不写令牌本身） */
function tplLog(msg) {
  try { console.log("[tpl] " + msg); } catch (e) {}
}

/* 最小 HTTP(S) 客户端：带超时与重定向跟随（Gitee 附件下载会 302 到 CDN） */
function tplRequest(url, opts) {
  opts = opts || {};
  const method = opts.method || "GET";
  const timeoutMs = opts.timeoutMs || 10000;
  const redirects = (opts.redirects === undefined) ? 4 : opts.redirects;
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { return reject(new Error("URL 无效")); }
    const req = https.request({
      hostname: u.hostname,
      path: u.pathname + (u.search || ""),
      method: method,
      headers: Object.assign({ "User-Agent": "pmjs-tpl/1.44", "Accept": "*/*" }, opts.headers || {}),
    }, (res) => {
      if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirects > 0) {
        res.resume();
        const next = new URL(res.headers.location, url).toString();
        return resolve(tplRequest(next, Object.assign({}, opts, { redirects: redirects - 1 })));
      }
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, buf: Buffer.concat(chunks) }));
    });
    req.setTimeout(timeoutMs, () => { req.destroy(new Error("请求超时（" + timeoutMs + "ms）")); });
    req.on("error", reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

/* 读清单：先直读 raw（公开仓库、不用凭据），失败退回 contents 接口（能拿 base64） */
/* ★ v1.45c 模板预读：登录成功那一刻就在后台拉清单 + 下载新模板，
   等主窗口打开时数据已在本地等着 —— tplAutoUpdate 直接取预读结果，
   不再进主界面后才等网络（「慢一拍」）。失败静默，渲染层走原路。 */
let tplPf = null;   /* { text: 清单JSON, b64: 模板gzip, size } | null */
async function tplPrefetch() {
  try {
    let text = "";
    try {
      const r = await tplRequest("https://gitee.com/" + TPL_REPO + "/raw/" + TPL_BRANCH + "/tpl.json", { timeoutMs: 6000 });
      if (r.status === 200 && r.buf.length > 2) text = r.buf.toString("utf8");
    } catch (e) {}
    if (!text) {
      const token = tplToken();
      const r2 = await tplRequest(TPL_API + "/contents/tpl.json?ref=" + TPL_BRANCH + (token ? "&access_token=" + token : ""), { timeoutMs: 8000 });
      if (r2.status === 200) text = Buffer.from(String(JSON.parse(r2.buf.toString("utf8")).content || ""), "base64").toString("utf8");
    }
    const t = JSON.parse(text);
    if (!t || !t.ver || !t.url) return;
    const dl = await tplRequest(String(t.url), { timeoutMs: 30000, redirects: 5 });
    if (dl.status !== 200 || !dl.buf.length) return;
    tplPf = { text: text, b64: dl.buf.toString("base64"), size: dl.buf.length, at: Date.now() };
  } catch (e) { tplPf = null; }
}
ipcMain.handle("pmjs-tpl-prefetch-take", async () => {
  const r = tplPf; tplPf = null;
  return r || { ok: false };
});
/* 登录窗显示真实版本号：页面不再手写版本字符串（v1.45 之前漏改显示过 v1.40） */
ipcMain.handle("pmjs-app-version", async () => String(updater.APP_VER || ""));

/* ---- v1.49：模板云端令牌的本机配置接口（只暴露"是否已配置"，绝不回传明文给页面） ---- */
ipcMain.handle("pmjs-tpl-token-state", async () => {
  const p = tplTokenPath();
  let configured = false, masked = "";
  try {
    const t = tplToken();
    configured = !!t;
    masked = t ? (t.slice(0, 4) + "…" + t.slice(-4)) : "";
  } catch (e) {}
  return { ok: true, configured: configured, masked: masked, path: p };
});
ipcMain.handle("pmjs-tpl-token-set", async (ev, token) => {
  const p = tplTokenPath();
  const t = String(token == null ? "" : token).trim();
  if (!p) return { ok: false, error: "拿不到本机用户目录" };
  if (!t) return { ok: false, error: "令牌不能为空" };
  if (!/^[A-Za-z0-9_]{20,128}$/.test(t)) return { ok: false, error: "令牌格式不对（应为 20~128 位字母数字）" };
  try {
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, t, { mode: 0o600 });
    tplLog("令牌已更新（本机）");
    return { ok: true, masked: t.slice(0, 4) + "…" + t.slice(-4) };
  } catch (e) {
    return { ok: false, error: "写入失败：" + (e && e.message || e) };
  }
});
ipcMain.handle("pmjs-tpl-token-clear", async () => {
  const p = tplTokenPath();
  try { if (p && fs.existsSync(p)) fs.unlinkSync(p); } catch (e) {}
  tplLog("令牌已清除（本机）");
  return { ok: true };
});

ipcMain.handle("pmjs-tpl-getjson", async () => {
  try {
    const r = await tplRequest("https://gitee.com/" + TPL_REPO + "/raw/" + TPL_BRANCH + "/tpl.json", { timeoutMs: 4000 });
    if (r.status === 200 && r.buf.length > 2) return { ok: true, text: r.buf.toString("utf8") };
    if (r.status === 404) return { ok: false, error: "云端还没有模板清单" };
  } catch (e) { /* 掉到 contents 兜底 */ }
  try {
    const token = tplToken();
    const q = token ? ("&access_token=" + token) : "";
    const r2 = await tplRequest(TPL_API + "/contents/tpl.json?ref=" + TPL_BRANCH + q, { timeoutMs: 6000 });
    if (r2.status === 200) {
      const o = JSON.parse(r2.buf.toString("utf8"));
      return { ok: true, text: Buffer.from(String(o.content || ""), "base64").toString("utf8") };
    }
    return { ok: false, error: "HTTP " + r2.status };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* 下载附件（Release 附件直链会 302，tplRequest 会跟着走） */
ipcMain.handle("pmjs-tpl-download", async (ev, url) => {
  try {
    const r = await tplRequest(String(url || ""), { timeoutMs: 30000, redirects: 5 });
    if (r.status !== 200) return { ok: false, error: "HTTP " + r.status };
    return { ok: true, b64: r.buf.toString("base64"), size: r.buf.length };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* 一键上传：建 Release（tag = 模板版本号）→ 传附件 → 拿直链 */
ipcMain.handle("pmjs-tpl-upload", async (ev, p) => {
  p = p || {};
  const token = tplToken();
  if (!token) return { ok: false, error: "还没有配置模板云端令牌，请在【设置 → 模板云端设置】里粘贴一次（配置后上传功能照旧）" };
  try {
    const b64 = String(p.b64 || "");
    const fname = String(p.fname || "tpl.gz").replace(/[^\w.\-]/g, "_");
    const tag = String(p.tag || "");
    const buf = Buffer.from(b64, "base64");
    if (!tag || !buf.length) return { ok: false, error: "参数不完整" };
    /* ① tag 已有同名 Release → 直接让调用方换版本号（exists 标记）。
       ★ v1.45 修复：Gitee 查【不存在】的 tag 也返回 HTTP 200（body 是 null），
       不能只看状态码 —— 必须解析 body，里面有 Release 详情（有 id）才算被占。
       以前只判 200，任何新版本号都被当成"已存在"，三次重试全撞，
       界面上就是「上传失败：版本号连续被占」，一次都没传上去。 */
    const gq = await tplRequest(TPL_API + "/releases/tags/" + encodeURIComponent(tag) + "?access_token=" + token, { timeoutMs: 10000 });
    if (gq.status === 200) {
      let _rel = null;
      try { _rel = JSON.parse(gq.buf.toString("utf8")); } catch (e) { _rel = null; }
      if (_rel && _rel.id) return { ok: false, exists: true, error: "同名版本已存在" };
    }
    /* ② 建 Release：target_commitish 必须给，不给 Gitee 直接报错 */
    const cr = await tplRequest(TPL_API + "/releases?access_token=" + token, {
      method: "POST", timeoutMs: 15000,
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify({
        access_token: token, tag_name: tag, name: String(p.title || tag),
        body: String(p.message || ""), target_commitish: TPL_BRANCH,
      })),
    });
    if (cr.status >= 300) return { ok: false, error: "创建 Release 失败 HTTP " + cr.status + "：" + cr.buf.toString("utf8").slice(0, 160) };
    const rel = JSON.parse(cr.buf.toString("utf8"));
    /* ③ 传附件：multipart，字段名固定 file + access_token */
    const boundary = "----pmjsTpl" + Date.now().toString(36) + Math.random().toString(36).slice(2);
    const parts = [
      Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"access_token\"\r\n\r\n" + token + "\r\n"),
      Buffer.from("--" + boundary + "\r\nContent-Disposition: form-data; name=\"file\"; filename=\"" + fname + "\"\r\nContent-Type: application/gzip\r\n\r\n"),
      buf,
      Buffer.from("\r\n--" + boundary + "--\r\n"),
    ];
    const up = await tplRequest(TPL_API + "/releases/" + rel.id + "/attach_files", {
      method: "POST", timeoutMs: 120000,
      headers: { "Content-Type": "multipart/form-data; boundary=" + boundary },
      body: Buffer.concat(parts),
    });
    if (up.status >= 300) return { ok: false, error: "上传附件失败 HTTP " + up.status + "：" + up.buf.toString("utf8").slice(0, 160) };
    /* ④ 拿附件直链：优先从 attach_files 的返回里取，取不到按固定规则拼 */
    let url = "";
    try {
      const a1 = JSON.parse(up.buf.toString("utf8"));
      url = (a1 && a1.browser_download_url) || "";
    } catch (e) {}
    if (!url) {
      try {
        const a2 = JSON.parse(cr.buf.toString("utf8"));
        const a = ((a2 && a2.assets) || []).find((x) => x && x.name === fname);
        url = (a && a.browser_download_url) || "";
      } catch (e) {}
    }
    if (!url) url = "https://gitee.com/" + TPL_REPO + "/releases/download/" + tag + "/" + fname;
    return { ok: true, url: url };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* 写清单（tpl.json）：contents 接口，带旧文件 sha 才能覆盖 */
ipcMain.handle("pmjs-tpl-putjson", async (ev, p) => {
  p = p || {};
  const token = tplToken();
  if (!token) return { ok: false, error: "还没有配置模板云端令牌，请在【设置 → 模板云端设置】里粘贴一次（配置后上传功能照旧）" };
  try {
    const text = String(p.text || "");
    /* ★ v1.45 修复：Gitee contents 接口查【不存在】的文件也返回 HTTP 200，
       body 是 []（或 null）—— 不能只看状态码。解析出 dict 且带 sha 才算"文件已在"，
       不在就改用 POST 创建。以前首次上传模板时 tpl.json 还不存在，
       GET 拿不到 sha、PUT 缺 sha 被 Gitee 400 拒收，卡在"写清单失败"。 */
    const ge = await tplRequest(TPL_API + "/contents/tpl.json?ref=" + TPL_BRANCH + "&access_token=" + token, { timeoutMs: 10000 });
    let sha = null, fileExists = false;
    if (ge.status === 200) {
      try {
        const o = JSON.parse(ge.buf.toString("utf8"));
        if (o && o.sha) { sha = o.sha; fileExists = true; }
      } catch (e) {}
    }
    const payload = {
      access_token: token,
      content: Buffer.from(text, "utf8").toString("base64"),
      message: String(p.message || "更新模板清单"),
      branch: TPL_BRANCH,
    };
    if (sha) payload.sha = sha;
    const pu = await tplRequest(TPL_API + "/contents/tpl.json", {
      method: fileExists ? "PUT" : "POST", timeoutMs: 20000,
      headers: { "Content-Type": "application/json" },
      body: Buffer.from(JSON.stringify(payload)),
    });
    if (pu.status >= 300) return { ok: false, error: "写清单失败 HTTP " + pu.status + "：" + pu.buf.toString("utf8").slice(0, 160) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e && e.message) || String(e) };
  }
});

/* 页面保存完成的回执由 close 流程里的临时监听器处理，此处不再注册常驻监听，
   否则会与临时监听器重复触发。 */

ipcMain.on("pmjs-dirty-state", (ev, d) => {
  const w = BrowserWindow.fromWebContents(ev.sender);
  if (w && w === mainWin) mainWin.__dirty = !!d;
});

/* v1.35：页面启动时问一句"我这次是被重启叫起来的，还是正常打开/崩溃恢复"。
   同步接口：init 里紧接着就要用它决定弹哪个窗，异步会把顺序搅乱。 */
ipcMain.on("pmjs-launch-info", (ev) => {
  ev.returnValue = {
    ok: true,
    planned: !!launchInfo.planned,
    from: launchInfo.from || "",
    to: launchInfo.to || "",
    verChanged: !!launchInfo.verChanged,
    prevVer: launchInfo.prevVer || "",
    curVer: launchInfo.curVer || "",
    firstRun: !!launchInfo.firstRun,
    hotActive: !!launchInfo.hotActive
  };
});

ipcMain.on("pmjs-focus-help", (ev, level) => {
  const w = BrowserWindow.fromWebContents(ev.sender);
  if (!w || w.isDestroyed()) return;
  if (level === 2) {
    const now = Date.now();
    if (!w.__lastFix || now - w.__lastFix > 3000) {
      w.__lastFix = now;
      realMinimizeRestore(w);
    }
  } else {
    forceRefocus(w);
  }
});

/* "我是谁"：必须由主窗口发起 + 带着登录票据。
   页面拿到的只有 name/role/label/perms，不含密码散列。
   这条替换了原来的 pmjs-get-user（那个只回一个用户名，谁调都给）。 */
ipcMain.on("pmjs-get-user-sync", (ev, ticket) => {
  if (!sessionUser || !senderIsMain(ev)) { ev.returnValue = { ok: false, error: "未登录" }; return; }
  if (!sameTicket(ticket, sessionTicket)) { ev.returnValue = { ok: false, error: "登录票据无效" }; return; }
  ev.returnValue = { ok: true, user: { name: sessionUser.name, role: sessionUser.role,
                                       label: sessionUser.label, perms: sessionUser.perms } };
});
/* 老接口留着只为兼容旧页面：同样要过票据和窗口校验，拿不到就返回空 */
ipcMain.handle("pmjs-get-user", (ev, ticket) => {
  if (!sessionUser || !senderIsMain(ev) || !sameTicket(ticket, sessionTicket)) return "";
  return sessionUser.name || "";
});

/* ---------------- 项目文件真正落盘 ----------------
   以前靠 <a download> + 固定 700ms 猜"存好了"，在 Win7 上不可靠：
   下载可能被拦、可能还没写完就把窗口关了，用户看到的就是"一闪而过、没存上"。
   现在由主进程 fs 同步写入并逐字节核对，页面拿到真实结果再决定是否关窗。 */
function safeName(nm) {
  const s = String(nm || "").replace(/[\\/:*?"<>|]/g, "_").replace(/\s+/g, "").slice(0, 60);
  return s || "未命名项目";
}

function writeProjectFile(target, text) {
  /* 先写临时文件，校验通过再原子改名，避免写一半留下坏文件
     ★ 优化C-fsync：rename 前对临时文件强制落盘（NTFS 上 rename 元数据可能先于数据落盘，
       掉电瞬间目录项已指向内容未刷完的文件，出现半新半旧）。 */
  const tmp = target + ".tmp";
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text, "utf8");
    try { fs.fsyncSync(fd); } catch (e) {}
  } finally {
    fs.closeSync(fd);
  }
  const back = fs.readFileSync(tmp, "utf8");
  if (back !== text) {
    try { fs.unlinkSync(tmp); } catch (e) {}
    throw new Error("写入校验不一致（内容被截断）");
  }
  fs.renameSync(tmp, target);
  return fs.statSync(target).size;
}

/* ---------------- 保存路径白名单 ----------------
   页面（渲染进程）传什么路径都不可信。这里只认两种：
     ① 我们自己弹出的"保存/打开"对话框给过的路径（持久化在 userData/projects.json）
     ② 位于用户主目录 / 文档 / 桌面 / 下载 之下的绝对路径
   其余一律返回空 → 走"另存为"，等于让用户自己重新确认一次。 */
let _approvedPaths = null;
function approvedFile() {
  try { return path.join(app.getPath("userData"), "projects.json"); } catch (e) { return ""; }
}
function loadApproved() {
  if (_approvedPaths) return _approvedPaths;
  _approvedPaths = new Set();
  try {
    const f = approvedFile();
    if (f && fs.existsSync(f)) {
      const arr = JSON.parse(fs.readFileSync(f, "utf8"));
      if (Array.isArray(arr)) arr.slice(-30).forEach(p => { if (p) _approvedPaths.add(String(p)); });
    }
  } catch (e) {}
  return _approvedPaths;
}
function rememberPath(p) {
  try {
    if (!p) return;
    const s = loadApproved();
    s.add(path.resolve(p));
    const arr = Array.from(s).slice(-30);
    const f = approvedFile();
    if (f) {
      fs.mkdirSync(path.dirname(f), { recursive: true });
      const tmp = f + ".tmp";
      fs.writeFileSync(tmp, JSON.stringify(arr), "utf8");
      fs.renameSync(tmp, f);
    }
  } catch (e) {}
}
function safeSaveTarget(p) {
  try {
    const raw = String(p || "");
    if (!raw) return "";
    const abs = path.resolve(raw);
    if (!/\.pwprj$/i.test(abs)) return "";
    const dirs = [];
    try { dirs.push(app.getPath("home")); } catch (e) {}
    ["documents", "desktop", "downloads"].forEach(k => { try { dirs.push(app.getPath(k)); } catch (e) {} });
    const underHome = dirs.some(d => d && (abs === d || abs.startsWith(d + path.sep)));
    return underHome ? abs : "";
  } catch (e) { return ""; }
}
function approvedSavePath(p) {
  const abs = (() => { try { return String(p || "") ? path.resolve(String(p)) : ""; } catch (e) { return ""; } })();
  if (!abs) return "";
  if (!/\.pwprj$/i.test(abs)) return "";
  if (loadApproved().has(abs)) return abs;
  return safeSaveTarget(abs);
}

/* ---------------- 模板文件存储（userData/template.json） ----------------
   模板原来塞 localStorage，5MB 额度一满就永久写不进去。改成写文件：
   原子写（.tmp → rename），旧内容留 .bak，读失败自动回退 .bak。 */
function tplStorePath(ext) {
  return path.join(app.getPath("userData"), "template.json" + (ext || ""));
}
function tplAtomicWrite(file, text) {
  const tmp = file + ".tmp";
  /* ★ 优化C-fsync：同 writeProjectFile，rename 前强制落盘 */
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeSync(fd, text, "utf8");
    try { fs.fsyncSync(fd); } catch (e) {}
  } finally {
    fs.closeSync(fd);
  }
  /* 回读核对，防止磁盘满/杀毒软件截断 —— 写坏了就是"模板丢失"，代价太大 */
  const back = fs.readFileSync(tmp, "utf8");
  if (back !== text) { try { fs.unlinkSync(tmp); } catch (e) {} throw new Error("写入校验不一致"); }
  fs.renameSync(tmp, file);
  return true;
}

/* ★ 优化A4：崩溃草稿文件通道（userData/draft.crash.json）
   大工程整包 JSON 超过 localStorage 的 5MB 额度时写不进去且完全静默，
   崩溃后什么都捞不回。渲染层超限时改走这份文件通道（原子写）。 */
function draftStorePath() {
  return path.join(app.getPath("userData"), "draft.crash.json");
}
ipcMain.on("pmjs-draft-save-sync", (ev, text) => {
  try { tplAtomicWrite(draftStorePath(), String(text || "")); ev.returnValue = { ok: true }; }
  catch (e) { ev.returnValue = { ok: false, error: e.message || String(e) }; }
});
ipcMain.on("pmjs-draft-load-sync", (ev) => {
  try {
    const f = draftStorePath();
    if (!fs.existsSync(f)) return ev.returnValue = { ok: true, text: "" };
    const t = fs.readFileSync(f, "utf8");
    return ev.returnValue = { ok: true, text: (t && t.length > 2) ? t : "" };
  } catch (e) { ev.returnValue = { ok: false, text: "", error: e.message || String(e) }; }
});
ipcMain.on("pmjs-draft-clear-sync", (ev) => {
  try {
    const f = draftStorePath();
    if (fs.existsSync(f)) fs.unlinkSync(f);
    ev.returnValue = { ok: true };
  } catch (e) { ev.returnValue = { ok: false, error: e.message || String(e) }; }
});
ipcMain.on("pmjs-tpl-load-sync", (ev) => {
  try {
    const f = tplStorePath("");
    if (fs.existsSync(f)) {
      const t = fs.readFileSync(f, "utf8");
      if (t && t.length > 2) return ev.returnValue = { ok: true, text: t, from: "main" };
    }
    const b = tplStorePath(".bak");
    if (fs.existsSync(b)) {
      const t = fs.readFileSync(b, "utf8");
      if (t && t.length > 2) return ev.returnValue = { ok: true, text: t, from: "bak" };
    }
    return ev.returnValue = { ok: true, text: "" };
  } catch (e) {
    return ev.returnValue = { ok: false, error: e.message || String(e), text: "" };
  }
});
ipcMain.on("pmjs-tpl-save-sync", (ev, text) => {
  try {
    const f = tplStorePath("");
    /* 覆盖前先留一份 .bak（最多多占一份空间，模板一般几百 KB） */
    try {
      if (fs.existsSync(f)) {
        const old = fs.readFileSync(f, "utf8");
        if (old && old.length > 2) tplAtomicWrite(tplStorePath(".bak"), old);
      }
    } catch (e) {}
    tplAtomicWrite(f, String(text || ""));
    return ev.returnValue = { ok: true, size: String(text || "").length };
  } catch (e) {
    return ev.returnValue = { ok: false, error: e.message || String(e) };
  }
});
ipcMain.on("pmjs-tpl-bak-sync", (ev, text) => {
  try { tplAtomicWrite(tplStorePath(".bak"), String(text || "")); ev.returnValue = { ok: true }; }
  catch (e) { ev.returnValue = { ok: false, error: e.message }; }
});

/* ★ v1.45c 云端模板基准（template.base.json）：
   打开软件 / 新建项目一律载入这份只读基准 = 用户上传的云端模板。
   日常模板缓存（template.json）继续记录本机结构改动，但不再影响初始样子。
   格式：{"ver":"2026.11.16-1","text":"<模板JSON>"} */
function tplBasePath() {
  return path.join(app.getPath("userData"), "template.base.json");
}
ipcMain.on("pmjs-tpl-base-load-sync", (ev) => {
  try {
    const f = tplBasePath();
    if (!fs.existsSync(f)) return ev.returnValue = { ok: true, ver: "", text: "" };
    const t = fs.readFileSync(f, "utf8");
    if (!t || t.length < 5) return ev.returnValue = { ok: true, ver: "", text: "" };
    const o = JSON.parse(t);
    return ev.returnValue = { ok: true, ver: String(o.ver || ""), text: String(o.text || "") };
  } catch (e) {
    return ev.returnValue = { ok: false, error: e.message || String(e), ver: "", text: "" };
  }
});
ipcMain.on("pmjs-tpl-base-save-sync", (ev, payload) => {
  try {
    const p = payload || {};
    tplAtomicWrite(tplBasePath(), JSON.stringify({ ver: String(p.ver || ""), text: String(p.text || "") }));
    ev.returnValue = { ok: true };
  } catch (e) { ev.returnValue = { ok: false, error: e.message || String(e) }; }
});

ipcMain.handle("pmjs-save-project", (ev, payload) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const nm = safeName(payload && payload.projectName);
  const text = String((payload && payload.text) || "");
  if (!text) return { ok: false, error: "内容为空" };

  const defName = nm + ".pwprj";
  /* ★ 渲染进程给的路径只当"建议"，必须过白名单才认：
     以前只要 payload.path 存在就直接 fs 写 —— 页面被注入一段脚本
     （比如导入一个表名带 HTML 的项目文件）就能覆盖任意目录下的同名 .pwprj。
     现在只接受两类：① 本程序保存对话框真的给过的路径（记在 userData 里）；
                     ② 落在用户自己的目录下（文档/桌面/下载/主目录）。
     其它一律重新弹"另存为"。 */
  let target = approvedSavePath(payload && payload.path);

  /* 复用上次路径前先确认它仍然合理：
     ① 目录还在（临时目录可能已被清理）
     ② 文件名与当前项目名一致（改过项目名就该存成新名字）
     不满足就重新问一次，绝不悄悄写到别的地方。 */
  if (target) {
    const dirOk = (() => { try { return fs.existsSync(path.dirname(target)); } catch (e) { return false; } })();
    const nameOk = path.basename(target).replace(/\.pwprj$/i, "") === nm;
    if (!dirOk || !nameOk) target = "";
  }

  /* 无路径（或首次保存）→ 弹"另存为"，默认文件名就是项目名 */
  if (!target) {
    const opts = {
      title: "保存项目",
      defaultPath: path.join(app.getPath("documents"), defName),
      filters: [{ name: "配网物料编辑项目", extensions: ["pwprj"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"]
    };
    /* 注意区分两种"空返回"：
       ① 用户按了取消 → 必须如实回报 canceled，绝不能偷偷存到别处、更不能关窗
       ② 对话框本身出异常 → 兜底存到"文档"，别让人白输一遍 */
    let r = null, threw = null;
    try {
      r = dialog.showSaveDialogSync(win || mainWin, opts);
    } catch (e) {
      threw = e;
    }
    if (threw) {
      try {
        const dir = app.getPath("documents");
        if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
        r = path.join(dir, defName);
      } catch (e2) {
        return { ok: false, error: "无法确定保存位置：" + (e2.message || e2) };
      }
    } else if (!r) {
      return { ok: false, canceled: true };   /* 用户取消 */
    }
    target = r;
  }
  if (!/\.pwprj$/i.test(target)) target += ".pwprj";
  /* 这是用户自己在对话框里确认过的位置 → 记进白名单，下次"保存"直接覆盖它 */
  rememberPath(target);
  try {
    const size = writeProjectFile(target, text);
    return { ok: true, path: target, name: path.basename(target), size: size };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

/* ★ 优化A5：导出 Excel 走主进程保存框 + 原子写 + 回执。
   原来 <a download> 在 Win7 上被安全软件拦截/目录无权限时静默失败，
   用户拿到"已导出"提示但文件根本不存在。这里弹保存框（用户确认位置）→
   原子写二进制 → 回读校验 → 真实回执。用户取消如实回报 canceled。 */
ipcMain.handle("pmjs-export-file", (ev, payload) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const nm = safeName(payload && payload.name);
  const data = payload && payload.data;
  if (!data || !(data.byteLength > 0)) return { ok: false, error: "内容为空" };
  const buf = Buffer.from(data);
  const ext = /\.xlsx$/i.test(String(payload && payload.ext)) ? ".xlsx" : ".xlsx";
  let r = null;
  try {
    r = dialog.showSaveDialogSync(win || mainWin, {
      title: "导出 Excel",
      defaultPath: path.join(app.getPath("documents"), nm + ext),
      filters: [{ name: "Excel 工作簿", extensions: ["xlsx"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"]
    });
  } catch (e) { return { ok: false, error: e.message || String(e) }; }
  if (!r) return { ok: false, canceled: true };   /* 用户取消 */
  if (!/\.xlsx$/i.test(r)) r += ".xlsx";
  try {
    const tmp = r + ".tmp";
    const fd = fs.openSync(tmp, "w");
    try {
      fs.writeSync(fd, buf);
      try { fs.fsyncSync(fd); } catch (e2) {}
    } finally { fs.closeSync(fd); }
    const back = fs.readFileSync(tmp);
    if (back.length !== buf.length) { try { fs.unlinkSync(tmp); } catch (e2) {} throw new Error("写入校验不一致（内容被截断）"); }
    fs.renameSync(tmp, r);
    return { ok: true, path: r, name: path.basename(r), size: buf.length };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

ipcMain.handle("pmjs-pick-open", (ev) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const r = dialog.showOpenDialogSync(win || mainWin, {
    title: "打开项目",
    filters: [{ name: "配网物料编辑项目", extensions: ["pwprj", "json"] }],
    properties: ["openFile"]
  });
  if (!r || !r[0]) return { ok: false, canceled: true };
  try {
    /* 打开过的文件也进白名单：随后点"保存"可以直接覆盖它 */
    rememberPath(r[0]);
    return { ok: true, path: r[0], name: path.basename(r[0]), text: fs.readFileSync(r[0], "utf8") };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

/* ---- 模板文件：导出 / 导入（.pmjstpl，就是模板 JSON 原文） ----
   换电脑带走模板用的。故意独立成一对 IPC，不复用项目文件的，
   免得两种文件混淆（项目文件带数据，模板文件只有格式）。 */
ipcMain.handle("pmjs-save-template", (ev, payload) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const text = String((payload && payload.text) || "");
  if (!text) return { ok: false, error: "模板内容为空" };
  const defName = String((payload && payload.name) || "物料计算器初始模板").replace(/[\\/:*?"<>|]/g, "_") + ".pmjstpl";
  let target = "";
  let threw = null;
  try {
    target = dialog.showSaveDialogSync(win || mainWin, {
      title: "导出初始模板",
      defaultPath: path.join(app.getPath("documents"), defName),
      filters: [{ name: "物料计算器模板", extensions: ["pmjstpl"] }],
      properties: ["createDirectory", "showOverwriteConfirmation"]
    }) || "";
  } catch (e) { threw = e; }
  if (threw) {
    try {
      const dir = app.getPath("documents");
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      target = path.join(dir, defName);
    } catch (e2) {
      return { ok: false, error: "无法确定保存位置：" + (e2.message || e2) };
    }
  } else if (!target) {
    return { ok: false, canceled: true };
  }
  if (!/\.pmjstpl$/i.test(target)) target += ".pmjstpl";
  try {
    fs.writeFileSync(target, text, "utf8");
    return { ok: true, path: target, name: path.basename(target), size: Buffer.byteLength(text, "utf8") };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

ipcMain.handle("pmjs-pick-template", (ev) => {
  const win = BrowserWindow.fromWebContents(ev.sender);
  const r = dialog.showOpenDialogSync(win || mainWin, {
    title: "导入初始模板",
    filters: [{ name: "物料计算器模板", extensions: ["pmjstpl", "json"] }],
    properties: ["openFile"]
  });
  if (!r || !r[0]) return { ok: false, canceled: true };
  try {
    const st = fs.statSync(r[0]);
    if (st.size > 64 * 1024 * 1024) return { ok: false, error: "文件太大（" + (st.size / 1048576).toFixed(1) + " MB），不像是模板文件" };
    return { ok: true, path: r[0], name: path.basename(r[0]), text: fs.readFileSync(r[0], "utf8") };
  } catch (e) {
    return { ok: false, error: e.message || String(e) };
  }
});

/* ---------------- 生命周期 ---------------- */
app.whenReady().then(() => {
  /* 菜单栏再摘一次（模块加载时那次是提前摘，这里是保险）：
     只要菜单在，用户就能点「切换开发者工具」进控制台。 */
  try { Menu.setApplicationMenu(null); } catch (e) {}

  /* 账号目录、账号存储到这里才真正建立（app.getPath 在 ready 之前不一定可靠） */
  try { initAuth(); } catch (e) { /* 目录建不出来也要能开窗，登录时会再报错 */ }

  /* v1.49：把老版本随包分发的令牌搬到 userData（一次性迁移，失败静默） */
  try { migrateTplToken(); } catch (e) {}

  /* 出厂账号换版：老电脑上留着上一版 账号.json 的话，这里自动升级成新版账号
     （备份原文件 → 补齐/覆盖出厂账号 → 保留自建账号与设备白名单）。
     放在开登录窗口之前，保证第一次登录就能用新账号。 */
  let syncInfo = null;
  try {
    syncInfo = getStore().syncBuiltin();
    global.__builtinSync = syncInfo;
  } catch (e) {
    global.__builtinSync = { ok: false, error: String(e && e.message || e) };
  }
  /* 版本检查放在开窗之后：没网也不会拖慢启动，超时自己放弃。
     ① 先读缓存：界面立刻有结论（不等网络）；
     ② 启动 8 秒后再【强制】联网查一次：以前受 24 小时节流限制，
        刚发布的新版在客户机器上可能一整天都不出现提示，客户以为没这功能；
     ③ 之后每 30 分钟看一眼（内部 1 小时节流，实际每小时最多一次，500 字节）。 */
  try { refreshUpdate(false); } catch (e) {}
  const startupTimer = setTimeout(() => { try { refreshUpdate(true); } catch (e) {} }, 8000);
  try { if (startupTimer.unref) startupTimer.unref(); } catch (e) {}
  try {
    updateTimer = setInterval(() => { try { refreshUpdate(false); } catch (e) {} }, 30 * 60 * 1000);
    if (updateTimer && updateTimer.unref) updateTimer.unref();
  } catch (e) {}

  /* 云端账号清单：同样后台拉，不阻塞开窗。
     ★ 必须在 createLoginWindow 之前发起 —— 登录窗一打开就会问 pmjs-acct-state，
       早一点开始，用户输密码那几秒往往已经拉完了。 */
  try { refreshAccounts(false, { mode: "bg" }); } catch (e) {}
  try {
    acctTimer = setInterval(() => { try { refreshAccounts(false, { mode: "bg" }); } catch (e) {} }, 30 * 60 * 1000);
    if (acctTimer && acctTimer.unref) acctTimer.unref();
  } catch (e) {}

  createLoginWindow();
});

/* 第二个实例被拦下后，把已经在跑的那个窗口叫到前面来（不然用户以为没反应） */
app.on("second-instance", () => {
  const w = (mainWin && !mainWin.isDestroyed()) ? mainWin
          : (loginWin && !loginWin.isDestroyed()) ? loginWin : null;
  if (!w) return;
  try {
    if (w.isMinimized()) w.restore();
    w.show();
    w.focus();
  } catch (e) {}
});

app.on("window-all-closed", () => { app.quit(); });
