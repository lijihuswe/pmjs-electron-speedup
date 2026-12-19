/* ============================================================================
   update_logic.js —— 版本判定核（EXE 与网页版共用，单一实现）
   ----------------------------------------------------------------------------
   ★ 优化C2（2026-11-25）：以前这份判定逻辑在两处各抄一遍 ——
       · EXE：updater.js（主进程，登录前拦截，权威）
       · 网页版：app.html 里手抄一份（约 130 行）
     改 graceHours、时钟跳变这类策略口径必须同步改两处，改漏一边就会出现
     「EXE 说还能用、网页版说已停用」这种事故。现在抽成这一份：
       · Node 侧：const UL = require("./update_logic.js")
       · 网页版：app.html 用 script 标签外链本文件，build_html.py 构建时
         自动内联成单文件（与 engine.js 同一套机制；注意本文件任何位置
         都不能出现脚本结束标签字样，否则内联截断）
     判定规则 / 文案全部以本文件为准。宿主差异（本机版本号、到期日等）
     通过 evaluate(o, def) 的 def 参数注入，本文件不引用任何宿主全局。
   ============================================================================ */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.PMJSUpdateLogic = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ---------------- 策略常量（单一来源） ---------------- */
  /* 发现新版后还能用多久：120 小时 = 5 天。按小时算而不是按日历天，
     避免"晚上 11 点提示、零点就被锁"。断网期间倒计时暂停（见 evaluate）。 */
  const GRACE_HOURS = 120;
  /* 快到期提醒：剩这么多天就开始在顶栏挂黄条。 */
  const SOON_DAYS = 90;
  /* 时钟异常：本机时间比"上一次记录"向前跳了半年以上（工控机掉电/主板电池没电）。 */
  const CLOCK_JUMP_MS = 180 * 86400000;

  /* ---------------- 版本号比较 ---------------- */
  function parseVer(s) {
    const m = /^[vV]?\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?/.exec(String(s == null ? "" : s).trim());
    if (!m) return null;
    return [parseInt(m[1], 10) || 0, parseInt(m[2], 10) || 0, parseInt(m[3], 10) || 0];
  }
  function cmpVer(a, b) {
    const x = Array.isArray(a) ? a : parseVer(a);
    const y = Array.isArray(b) ? b : parseVer(b);
    if (!x || !y) return 0;
    for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
    return 0;
  }

  /* ---------------- 时间 ---------------- */
  function toMs(v) {
    if (v == null || v === "") return null;
    if (typeof v === "number") return isFinite(v) ? v : null;
    const t = Date.parse(String(v));
    return isNaN(t) ? null : t;
  }
  function dayStr(d) {
    const t = d instanceof Date ? d : new Date(d == null ? Date.now() : d);
    if (isNaN(t.getTime())) return "";
    const p = n => (n < 10 ? "0" : "") + n;
    return t.getFullYear() + "-" + p(t.getMonth() + 1) + "-" + p(t.getDate());
  }
  function dayMs(s) {
    const m = /^(\d{4})-(\d{1,2})-(\d{1,2})/.exec(String(s == null ? "" : s));
    if (!m) return null;
    return Date.UTC(parseInt(m[1], 10), parseInt(m[2], 10) - 1, parseInt(m[3], 10));
  }
  function daysBetween(from, to) {
    const a = dayMs(from), b = dayMs(to);
    if (a == null || b == null) return null;
    return Math.round((b - a) / 86400000);
  }
  function clockJump(lastMs, now) {
    return (lastMs != null && now - lastMs > CLOCK_JUMP_MS);
  }

  /* ---------------- 核心判定 ----------------
     evaluate(o, def)
       o：{ current, latest, minVer, firstSeenTs, firstSeen, now, graceHours,
            until, msg, offlineSince, sigFail, unsigned, clockSkew, payload }
       def（宿主注入的缺省值，可选）：
         { current: 本机版本, until: 离线兜底到期日, graceHours: 宽限小时数 }
     返回 { level: ok/warn/block/expire, canUse, title, detail, ... } */
  function evaluate(o, def) {
    o = o || {};
    def = def || {};
    const cur = String(o.current || def.current || "");
    const until = String(o.until || def.until || "");
    const defGrace = (def.graceHours == null || isNaN(+def.graceHours)) ? GRACE_HOURS : +def.graceHours;
    const graceH = (o.graceHours == null || isNaN(+o.graceHours)) ? defGrace : Math.max(0, +o.graceHours);
    const graceMs = graceH * 3600 * 1000;
    const latest = String(o.latest || "");
    const minVer = String(o.minVer || "");

    let now = toMs(o.now);
    if (now == null) now = (o.today ? toMs(String(o.today) + "T00:00:00") : null);
    if (now == null) now = Date.now();
    const today = o.today ? String(o.today) : dayStr(now);

    const out = {
      level: "ok", canUse: true, title: "", detail: "",
      current: cur, latest: latest, minVer: minVer,
      msg: String(o.msg || ""), hoursLeft: null, daysLeft: null, leftText: "",
      until: until, graceHours: graceH, today: today,
      payload: o.payload || null, offline: !!o.offlineSince,
      sigFail: String(o.sigFail || ""), unsigned: o.unsigned ? 1 : 0,
      readOnly: false, soonExpire: false, untilDaysLeft: null, expiredDays: 0, clockSkew: false
    };

    /* ① 到期：改「只读」，不再整块锁死（能看、能导出，不能改、不能存）。 */
    const leftUntil = daysBetween(today, until);
    if (leftUntil != null && leftUntil < 0) {
      out.level = "expire";
      out.canUse = true;
      out.readOnly = true;
      out.expiredDays = -leftUntil;
      out.clockSkew = !!o.clockSkew;
      if (out.clockSkew) {
        out.title = "系统时间似乎不正确";
        out.detail = "本机时间比上次记录前进了半年以上，像是系统时间有问题。" +
                     "请先校准系统时间（右下角时间对不对、时区对不对），再重新打开软件。" +
                     "如果时间本来就是对的，那说明本版本确实到期了（期限 " + until + "），请联系管理员续期。";
      } else {
        out.title = "本版本已到期，当前为只读模式";
        out.detail = "本版本 v" + cur + " 的可用期限到 " + until + "（已超 " + (-leftUntil) +
                     " 天）。现在只能查看和导出，不能修改或保存。请联系管理员续期。";
      }
      return out;
    }
    /* 快到期：提前 SOON_DAYS 天打招呼。只贴标记，不改变能不能用。 */
    if (leftUntil != null && leftUntil <= SOON_DAYS) {
      out.soonExpire = true;
      out.untilDaysLeft = leftUntil;
    }

    const hasLatest = !!parseVer(latest);
    const hasMin = !!parseVer(minVer);

    /* ② 低于最低可用版本：不留缓冲，直接停 */
    if (hasLatest && hasMin && cmpVer(cur, minVer) < 0) {
      out.level = "block";
      out.canUse = false;
      out.title = "本版本已停止使用";
      out.detail = "最新版本 v" + latest + " 已发布，本版本 v" + cur + " 已低于最低可用版本 v" +
                   minVer + "。请联系管理员获取最新版本。";
      return out;
    }

    /* ③ 不是最新版：从第一次发现那一刻起算宽限期（断网期间暂停计时） */
    if (hasLatest && cmpVer(cur, latest) < 0) {
      let seen = toMs(o.firstSeenTs);
      if (seen == null && o.firstSeen) seen = dayMs(o.firstSeen);
      if (seen == null) seen = now;

      const pause = toMs(o.offlineSince);
      const tick = (pause != null && pause < now) ? pause : now;

      const leftMs = seen + graceMs - tick;
      const leftH = Math.max(0, Math.ceil(leftMs / 3600000));

      if (leftMs <= 0) {
        out.level = "block";
        out.canUse = false;
        out.hoursLeft = 0;
        out.daysLeft = 0;
        out.leftText = "0 小时";
        out.title = "本版本已停用";
        out.detail = "本版本 v" + cur + " 已不是最新版（最新 v" + latest + "），" +
                     (graceH >= 48 ? (Math.round(graceH / 24) + " 天") : (graceH + " 小时")) +
                     "的升级期限已到，本版本已停用。请联系管理员获取最新版本。";
      } else {
        out.level = "warn";
        out.canUse = true;
        out.hoursLeft = leftH;
        out.daysLeft = Math.ceil(leftMs / 86400000);
        out.leftText = (leftH >= 24) ? (Math.ceil(leftH / 24) + " 天") : (Math.max(1, leftH) + " 小时");
        out.title = "有新版本 v" + latest;
        out.detail = "当前 v" + cur + " 不是最新版（最新 v" + latest + "），还能使用 " +
                     out.leftText + "。请联系管理员获取新版本。";
      }
      return out;
    }

    return out;
  }

  /* 更新包描述（热更新用）：任何一项不合法就返回 null。 */
  function normPayload(p, latest) {
    if (!p || typeof p !== "object" || Array.isArray(p)) return null;
    const url = String(p.url == null ? "" : p.url).trim();
    const sha = String(p.sha256 == null ? "" : p.sha256).replace(/\s/g, "").toLowerCase();
    if (!/^https?:\/\//i.test(url)) return null;
    if (!/^[0-9a-f]{64}$/.test(sha)) return null;
    const size = Number(p.size);
    return {
      url: url, sha256: sha,
      size: isFinite(size) && size > 0 ? size : 0,
      ver: String(p.ver || latest || "")
    };
  }

  /* 热更触发判定：
     "newer"   云端版本比本机新 —— 常规热更
     "sameVer" 版本号相同、但包内容变了 —— 同号重发热更（v1.47）
     ""        不用下载 */
  function needHot(targetVer, cloudSha, localVer, localSha) {
    if (!parseVer(targetVer) || !parseVer(localVer)) return "";
    const c = cmpVer(targetVer, localVer);
    if (c > 0) return "newer";
    if (c < 0) return "";
    const cs = String(cloudSha == null ? "" : cloudSha).replace(/\s/g, "").toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cs)) return "";
    return cs !== String(localSha == null ? "" : localSha).toLowerCase() ? "sameVer" : "";
  }

  return {
    GRACE_HOURS: GRACE_HOURS, SOON_DAYS: SOON_DAYS, CLOCK_JUMP_MS: CLOCK_JUMP_MS,
    parseVer: parseVer, cmpVer: cmpVer, toMs: toMs,
    dayStr: dayStr, dayMs: dayMs, daysBetween: daysBetween, clockJump: clockJump,
    evaluate: evaluate, normPayload: normPayload, needHot: needHot
  };
});
