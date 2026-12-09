// The same mono PCM feeds the live meter and the take. Output remains silent.
class MicAudio extends AudioWorkletProcessor {
  constructor() {
    super();
    this.block = new Float32Array(2048);
    this.used = 0;
    this.port.onmessage = () => {
      this.done = true;
      const tail = this.block.slice(0, this.used);
      this.port.postMessage({samples:tail, end:true}, [tail.buffer]);
    };
  }
  process(inputs) {
    if (this.done) return false;
    const input = inputs[0]?.[0];
    if (!input) return true;
    this.startedAt ??= currentTime;
    let i = 0;
    while (i < input.length) {
      const n = Math.min(input.length-i, this.block.length-this.used);
      this.block.set(input.subarray(i,i+n),this.used);
      this.used += n;
      i += n;
      if (this.used === this.block.length) {
        this.port.postMessage({samples:this.block, startedAt:this.startedAt},[this.block.buffer]);
        this.block = new Float32Array(2048);
        this.used = 0;
      }
    }
    return true;
  }
}
registerProcessor("atelier-mic", MicAudio);
