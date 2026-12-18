import assert from "node:assert/strict";
import fs from "node:fs";

const read = file => fs.readFileSync(file, "utf8");
const registry = JSON.parse(read("formal/invariants.json"));
const models = fs.readdirSync("formal/quint").filter(name => name.endsWith(".qnt"));
assert.deepEqual(registry.map(spec => spec.file).sort(), models.sort());
const proofs = read("rust/policy-kernel/src/kani_proofs.rs");
for (const { file, invariants, required, runtime, kani = [] } of registry) {
  const model = read("formal/quint/" + file);
  const name = file.slice(0, -4);
  assert.ok(read(runtime).includes('("' + name + '")'), "Missing replay for " + file);
  assert.ok(invariants.length && required.length, "No evidence for " + file);
  for (const id of invariants) assert.ok(model.includes("val " + id + " ="), id);
  for (const proof of kani) assert.ok(proofs.includes("#[kani::proof]\nfn " + proof + "("), proof);
  for (const test of required) {
    assert.ok(model.includes("run " + test + " ="), test);
    const trace = JSON.parse(read("formal/quint/traces/" + name + "_" + test + ".itf.json"));
    assert.equal(trace["#meta"].source, "formal/quint/" + file);
    assert.ok(trace.states.length > 1, test);
  }
  console.log(file, { invariants, required, kani });
}
