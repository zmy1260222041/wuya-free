// 有多响。麦克风、播放器、远端音轨用同一把尺，界面上“他在说”和“它在说”的起伏才能直接比较。
/** 均方根 → 0..1：-60 dB 为 0，-12 dB 为 1 */
export const meter = rms => Math.min(1, Math.max(0, (20 * Math.log10(rms || 1e-9) + 60) / 48));

/** 远端 WebRTC 音轨。协议不说“开始说、说完”，Safari 也没有 audioLevel，但都有累计能量：隔一阵取一次差，就是这段时间的平均响度 */
export class RemoteLoudness {
  #receiver; #e = 0; #t = 0;
  /** 0..1，最近一次 poll 量到的；没有新声音时是 0 */
  level = 0;
  constructor(receiver) { this.#receiver = receiver; }
  /** 返回上次到现在有没有出声 */
  async poll() {
    let rms = 0;
    for (const s of (await this.#receiver.getStats()).values()) if (s.type === 'inbound-rtp' && s.totalSamplesDuration > this.#t) {
      rms = Math.sqrt((s.totalAudioEnergy - this.#e) / (s.totalSamplesDuration - this.#t)); this.#e = s.totalAudioEnergy; this.#t = s.totalSamplesDuration;
    }
    this.level = meter(rms); return rms > 0.004;
  }
}
