import assert from "node:assert/strict";
import { test } from "node:test";
import { Checkpoint } from "../src/lean/checkpoint.ts";
import { boundImageHistory, ImageBudget, imagePolicy } from "../src/lean/image-budget.ts";

globalThis.window = globalThis;

test("an unknown checkpoint outcome retries the original snapshot before new edits", async () => {
  const drawing = { strokes: [], labels: [], arrows: [] };
  const first = Promise.withResolvers();
  const requests = [];
  const states = [];
  const saver = new Checkpoint({}, 0, drawing, (state) => states.push(state), (request) => {
    requests.push(request);
    return requests.length === 1 ? first.promise : Promise.resolve(request.expected + 1);
  });
  try {
    drawing.labels.push({ text: "First" });
    saver.changed();
    const save = saver.flush();
    drawing.labels.push({ text: "Second" });
    saver.changed();
    first.reject("Connection closed");
    await assert.rejects(save, (error) => error === "Connection closed");
    assert.equal(states.at(-1).failed, true);
    await saver.flush();
    assert.equal(requests[0], requests[1]);
    assert.deepEqual(requests.map(({ expected, generation, drawing }) => [expected, generation, drawing.labels.length]), [
      [0, 1, 1], [0, 1, 1], [1, 2, 2],
    ]);
    assert.match(states.at(-1).message, /checkpoint 2/);
  } finally {
    saver.dispose();
  }
});

test("a corrected drawing can replace a checkpoint that storage definitively rejected", async () => {
  const drawing = { strokes: [], labels: [], arrows: [] };
  const requests = [];
  const saver = new Checkpoint({}, 0, drawing, () => {}, async (request) => {
    requests.push(request);
    if (requests.length === 1) throw { code: "invalid_request", message: "Drawing exceeds the size limit" };
    return 1;
  });
  try {
    drawing.labels.push({ text: "Oversized" });
    saver.changed();
    await assert.rejects(saver.flush(), { code: "invalid_request" });
    drawing.labels.pop();
    saver.changed();
    await saver.flush();
    assert.deepEqual(requests.map(({ expected, generation, drawing }) => [expected, generation, drawing.labels.length]), [
      [0, 1, 1], [0, 2, 0],
    ]);
  } finally {
    saver.dispose();
  }
});

const file = (id, dataURL) => ({ id, dataURL, mimeType: "image/png" });

test("image admission checks combined pixels and encoded bytes before adding files", async () => {
  let inspections = 0;
  const budget = new ImageBudget(async () => { inspections++; return [4096, 4096]; });
  const loaded = { a: file("a", "one"), b: file("b", "two") };
  await budget.check(loaded, { a: loaded.a });
  assert.equal(inspections, 2);
  await assert.rejects(budget.check(loaded, { c: file("c", "three") }), /pixel limit/);
  assert.equal(inspections, 3);
  await assert.rejects(budget.check(loaded, { c: file("c", "x".repeat(imagePolicy.maxSceneDataUrlBytes)) }), /size or count limit/);
  assert.equal(inspections, 3);
});

test("history retains recent image edits within the encoded byte budget", () => {
  const makeFiles = (id) => ({ [id]: file(id, "x".repeat(imagePolicy.maxSceneDataUrlBytes)) });
  const live = makeFiles("c");
  const recent = { scene: { files: makeFiles("b") } };
  const repeated = { scene: { files: live } };
  const history = [{ scene: { files: makeFiles("a") } }, recent, repeated];
  boundImageHistory(live, history);
  assert.deepEqual(history, [recent, repeated]);
});
