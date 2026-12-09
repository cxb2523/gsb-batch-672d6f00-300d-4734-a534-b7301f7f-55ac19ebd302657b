import { factoryTake } from "./factory-takes";
import { barCount, samplePeaks } from "./display-wave";
// Keep takes in memory. The microphone is requested only by the record key.
export function createTransport({
  slider,
  onPosition,
  readout,
  loop,
  record,
  onWave,
  onSelect,
}: {
  slider: HTMLInputElement; readout: HTMLElement; loop: HTMLInputElement; record: HTMLElement;
  onPosition(position: number, seconds: number): void;
  onWave(samples: Float32Array): void;
  onSelect(slot: number): void;
}) {
  let ctx: AudioContext | undefined,
    source: AudioWorkletNode | null = null,
    recording: { stop(): void } | null = null,
    micReady: Promise<void> | undefined,
    moduleReady: Promise<void> | undefined, held = false, position = 0, version = 0,
    take: number,
    pending = 0;
  const takes = new Map<number, ReturnType<typeof factoryTake>>(), flushing = new Map<number, Promise<void>>();
  const context = () => (ctx ??= new AudioContext());
  function preparePlayback() {
    return moduleReady ??= context().audioWorklet.addModule(new URL("./disc-audio.js", import.meta.url)).catch(error => {
      moduleReady = undefined;
      throw error;
    });
  }
  // Register the processor before Play; only a user gesture resumes audio.
  if (globalThis.AudioContext && globalThis.AudioWorkletNode) {
    try { preparePlayback().catch(() => {}); } catch {}
  }
  function buffer() {
    if (!takes.has(take)) takes.set(take, factoryTake(take));
    return takes.get(take)!;
  }
  function move(f: number, seconds = f * buffer().samples.length / buffer().rate) {
    position = f;
    slider.value = String(f * 360);
    onPosition(f, seconds);
    slider.setAttribute(
      "aria-valuetext",
      Math.round(seconds * 10) / 10 +
        " seconds",
    );
  }
  function command(type: string, args = {}) {
    source?.port.postMessage({ type, version: ++version, ...args });
  }
  function stopSource() {
    if (!source) return;
    command("stop");
    source.port.onmessage = null;
    source.port.close();
    source.disconnect();
    source = null;
  }
  function stop() {
    pending++;
    held = false;
    stopSource();
    if (recording) {
      recording.stop();
      recording = null;
      record.setAttribute("aria-pressed", "false");
      slider.disabled = false;
    }
    move(0);
  }
  async function play() {
    if (recording) return;
    const token = ++pending;
    stopSource();
    const audio = context();
    await Promise.all([audio.resume(), flushing.get(take), preparePlayback()]);
    if (token !== pending) return;
    const clip = buffer();
    if (position === 1 && !held) move(0);
    version = 0;
    const node = source = new AudioWorkletNode(audio, "atelier-disc", {
      numberOfInputs: 0, outputChannelCount: [1],
      processorOptions: { ...clip, position, loop: loop.checked, held },
    });
    node.port.onmessage = ({data}) => {
      if (source !== node || data.version !== version) return;
      if (data.ended) {
        stopSource();
        if (!held) move(1);
      } else if (!held) move(data.position);
    };
    node.connect(audio.destination);
  }
  const revisions = new Map<number, number>();
  async function capture() {
    if (recording) { stop(); return; }
    stop();
    const id = ++pending, slot = take, audio = context();
    let mic: MediaStream | undefined;
    try {
      await Promise.all([audio.resume(), micReady ??= audio.audioWorklet.addModule(new URL("./mic-audio.js", import.meta.url))]);
      if (id !== pending) return;
      mic = await navigator.mediaDevices.getUserMedia({audio:true});
      if (id !== pending) { mic.getTracks().forEach(t=>t.stop()); return; }
      const stream = mic;
      const input = audio.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(audio, "atelier-mic", {
        channelCount:1, channelCountMode:"explicit", outputChannelCount:[1],
      });
      const rate = audio.sampleRate, pageSeconds = 6, pageSize = rate*pageSeconds, chunks: Float32Array[] = [];
      const peaks = new Float32Array(barCount).fill(-1);
      let length = 0, page = 0, max = .0001;
      let startedAt: number | undefined, frame = 0, waveDirty = false;
      function paint() {
        if (waveDirty) {
          onWave(peaks.map(v => v < 0 ? -1 : v/max));
          waveDirty = false;
        }
        const seconds = Math.max(0, audio.currentTime - startedAt!);
        move((seconds % pageSeconds) / pageSeconds, seconds);
        frame = requestAnimationFrame(paint);
      }
      let flushed!: () => void;
      const finished = new Promise<void>(resolve => { flushed = resolve; });
      const session = recording = {
        stop() {
          cancelAnimationFrame(frame);
          flushing.set(slot, finished);
          input.disconnect();
          stream.getTracks().forEach(t=>t.stop());
          node.port.postMessage("stop");
        },
      };
      revisions.set(slot, id);
      node.port.onmessage = ({data:{samples,end,startedAt:origin}}) => {
        if (samples.length) chunks.push(samples);
        if (session === recording) {
          for (let i=0; i<samples.length; i++) {
            const n = length+i;
            if (n-page >= pageSize) { page += pageSize; peaks.fill(-1); max=.0001; }
            const k = Math.floor((n-page)*barCount/pageSize);
            peaks[k] = Math.max(peaks[k],Math.abs(samples[i]));
            max = Math.max(max,peaks[k]);
          }
          waveDirty = true;
          if (startedAt === undefined && origin !== undefined) {
            startedAt = origin;
            frame = requestAnimationFrame(paint);
          }
        }
        length += samples.length;
        if (!end) return;
        node.disconnect();
        node.port.close();
        flushed();
        if (flushing.get(slot)===finished) flushing.delete(slot);
        if (revisions.get(slot)!==id) return;
        if (length) {
          const pcm = new Float32Array(length);
          let offset = 0;
          for (const chunk of chunks) { pcm.set(chunk,offset); offset+=chunk.length; }
          takes.set(slot,{samples:pcm,rate});
        }
        if (take===slot && !recording) {
          readout.textContent = "TAKE 0"+slot;
          onWave(samplePeaks(buffer().samples));
        }
      };
      mic.getAudioTracks()[0].addEventListener("ended", () => {
        if (recording===session) stop();
      }, {once:true});
      input.connect(node);
      node.connect(audio.destination);
      slider.disabled = true;
      record.setAttribute("aria-pressed","true");
      readout.textContent = "REC 0"+slot;
      onWave(peaks.slice());
      move(0,0);
    } catch {
      mic?.getTracks().forEach(t=>t.stop());
      if (id===pending) readout.textContent = "MIC OFF";
    }
  }
  slider.oninput = () => {
    const f = Number(slider.value) / 360;
    move(f);
    command("seek", { position:f });
  };
  return {
    hold() {
      held = true;
      command("hold", {position});
    },
    turn(degrees: number) {
      const delta = degrees / 360;
      const next = position + delta;
      const bounded = loop.checked ? next-Math.floor(next) : Math.max(0,Math.min(1,next));
      command("drag", { delta: loop.checked ? delta : bounded-position });
      move(bounded);
    },
    release() {
      if (!held) return;
      held = false;
      command("release");
    },
    setLoop(enabled: boolean) {
      command("loop",{enabled});
    },
    play,
    stop,
    capture,
    select(n: number) {
      take = n;
      stop();
      readout.textContent = "TAKE 0" + n;
      onSelect(n);
      onWave(samplePeaks(buffer().samples));
    },
    dispose() {
      stop();
      ctx?.close();
    },
  };
}
