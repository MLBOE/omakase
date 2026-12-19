// Slow watchdog checks run separately from the deterministic contracts.
import assert from "node:assert/strict";
import { test } from "node:test";
import { stub, view } from "./support.mjs";
test("streaming deadlines", { concurrency: true }, async (parent) =>
  Promise.all(
    [false, true].map((partial) =>
      parent.test(`actual agy review deadline, inspection ${partial}`, { timeout: 54000 }, async (t) => {
        const s = await stub(t);
        if (partial) s.responses.push([view("note")]);
        s.responses.push(async (_b, _q, res) => {
          res.write("{");
          await new Promise((ok) => res.once("close", ok));
          return "{}";
        });
        const start = performance.now();
        const output = JSON.parse(await s.launch(s.event()));
        const elapsed = performance.now() - start;
        assert.ok(elapsed >= 43000 && elapsed < 50000);
        assert.equal(output.decision, partial ? "deny" : "force_ask");
        assert.equal(s.audit().failure, "deadline");
        assert.equal(s.audit().inspectionStarted, partial);
        assert.equal(s.audit().technical_stop, partial);
      }),
    ),
  ),
);
