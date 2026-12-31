import assert from "node:assert/strict";
import test from "node:test";
import { createDialogController } from "./dialog-state.js";

test("dialog controller invalidates stale tokens and guards overlapping saves", async () => {
  const states: boolean[] = [];
  const ctrl = createDialogController((busy) => states.push(busy));

  const t1 = ctrl.begin();
  assert.equal(ctrl.isCurrent(t1), true);
  const t2 = ctrl.begin();
  assert.equal(ctrl.isCurrent(t1), false);
  assert.equal(ctrl.isCurrent(t2), true);
  ctrl.invalidate();
  assert.equal(ctrl.isCurrent(t2), false);

  let release!: () => void;
  const first = ctrl.runSave(
    () =>
      new Promise<string>((resolve) => {
        release = () => resolve("ok");
      })
  );
  assert.equal(ctrl.saving, true);
  // Concurrent save is ignored while saving is active.
  const second = await ctrl.runSave(async () => "duplicate");
  assert.equal(second, undefined);
  release();
  assert.equal(await first, "ok");
  assert.equal(ctrl.saving, false);
  assert.deepEqual(states, [true, false]);
});
