// Runs Beveridge-Large-C (Apache-2.0) with onnxruntime-node. The graph in beveridge.onnx.gz holds no weights:
// it points at the places of the published model.safetensors. See README.md for how it was made.

export const BEVERIDGE_MODEL = "sathiskumarjothi0/Beveridge-Large-C";

const QUESTION = "Which control comes next?";
const SPECIAL = { start: 50281, end: 50282 };
const STOP = new Set("a an the of to in on at by for from with and or is are was were be been did does do how many much what which who whose whether any at least more than less each this that these those it its as per within single there their ask asks".split(" "));
const words = text => text.toLowerCase().match(/[a-z][a-z0-9_-]*/g) ?? [];

/** Whether the document mentions an option: as a whole, and the share of its words. The other features only concern numbers. */
export function lexical(state, option) {
  const low = state.toLowerCase(), seen = new Set(words(low)), own = words(option).filter(word => !STOP.has(word));
  return [low.includes(option.toLowerCase()) ? 1 : 0, own.filter(word => seen.has(word)).length / Math.max(own.length, 1), 0, 1, 0];
}

/** The request as one row of tokens. Each part starts at a space, where the tokenizer splits anyway, so their places are known. */
export function prompt(encode, state, options) {
  const ids = [SPECIAL.start], add = text => {
    const from = ids.length;
    ids.push(...encode(text));
    return [from, ids.length];
  };
  add("[Q1] choice:");
  const question = add(` ${QUESTION}`), places = [];
  for (const { name, kind } of options) {
    add(" [O]");
    places.push(add(` ${name}: ${kind}`));
  }
  add(" [STATE]");
  add(` ${state}`);
  ids.push(SPECIAL.end);
  return { ids, question, places };
}

export class Beveridge {
  constructor(session, encode, Tensor) {
    Object.assign(this, { session, encode, Tensor });
  }

  async rank(state, options) {
    const { ids, question, places } = prompt(this.encode, state, options), { Tensor } = this;
    const average = spans => {
      const weights = new Float32Array(spans.length * ids.length);
      spans.forEach(([from, to], row) => weights.fill(1 / (to - from), row * ids.length + from, row * ids.length + to));
      return new Tensor("float32", weights, [spans.length, ids.length]);
    };
    const { probabilities } = await this.session.run({
      input_ids: new Tensor("int64", BigInt64Array.from(ids, BigInt), [1, ids.length]),
      question: average([question]),
      options: average(places),
      lexical: new Tensor("float32", Float32Array.from(options.flatMap(({ name }) => lexical(state, name))), [options.length, 5]),
    });
    return Array.from(probabilities.data);
  }
}
