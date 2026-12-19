/* ============================================================
 * 迷你 Excel 公式引擎 —— 支持：单元格引用、跨表引用（含中文表名/引号形式）、
 * 区域引用、SUM、ROUND、四则运算、括号、一元负号、百分比不涉及。
 * 公式 1:1 求值，与 Excel 结果一致。
 * ============================================================ */
(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) module.exports = factory();
  else root.FormulaEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------- 列号/坐标工具 ----------
  function colToNum(col) {
    let n = 0;
    for (let i = 0; i < col.length; i++) n = n * 26 + (col.charCodeAt(i) - 64);
    return n;
  }
  function numToCol(n) {
    let s = "";
    while (n > 0) { let m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = (n - 1 - m) / 26; }
    return s;
  }
  function parseRef(ref) {
    const m = /^\$?([A-Z]{1,4})\$?(\d+)$/.exec(ref);
    if (!m) return null;
    return { row: +m[2], col: colToNum(m[1]), colName: m[1] };
  }

  // ---------- 词法分析 ----------
  // token: {t:'num'|'str'|'ref'|'range'|'op'|'lp'|'rp'|'comma'|'func', ...}
  function tokenize(formula) {
    const toks = [];
    let i = 0, s = formula;
    while (i < s.length) {
      const ch = s[i];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") { i++; continue; }
      /* 开头的 = 是"这是一条公式"的标记，跳过；
         出现在中间的 = 是比较运算符（=IF(A1=0,…) 靠的就是这个）。 */
      if (ch === "=" && toks.length === 0) { i++; continue; }
      if (ch >= "0" && ch <= "9" || (ch === "." && /\d/.test(s[i + 1] || ""))) {
        let j = i;
        while (j < s.length && /[0-9.]/.test(s[j])) j++;
        toks.push({ t: "num", v: parseFloat(s.slice(i, j)) });
        i = j; continue;
      }
      if (ch === '"') {
        let j = i + 1, str = "";
        while (j < s.length && s[j] !== '"') { str += s[j]; j++; }
        toks.push({ t: "str", v: str }); i = j + 1; continue;
      }
      if (ch === "(") { toks.push({ t: "lp" }); i++; continue; }
      if (ch === ")") { toks.push({ t: "rp" }); i++; continue; }
      if (ch === ",") { toks.push({ t: "comma" }); i++; continue; }
      /* 比较运算符：> < >= <= <> =
         以前这里只认四则运算和 ^ & %，> < = 出现在公式里直接抛"无法解析的字符"，
         于是 =IF(A1>0,…) 这种最常见的写法根本用不了。 */
      if (ch === "<" || ch === ">" || ch === "=") {
        const two = s.substr(i, 2);
        if (two === "<>" || two === "<=" || two === ">=") { toks.push({ t: "op", v: two }); i += 2; continue; }
        toks.push({ t: "op", v: ch }); i++; continue;
      }
      /* 全角乘除号（现场从 Word/微信里抄公式最常见） */
      if (ch === "×" || ch === "＊") { toks.push({ t: "op", v: "*" }); i++; continue; }
      if (ch === "÷" || ch === "／") { toks.push({ t: "op", v: "/" }); i++; continue; }
      if ("+-*/^&%".indexOf(ch) >= 0) { toks.push({ t: "op", v: ch }); i++; continue; }
      // 函数名
      let m = /^([A-Za-z][A-Za-z0-9_.]*)\(/.exec(s.slice(i));
      if (m) { toks.push({ t: "func", v: m[1].toUpperCase() }); i += m[0].length; continue; }
      /* ★ v1.18：TRUE / FALSE 字面量（Excel 写法）。
         以前这两个词没有任何 token 规则，=SUM(IF(1>0,TRUE)) 直接算成 0/报错。 */
      m = /^(TRUE|FALSE)(?![A-Za-z0-9_(])/i.exec(s.slice(i));
      if (m) { toks.push({ t: "num", v: m[1].toUpperCase() === "TRUE" }); i += m[0].length; continue; }
      // 跨表前缀：'表名'! 或 裸中文/字母表名!
      m = /^(?:'([^']+)'|([^\s()+\-*/<>!=,^&'"]+?))!/.exec(s.slice(i));
      if (m) {
        const sheet = m[1] !== undefined ? m[1] : m[2];
        i += m[0].length;
        // 区域或单元格
        m = /^(\$?[A-Za-z]{1,4}\$?\d+)(?::(\$?[A-Za-z]{1,4}\$?\d+))?/.exec(s.slice(i));
        if (!m) throw new Error("跨表引用解析失败: " + formula);
        if (m[2]) toks.push({ t: "range", sheet: sheet, a: m[1].replace(/\$/g, ""), b: m[2].replace(/\$/g, "") });
        else toks.push({ t: "ref", sheet: sheet, ref: m[1].replace(/\$/g, "") });
        i += m[0].length; continue;
      }
      // 本表区域
      m = /^(\$?[A-Za-z]{1,4}\$?\d+):(\$?[A-Za-z]{1,4}\$?\d+)/.exec(s.slice(i));
      if (m) { toks.push({ t: "range", sheet: null, a: m[1].replace(/\$/g, ""), b: m[2].replace(/\$/g, "") }); i += m[0].length; continue; }
      // 本表单元格
      m = /^\$?([A-Za-z]{1,4})\$?(\d+)/.exec(s.slice(i));
      if (m) { toks.push({ t: "ref", sheet: null, ref: m[0].replace(/\$/g, "") }); i += m[0].length; continue; }
      throw new Error("无法解析的字符 '" + ch + "' @ " + i + " in " + formula);
    }
    /* 括号配平检查：func token 自带左括号，所以左括号数 = lp + func */
    let bal = 0;
    for (const t of toks) {
      if (t.t === "lp" || t.t === "func") bal++;
      else if (t.t === "rp") { bal--; if (bal < 0) throw new Error("括号不匹配（多了右括号）: " + formula); }
    }
    if (bal !== 0) throw new Error("括号不匹配（缺少右括号）: " + formula);
    return toks;
  }

  // ---------- 递归下降求值 ----------
  function makeParser(toks, ctx) {
    let p = 0;
    function peek() { return toks[p]; }
    function next() { return toks[p++]; }
    /* 优先级（从低到高）：& → 比较 → + - → * / → ^ → 正负号 → % */
    function expr() { return concatExpr(); }
    function concatExpr() {
      let v = cmpExpr();
      while (peek() && peek().t === "op" && peek().v === "&") {
        next();
        v = toText(v) + toText(cmpExpr());
      }
      return v;
    }
    function cmpExpr() {
      let v = addSub();
      while (peek() && peek().t === "op" && /^(=|<>|<=|>=|<|>)$/.test(peek().v)) {
        const op = next().v;
        v = cmpOp(op, v, addSub());
      }
      return v;
    }
    function addSub() {
      let v = mulDiv();
      while (peek() && peek().t === "op" && (peek().v === "+" || peek().v === "-")) {
        const op = next().v, r = mulDiv();
        v = op === "+" ? num(v) + num(r) : num(v) - num(r);
      }
      return v;
    }
    function mulDiv() {
      let v = power();
      while (peek() && peek().t === "op" && (peek().v === "*" || peek().v === "/")) {
        const op = next().v, r = power();
        v = op === "*" ? num(v) * num(r) : divOp(v, r);
      }
      return v;
    }
    /* 除以 0：Excel 是 #DIV/0! 错误值，不是 Infinity。
       以前算出 Infinity，显示成 #NUM!，而且 IFERROR 抓不到（它不是错误）。
       材料表里"数量 ÷ 单价"碰上单价没填就是这个局面，现在能写
       =IFERROR(G5/H5,0) 兜住了。 */
    function divOp(a, b) {
      const d = num(b);
      if (d === 0) throw new XErr("#DIV/0!", "除数为 0");
      return num(a) / d;
    }
    function power() {
      let v = unary();
      while (peek() && peek().t === "op" && peek().v === "^") { next(); v = Math.pow(num(v), num(unary())); }
      return v;
    }
    function unary() {
      if (peek() && peek().t === "op" && peek().v === "-") { next(); return -num(unary()); }
      if (peek() && peek().t === "op" && peek().v === "+") { next(); return unary(); }
      return pct();
    }
    /* 后缀百分号：50% = 0.5。可以连写（50%%），Excel 也这么干。 */
    function pct() {
      let v = atom();
      while (peek() && peek().t === "op" && peek().v === "%") { next(); v = num(v) / 100; }
      return v;
    }
    function atom() {
      const tk = next();
      if (!tk) throw new Error("公式意外结束");
      if (tk.t === "num") return tk.v;
      if (tk.t === "str") return tk.v;
      if (tk.t === "lp") { const v = expr(); expect("rp"); return v; }
      if (tk.t === "ref") return ctx.get(tk.sheet || ctx.sheet, tk.ref);
      if (tk.t === "range") return rangeVals(tk, ctx);
      if (tk.t === "func") return callFunc(tk.v);
      throw new Error("意外 token: " + JSON.stringify(tk));
    }
    /* 把"实参"切成 token 区间，先不求值。
       ★ 为什么要切区间：IF 必须惰性求值 —— =IF(A1=0,0,B1/A1) 在 A1 为 0 时
         不能去算 B1/A1。以前是三个参数全先求值再挑，等于每次都在算分母 0。
       ★ func token 自带左括号（tokenize 把 "SUM(" 合成一个 token），
         所以扫深度时遇到 func 也要 +1，否则 SUM 的右括号会被当成外层的。 */
    function scanArgs() {
      let depth = 0, i = p, start = p;
      const bounds = [];
      for (; i < toks.length; i++) {
        const t = toks[i];
        if (t.t === "func" || t.t === "lp") depth++;
        else if (t.t === "rp") { if (depth === 0) break; depth--; }
        else if (t.t === "comma" && depth === 0) { bounds.push([start, i]); start = i + 1; }
      }
      if (start < i) bounds.push([start, i]);
      /* 扫到末尾还没遇到右括号：括号不配对（以前 =SUM( 会被当成"零个参数"算成 0，
         于是坏公式能通过试算，把原来的值冲掉） */
      if (i >= toks.length) throw new XErr("#错误!", "括号不匹配，缺少右括号");
      p = i + 1;                      // 跳过右括号
      return bounds;
    }
    function callFunc(name) {
      const ranges = scanArgs();
      const argc = ranges.length;
      /* 求第 k 个参数（超出范围返回 undefined） */
      const ev = k => {
        if (k >= argc) return undefined;
        const r = ranges[k];
        const sub = makeParser(toks.slice(r[0], r[1]), ctx);
        const v = sub.result();
        if (!sub.done()) throw new XErr("#错误!", "公式有多余内容: " + name);
        return v;
      };
      /* 把所有参数求出来（按顺序），给普通函数用 */
      const all = () => { const a = []; for (let k = 0; k < argc; k++) a.push(ev(k)); return a; };
      switch (name) {
        case "IF": {
          const c = truthy(ev(0));
          if (c) return argc > 1 ? ev(1) : true;
          return argc > 2 ? ev(2) : false;
        }
        case "IFERROR": {
          try { return ev(0); }
          catch (e) { if (isErr(e)) return argc > 1 ? ev(1) : ""; throw e; }
        }
        case "SUM": {
          let s = 0;
          for (const a of all()) {
            /* ★ v1.18：直接传进来的 TRUE/FALSE 按 1/0 计（与 Excel 一致）。
               以前只认 number，IF(条件,1) 没写 else 会得到 true，SUM 直接忽略，
               合计默默少一截。区域里的布尔仍然忽略（Excel 也是这么算的）。 */
            if (Array.isArray(a)) a.forEach(x => { if (typeof x === "number") s += x; });
            else if (typeof a === "number") s += a;
            else if (typeof a === "boolean") s += a ? 1 : 0;
          }
          return s;
        }
        case "AVERAGE": {
          let s = 0, n = 0;
          for (const a of all()) {
            const add = x => { if (typeof x === "number") { s += x; n++; } };
            if (Array.isArray(a)) a.forEach(add); else add(a);
          }
          if (!n) throw new XErr("#DIV/0!", "AVERAGE 没有可计算的数字");
          return s / n;
        }
        case "MAX": case "MIN": {
          let best = name === "MAX" ? -Infinity : Infinity, found = false;
          for (const a of all()) {
            const take = x => { if (typeof x === "number") { found = true; best = name === "MAX" ? Math.max(best, x) : Math.min(best, x); } };
            if (Array.isArray(a)) a.forEach(take); else take(a);
          }
          return found ? best : 0;
        }
        case "COUNT": case "COUNTA": {
          let n = 0;
          for (const a of all()) {
            const take = x => {
              if (name === "COUNT") { if (typeof x === "number") n++; }
              else if (x !== null && x !== undefined && x !== "") n++;
            };
            if (Array.isArray(a)) a.forEach(take); else take(a);
          }
          return n;
        }
        case "AND": case "OR": {
          let acc = name === "AND";
          for (const a of all()) {
            const take = x => { const b = truthy(x); acc = name === "AND" ? (acc && b) : (acc || b); };
            if (Array.isArray(a)) a.forEach(take); else take(a);
          }
          return acc;
        }
        case "NOT": return !truthy(ev(0));
        case "ROUND": {
          const x = num(ev(0)), d = argc > 1 ? num(ev(1)) : 0;
          const f = Math.pow(10, d);
          /* Excel 的四舍五入是"远离零"：ROUND(-2.675,2) = -2.68。
             以前用 Math.round(x*f)/f，负数半值会朝 +∞ 靠（得 -2.67）；
             再叠加二进制误差（2.675 实际是 2.67499999…），结果对不上 Excel。
             这里先把 abs(x)*f 用 toPrecision(12) 抹掉二进制尾巴，再取整。 */
          const a = Math.abs(x) * f;
          const r = Math.round(Number(a.toPrecision(12)));
          const out = r / f;
          return x < 0 ? -out : out;
        }
        case "ABS": return Math.abs(num(ev(0)));
        case "INT": return Math.floor(num(ev(0)));
        case "ROUNDUP": {
          const x = num(ev(0)), d = argc > 1 ? num(ev(1)) : 0, f = Math.pow(10, d);
          const a = Math.abs(x) * f, r = Math.ceil(Number(a.toPrecision(12)));
          return (x < 0 ? -1 : 1) * (r / f);
        }
        case "ROUNDDOWN": {
          const x = num(ev(0)), d = argc > 1 ? num(ev(1)) : 0, f = Math.pow(10, d);
          const a = Math.abs(x) * f, r = Math.floor(Number(a.toPrecision(12)));
          return (x < 0 ? -1 : 1) * (r / f);
        }
        default: throw new XErr("#名称?", "不支持的函数: " + name);
      }
    }
    function expect(t) { const tk = next(); if (!tk || tk.t !== t) throw new Error("缺少 " + t); }
    return { done: () => p >= toks.length, result: expr };
  }

  /* ---------- 错误值 ----------
     Excel 里错误是"值"，会顺着引用一路传下去（A1=#DIV/0! → =A1+1 也是 #DIV/0!）。
     以前所有错误在 get() 里都被吞成 0 继续往下算，于是 SUM 少算一截、
     界面上还是一片正常数字 —— 用户根本看不出哪里错了。 */
  function XErr(code, msg) { this.code = code || "#错误!"; this.message = msg || this.code; }
  XErr.prototype.toString = function () { return this.code; };
  function isErr(v) { return v instanceof XErr; }

  function num(v) {
    if (isErr(v)) throw v;                 // 错误向下游传播
    /* 区域直接参与四则运算：Excel 走隐式交集，但这里几乎都是写错了。
       以前取首格（=A1:A9*2 变成 A1*2），错得悄无声息。 */
    if (Array.isArray(v)) throw new XErr("#值!", "区域不能直接参与四则运算，请用 SUM/COUNT 或改成单格引用");
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string") { const n = parseFloat(v); return isNaN(n) ? 0 : n; }
    if (v === null || v === undefined || v === "") return 0;
    return v;
  }
  /* 文本连接（& 运算符） */
  function toText(v) {
    if (isErr(v)) throw v;
    if (Array.isArray(v)) throw new XErr("#值!", "区域不能直接用 & 连接");
    if (v === null || v === undefined) return "";
    if (typeof v === "boolean") return v ? "TRUE" : "FALSE";
    if (typeof v === "number") return String(Math.round(v * 1e15) / 1e15);
    return String(v);
  }
  /* IF/AND/OR 用的真值判断（与 Excel 一致：非空文本为真，"FALSE" 为假） */
  function truthy(v) {
    if (isErr(v)) throw v;
    if (Array.isArray(v)) throw new XErr("#值!", "条件不能是区域");
    if (typeof v === "string") return v !== "" && v.toUpperCase() !== "FALSE";
    return !!v;
  }
  /* 比较：两边都能当数字就按数字比，否则按文本（不区分大小写） */
  function cmpNum(v) {
    if (typeof v === "number") return v;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string") {
      const t = v.trim();
      if (t === "") return null;
      const n = Number(t.replace(/,/g, ""));
      return isFinite(n) ? n : null;
    }
    return null;
  }
  function cmpOp(op, a, b) {
    if (isErr(a)) throw a;
    if (isErr(b)) throw b;
    if (Array.isArray(a) || Array.isArray(b)) throw new XErr("#值!", "区域不能直接用比较运算符");
    const na = cmpNum(a), nb = cmpNum(b);
    let x, y;
    if (na !== null && nb !== null) { x = na; y = nb; }
    else { x = String(a == null ? "" : a).toLowerCase(); y = String(b == null ? "" : b).toLowerCase(); }
    switch (op) {
      case "=": return x === y;
      case "<>": return x !== y;
      case ">": return x > y;
      case "<": return x < y;
      case ">=": return x >= y;
      case "<=": return x <= y;
    }
    throw new XErr("#错误!", "不认识的比较运算符 " + op);
  }
  function rangeVals(tk, ctx) {
    const A = parseRef(tk.a), B = parseRef(tk.b);
    if (!A || !B) throw new Error("区域错误 " + tk.a + ":" + tk.b);
    const out = [];
    const sheet = tk.sheet || ctx.sheet;
    for (let r = Math.min(A.row, B.row); r <= Math.max(A.row, B.row); r++)
      for (let c = Math.min(A.col, B.col); c <= Math.max(A.col, B.col); c++)
        out.push(ctx.get(sheet, numToCol(c) + r));
    return out;
  }

  // ---------- 工作簿求值器 ----------
  // workbook: { [sheetName]: { cells: {A1:{v,f,t}}, merges:[...] } }
  // options: { transform: (formula)=>formula }  可选：整体改写公式（备用，当前没人设）
  function createEngine(workbook, options) {
    options = options || {};
    const memo = new Map();       // key: sheet|A1 -> {ok:bool, val}
    const visiting = new Set();   // 循环检测
    const tokCache = new Map();   // 公式文本 -> tokens（纯函数，可安全复用）
    /* 反向依赖图：被读的格子 key -> 直接读它的公式 key 集合。
       改动某格时，只要顺着这张图向下游扩散，就能只重算受影响的公式。 */
    const dependents = new Map();
    /* 正图的反向索引：consumer key -> 它读过的 source key 集合。
       只为 unlinkConsumer 服务（清边时不必扫全图），见 unlinkConsumer 注释。 */
    const consSources = new Map();
    let evalStack = [];           // 当前正在求值的公式 key 栈（栈顶 = 正在算的格）
    let warmed = false;           // 是否已整体预热（依赖图是否完整）
    let warmQueue = null;         // 分片预热的待办清单 [sheet, ref, sheet, ref, ...]
    let warmPos = 0;
    let transformFn = options.transform || null;

    function cellOf(sheet, ref) {
      const ws = workbook[sheet];
      return ws && ws.cells[ref] || null;
    }
    function tokenizeCached(f) {
      let t = tokCache.get(f);
      if (!t) { t = tokenize(f); tokCache.set(f, t); }
      return t;
    }
    const refKey = (sheet, ref) => sheet + "|" + ref;
    /* 记录一条「consumer 读了 source」的边 */
    function link(source, consumer) {
      if (!consumer || source === consumer) return;
      let s = dependents.get(source);
      if (!s) { s = new Set(); dependents.set(source, s); }
      s.add(consumer);
      /* 同时记反向索引（consumer -> 它读过的 source），给 unlinkConsumer 用 */
      let bs = consSources.get(consumer);
      if (!bs) { bs = new Set(); consSources.set(consumer, bs); }
      bs.add(source);
    }
    /* 清掉某个 consumer 的全部旧出边（重算前调用，避免越积越多）。
       ★ 性能关键：以前用 dependents.forEach 遍历【整张依赖图】来找这个 consumer 的边，
         3 万格的表上依赖图有上万条 key，预热几千个公式格就退化成 O(n²)（实测 247ms）。
         现在靠 consSources 反向索引，只走这个 consumer 自己的出边（通常 < 20 条），
         没记过边的 consumer 直接返回 —— 预热阶段就是这种，开销接近 0。 */
    function unlinkConsumer(consumer) {
      const srcs = consSources.get(consumer);
      if (!srcs) return;
      srcs.forEach(src => {
        const s = dependents.get(src);
        if (s) { s.delete(consumer); if (s.size === 0) dependents.delete(src); }
      });
      consSources.delete(consumer);
    }
    /* 整体清空依赖图（两张表必须一起清，否则正反索引会不一致） */
    function clearAllLinks() { dependents.clear(); consSources.clear(); }
    /* 只清掉某个 source 的全部入边（它已失效，所有下游引用作废） */
    function clearSource(src) {
      const s = dependents.get(src);
      if (!s) return;
      s.forEach(cons => {
        const bs = consSources.get(cons);
        if (bs) { bs.delete(src); if (bs.size === 0) consSources.delete(cons); }
      });
      dependents.delete(src);
    }

    /* getRaw：公式求值时用，错误会 throw 出去（于是下游格子跟着变成错误）；
       get：给界面/导出用，永远返回一个能显示的值（出错按 0 显示，
            由 hasError 单独判断要不要画 #错误!）。
       ★ 以前只有一个 get，错误一律吞成 0，下游公式就成了"静默少算"。 */
    function getRaw(sheet, ref) {
      const key = refKey(sheet, ref);
      const m = memo.get(key);
      if (m) {
        /* 命中缓存时也要记边：栈顶的公式依赖了这个格 */
        if (evalStack.length) link(key, evalStack[evalStack.length - 1]);
        if (!m.ok) throw (m.errObj || new XErr("#错误!", m.err || ""));
        return m.val;
      }
      if (visiting.has(key)) throw new XErr("#循环!", "循环引用：" + sheet + "!" + ref);
      const c = cellOf(sheet, ref);
      let val = 0;
      if (c) {
        if (c.f !== undefined) {
          /* 首次计算：先把边记到父节点（调用者），再把当前格压栈 */
          if (evalStack.length) link(key, evalStack[evalStack.length - 1]);
          visiting.add(key);
          unlinkConsumer(key);
          evalStack.push(key);
          try {
            const f = transformFn ? transformFn(c.f) : c.f;
            const toks = tokenizeCached(f);
            const p = makeParser(toks, { sheet: sheet, get: getRaw });
            const v = p.result();
            if (!p.done()) throw new XErr("#错误!", "公式有多余内容: " + f);
            val = typeof v === "number" ? v : (v === "" ? 0 : v);
            memo.set(key, { ok: true, val: val });
          } catch (e) {
            const xe = isErr(e) ? e : new XErr("#错误!", (e && e.message) || String(e));
            memo.set(key, { ok: false, val: 0, err: xe.code, errObj: xe });
            /* ★ 必须抛出去：错误要沿着引用链往下游传。
               只记进 memo 然后 return 0 的话，引用它的格子拿到的就是 0 ——
               上层 SUM 少算一截，界面上却一片正常数字。 */
            throw xe;
          } finally {
            evalStack.pop();
            visiting.delete(key);
          }
        } else {
          if (evalStack.length) link(key, evalStack[evalStack.length - 1]);
          val = c.v;
          memo.set(key, { ok: true, val: val });
        }
      } else {
        /* 空白格（数据里根本没有这个 cell）：也必须记边。
           否则用户往空白格里填值时，下游公式找不到依赖关系、不会重算。 */
        if (evalStack.length) link(key, evalStack[evalStack.length - 1]);
      }
      return val;
    }
    function get(sheet, ref) {
      try { return getRaw(sheet, ref); }
      catch (e) { return 0; }
    }

    /* 精准失效：只清掉直接/间接依赖这个格子的公式，其余保留缓存。
       依赖图不完整时（例如新插入的公式）退化为全清，保证结果正确。 */
    /* 精准失效：从 target 顺着依赖图向下游扩散，只清掉受影响的公式；
       其余格子保留缓存，所以改一个输入格不再引发全表重算。 */
    function invalidateKey(target) {
      if (!target) { memo.clear(); clearAllLinks(); warmed = false; warmQueue = null; return; }
      const doomed = new Set();
      const queue = [target];
      let guard = 0;
      while (queue.length && guard++ < 200000) {
        const k = queue.pop();
        const set = dependents.get(k);
        if (!set) continue;
        set.forEach(c => { if (!doomed.has(c)) { doomed.add(c); queue.push(c); } });
      }
      memo.delete(target);
      doomed.forEach(k => { memo.delete(k); unlinkConsumer(k); });
      clearSource(target);
      return doomed.size;
    }

    return {
      get: get,
      evaluateSheet: function (sheetName) {
        const ws = workbook[sheetName];
        const out = {};
        if (!ws) return out;
        for (const ref in ws.cells) {
          if (ws.cells[ref].f !== undefined) out[ref] = get(sheetName, ref);
        }
        return out;
      },
      invalidate: function (sheet, ref) {
        if (sheet && ref) return invalidateKey(refKey(sheet, ref));
        memo.clear(); clearAllLinks(); warmed = false; warmQueue = null;
      },
      /* 查询：改某个格子会波及哪些公式（含间接），返回 ["sheet|A1", ...]。
         不修改缓存，供界面做增量刷新。 */
      affectedBy: function (sheet, ref) {
        const start = refKey(sheet, ref);
        const out = [], seen = new Set(), q = [start];
        let guard = 0;
        while (q.length && guard++ < 200000) {
          const k = q.pop();
          const set = dependents.get(k);
          if (!set) continue;
          set.forEach(c => { if (!seen.has(c)) { seen.add(c); out.push(c); q.push(c); } });
        }
        return out;
      },
      /* 切换公式整体变换：必须整体重算 */
      setTransform: function (fn) { transformFn = fn; memo.clear(); clearAllLinks(); warmed = false; warmQueue = null; },
      /* 预热：把整本工作簿的公式都算一遍，顺便把依赖图建全 */
      warmUp: function () {
        warmQueue = null;
        for (const s in workbook) {
          const ws = workbook[s];
          if (!ws || !ws.cells) continue;
          for (const ref in ws.cells) if (ws.cells[ref].f !== undefined) get(s, ref);
        }
        warmed = true;
      },
      /* 分片预热：每次只算 timeBudget 毫秒，算完返回 false（还有剩余），
         全部算完返回 true。避免一次占住主线程近 1 秒导致界面卡顿。 */
      warmUpChunk: function (timeBudget) {
        if (warmed) { warmQueue = null; return true; }
        if (!warmQueue) {
          warmQueue = [];
          for (const s in workbook) {
            const ws = workbook[s];
            if (!ws || !ws.cells) continue;
            for (const ref in ws.cells) if (ws.cells[ref].f !== undefined) warmQueue.push(s, ref);
          }
          warmPos = 0;
        }
        const t0 = (typeof performance !== "undefined" ? performance.now() : Date.now());
        const budget = timeBudget || 12;
        while (warmPos < warmQueue.length) {
          get(warmQueue[warmPos], warmQueue[warmPos + 1]);
          warmPos += 2;
          if ((warmPos & 63) === 0) {
            const now = (typeof performance !== "undefined" ? performance.now() : Date.now());
            if (now - t0 > budget) return false;
          }
        }
        warmQueue = null;
        warmed = true;
        return true;
      },
      /* 还需要预热多少条公式（供界面显示进度/判断） */
      warmPending: function () {
        if (warmed) return 0;
        return warmQueue ? (warmQueue.length - warmPos) / 2 : -1;
      },
      /* 依赖图是否已建全（未预热时 affectedBy 结果不全，调用方应回退到全量重算） */
      isWarm: function () { return warmed; },
      /* 该格的公式是否求值失败（用于界面显示 #错误 而不是误导性的 0） */
      /* 错误码：给界面区分"循环引用"和一般错误用（都是 #错误! 太笼统） */
      errCode: function (sheet, ref) {
        try { getRaw(sheet, ref); } catch (e) { return isErr(e) ? e.code : "#错误!"; }
        const m = memo.get(sheet + "|" + ref);
        return (m && !m.ok) ? (m.err || "#错误!") : "";
      },
      hasError: function (sheet, ref) {
        const m = memo.get(refKey(sheet, ref));
        return !!(m && m.err);
      },
      errText: function (sheet, ref) {
        const m = memo.get(refKey(sheet, ref));
        return m && m.err ? m.err : "";
      },
      stats: function () { return { memo: memo.size, dependents: dependents.size, toks: tokCache.size }; },
      errorCells: function () {
        const errs = [];
        memo.forEach((m, k) => { if (m.err) errs.push({ key: k, err: m.err }); });
        return errs;
      }
    };
  }

  return { createEngine: createEngine, tokenize: tokenize, colToNum: colToNum, numToCol: numToCol, parseRef: parseRef };
});
