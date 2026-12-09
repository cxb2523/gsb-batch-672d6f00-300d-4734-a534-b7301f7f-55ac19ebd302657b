// One sample cursor drives both free playback and the groove under the finger.
class DiscAudio extends AudioWorkletProcessor {
  constructor({ processorOptions: { samples, rate, loop, position, held } }) {
    super();
    this.samples = samples;
    this.speed = rate / sampleRate;
    this.loop = loop;
    this.cursor = this.target = position * samples.length;
    this.held = held;
    this.version = this.frames = 0;
    this.follow = -Math.expm1(-1 / (.009 * sampleRate));
    this.port.onmessage = ({ data: m }) => {
      this.version = m.version;
      this.ended = false;
      switch (m.type) {
        case "hold": this.held = true; this.target = this.cursor = m.position * samples.length; break;
        case "drag": this.target += m.delta * samples.length; break;
        case "release": this.held = false; this.cursor = this.target; break;
        case "seek": this.cursor = this.target = m.position * samples.length; break;
        case "loop":
          this.cursor = this.target = this.position() * samples.length;
          this.loop = m.enabled;
          break;
        case "stop": this.done = true; break;
      }
      if (!this.loop) this.target = Math.max(0, Math.min(samples.length,this.target));
    };
  }
  position() {
    const f = this.cursor / this.samples.length;
    return this.loop ? f - Math.floor(f) : Math.max(0, Math.min(1, f));
  }
  process(_, outputs) {
    if (this.done) return false;
    const out = outputs[0][0], samples = this.samples, n = samples.length;
    for (let i=0; i<out.length; i++) {
      if (!this.held && !this.loop && this.cursor >= n) {
        if (!this.ended) this.port.postMessage({ ended:true, position:1, version:this.version });
        this.ended = true;
        return true;
      }
      const pos=Math.min(n-1,this.position()*n), k=Math.floor(pos);
      const next=k+1<n ? k+1 : this.loop ? 0 : k;
      const step=this.held ? (this.target-this.cursor)*this.follow : this.speed;
      const gain=this.held ? Math.min(1,Math.abs(step)/this.speed*3) : 1;
      out[i]=(samples[k]+(samples[next]-samples[k])*(pos-k))*gain;
      this.cursor+=step;
    }
    this.frames+=out.length;
    if (!this.held && this.frames>=sampleRate/60) {
      this.frames=0;
      this.port.postMessage({ position:this.position(), version:this.version });
    }
    return true;
  }
}
registerProcessor("atelier-disc",DiscAudio);
