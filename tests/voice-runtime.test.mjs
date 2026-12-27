// packaging/mac/build.sh also runs this file inside the finished app, so it can only import what the app ships.
import assert from "node:assert/strict";
import { test } from "node:test";

// Minimal ONNX protobuf encoder for a 2-node opset-13 dynamic-quantized int8 graph:
//   DynamicQuantizeLinear(x) -> (x_q, x_scale, x_zp)
//   MatMulInteger(x_q, w_q, x_zp) -> y_int32
// Exercises the same CPU int8 quantization & MatMulInteger kernels used by pinned Kokoro q8 and Whisper q8 models.
function varint(n) {
  const out = [];
  let v = n >>> 0;
  while (v >= 0x80) {
    out.push((v & 0x7f) | 0x80);
    v >>>= 7;
  }
  out.push(v);
  return Buffer.from(out);
}
const tag = (field, wire) => varint((field << 3) | wire);
const fieldVarint = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
const fieldBytes = (field, bytes) => Buffer.concat([tag(field, 2), varint(bytes.length), bytes]);
const fieldStr = (field, text) => fieldBytes(field, Buffer.from(text, "utf8"));

function valueInfo(name, elemType, dims) {
  const shape = Buffer.concat(dims.map((d) => fieldBytes(1, fieldVarint(1, d))));
  const tensorType = Buffer.concat([fieldVarint(1, elemType), fieldBytes(2, shape)]);
  return Buffer.concat([fieldStr(1, name), fieldBytes(2, fieldBytes(1, tensorType))]);
}

function tensor(name, dataType, dims, rawData) {
  return Buffer.concat([
    ...dims.map((d) => fieldVarint(1, d)),
    fieldVarint(2, dataType),
    fieldStr(8, name),
    fieldBytes(9, rawData),
  ]);
}

function node(opType, inputs, outputs) {
  return Buffer.concat([
    ...inputs.map((i) => fieldStr(1, i)),
    ...outputs.map((o) => fieldStr(2, o)),
    fieldStr(4, opType),
  ]);
}

// Weights w_q: uint8 [4, 2] = [[1, 2], [3, 4], [5, 6], [7, 8]]
const FLOAT = 1;
const UINT8 = 2;
const INT32 = 6;
const graph = Buffer.concat([
  fieldBytes(1, node("DynamicQuantizeLinear", ["x"], ["x_q", "x_scale", "x_zp"])),
  fieldBytes(1, node("MatMulInteger", ["x_q", "w_q", "x_zp"], ["y_int32"])),
  fieldStr(2, "kokoro_whisper_q8_smoke"),
  fieldBytes(5, tensor("w_q", UINT8, [4, 2], Buffer.from([1, 2, 3, 4, 5, 6, 7, 8]))),
  fieldBytes(11, valueInfo("x", FLOAT, [1, 4])),
  fieldBytes(12, valueInfo("y_int32", INT32, [1, 2])),
  fieldBytes(12, valueInfo("x_scale", FLOAT, [])),
]);

const opset = Buffer.concat([fieldStr(1, ""), fieldVarint(2, 13)]);
const model = Buffer.concat([fieldVarint(1, 7), fieldBytes(7, graph), fieldBytes(8, opset)]);

test("the native CPU runtime executes quantized int8 voice model operators", async () => {
  process.env.ORT_DISABLE_TELEMETRY = "1";
  const { InferenceSession, Tensor } = await import("onnxruntime-node");
  const session = await InferenceSession.create(model, { executionProviders: ["cpu"] });
  try {
    const x = Float32Array.of(0, 1, 2, 3);
    const { y_int32, x_scale } = await session.run({ x: new Tensor("float32", x, [1, 4]) });
    assert.deepEqual(y_int32.dims, [1, 2]);
    const scale = Number(x_scale.data[0]);
    assert.ok(scale > 0, "expected positive quantization scale");
    // Exact float dot products:
    // col 0: 0*1 + 1*3 + 2*5 + 3*7 = 34
    // col 1: 0*2 + 1*4 + 2*6 + 3*8 = 40
    const approx0 = Number(y_int32.data[0]) * scale;
    const approx1 = Number(y_int32.data[1]) * scale;
    assert.ok(Math.abs(approx0 - 34) < 0.25, `expected ~34, got ${approx0}`);
    assert.ok(Math.abs(approx1 - 40) < 0.25, `expected ~40, got ${approx1}`);
  } finally {
    await session.release();
  }
});
