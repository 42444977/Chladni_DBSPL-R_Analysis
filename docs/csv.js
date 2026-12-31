/* csv.js：CSV 匯入匯出。欄位名稱沿用 Python 版，兩邊的檔案可以互通。 */
(function (root) {
  "use strict";
  // [內部欄位, 匯出標題, 小數位, 匯入時也認得的名稱]
  const COLS = [
    ["t", "時間", null, ["time"]],
    ["f", "目標頻率 (Hz)", 1, ["目標頻率", "目標(Hz)", "目標", "target", "設定頻率"]],
    ["top", "主峰頻率 (Hz)", 2, ["主峰頻率", "主峰(Hz)", "主峰", "程式內頻率(Hz)"]],
    ["db", "dBSPL", 1, ["db", "聲壓", "聲壓位準"]],
    ["nb", "窄頻音量 (dB)", 1, ["窄頻音量"]],
    ["r", "電阻 R (Ω)", 4, ["電阻 R", "電阻", "R(Ω)", "R"]],
    ["v", "電壓 Vdc (V)", 4, ["Vdc (V)", "電壓", "vdc"]],
    ["i", "電流 Idc (mA)", 3, ["電流", "Idc (mA)", "idc"]],
    ["p", "功率 P (mW)", 2, ["P (mW)", "功率"]],
    ["di", "ΔI (mA)", 3, ["ΔI"]],
    ["dp", "ΔP (mW)", 2, ["ΔP"]],
    ["iac", "漣波 Iac (mA)", 3, ["Iac (mA)", "漣波"]],
    ["ripple", "漣波比 (%)", 2, ["漣波比"]],
    ["fs", "取樣率 (Hz)", 0, ["取樣率"]],
    ["off", "歸零偏移 (mA)", 3, ["歸零偏移"]],
    ["n", "合併筆數", 0, ["筆數", "N"]],
    ["type", "類型", null, []],
    ["clip", "爆音", null, []],
    ["mat", "材質", null, []],
    ["side", "邊長 (cm)", null, []],
    ["thick", "厚度 (mm)", null, []],
  ];
  const TYPE = { coarse: "粗掃", fine: "細掃", manual: "手動" };
  const NULLS = new Set(["", "n/a", "na", "nan", "none", "-", "—", "--"]);
  const norm = (s) => String(s).replace(/[\s\u3000\ufeff]/g, "").toLowerCase();
  const num = (s) => {
    if (s == null) return null;
    const t = String(s).trim();
    if (NULLS.has(t.toLowerCase())) return null;
    const v = Number(t.replace(/,/g, ""));
    return Number.isFinite(v) ? v : null;
  };
  // 開頭是 = + - @ 的文字會被 Excel 當公式，前面補單引號
  const quote = (s) => {
    s = String(s ?? "");
    if (/^[=+\-@\t]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  };

  function parseRows(text) {
    const rows = []; let row = [], cell = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
        else cell += c;
      } else if (c === '"') q = true;
      else if (c === ",") { row.push(cell); cell = ""; }
      else if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cell); rows.push(row); row = []; cell = "";
      } else cell += c;
    }
    if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
    return rows;
  }

  function decode(buf) {
    for (const enc of ["utf-8", "big5"]) {
      try { return new TextDecoder(enc, { fatal: true }).decode(buf); } catch (e) { /* 換下一個編碼 */ }
    }
    throw new Error("讀不出文字編碼，請用 Excel 另存成「CSV UTF-8」再試。");
  }

  function parse(text) {
    const rows = parseRows(text.replace(/^\ufeff/, ""));
    if (!rows.length) throw new Error("檔案是空的。");
    const head = rows[0].map(norm), at = {};
    for (const [key, title, , alias] of COLS) {
      for (const name of [title, ...alias]) {
        const k = head.indexOf(norm(name));
        if (k >= 0) { at[key] = k; break; }
      }
    }
    if (at.f == null && at.top == null) throw new Error("找不到頻率欄位（目標頻率或主峰頻率）。");
    if (at.db == null && at.nb == null) throw new Error("找不到音量欄位（dBSPL）。");
    const out = [];
    for (const r of rows.slice(1)) {
      const g = (k) => (at[k] == null ? null : num(r[at[k]]));
      const f = g("f") ?? g("top");
      const db = g("db"), nb = g("nb");
      if (f == null || (db == null && nb == null)) continue;
      const rec = { t: at.t == null ? "" : String(r[at.t] ?? "").trim(), f, top: g("top"), db, nb,
        type: "coarse", clip: at.clip != null && String(r[at.clip]).trim() === "是" };
      const ty = at.type == null ? "" : String(r[at.type] ?? "").trim();
      for (const k in TYPE) if (TYPE[k] === ty) rec.type = k;
      for (const k of ["r", "v", "i", "p", "di", "dp", "iac", "ripple", "fs", "off"]) rec[k] = g(k);
      for (const k of ["mat", "side", "thick"]) rec[k] = at[k] == null ? "" : String(r[at[k]] ?? "").trim();
      out.push(rec);
    }
    if (!out.length) throw new Error("檔案裡沒有可用的數據列。");
    return out;
  }

  function stringify(records) {
    const lines = [COLS.map((c) => quote(c[1])).join(",")];
    for (const r of records) {
      lines.push(COLS.map(([k, , d]) => {
        if (k === "type") return TYPE[r.type] || "";
        if (k === "clip") return r.clip ? "是" : "";
        if (k === "n") return r.n || 1;
        const v = r[k];
        return v == null ? "" : d == null ? quote(v) : Number(v).toFixed(d);
      }).join(","));
    }
    return "\ufeff" + lines.join("\r\n") + "\r\n";
  }

  const api = { parse, stringify, decode, quote, TYPE };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CSV = api;
})(typeof self !== "undefined" ? self : this);
