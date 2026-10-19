import assert from "node:assert/strict";
import { test } from "node:test";

interface RequestScope {
  current(): number;
  advance(): number;
  isCurrent(token: number): boolean;
  register(token: number, controller: AbortController): () => void;
  cancel(token?: number): number;
}

const modulePath = new URL("../public/js/request-scope.js", import.meta.url).href;
const { createRequestScope } = (await import(modulePath)) as {
  createRequestScope(): RequestScope;
};

test("advancing from A to B invalidates A", () => {
  const scope = createRequestScope();
  assert.equal(scope.current(), 0);

  const tokenA = scope.advance();
  assert.equal(scope.isCurrent(tokenA), true);

  const tokenB = scope.advance();
  assert.equal(scope.isCurrent(tokenA), false);
  assert.equal(scope.isCurrent(tokenB), true);
  assert.equal(scope.current(), tokenB);
});

test("A to B to A uses distinct tokens and rejects the first A", () => {
  const scope = createRequestScope();
  const firstA = scope.advance();
  const tokenB = scope.advance();
  const secondA = scope.advance();

  assert.notEqual(firstA, secondA);
  assert.equal(scope.isCurrent(firstA), false);
  assert.equal(scope.isCurrent(tokenB), false);
  assert.equal(scope.isCurrent(secondA), true);
});

test("advancing aborts controllers registered to the old epoch", () => {
  const scope = createRequestScope();
  const tokenA = scope.advance();
  const controllerA = new AbortController();
  scope.register(tokenA, controllerA);

  const tokenB = scope.advance();
  assert.equal(controllerA.signal.aborted, true);
  assert.equal(scope.isCurrent(tokenB), true);

  const staleController = new AbortController();
  scope.register(tokenA, staleController);
  assert.equal(staleController.signal.aborted, true);
});

test("controllers can be cancelled or unregistered explicitly", () => {
  const scope = createRequestScope();
  const token = scope.advance();
  const cancelled = new AbortController();
  scope.register(token, cancelled);

  assert.equal(scope.cancel(token), 1);
  assert.equal(cancelled.signal.aborted, true);
  assert.equal(scope.cancel(token), 0);

  const released = new AbortController();
  const unregister = scope.register(token, released);
  unregister();
  scope.advance();
  assert.equal(released.signal.aborted, false);
});
