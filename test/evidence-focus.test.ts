import assert from "node:assert/strict";
import { test } from "node:test";

test("远距离证据跳转先同步定位，再开始高亮", async () => {
  const modulePath = new URL("../public/js/evidence-focus.js", import.meta.url).href;
  const { focusEvidenceTarget } = (await import(modulePath)) as {
    focusEvidenceTarget: (
      target: object,
      clock: {
        setTimeout: (callback: () => void, delay: number) => object;
        clearTimeout: (timer: object) => void;
      },
    ) => void;
  };

  const events: string[] = [];
  let timeoutCallback: (() => void) | undefined;
  const timer = {};
  const classList = {
    add: (name: string) => events.push(`add:${name}`),
    remove: (name: string) => events.push(`remove:${name}`),
  };
  const target = {
    classList,
    scrollIntoView: (options: { behavior: string; block: string }) => {
      events.push(`scroll:${options.behavior}:${options.block}`);
    },
  };
  Object.defineProperty(target, "offsetWidth", {
    get: () => {
      events.push("layout");
      return 100;
    },
  });

  focusEvidenceTarget(target, {
    setTimeout: (callback, delay) => {
      events.push(`timer:${delay}`);
      timeoutCallback = callback;
      return timer;
    },
    clearTimeout: () => events.push("clear-timer"),
  });

  assert.deepEqual(events, [
    "scroll:auto:center",
    "remove:evidence-target",
    "layout",
    "add:evidence-target",
    "timer:2400",
  ]);

  timeoutCallback?.();
  assert.equal(events.at(-1), "remove:evidence-target");
});
