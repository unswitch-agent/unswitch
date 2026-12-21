import assert from "node:assert/strict";
import { test } from "node:test";
import { checkAttachment } from "../server/broker/transaction.ts";
import { credentialFinding } from "../server/disclosure/precheck.ts";

// Baseline JPEG header with the standard AC Huffman table symbols (ITU T.81, K.5), as written
// by phone cameras and common encoders. No image content or personal metadata.
const luminance = Buffer.from(
  "01020300041105122131410613516107227114328191a1082342b1c11552d1f02433627282090a161718191a25262728292a" +
  "3435363738393a434445464748494a535455565758595a636465666768696a737475767778797a838485868788898a", "hex");
const photo = Buffer.concat([Buffer.from("ffd8ffc400b510", "hex"), luminance, Buffer.alloc(300 * 1024, 0x9d), Buffer.from("ffd9", "hex")]);

test("a photo's standard compression table is not a credential", () => {
  assert.equal(credentialFinding(photo.toString("utf8")), "credential", "the fixture must reproduce the false match");
  assert.doesNotThrow(() => checkAttachment(photo));
  // An embedded thumbnail and a table across a scan boundary carry the same bytes.
  for (const at of [256 * 1024 - 20, 256 * 1024 - 8192 - 20]) {
    assert.doesNotThrow(() => checkAttachment(Buffer.concat([photo.subarray(0, 200), Buffer.alloc(at - 200, 0x9d), photo])));
  }
});

test("a credential inside a photo is still blocked", () => {
  const token = Buffer.from(" 123456789:" + "AbCdEf012345".repeat(3) + " ");
  for (const bytes of [Buffer.concat([photo, token]), Buffer.concat([photo.subarray(0, 100), token, photo])]) {
    assert.throws(() => checkAttachment(bytes), /Remove the credential/);
  }
});
