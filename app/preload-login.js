/* 登录窗专用桥接：只暴露登录必需的几个动作。
   注意：这里没有任何"把账号列表交给页面"的接口——
   密码校验全部在主进程完成，页面拿不到散列，也就无法离线撞库。

   ★ 原来这里还有一个 submit(name)：校验通过后页面回一句"这个人过了"，
     主进程收到就去开主窗口。问题是它只认名字、不认密码 ——
     在登录窗的开发者工具里执行 pmjsLogin.submit("edit") 就能直接进主界面，
     密码和设备授权全部跳过。这个接口已经删掉：
     现在 pmjs-auth-login 校验通过后由主进程自己开窗口，页面无从插手。

   ★ 账号管理（2026-11 新增）：
     登录窗里可以改账号、改密码，但全部走主进程，且必须先用管理员账号
     换一张 10 分钟有效的票据。页面拿不到密码散列，也删不掉"必须有管理员"这条底线。 */
const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("pmjsLogin", {
  state:    () => ipcRenderer.invoke("pmjs-auth-state"),
  /* remember 是新加的第 3 个参数：true = 登录成功后由主进程记住这组账号密码 */
  login:    (name, pass, remember) => ipcRenderer.invoke("pmjs-auth-login", name, pass, remember === true),
  license:  (code, note) => ipcRenderer.invoke("pmjs-auth-license", code, note),
  /* ★ v1.45c：登录窗底部显示的真实版本号（主进程出，页面不再手写） */
  appVersion: () => ipcRenderer.invoke("pmjs-app-version"),
  /* 版本停用后不再有"去下载"：升级包由管理员线下发，软件里只提示"请联系管理员" */
  quit:     () => { try { ipcRenderer.send("pmjs-login-quit"); } catch (e) {} },

  /* ---- 记住密码（明文只在主进程里解密，页面拿到的就是要填的两个值） ---- */
  rememberGet:   () => ipcRenderer.invoke("pmjs-remember-get"),
  rememberClear: () => ipcRenderer.invoke("pmjs-remember-clear"),

  /* ---- 云端账号清单 ---- */
  acctState: () => ipcRenderer.invoke("pmjs-acct-state"),
  acctSync:  () => ipcRenderer.invoke("pmjs-acct-sync"),
  onAcctChanged: (cb) => {
    try { ipcRenderer.on("pmjs-acct-changed", (e, s) => { try { cb(s); } catch (x) {} }); } catch (e) {}
  },

  /* ---- 账号管理（需要管理员票据） ---- */
  mgrLogin:  (name, pass) => ipcRenderer.invoke("pmjs-mgr-login", name, pass),
  mgrLogout: () => ipcRenderer.invoke("pmjs-mgr-logout"),
  mgrUsers:  (ticket) => ipcRenderer.invoke("pmjs-mgr-users", ticket),
  mgrSave:   (ticket, users) => ipcRenderer.invoke("pmjs-mgr-save", ticket, users),

  /* ---- 自助改密码（原密码校验，不需要票据） ---- */
  pwdSelf:   (name, oldPass, newPass) => ipcRenderer.invoke("pmjs-pwd-self", name, oldPass, newPass)
});
