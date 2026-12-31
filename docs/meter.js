/* meter.js：用 Web Serial 讀 Arduino + INA219（韌體 INA219meter.ino v2.0，不需修改） */
(function (root) {
  "use strict";
  const FIRMWARE = "CHLADNI_INA219";
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parseLine(line) {
    const parts = line.trim().split(/\s+/), out = { status: parts[0] };
    for (const p of parts.slice(1)) {
      const k = p.indexOf("=");
      if (k < 0) continue;
      const v = p.slice(k + 1), n = Number(v);
      out[p.slice(0, k)] = /^(nan|-?inf)$/i.test(v) ? null : Number.isFinite(n) ? n : v;
    }
    return out;
  }

  class Meter {
    constructor(onLost) { this.port = null; this.lines = []; this.waiter = null; this.chain = Promise.resolve(); this.onLost = onLost; }
    static get supported() { return "serial" in navigator; }

    async open() {
      const port = await navigator.serial.requestPort();
      await port.open({ baudRate: 115200 });
      this.port = port;
      this.reading = this._readLoop();
      try {
        await sleep(2000);                 // Uno / Nano 開埠會重置，等 bootloader 跑完
        const info = await this.command("ID", 3000);
        if (info.id !== FIRMWARE) throw new Error("這個裝置燒錄的不是 INA219meter 韌體。");
        await this.command("SET bits 12", 3000);
        return info;
      } catch (e) { await this.close(); throw e; }
    }

    async _readLoop() {
      const dec = new TextDecoder(); let buf = "";
      try {
        while (this.port && this.port.readable) {
          this.reader = this.port.readable.getReader();
          try {
            for (;;) {
              const { value, done } = await this.reader.read();
              if (done) return;
              buf += dec.decode(value, { stream: true });
              let k;
              while ((k = buf.indexOf("\n")) >= 0) {
                const line = buf.slice(0, k).trim(); buf = buf.slice(k + 1);
                if (line && this.waiter) { const w = this.waiter; this.waiter = null; w(line); }
              }
            }
          } finally { this.reader.releaseLock(); }
        }
      } catch (e) { /* 拔線時會到這裡 */ }
      finally { if (this.port && !this.closing) { this.port = null; this.onLost && this.onLost(); } }
    }

    /** 送一行、等一行；同時多個呼叫會自動排隊 */
    command(cmd, timeout) {
      const job = this.chain.then(async () => {
        if (!this.port) throw new Error("Arduino 沒有連線。");
        const reply = new Promise((resolve, reject) => {
          const timer = setTimeout(() => { this.waiter = null; reject(new Error("Arduino 沒有回應。")); }, timeout);
          this.waiter = (line) => { clearTimeout(timer); resolve(line); };
        });
        reply.catch(() => {});
        const w = this.port.writable.getWriter();
        try { await w.write(new TextEncoder().encode(cmd + "\n")); } finally { w.releaseLock(); }
        const res = parseLine(await reply);
        if (res.status !== "OK") throw new Error("Arduino 回報錯誤：" + cmd);
        return res;
      });
      this.chain = job.catch(() => {});
      return job;
    }

    measure(ms) { return this.command("MEAS " + Math.round(ms), ms + 2000); }
    zero(ms) { return this.command("ZERO " + Math.round(ms), ms + 3000); }

    async close() {
      this.closing = true;
      const port = this.port; this.port = null;
      try { if (this.reader) await this.reader.cancel(); } catch (e) { /* 已關閉 */ }
      try { await this.reading; } catch (e) { /* 已關閉 */ }
      try { if (port) await port.close(); } catch (e) { /* 已關閉 */ }
      this.closing = false;
    }
  }
  Meter.parseLine = parseLine;
  if (typeof module !== "undefined" && module.exports) module.exports = Meter;
  else root.Meter = Meter;
})(typeof self !== "undefined" ? self : this);
