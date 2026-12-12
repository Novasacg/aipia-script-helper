/**
 * Tracks the lifetime of async work without depending on the DOM.
 * Each advance returns a unique token and aborts controllers from older epochs.
 */
export function createRequestScope() {
  let epoch = 0;
  const controllersByEpoch = new Map();

  const abortController = (controller) => {
    if (!controller.signal?.aborted) controller.abort();
  };

  const cancelEpoch = (token) => {
    const controllers = controllersByEpoch.get(token);
    if (!controllers) return 0;
    controllersByEpoch.delete(token);
    for (const controller of controllers) abortController(controller);
    return controllers.size;
  };

  return {
    current() {
      return epoch;
    },

    advance() {
      epoch += 1;
      for (const token of Array.from(controllersByEpoch.keys())) {
        if (token !== epoch) cancelEpoch(token);
      }
      return epoch;
    },

    isCurrent(token) {
      return token === epoch;
    },

    register(token, controller) {
      if (!controller || typeof controller.abort !== "function") {
        throw new TypeError("controller must be an AbortController");
      }
      if (controller.signal?.aborted) return () => {};
      if (token !== epoch) {
        controller.abort();
        return () => {};
      }

      let controllers = controllersByEpoch.get(token);
      if (!controllers) {
        controllers = new Set();
        controllersByEpoch.set(token, controllers);
      }
      controllers.add(controller);

      return () => {
        const active = controllersByEpoch.get(token);
        if (!active) return;
        active.delete(controller);
        if (active.size === 0) controllersByEpoch.delete(token);
      };
    },

    async run(token, request) {
      const controller = new AbortController();
      const unregister = this.register(token, controller);
      try {
        controller.signal.throwIfAborted();
        return await request(controller.signal);
      } finally {
        unregister();
      }
    },

    cancel(token = epoch) {
      return cancelEpoch(token);
    },
  };
}
