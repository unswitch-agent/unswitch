// Runs on the browser audio thread: passes microphone samples to the page in small batches.
class UnswitchCapture extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.buffer = new Float32Array(options?.processorOptions?.chunkSamples ?? 2048);
    this.filled = 0;
    this.listening = false;
    this.generation = 0;
    this.reference = null;
    this.port.onmessage = ({ data }) => {
      this.filled = 0;
      this.listening = data.listening;
      this.generation = data.generation;
      // While something is played. Keep the exact speaker reference aligned with the mic block.
      this.reference = data.monitorPlayback ? new Float32Array(this.buffer.length) : null;
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    const speaker = inputs[1]?.[0];
    if (channel && this.listening) {
      for (let i = 0; i < channel.length; i++) {
        if (this.reference) this.reference[this.filled] = speaker?.[i] ?? 0;
        this.buffer[this.filled++] = channel[i];
        if (this.filled === this.buffer.length) {
          const samples = this.buffer.slice();
          const reference = this.reference?.slice();
          this.port.postMessage({ generation: this.generation, samples, reference },
            reference ? [samples.buffer, reference.buffer] : [samples.buffer]);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("unswitch-capture", UnswitchCapture);
