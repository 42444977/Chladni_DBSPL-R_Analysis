/* app.js：畫面、發聲、收音、掃頻 */
"use strict";
const $ = (id) => document.getElementById(id);
const C = { ink: "#14213d", muted: "#54617a", line: "#dfe5ed", blue: "#2857c4", amber: "#e08a1e", steel: "#8b96aa" };
const KEY = "chladni.v1", CLIP = 0.985, SNAP_PX = 24;

const S = {
  narrow: false, marks: false,
  pick: null, sweeping: null, playing: false,
  meter: null, elec: null, base: null,
  sheets: [], cur: 0,
};
/* 一頁一塊板子。S.records、S.found、S.fine 一律指向目前這一頁：
 * records 掃頻數據；found 共振頻率表 {f, y, note}；fine 最近一次細掃；plate 板子規格 */
const newSheet = (name) => ({ name, plate: { mat: "", side: "", thick: "" }, records: [], found: [], fine: null });
const sheet = () => S.sheets[S.cur];
for (const k of ["records", "found", "fine"]) Object.defineProperty(S, k, { get: () => sheet()[k], set: (v) => { sheet()[k] = v; } });
S.sheets.push(newSheet("板子 1"));

/* ───────── 小工具 ───────── */
const num = (id, d) => { const v = parseFloat($(id).value); return Number.isFinite(v) ? v : d; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const fmt = (v, d = 1) => (v == null || !Number.isFinite(v) ? "--" : v.toFixed(d));
const hz = (f) => String(+(+f).toFixed(1));
const mmss = (s) => (s < 60 ? `${Math.max(1, Math.round(s))} 秒` : `${Math.floor(s / 60)} 分 ${Math.round(s % 60)} 秒`).replace(" 60 秒", " 59 秒");
const now = () => new Date().toTimeString().slice(0, 8);
const freqNow = () => clamp(num("freq", 440), 20, 20000);
/** 目前模式要用的音量；沒有窄頻資料的舊檔會退回全頻 */
const levelOf = (r) => (S.narrow ? r.nb ?? r.db : r.db ?? r.nb);

/** 右下角的短訊息，只在有事情要說的時候出現 */
function say(text, bad = false, ms = 7000) {
  const el = $("toast"); el.textContent = text; el.classList.toggle("bad", bad); el.hidden = false;
  clearTimeout(say.t); say.t = setTimeout(() => (el.hidden = true), ms);
}
function ask(title, text, buttons) {
  const d = $("dlg"); $("dlgT").textContent = title; $("dlgP").textContent = text; $("dlgB").replaceChildren();
  return new Promise((res) => {
    let answer = null;
    for (const [label, value, kind] of buttons) {
      const b = document.createElement("button"); b.className = "btn " + (kind || ""); b.textContent = label;
      b.onclick = () => { answer = value; d.close(); }; $("dlgB").append(b);
    }
    d.onclose = () => res(answer); d.showModal();
  });
}
function download(name, text) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const stamp = () => { const d = new Date(), p = (n) => String(n).padStart(2, "0"); return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`; };

/* ───────── 聲音 ───────── */
const Audio = {
  ctx: null, osc: null, gain: null, analyser: null, stream: null, mic: false, buf: null,
  async ensure() {
    if (!this.ctx) {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)();
      this.gain = this.ctx.createGain(); this.gain.gain.value = 0; this.gain.connect(this.ctx.destination);
      this.osc = this.ctx.createOscillator(); this.osc.frequency.value = freqNow(); this.osc.connect(this.gain); this.osc.start();
      this.analyser = this.ctx.createAnalyser(); this.analyser.fftSize = DSP.FFT_SIZE;
      const mute = this.ctx.createGain(); mute.gain.value = 0; this.analyser.connect(mute).connect(this.ctx.destination);
      this.buf = new Float32Array(DSP.FFT_SIZE);
      await this.setOut($("outDev").value);
    }
    if (this.ctx.state !== "running") await this.ctx.resume();
  },
  async openMic() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) throw new Error("這個瀏覽器不能用麥克風，請改用最新版 Chrome、Edge 或 Safari，並確認網址是 https 開頭。");
    this.closeMic();
    try { if (navigator.audioSession) navigator.audioSession.type = "play-and-record"; } catch (e) { /* 只有 iOS 需要 */ }
    const id = $("inDev").value;
    const audio = { echoCancellation: false, noiseSuppression: false, autoGainControl: false };
    if (id) audio.deviceId = { exact: id };
    const stream = await navigator.mediaDevices.getUserMedia({ audio });
    await this.ensure();
    this.stream = stream; this.src = this.ctx.createMediaStreamSource(stream); this.src.connect(this.analyser);
    this.mic = true; this.openedAt = performance.now();
    const track = stream.getAudioTracks()[0], st = track.getSettings ? track.getSettings() : {};
    track.onended = () => { this.closeMic(); if (S.sweeping) S.sweeping.cancel = true; say("麥克風中斷了，請檢查接線後重新開啟。", true); refresh(); };
    return [st.echoCancellation && "回音消除", st.noiseSuppression && "降噪", st.autoGainControl && "自動增益"].filter(Boolean);
  },
  closeMic() {
    if (this.stream) this.stream.getTracks().forEach((t) => { t.onended = null; t.stop(); });
    if (this.src) this.src.disconnect();
    this.stream = this.src = null; this.mic = false;
  },
  setFreq(f) { if (this.osc) this.osc.frequency.setValueAtTime(f, this.ctx.currentTime); },
  setGain() {
    if (!this.gain) return;
    const g = S.playing ? num("vol", 30) / 100 : 0;
    this.gain.gain.cancelScheduledValues(this.ctx.currentTime);
    this.gain.gain.setTargetAtTime(g, this.ctx.currentTime, 0.015);
  },
  async setOut(id) {
    if (this.ctx && this.ctx.setSinkId) { try { await this.ctx.setSinkId(id || ""); } catch (e) { say("切換輸出裝置失敗，改用系統預設。", true); $("outDev").value = ""; } }
  },
  /** 讀取最近一段聲音並分析 */
  read(f) {
    this.analyser.getFloatTimeDomainData(this.buf);
    const x = this.buf, sr = this.ctx.sampleRate, mag = DSP.spectrum(x), df = sr / DSP.FFT_SIZE;
    return { mag, df, db: DSP.fullBandDb(x), nb: DSP.narrowBandDb(x, sr, f), clip: DSP.maxAbs(x) >= CLIP };
  },
};
async function play(on) {
  if (on) { try { await Audio.ensure(); } catch (e) { say("無法播放聲音：" + e.message, true); return; } Audio.setFreq(freqNow()); }
  S.playing = on; Audio.setGain();
  $("play").textContent = on ? "停止" : "播放"; $("play").classList.toggle("stop", on);
}
function setFreq(f, fromInput) {
  f = clamp(Math.round(f * 10) / 10, 20, 20000);
  if (!fromInput) $("freq").value = hz(f);
  Audio.setFreq(f); $("cRuler").setAttribute("aria-valuenow", f); narrowLabel(); draw();
}
async function listDevices() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) return;
  const all = await navigator.mediaDevices.enumerateDevices();
  for (const [id, kind, name] of [["inDev", "audioinput", "麥克風"], ["outDev", "audiooutput", "輸出"]]) {
    const sel = $(id), old = sel.value; sel.replaceChildren(new Option("系統預設", ""));
    all.filter((d) => d.kind === kind && d.deviceId && d.deviceId !== "default").forEach((d, i) => sel.add(new Option(d.label || `${name} ${i + 1}`, d.deviceId)));
    sel.value = [...sel.options].some((o) => o.value === old) ? old : "";
  }
  $("outWrap").hidden = !("setSinkId" in (window.AudioContext || {}).prototype);
}
async function toggleMic() {
  if (Audio.mic) { if (S.sweeping) stopSweep(); Audio.closeMic(); refresh(); return; }
  $("mic").disabled = true;
  try {
    const on = await Audio.openMic(); await listDevices();
    if (on.length) say(`這個瀏覽器關不掉「${on.join("、")}」，音量可能不準，建議改用電腦版 Chrome 或 Edge。`, true, 12000);
  } catch (e) {
    const m = { NotAllowedError: "麥克風被擋住了。請按網址列旁的圖示，把麥克風改成「允許」，再試一次。", NotFoundError: "找不到麥克風，請確認已經接上。", NotReadableError: "麥克風正被其他程式使用，請先關掉那個程式。", OverconstrainedError: "找不到剛才選的麥克風，請在「聲音設定」重新選擇。" };
    say(m[e.name] || e.message, true, 12000);
  }
  $("mic").disabled = false; refresh();
}

/* ───────── 掃頻 ───────── */
function plan() {
  const a = num("sStart", NaN), b = num("sEnd", NaN), st = num("sStep", NaN), d = num("sDwell", NaN);
  if (![a, b, st, d].every(Number.isFinite)) return { err: "有欄位還沒填。" };
  if (Math.min(a, b) < 20 || Math.max(a, b) > 20000) return { err: "頻率要在 20 到 20000 Hz 之間。" };
  if (st < 0.1) return { err: "間隔至少 0.1 Hz。" };
  if (Math.abs(b - a) / st > 5000) return { err: "點數太多，請把間隔加大。" };
  if (d < 0.6) return { err: "每點至少停留 0.6 秒，聲音才來得及穩定。" };
  return { freqs: DSP.freqList(a, b, st), a, b };
}
const pointSec = () => Math.max(clamp(num("sDwell", 1.2), 0.6, 30), S.meter ? num("mWin", 500) / 1000 + 0.5 : 0);
function sweepInfo() {
  const p = plan(), el = $("sInfo"); el.classList.toggle("bad", !!p.err);
  el.textContent = p.err || `${p.freqs.length} 點，約 ${mmss(p.freqs.length * pointSec())}${p.a > p.b ? "，由高往低" : ""}`;
  if (!S.sweeping) $("sweep").disabled = !!p.err;
}
async function startSweep() {
  if (S.sweeping) return stopSweep();
  const p = plan(); if (p.err) return;
  if (!Audio.mic) { await toggleMic(); if (!Audio.mic) return; }
  if (S.records.some((r) => r.type !== "manual")) {
    const a = await ask("已經有掃頻數據", `「${sheet().name}」已經掃過了。換了板子請開新的一頁；同一塊板子可以加進現有曲線（相同頻率取平均），或清掉這一頁重來（共振頻率表也會清空）。`, [["開新的一頁", "sheet", "primary"], ["加進現有曲線", "add"], ["清掉重來", "new"], ["取消", null]]);
    if (!a) return; if (a === "new") clearAll(); if (a === "sheet") addSheet();
  }
  await run(p.freqs, "coarse");
}
async function startFine(f0) {
  if (S.sweeping) return;
  if (!Audio.mic) { await toggleMic(); if (!Audio.mic) return; }
  const span = clamp(num("fSpan", 10), 1, 100), step = clamp(num("fStep", 1), 0.1, 10);
  f0 = Math.round(f0 * 10) / 10;
  await run(DSP.freqList(Math.max(20, f0 - span), Math.min(20000, f0 + span), step), "fine");
}
function stopSweep() { if (S.sweeping) { S.sweeping.cancel = true; if (S.sweeping.wake) S.sweeping.wake(); } }

async function run(freqs, type) {
  const job = (S.sweeping = { type, cancel: false }), wasFreq = freqNow();
  const sleep = (ms) => new Promise((r) => { const t = setTimeout(r, Math.max(0, ms)); job.wake = () => { clearTimeout(t); r(); }; });
  let lock = null; try { lock = await navigator.wakeLock.request("screen"); } catch (e) { /* 不支援就算了 */ }
  let done = 0, noisy = 0, clipped = 0, meterFail = 0, hidden = false;
  const onHide = () => { if (document.hidden) hidden = true; }; document.addEventListener("visibilitychange", onHide);
  if (type === "fine") S.fine = { rows: [], total: freqs };
  S.pick = null; refresh(); $("prog").hidden = false;
  try {
    setFreq(freqs[0]); await play(true); await sleep(800);          // 剛發聲時有衝擊聲，先等它過去
    for (const f of freqs) {
      if (job.cancel) break;
      const t0 = performance.now(); setFreq(f);
      const left = (freqs.length - done) * pointSec();
      $("progText").textContent = `${hz(f)} Hz，第 ${done + 1} / ${freqs.length} 點，剩約 ${mmss(left)}`;
      let elec = null;
      if (S.meter) {
        const win = num("mWin", 500);
        await sleep(pointSec() * 1000 - win - 60); if (job.cancel) break;
        try { elec = await S.meter.measure(win); S.elec = elec; meterFail = 0; } catch (e) { if (++meterFail === 3) say("連續三點讀不到 Arduino，這次只記錄聲音。", true); }
      }
      while (!job.cancel) {                    // 每一輪都重讀停留秒數，現場可以邊掃邊調
        const rest = pointSec() * 1000 - (performance.now() - t0);
        if (rest <= 0) break; await sleep(Math.min(rest, 200));
      }
      if (job.cancel || !Audio.mic) break;
      const rec = capture(f, type, elec);
      if (rec.top != null && Math.abs(rec.top - f) > 6) noisy++;
      if (rec.clip) clipped++;
      S.records.push(rec); if (type === "fine") S.fine.rows.push(rec);
      done++; $("progBar").style.width = (100 * done) / freqs.length + "%"; dirty(); draw();
    }
  } finally {
    document.removeEventListener("visibilitychange", onHide);
    if (lock) lock.release().catch(() => {});
    await play(false); S.sweeping = null; $("prog").hidden = true; $("progBar").style.width = 0; setFreq(wasFreq);
  }
  const name = type === "fine" ? "細掃" : "掃頻", full = done === freqs.length;
  let fineMsg = null;
  if (type === "fine") { if (S.fine.rows.length > 2) fineMsg = finishFine(); else S.fine = null; }
  let msg = full ? `${name}完成，共 ${done} 點。` : `${name}已停止，記錄了 ${done} 點。`, bad = false;
  if (fineMsg) { msg += fineMsg.text; bad = fineMsg.bad; }
  if (clipped) { msg += `有 ${clipped} 點爆音，峰頂被削平了，請調小音量再掃一次。`; bad = true; }
  else if (hidden && done) { msg += "過程中切換過分頁，部分數據可能不準。"; bad = true; }
  else if (noisy > Math.max(2, done * 0.1)) msg += `有 ${noisy} 點的環境聲比板子還大聲${S.narrow ? "，已用窄頻排除大部分" : "，可以開「窄頻模式」看看"}。`;
  if (done) say(msg, bad, 12000);
  if (full && type === "coarse" && $("autoSave").checked) exportData();
  refresh();
}
function capture(f, type, elec) {
  const a = Audio.read(f), e = elec || {}, b = S.base;
  return { t: now(), f, db: a.db, nb: a.nb, top: DSP.strongest(a.mag, a.df, 50, Math.max(4000, f * 1.5)), clip: a.clip, type,
    r: e.r ?? null, v: e.vdc ?? null, i: e.idc ?? null, p: e.p ?? null, di: b && e.idc != null ? e.idc - b.idc : null, dp: b && e.p != null ? e.p - b.p : null,
    iac: e.iac ?? null, ripple: e.ripple ?? null, fs: e.fs ?? null, off: e.off ?? null };
}
const fineTop = () => DSP.finePeak(S.fine.rows.map((r) => ({ f: r.f, y: levelOf(r) })));
/** 細掃結束：找峰頂並列入共振頻率表，回傳要告訴使用者的話 */
function finishFine() {
  S.fine = { rows: [...S.fine.rows].sort((a, b) => a.f - b.f) };
  const t = (S.fine.top = fineTop()), f = t.f.toFixed(1), near = S.found.find((x) => x.f != null && Math.abs(x.f - t.f) < 1.5);
  if (t.edge && !t.inner && near) return { text: `最高點在範圍邊緣（${f} Hz），表裡已經有 ${hz(near.f)} Hz，沒有重複列入。`, bad: false };
  addFound(t.f, t.y);
  if (!t.edge) return { text: `${f} Hz 已列入共振頻率表。`, bad: false };
  return t.inner ? { text: `範圍邊緣有更大聲的點，可能是雜訊；已列入中間的峰 ${f} Hz，請看細掃圖確認。`, bad: true }
    : { text: `已列入 ${f} Hz，但它在範圍邊緣，真正的峰可能還在外面，建議從這裡再細掃一次。`, bad: true };
}
function addFound(f, y) {
  f = Math.round(f * 10) / 10;
  const old = S.found.find((x) => x.f != null && Math.abs(x.f - f) < 1.5);
  if (old) { old.f = f; old.y = y; } else S.found.push({ f, y, note: "" });
  sortFound(); renderFound(); save();
}
/** 依頻率排序，還沒填頻率的列放最後 */
function sortFound() { S.found.sort((a, b) => (a.f ?? Infinity) - (b.f ?? Infinity) || 0); }

/* ───────── 數據 ───────── */
let mergedCache = null;
function dirty() { mergedCache = null; save(); clearTimeout(dirty.t); dirty.t = setTimeout(renderTable, 150); }
/** 依頻率排序，相同頻率（0.1 Hz 內）取平均，與 Python 版相同 */
function merged() {
  if (mergedCache) return mergedCache;
  const g = new Map();
  for (const r of S.records) { const k = Math.round(r.f * 10) / 10; (g.get(k) || g.set(k, []).get(k)).push(r); }
  mergedCache = [...g.keys()].sort((a, b) => a - b).map((k) => {
    const rs = g.get(k); if (rs.length === 1) return { ...rs[0], f: k, n: 1 };
    const o = { ...rs[rs.length - 1], f: k, n: rs.length, clip: rs.some((r) => r.clip) };
    for (const key of ["top", "db", "nb", "r", "v", "i", "p", "di", "dp", "iac", "ripple", "fs", "off"]) {
      const v = rs.map((r) => r[key]).filter((x) => x != null); o[key] = v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    }
    return o;
  });
  return mergedCache;
}
function clearAll() { S.records = []; S.found = []; S.fine = null; S.pick = null; mergedCache = null; renderFound(); dirty(); refresh(); }
/** 目前填的板子規格 */
const PLATE = { mat: "pMat", side: "pSide", thick: "pThick" };
const plateSpec = () => sheet().plate;
function plateTag() {
  const p = plateSpec();
  return [S.sheets.length > 1 && sheet().name, p.mat, p.side && p.side + "cm", p.thick && p.thick + "mm"].filter(Boolean).join("_").replace(/[^\p{L}\p{N}._-]+/gu, "");
}
/** 確定後規格收成一行文字，按「修改」再打開欄位 */
const hasSpec = () => Object.values(plateSpec()).some(Boolean);
function renderPlate() {
  const p = plateSpec(), fixed = !!sheet().fixed && hasSpec();
  for (const k in PLATE) $(PLATE[k]).value = p[k] || "";
  $("plateVal").textContent = [p.mat, p.side && `邊長 ${p.side} cm`, p.thick && `厚度 ${p.thick} mm`].filter(Boolean).join("，");
  $("plateText").hidden = !fixed; $("plateForm").hidden = fixed; $("plateOk").disabled = !hasSpec();
}
function fixPlate(on) { if (on && !hasSpec()) return; sheet().fixed = on; renderPlate(); save(); $(on ? "plateEdit" : "pMat").focus(); }
/* ── 分頁 ── */
function showSheet(i) {
  S.cur = clamp(i, 0, S.sheets.length - 1); S.pick = null; mergedCache = null;
  renderPlate(); renderFound(); renderTabs(); dirty(); refresh();
}
function addSheet() {
  let n = S.sheets.length + 1; while (S.sheets.some((x) => x.name === `板子 ${n}`)) n++;
  S.sheets.push(newSheet(`板子 ${n}`)); showSheet(S.sheets.length - 1);
}
async function removeSheet() {
  const x = sheet(); if (S.sheets.length < 2) return;
  if ((x.records.length || x.found.length) && !(await ask(`刪除「${x.name}」`, `會刪掉這一頁的 ${x.records.length} 筆數據和共振頻率表的 ${x.found.length} 列，無法復原。`, [["刪除", 1, "stop"], ["取消", null]]))) return;
  S.sheets.splice(S.cur, 1); showSheet(S.cur);
}
function renameSheet() {
  const tab = $("tabs").children[S.cur], inp = document.createElement("input"), x = sheet(); let end = false;
  inp.type = "text"; inp.value = x.name; inp.maxLength = 20; inp.className = "tab-name"; inp.setAttribute("aria-label", "這一頁的名稱");
  const done = (ok) => { if (end) return; end = true; if (ok && inp.value.trim()) x.name = inp.value.trim(); renderTabs(); refresh(); save(); };
  inp.onblur = () => done(true);
  inp.onkeydown = (e) => { e.stopPropagation(); if (e.isComposing) return; if (e.key === "Enter") done(true); if (e.key === "Escape") done(false); };
  tab.replaceWith(inp); inp.focus(); inp.select();
}
function renderTabs() {
  $("tabs").replaceChildren(...S.sheets.map((x, i) => {
    const b = document.createElement("button"); b.className = "tab"; b.textContent = x.name; b.disabled = !!S.sweeping;
    if (i === S.cur) b.setAttribute("aria-current", "page");
    b.onclick = () => { if (i !== S.cur) showSheet(i); }; b.ondblclick = () => { if (i === S.cur && !S.sweeping) renameSheet(); };
    return b;
  }));
  const box = $("tabs"), on = box.children[S.cur]; if (on) box.scrollLeft = on.offsetLeft - box.firstChild.offsetLeft - 40;   // 分頁多時，讓目前這頁看得到
  $("tabAdd").disabled = $("tabRen").disabled = !!S.sweeping; $("tabDel").disabled = !!S.sweeping || S.sheets.length < 2;
}
const fileName = (head) => [head, plateTag(), stamp()].filter(Boolean).join("_") + ".csv";
function exportData() { const p = plateSpec(); download(fileName("chladni_sweep"), CSV.stringify(merged().map((r) => ({ ...r, ...p })))); }
async function importFiles(files) {
  const rows = [], bad = [];
  for (const f of files) { try { rows.push(...CSV.parse(CSV.decode(await f.arrayBuffer()))); } catch (e) { bad.push(`${f.name}：${e.message}`); } }
  if (rows.length) {
    let fresh = !S.records.length;
    if (S.records.length) {
      const a = await ask("匯入方式", `「${sheet().name}」已有 ${S.records.length} 筆數據。`, [["放到新的一頁", "sheet", "primary"], ["合併到這一頁", "add"], ["取代這一頁", "new"], ["取消", null]]);
      if (!a) return; if (a === "new") clearAll(); if (a === "sheet") addSheet(); fresh = a !== "add";
    }
    // 檔案裡有板子規格就一起帶進來，避免之後匯出時標錯板子
    if (fresh && Object.keys(PLATE).some((k) => rows[0][k])) { for (const k in PLATE) plateSpec()[k] = rows[0][k] || ""; sheet().fixed = true; renderPlate(); }
    S.records.push(...rows.map(({ mat, side, thick, ...x }) => x)); dirty(); refresh();
  }
  say([rows.length ? `已匯入 ${rows.length} 筆。` : "", ...bad].join(" "), bad.length > 0, 10000);
}
let saveOk = true;
function save() {
  clearTimeout(save.t);
  save.t = setTimeout(() => {
    try {
      const set = {}; for (const id of SETTINGS) set[id] = $(id).value;
      localStorage.setItem(KEY, JSON.stringify({ ver: 3, set, narrow: S.narrow, cur: S.cur, sheets: S.sheets.map(({ fine, ...x }) => x) },
        (k, v) => (v === null ? undefined : typeof v === "number" ? +v.toFixed(4) : v)));
      saveOk = true;
    } catch (e) { if (saveOk) { saveOk = false; say("瀏覽器的暫存空間不足，重新整理後新數據可能會不見，請先匯出 CSV。", true, 15000); } }
  }, 400);
}
const SETTINGS = ["sStart", "sEnd", "sStep", "sDwell", "fSpan", "fStep", "vol", "axis", "sens", "mWin"];
function restore() {
  try {
    const d = JSON.parse(localStorage.getItem(KEY) || "null");
    if (d) {
      if (!(d.ver >= 2) && d.set) for (const id of ["sStart", "sEnd", "sStep"]) delete d.set[id];   // 舊版存的掃頻範圍改用新的預設值
      for (const id of SETTINGS) if (d.set && d.set[id]) $(id).value = d.set[id];
      S.narrow = !!d.narrow;
      const list = Array.isArray(d.sheets) && d.sheets.length ? d.sheets : [{ name: "板子 1", plate: d.plate, records: d.records, found: d.found }];   // 舊版只有一頁
      S.sheets = list.map((x, i) => { const n = newSheet(x.name || `板子 ${i + 1}`); return { ...n, plate: { ...n.plate, ...x.plate }, fixed: x.fixed ?? true, records: Array.isArray(x.records) ? x.records : [], found: Array.isArray(x.found) ? x.found.map((y) => ({ note: "", ...y })) : [] }; });
      S.cur = clamp(d.cur || 0, 0, S.sheets.length - 1);
    }
  } catch (e) { /* 沒有暫存 */ }
}
function renderTable() {
  const m = merged(), el = m.some((r) => r.i != null), tb = $("data").tBodies[0], frag = document.createDocumentFragment();
  document.querySelectorAll("#data .el").forEach((x) => (x.hidden = !el));
  for (const r of m) {
    const tr = document.createElement("tr");
    for (const v of [hz(r.f), fmt(r.db) + (r.clip ? "（爆音）" : ""), r.nb == null ? "無" : fmt(r.nb), ...(el ? [fmt(r.i, 2)] : []), CSV.TYPE[r.type] || ""]) tr.insertCell().textContent = v;
    frag.append(tr);
  }
  tb.replaceChildren(frag); $("count").textContent = `${m.length} 筆`;
}
function renderFound() {
  const tb = $("foundTable").tBodies[0]; tb.replaceChildren();
  S.found.forEach((x) => {
    const tr = tb.insertRow(), name = () => (x.f == null ? "新的一列" : hz(x.f) + " Hz");
    const field = (type, value, label, on) => {
      const i = document.createElement("input"); i.type = type; i.value = value; i.setAttribute("aria-label", `${name()} ${label}`);
      if (type === "number") { i.step = "any"; i.inputMode = "decimal"; }
      i.oninput = () => { on(i.value); save(); }; tr.insertCell().append(i); return i;
    };
    const n = (v) => { const y = parseFloat(v); return Number.isFinite(y) ? y : null; };
    const fi = field("number", x.f == null ? "" : hz(x.f), "頻率", (v) => { x.f = n(v); p.disabled = !(x.f >= 20 && x.f <= 20000); });
    fi.className = "f"; fi.onchange = () => { sortFound(); setTimeout(() => { if (!tb.contains(document.activeElement)) renderFound(); }); };
    field("number", x.y == null ? "" : x.y.toFixed(1), "音量", (v) => (x.y = n(v)));
    field("text", x.note, "看到的圖案", (v) => (x.note = v)).placeholder = "例如：菱形";
    const td = tr.insertCell(), box = document.createElement("div"); box.className = "row nowrap"; td.append(box);
    const p = document.createElement("button"); p.className = "btn small"; p.textContent = "播放"; p.disabled = !(x.f >= 20 && x.f <= 20000);
    p.onclick = () => { if (S.sweeping || x.f == null) return; setFreq(x.f); play(true); };
    const d = document.createElement("button"); d.className = "btn small"; d.textContent = "刪除"; d.onclick = () => { S.found = S.found.filter((y) => y !== x); renderFound(); save(); };
    box.append(p, d);
  });
  const has = S.found.length > 0; $("foundTable").hidden = $("foundSave").hidden = !has; $("foundEmpty").hidden = has;
  $("clr").disabled = !!S.sweeping || (!S.records.length && !has);
}

/* ───────── 圖表 ───────── */
const PAD = { l: 46, r: 14 };
function axisRange() {
  const v = $("axis").value; if (v !== "auto") return [20, +v];
  let lo = Math.min(num("sStart", 100), num("sEnd", 2000)), hi = Math.max(num("sStart", 100), num("sEnd", 2000));
  const m = merged(); if (m.length) { lo = Math.min(lo, m[0].f); hi = Math.max(hi, m[m.length - 1].f); }
  lo = clamp(lo, 0, 19000); hi = clamp(hi, lo + 20, 20000); const p = (hi - lo) * 0.02; return [Math.max(0, lo - p), hi + p];
}
function surface(id) {
  const c = $(id), dpr = window.devicePixelRatio || 1, w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext("2d"); g.setTransform(dpr, 0, 0, dpr, 0, 0); g.clearRect(0, 0, w, h);
  g.font = "13px 'Segoe UI','Noto Sans TC',system-ui,sans-serif"; g.lineJoin = "round"; return { g, w, h };
}
const mapX = (w, [lo, hi]) => (f) => PAD.l + ((f - lo) / (hi - lo)) * (w - PAD.l - PAD.r);
function ticks(lo, hi, n) {
  const raw = (hi - lo) / n, p = 10 ** Math.floor(Math.log10(raw)), s = [1, 2, 5, 10].map((k) => k * p).find((k) => k >= raw), out = [];
  for (let v = Math.ceil(lo / s - 1e-9) * s; v <= hi + 1e-9; v += s) out.push(+v.toFixed(6)); return out;
}
function yAxis(g, w, h, lo, hi, top, bot, n) {
  const Y = (v) => bot - ((v - lo) / (hi - lo)) * (bot - top); g.textAlign = "right"; g.textBaseline = "middle"; g.lineWidth = 1;
  for (const v of ticks(lo, hi, n)) { g.strokeStyle = C.line; g.beginPath(); g.moveTo(PAD.l, Y(v)); g.lineTo(w - PAD.r, Y(v)); g.stroke(); g.fillStyle = C.muted; g.fillText(String(v), PAD.l - 7, Y(v)); }
  return Y;
}
function needle(g, X, w, h) { const x = X(freqNow()); if (x < PAD.l || x > w - PAD.r) return; g.strokeStyle = C.amber; g.lineWidth = 2; g.beginPath(); g.moveTo(x, 0); g.lineTo(x, h); g.stroke(); }
function empty(g, w, h, t) { g.fillStyle = C.muted; g.textAlign = "center"; g.textBaseline = "middle"; g.font = "15px 'Noto Sans TC','Microsoft JhengHei',system-ui,sans-serif"; g.fillText(t, w / 2, h / 2); }
function line(g, pts, color) {
  g.strokeStyle = color; g.lineWidth = 2; g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.stroke();
}
function label(g, text, x, y, w) {
  g.font = "600 13px 'Segoe UI','Noto Sans TC',system-ui,sans-serif"; g.textAlign = "center"; g.textBaseline = "bottom"; const tw = g.measureText(text).width / 2;
  x = clamp(x, PAD.l + tw, w - PAD.r - tw); g.lineWidth = 4; g.strokeStyle = "#fff"; g.strokeText(text, x, y); g.fillStyle = C.ink; g.fillText(text, x, y); return [x - tw, x + tw];
}
let live = null;
function drawSpec(R) {
  const { g, w, h } = surface("cSpec"), X = mapX(w, R);
  if (!live) { empty(g, w, h, "開啟麥克風後，這裡會顯示現在聽到哪些頻率"); $("specNote").textContent = ""; return; }
  const { mag, df } = live, a = Math.max(1, Math.floor(R[0] / df)), b = Math.min(mag.length - 1, Math.ceil(R[1] / df)), top = 24, bot = h - 4;
  let mx = 0; for (let i = a; i <= b; i++) if (mag[i] > mx) mx = mag[i]; mx = Math.max(mx, 2e-4) * 1.1;
  if (S.narrow) { const c = freqNow(), x0 = X(c - 3), x1 = X(c + 3), bw = Math.max(6, x1 - x0); g.fillStyle = "#fbe3c0"; g.fillRect((x0 + x1) / 2 - bw / 2, 0, bw, h); }
  needle(g, X, w, h);
  const px = new Map(); for (let i = a; i <= b; i++) { const x = Math.round(X(i * df)); if (x < PAD.l || x > w - PAD.r) continue; px.set(x, Math.max(px.get(x) || 0, mag[i])); }
  line(g, [...px].map(([x, v]) => [x, bot - (v / mx) * (bot - top)]), C.blue);
  const pk = DSP.spectrumPeaks(mag, df, Math.max(20, R[0]), R[1], +$("sens").value, 3), used = [];
  for (const p of pk) { const x = X(p.f), y = bot - (p.amp / mx) * (bot - top) - 3; if (used.every(([l, r]) => x < l - 34 || x > r + 34)) used.push(label(g, `${p.f.toFixed(1)}`, x, Math.max(16, y), w)); }
  $("specNote").textContent = pk.length ? `最強 ${pk[0].f.toFixed(1)} Hz` : "目前沒有明顯的單一頻率";
}
let geo = null;
function drawCurve(R) {
  const { g, w, h } = surface("cCurve"), X = mapX(w, R), m = merged().filter((r) => levelOf(r) != null); geo = { m, X, w, h, R };
  if (!m.length) { needle(g, X, w, h); empty(g, w, h, "掃頻後，這裡會畫出每個頻率的音量"); return; }
  const ys = m.map(levelOf); let lo = Math.min(...ys), hi = Math.max(...ys); if (hi - lo < 10) { const c = (hi + lo) / 2; lo = c - 5; hi = c + 5; }
  lo -= (hi - lo) * 0.05; hi += (hi - lo) * 0.14; const Y = yAxis(g, w, h, lo, hi, 6, h - 6, 5); geo.Y = Y;
  needle(g, X, w, h); const pts = m.map((r) => [X(r.f), Y(levelOf(r))]); line(g, pts, C.blue);
  if (pts.length < 2 || (pts[pts.length - 1][0] - pts[0][0]) / pts.length > 6) { g.fillStyle = C.blue; for (const [x, y] of pts) { g.beginPath(); g.arc(x, y, 2.5, 0, 7); g.fill(); } }
  g.fillStyle = "#b8262f"; m.forEach((r, i) => { if (r.clip) g.fillRect(pts[i][0] - 3, pts[i][1] - 3, 6, 6); });
  if (S.marks) {
    const used = [], pk = DSP.findPeaks(Float64Array.from(ys), 4).sort((a, b) => ys[b.i] - ys[a.i]);
    for (const { i } of pk) { const [x, y] = pts[i]; g.fillStyle = C.amber; g.beginPath(); g.moveTo(x, y - 4); g.lineTo(x - 6, y - 14); g.lineTo(x + 6, y - 14); g.fill();
      if (used.every(([l, r]) => x + 16 < l - 4 || x - 16 > r + 4)) used.push(label(g, hz(m[i].f), x, y - 15, w)); }
  }
  if (S.pick) { const x = X(S.pick.f), y = Y(levelOf(S.pick)); g.lineWidth = 3; g.strokeStyle = C.ink; g.fillStyle = "#fff"; g.beginPath(); g.arc(x, y, 7, 0, 7); g.fill(); g.stroke(); }
}
function drawElec(R) {
  const k = $("elecKey").value, m = merged().filter((r) => r[k] != null), show = !!S.meter || merged().some((r) => r.i != null || r.r != null); 
  if ($("figElec").hidden === show) $("figElec").hidden = !show; if (!show) return;
  const { g, w, h } = surface("cElec"), X = mapX(w, R); needle(g, X, w, h);
  if (!m.length) { empty(g, w, h, k === "di" || k === "dp" ? "要先記錄靜音基線再掃頻" : "掃頻後會畫出曲線"); return; }
  const ys = m.map((r) => r[k]); let lo = Math.min(...ys), hi = Math.max(...ys); const p = Math.max((hi - lo) * 0.12, Math.abs(hi) * 0.01, 0.01); lo -= p; hi += p;
  const Y = yAxis(g, w, h, lo, hi, 6, h - 6, 3); let seg = [];                             // 中間有沒量到的頻率就斷開，不要連線
  for (const r of merged()) { if (r[k] != null) seg.push([X(r.f), Y(r[k])]); else if (seg.length) { line(g, seg, C.ink); seg = []; } }
  if (seg.length) line(g, seg, C.ink);
}
function drawRuler(R) {
  const { g, w, h } = surface("cRuler"), X = mapX(w, R), T = ticks(R[0], R[1], clamp((w - 60) / 80, 3, 14)), s = T[1] - T[0]; g.strokeStyle = C.steel; g.lineWidth = 1;
  for (let v = Math.ceil(R[0] / (s / 10)) * (s / 10); v <= R[1]; v += s / 10) { const x = X(v); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 7); g.stroke(); }
  g.strokeStyle = C.ink; g.lineWidth = 1.5; g.fillStyle = C.ink; g.textAlign = "center"; g.textBaseline = "top"; const fx = X(clamp(freqNow(), R[0], R[1]));
  for (const v of T) { const x = X(v); g.beginPath(); g.moveTo(x, 0); g.lineTo(x, 13); g.stroke(); if (Math.abs(x - fx) > 26) g.fillText(String(v), x, 17); }
  g.fillStyle = C.amber; g.beginPath(); g.moveTo(fx, 0); g.lineTo(fx - 13, 18); g.lineTo(fx - 13, 48); g.lineTo(fx + 13, 48); g.lineTo(fx + 13, 18); g.fill();
  g.strokeStyle = "#fff"; g.lineWidth = 2; for (const d of [-4, 0, 4]) { g.beginPath(); g.moveTo(fx + d, 25); g.lineTo(fx + d, 41); g.stroke(); }
}
function drawZoom() {
  const F = S.fine, on = !!(F && F.rows.length); $("cZoom").hidden = !on;
  if (!on) { $("zoomNote").textContent = S.sweeping && S.sweeping.type === "fine" ? "細掃中…" : "還沒有細掃。細掃會在選定頻率附近慢慢走一遍，找出真正的峰頂。"; return; }
  const rows = [...F.rows].sort((a, b) => a.f - b.f), T = F.total || rows.map((r) => r.f), R = [Math.min(...T) - 0.5, Math.max(...T) + 0.5];
  const { g, w, h } = surface("cZoom"), X = mapX(w, R), ys = rows.map(levelOf); let lo = Math.min(...ys), hi = Math.max(...ys); if (hi - lo < 4) { const c = (lo + hi) / 2; lo = c - 2; hi = c + 2; }
  lo -= (hi - lo) * 0.06; hi += (hi - lo) * 0.2; const bot = h - 24, Y = yAxis(g, w, h, lo, hi, 6, bot, 4);
  g.textAlign = "center"; g.textBaseline = "top"; g.fillStyle = C.muted; for (const v of ticks(R[0], R[1], clamp(w / 70, 3, 8))) g.fillText(String(v), X(v), bot + 7);
  const pts = rows.map((r) => [X(r.f), Y(levelOf(r))]); line(g, pts, C.blue); g.fillStyle = C.blue; for (const [x, y] of pts) { g.beginPath(); g.arc(x, y, 3.5, 0, 7); g.fill(); }
  if (F.top) { const t = F.top, x = X(t.f), y = Y(t.y); g.fillStyle = C.amber; g.beginPath(); g.moveTo(x, y - 6); g.lineTo(x - 6, y - 16); g.lineTo(x + 6, y - 16); g.fill(); label(g, `${t.f.toFixed(1)} Hz`, x, y - 17, w);
    $("zoomNote").textContent = t.edge && !t.inner ? `最高點 ${t.f.toFixed(1)} Hz 在範圍邊緣，真正的峰可能在外面。` : `峰頂在 ${t.f.toFixed(1)} Hz。`; } else $("zoomNote").textContent = "細掃中…";
}
let pending = false;
function draw() { if (pending) return; pending = true; requestAnimationFrame(() => { pending = false; const R = axisRange(); drawSpec(R); drawCurve(R); drawElec(R); drawRuler(R); drawZoom(); }); }

/* 收音迴圈：約每秒 15 次 */
let lastLevel = 0;
setInterval(() => {
  if (!Audio.mic) return;
  if (performance.now() - Audio.openedAt < 450) return;
  live = Audio.read(freqNow());
  if (!document.hidden) { const R = axisRange(); drawSpec(R); }
  if (performance.now() - lastLevel > 200) { lastLevel = performance.now(); $("level").textContent = fmt(S.narrow ? live.nb : live.db); $("clip").hidden = !live.clip; }
}, 66);

/* ───────── 畫面狀態 ───────── */
function narrowLabel() {
  $("narrow").setAttribute("aria-checked", S.narrow); $("levelName").textContent = S.narrow ? "窄頻音量" : "全頻音量";
  $("narrowSub").textContent = S.narrow ? `只量 ${hz(freqNow())} Hz 前後約 3 Hz` : "只量發聲頻率附近，排除講話聲";
}
function refresh() {
  $("mic").textContent = Audio.mic ? "關閉麥克風" : "開啟麥克風"; $("mic").classList.toggle("primary", !Audio.mic); $("mic").classList.toggle("on-dark", Audio.mic);
  if (!Audio.mic) { live = null; $("level").textContent = "--"; $("clip").hidden = true; }
  const sw = !!S.sweeping; $("sweep").textContent = sw ? "停止" : "開始掃頻"; $("sweep").classList.toggle("stop", sw); $("sweep").classList.toggle("primary", !sw);
  for (const id of ["freq", "rec", "imp", "clr", "sStart", "sEnd", "sStep", "inDev", "outDev", "mConn", "mBase", "mZero"]) $(id).disabled = sw;
  document.querySelectorAll("[data-nudge]").forEach((b) => (b.disabled = sw));
  $("rec").disabled = sw || !Audio.mic; $("exp").disabled = !S.records.length; $("clr").disabled = sw || (!S.records.length && !S.found.length); $("marks").setAttribute("aria-pressed", S.marks);
  if (sw) $("sweep").disabled = false;
  const noNb = S.records.length && S.records.every((r) => r.nb == null);
  $("curveNote").textContent = !S.records.length ? "" : S.narrow && noNb ? "這份數據只有全頻音量" : `${S.narrow ? "窄頻" : "全頻"}音量 (dB)`;
  $("curveTitle").textContent = `掃頻曲線：${sheet().name}`; if (!document.querySelector(".tab-name")) renderTabs();
  renderPick(); sweepInfo(); narrowLabel(); draw();
}
function renderPick() {
  const p = S.pick; $("pickBtns").hidden = !p;
  $("pickText").textContent = p ? `選到 ${hz(p.f)} Hz，${fmt(levelOf(p))} dB` : "點掃頻曲線上的高點，就能在這裡細掃或播放那個頻率。";
  if (p) { const n = DSP.freqList(p.f - num("fSpan", 10), p.f + num("fSpan", 10), Math.max(0.1, num("fStep", 1))).length; $("pickFine").textContent = `細掃（約 ${mmss(n * pointSec())}）`; }
}
/** 指標附近找最高的那一點，手機上也點得到 */
function nearest(ev, best) {
  if (!geo || !geo.m.length) return null; const x = ev.clientX - $("cCurve").getBoundingClientRect().left; let near = null, d0 = 1e9, high = null;
  for (const r of geo.m) { const d = Math.abs(geo.X(r.f) - x); if (d < d0) { d0 = d; near = r; } if (d <= SNAP_PX / 2 && (!high || levelOf(r) > levelOf(high))) high = r; }
  return best && high ? high : near;
}

/* ───────── 事件 ───────── */
$("mic").onclick = toggleMic; $("play").onclick = () => (S.sweeping ? stopSweep() : play(!S.playing));
$("help").onclick = () => $("helpDlg").showModal(); $("helpClose").onclick = () => $("helpDlg").close();
$("freq").oninput = () => { if ($("freq").value) setFreq(freqNow(), true); }; $("freq").onchange = () => setFreq(freqNow());
document.querySelectorAll("[data-nudge]").forEach((b) => (b.onclick = () => setFreq(freqNow() + +b.dataset.nudge)));
$("vol").oninput = () => { $("volOut").textContent = $("vol").value + "%"; Audio.setGain(); save(); };
function toggleNarrow() { S.narrow = !S.narrow; save(); if (S.fine && S.fine.top) S.fine.top = fineTop(); refresh(); }
$("narrow").onclick = toggleNarrow; $("marks").onclick = () => { S.marks = !S.marks; refresh(); };
$("sweep").onclick = startSweep; for (const id of ["sStart", "sEnd", "sStep", "sDwell", "fSpan", "fStep", "mWin"]) $(id).oninput = () => { save(); sweepInfo(); renderPick(); draw(); };
$("axis").onchange = $("sens").onchange = $("elecKey").onchange = () => { save(); draw(); };
$("inDev").onchange = async () => { if (Audio.mic) { Audio.closeMic(); await toggleMic(); } }; $("outDev").onchange = () => Audio.setOut($("outDev").value);
$("rec").onclick = () => { const r = capture(freqNow(), "manual", S.elec); S.records.push(r); dirty(); refresh(); say(`已記錄 ${hz(r.f)} Hz，${fmt(levelOf(r))} dB。`); };
$("imp").onclick = () => $("file").click(); $("file").onchange = async () => { await importFiles([...$("file").files]); $("file").value = ""; };
$("exp").onclick = exportData;
$("clr").onclick = async () => { if (await ask("清除數據", `會刪掉「${sheet().name}」的 ${S.records.length} 筆數據和共振頻率表的 ${S.found.length} 列，無法復原。板子規格和其他頁會保留。`, [["清除", 1, "stop"], ["取消", null]])) clearAll(); };
$("foundAdd").onclick = () => { S.found.push({ f: null, y: null, note: "" }); renderFound(); save(); const rows = $("foundTable").tBodies[0].rows; rows[rows.length - 1].querySelector("input").focus(); };
$("foundSave").onclick = () => {
  const p = plateSpec(), spec = [p.mat, p.side, p.thick].map(CSV.quote);
  const rows = S.found.filter((x) => x.f != null || x.y != null || x.note.trim()).map((x) => [x.f == null ? "" : hz(x.f), x.y == null ? "" : x.y.toFixed(1), CSV.quote(x.note), ...spec].join(","));
  download(fileName("共振頻率表"), "\ufeff" + ["頻率 (Hz),音量 (dB),看到的圖案,材質,邊長 (cm),厚度 (mm)", ...rows].join("\r\n") + "\r\n");
};
for (const k in PLATE) {
  $(PLATE[k]).oninput = () => { plateSpec()[k] = $(PLATE[k]).value.trim(); $("plateOk").disabled = !hasSpec(); save(); };
  $(PLATE[k]).onkeydown = (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); fixPlate(true); } };
}
$("plateOk").onclick = () => fixPlate(true); $("plateEdit").onclick = () => fixPlate(false);
$("tabAdd").onclick = addSheet; $("tabRen").onclick = renameSheet; $("tabDel").onclick = removeSheet;
$("toast").onclick = () => ($("toast").hidden = true);
$("pickFine").onclick = () => startFine(S.pick.f); $("pickPlay").onclick = () => { if (S.sweeping) return; setFreq(S.pick.f); play(true); }; $("pickAdd").onclick = () => { addFound(S.pick.f, levelOf(S.pick)); };
$("cCurve").onclick = (e) => { if (S.sweeping) return; const r = nearest(e, true); if (r) { S.pick = r; renderPick(); draw(); } };
$("cCurve").onpointermove = (e) => {
  const r = nearest(e, false), tip = $("tip"); if (!r) { tip.hidden = true; return; }
  tip.textContent = `${hz(r.f)} Hz\n${fmt(levelOf(r))} dB${r.i != null ? `\n${fmt(r.i, 2)} mA` : ""}`; tip.hidden = false;
  const x = geo.X(r.f), y = $("cCurve").offsetTop + geo.Y(levelOf(r)); tip.style.left = clamp(x + 12, 0, geo.w - tip.offsetWidth - 4) + "px"; tip.style.top = Math.max(0, y - tip.offsetHeight - 10) + "px";
}; $("cCurve").onpointerleave = () => ($("tip").hidden = true);
const ruler = $("cRuler"); const drag = (e) => { const [lo, hi] = axisRange(), b = ruler.getBoundingClientRect(); setFreq(Math.round(lo + ((e.clientX - b.left - PAD.l) / (b.width - PAD.l - PAD.r)) * (hi - lo))); };
ruler.onpointerdown = (e) => { if (S.sweeping) return; ruler.setPointerCapture(e.pointerId); ruler.dataset.drag = 1; drag(e); }; ruler.onpointermove = (e) => { if (ruler.dataset.drag && !S.sweeping) drag(e); };
ruler.onpointerup = ruler.onpointercancel = () => delete ruler.dataset.drag;
ruler.onkeydown = (e) => { const d = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1, PageDown: -10, PageUp: 10 }[e.key]; if (d && !S.sweeping) { e.preventDefault(); setFreq(freqNow() + d * (e.shiftKey ? 10 : 1)); } };
document.addEventListener("keydown", (e) => {
  if (document.querySelector("dialog[open]") || e.ctrlKey || e.metaKey || e.altKey) return;
  if (e.key === "Escape") { stopSweep(); play(false); return; }
  if (/^(INPUT|SELECT|BUTTON|SUMMARY|TEXTAREA)$/.test(e.target.tagName)) return;
  if (e.key === " " && !S.sweeping) { e.preventDefault(); play(!S.playing); } else if (e.key.toLowerCase() === "n") toggleNarrow();
});
window.addEventListener("beforeunload", (e) => { if (S.sweeping) e.preventDefault(); });
new ResizeObserver(draw).observe($("charts"));

/* ───────── Arduino ───────── */
function meterState(text) { $("mState").textContent = text; $("mConn").textContent = S.meter ? "中斷連線" : "連接 Arduino"; $("mCtl").hidden = !S.meter; refresh(); }
$("mConn").onclick = async () => {
  if (S.meter) { const m = S.meter; S.meter = null; S.elec = S.base = null; await m.close(); meterState("已中斷連線。"); return; }
  if (!Meter.supported) { meterState("這個瀏覽器不能連 Arduino，請改用電腦版 Chrome 或 Edge。麥克風功能不受影響。"); return; }
  const m = new Meter(() => { S.meter = S.elec = null; meterState("Arduino 斷線了，請檢查 USB 線再重新連接。"); });
  $("mConn").disabled = true; $("mState").textContent = "連線中，約需 3 秒…";
  try { await m.open(); S.meter = m; meterState("已連線。掃頻時會同時記錄電流。"); pollMeter(m); }
  catch (e) { meterState(e.name === "NotFoundError" ? "沒有選擇裝置。" : e.name === "NetworkError" || e.name === "InvalidStateError" ? "打不開這個連接埠，請先關掉 Arduino IDE 或 Python 版程式。" : "連線失敗：" + e.message); }
  $("mConn").disabled = false;
};
async function pollMeter(m) {
  while (S.meter === m) {
    if (S.sweeping) { await new Promise((r) => setTimeout(r, 200)); }
    else try { S.elec = await m.measure(clamp(num("mWin", 500), 100, 2000)); } catch (e) { await new Promise((r) => setTimeout(r, 500)); }
    const e = S.elec; if (S.meter === m && e) $("mRead").textContent = `${fmt(e.idc, 2)} mA　${fmt(e.vdc, 3)} V\n等效電阻 ${fmt(e.r, 1)} Ω${S.base ? `　ΔI ${fmt(e.idc - S.base.idc, 2)} mA` : ""}${e.ripple > 20 ? "\n漣波偏高，建議加長平均時間" : ""}`;
  }
}
$("mBase").onclick = () => { if (S.playing) { say("請先停止播放，再記錄靜音基線。", true); return; } if (S.elec) { S.base = { idc: S.elec.idc, p: S.elec.p }; say(`已記錄靜音基線 ${fmt(S.base.idc, 2)} mA。`); } };
$("mZero").onclick = async () => { if (!S.meter || !(await ask("電流歸零", "請先拔掉負載，讓分流電阻上沒有電流，再按「歸零」。", [["歸零", 1, "primary"], ["取消", null]]))) return; try { await S.meter.zero(800); S.base = null; say("已歸零，請接回負載，並重新記錄基線。"); } catch (e) { say("歸零失敗：" + e.message, true); } };

/* ───────── 啟動 ───────── */
restore(); $("volOut").textContent = $("vol").value + "%"; showSheet(S.cur); renderTable(); listDevices().catch(() => {});
if ("serviceWorker" in navigator && location.protocol === "https:") navigator.serviceWorker.register("sw.js").catch(() => {});
