// Runs on the browser audio thread: passes microphone samples to the page in small batches.
class UnswitchCapture extends AudioWorkletProcessor {
  constructor() {
    super();
    this.buffer = new Float32Array(2048);
    this.filled = 0;
    this.listening = false;
    this.generation = 0;
    this.port.onmessage = ({ data }) => {
      this.filled = 0;
      this.listening = data.listening;
      this.generation = data.generation;
    };
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (channel && this.listening) {
      for (let i = 0; i < channel.length; i++) {
        this.buffer[this.filled++] = channel[i];
        if (this.filled === this.buffer.length) {
          const samples = this.buffer.slice();
          this.port.postMessage({ generation: this.generation, samples }, [samples.buffer]);
          this.filled = 0;
        }
      }
    }
    return true;
  }
}
registerProcessor("unswitch-capture", UnswitchCapture);
