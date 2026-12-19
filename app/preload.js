/* 主窗口桥接。只暴露必要能力，不开放 require / fs。 */
const { contextBridge, ipcRenderer } = require("electron");

/* 登录票据：主窗口的 URL 里带着 ?t=xxxx（主进程登录成功后生成的一次性随机串）。
   页面要问"我是谁"必须把它交给主进程核对，光改地址栏里的用户名没有任何用。
   票据在 preload 里自己读，页面脚本拿不到也改不了。 */
function authTicket() {
  try {
    const m = /[?&]t=([^&#]*)/.exec(String(location.search || ""));
    return m ? decodeURIComponent(m[1]) : "";
  } catch (e) { return ""; }
}

/* v1.51 提速：初始模板数据（原 app.html 内联 496KB）外置到 init.json。
   preload 在页面脚本执行前运行，这里用同步 IPC 取回数据。
   ★ 修复：主窗口开了 contextIsolation + sandbox，preload 里的 window 是隔离世界，
     直接 window.__INIT_DATA__ = ... 传不到页面(app.html 主世界)，导致白屏。
     必须用 contextBridge.exposeInMainWorld 暴露，app.html 顶部才能同步拿到。 */
let __initData = null;
try {
  __initData = ipcRenderer.sendSync("pmjs-get-init-sync");
} catch (e) {
  __initData = null;
}
contextBridge.exposeInMainWorld("__INIT_DATA__", __initData);

contextBridge.exposeInMainWorld("pmjsNative", {
  isElectron: true,
  /* 请求主进程把键盘焦点真正坐实（1=轻量，2=最小化还原） */
  focusHelp: (level) => { try { ipcRenderer.send("pmjs-focus-help", level || 1); } catch (e) {} },
  /* 主进程完成激活后的回调 */
  onRefocus: (cb) => { try { ipcRenderer.on("pmjs-refocus", () => { try { cb(); } catch (e) {} }); } catch (e) {} },
  /* 同步"有没有未保存修改" */
  setDirty: (d) => { try { ipcRenderer.send("pmjs-dirty-state", !!d); } catch (e) {} },

  /* v1.35：这次启动是不是"更新后重启"。
     返回 { planned, from, to, verChanged, prevVer, curVer }。
     页面据此决定：计划重启 → 走正常启动流程；真崩溃 → 才弹恢复草稿。 */
  launchInfo: () => {
    try { return ipcRenderer.sendSync("pmjs-launch-info") || {}; }
    catch (e) { return {}; }
  },

  /* ---- 关闭流程 ---- */
  /* 主进程拦下关闭后通知页面：请弹出"是否保存"确认框 */
  onAskClose: (cb) => { try { ipcRenderer.on("pmjs-ask-close", () => { try { cb(); } catch (e) {} }); } catch (e) {} },
  /* 页面回报用户选择：save / discard / cancel */
  closeChoice: (c) => { try { ipcRenderer.send("pmjs-close-choice", String(c || "")); } catch (e) {} },
  /* 保存完成后回报，主进程据此关窗 */
  saveDone: (ok) => { try { ipcRenderer.send("pmjs-save-done", ok !== false); } catch (e) {} },

  /* 取当前登录账号（主进程凭票据确认后才给）。
     返回 { ok:true, user:{name,role,label,perms} } 或 { ok:false, error } */
  getUserSync: () => {
    try { return ipcRenderer.sendSync("pmjs-get-user-sync", authTicket()); }
    catch (e) { return { ok: false, error: String(e && e.message || e) }; }
  },
  /* 老接口：只回用户名，同样要过票据 */
  getUser: () => {
    try { return Promise.resolve(ipcRenderer.invoke("pmjs-get-user", authTicket())); }
    catch (e) { return Promise.resolve(""); }
  },

  /* ---- 项目文件：由主进程真正写盘，落盘完成才返回 ----
     返回 Promise<{ok, path, name, size} | {ok:false, error} | {ok:false, canceled:true}> */
  saveProjectFile: (payload) => ipcRenderer.invoke("pmjs-save-project", payload || {}),
  pickOpenProject: () => ipcRenderer.invoke("pmjs-pick-open"),

  /* ---- 初始模板文件：换电脑带走模板用（.pmjstpl） ---- */
  saveTemplateFile: (payload) => ipcRenderer.invoke("pmjs-save-template", payload || {}),
  pickTemplateFile: () => ipcRenderer.invoke("pmjs-pick-template"),

  /* ---- 自动模板存储：userData/template.json（原子写 + .bak） ----
     模板整份 JSON 有几 MB 的话，localStorage 的 5MB 额度根本不够，
     写失败就只能"每次改动重试一次、每次失败"。改走文件系统。 */
  tplStoreLoad: () => { try { return ipcRenderer.sendSync("pmjs-tpl-load-sync"); } catch (e) { return { ok: false, text: "", error: String(e && e.message || e) }; } },
  tplStoreSave: (text) => { try { return ipcRenderer.sendSync("pmjs-tpl-save-sync", String(text || "")); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } },
  tplStoreBak: (text) => { try { return ipcRenderer.sendSync("pmjs-tpl-bak-sync", String(text || "")); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } },

  /* ---- 模板云端（v1.44）：清单读取 / 附件下载 / 一键上传 / 清单写回 ----
     网络全在主进程（绕开渲染进程的跨域限制），凭据也只在主进程里，
     页面只拿结果，拿不到令牌本身。网页版没有这些方法 → 功能自动不可用。 */
  tplGetJson: () => ipcRenderer.invoke("pmjs-tpl-getjson"),
  tplDownload: (url) => ipcRenderer.invoke("pmjs-tpl-download", String(url || "")),
  tplUpload: (payload) => ipcRenderer.invoke("pmjs-tpl-upload", payload || {}),
  tplPutJson: (payload) => ipcRenderer.invoke("pmjs-tpl-putjson", payload || {}),
  /* ★ v1.49：令牌改为管理员本机配置 —— 页面只拿"是否已配置/掩码"，拿不到明文 */
  tplTokenState: () => ipcRenderer.invoke("pmjs-tpl-token-state"),
  tplTokenSet: (token) => ipcRenderer.invoke("pmjs-tpl-token-set", String(token || "")),
  tplTokenClear: () => ipcRenderer.invoke("pmjs-tpl-token-clear"),
  /* ★ v1.45c：取走登录时主进程预读的云端模板（清单+gzip），没有就回 ok:false */
  tplPrefetchTake: () => ipcRenderer.invoke("pmjs-tpl-prefetch-take"),
  /* ★ v1.45c：云端模板基准（只读，打开软件/新建项目一律载入它） */
  tplBaseLoadSync: () => { try { return ipcRenderer.sendSync("pmjs-tpl-base-load-sync"); } catch (e) { return { ok: false, ver: "", text: "" }; } },
  tplBaseSaveSync: (payload) => { try { return ipcRenderer.sendSync("pmjs-tpl-base-save-sync", payload || {}); } catch (e) { return { ok: false, error: e.message }; } },

  /* ---- 崩溃草稿文件通道（优化A4）----
     大工程整包 JSON 超过 localStorage 的 5MB 额度时写不进去，崩溃后无法恢复。
     超限时渲染层改走这份文件通道（userData/draft.crash.json，原子写）。 */
  draftSave: (text) => { try { return ipcRenderer.sendSync("pmjs-draft-save-sync", String(text || "")); } catch (e) { return { ok: false, error: String(e && e.message || e) }; } },
  draftLoad: () => { try { return ipcRenderer.sendSync("pmjs-draft-load-sync"); } catch (e) { return { ok: false, text: "", error: String(e && e.message || e) }; } },
  draftClear: () => { try { return ipcRenderer.sendSync("pmjs-draft-clear-sync"); } catch (e) { return { ok: false }; } },

  /* ---- 导出 Excel 文件通道（优化A5）----
     <a download> 在 Win7 上被安全软件拦截时静默失败，用户以为导出成功其实没有文件。
     走主进程：弹保存框 → 原子写 → 回读校验，拿到真实回执。网页版没有此方法走老路。 */
  exportFile: (payload) => ipcRenderer.invoke("pmjs-export-file", payload || {}),

  /* ---- 账号文件：文档\配网物料计算器\账号.json（只存密码散列） ---- */
  loadAccountsSync: () => { try { return ipcRenderer.sendSync("pmjs-accounts-load-sync"); } catch (e) { return null; } },
  saveAccountsSync: (text) => { try { return ipcRenderer.sendSync("pmjs-accounts-save-sync", text); } catch (e) { return { ok: false, error: e.message }; } },
  openAccountsFolder: () => { try { ipcRenderer.send("pmjs-accounts-open-folder"); } catch (e) {} },

  /* ---- 版本 / 更新 ----
     state 不联网（读主进程内存里的判定结果），页面打开就能问；
     check 才会真的去读 version.json，且带登录票据，别的页面调不动。
     ★ v1.08 起：小更新由主进程自己下（300KB 热更新包），页面只看进度、点重启；
       大更新（换内核）仍然线下发整包。 */
  updateState: () => ipcRenderer.invoke("pmjs-update-state"),
  updateCheck: () => ipcRenderer.invoke("pmjs-update-check", authTicket()),
  onUpdateChanged: (cb) => { try { ipcRenderer.on("pmjs-update-changed", (e, st) => { try { cb(st); } catch (x) {} }); } catch (e) {} },
  onUpdateBlock: (cb) => { try { ipcRenderer.on("pmjs-update-block", (e, st) => { try { cb(st); } catch (x) {} }); } catch (e) {} },
  /* 热更新：查进度 / 重启生效 */
  hotStatus: () => ipcRenderer.invoke("pmjs-upd-status"),
  updateApply: () => ipcRenderer.invoke("pmjs-upd-apply", authTicket()),
  onUpdateProgress: (cb) => { try { ipcRenderer.on("pmjs-upd-progress", (e, st) => { try { cb(st); } catch (x) {} }); } catch (e) {} },

  /* 退出软件：无【导入模板】权限的账号在启动弹窗里要有个真出口（v1.18） */
  quit: () => { try { ipcRenderer.send("pmjs-quit"); } catch (e) {} },

  /* ---- 设备白名单（防别人拿去就用） ---- */
  devList: () => ipcRenderer.invoke("pmjs-dev-list"),
  devDel: (id) => ipcRenderer.invoke("pmjs-dev-unlicense", id || ""),
  devOpenMode: (v) => ipcRenderer.invoke("pmjs-dev-openmode", !!v),

  /* ---- 账号包：多台电脑同步账号 ---- */
  packExport: () => ipcRenderer.invoke("pmjs-pack-export"),
  packImport: () => ipcRenderer.invoke("pmjs-pack-import")
});
