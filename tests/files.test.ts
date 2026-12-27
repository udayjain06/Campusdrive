import test from "node:test";
import assert from "node:assert/strict";
import { matchesFileSignature } from "../lib/handlers/files";
import { isAllowedFileType } from "../lib/config";
import { readReservedUpload } from "../lib/handlers/uploads";

test("file validation checks extension, MIME and PDF signature", () => {
  assert.equal(isAllowedFileType("notes.pdf", "application/pdf").allowed, true);
  assert.equal(isAllowedFileType("notes.pdf", "text/html").allowed, false);
  assert.equal(isAllowedFileType("notes.exe", "application/octet-stream").allowed, false);
  assert.equal(matchesFileSignature(Buffer.from("%PDF-1.7\n"), "pdf"), true);
  assert.equal(matchesFileSignature(Buffer.from("<html>"), "pdf"), false);
  assert.equal(matchesFileSignature(Buffer.from([0xff, 0xd8, 0xff]), "jpg"), true);
  assert.equal(matchesFileSignature(Buffer.from([137,80,78,71,13,10,26,10]), "png"), true);
});

test("reserved upload reading bounds memory and rejects size mismatches", async () => {
  let cancelled = false;
  const oversized = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array(4)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readReservedUpload(oversized, 3), /size does not match/);
  assert.equal(cancelled, true);
  const exact = new ReadableStream<Uint8Array>({
    start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); controller.close(); },
  });
  assert.deepEqual(await readReservedUpload(exact, 3), Buffer.from([1, 2, 3]));
});
