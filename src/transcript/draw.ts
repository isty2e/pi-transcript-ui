export function withExit<T>(operation: () => T, reconcile: () => void): T {
  let completed = false;
  try {
    const result = operation();
    completed = true;
    return result;
  } finally {
    try { reconcile(); }
    catch (error) { if (completed) throw error; }
  }
}

export function contentDraw(requestRender: () => void, publishesOnDraw: () => boolean, busy: () => boolean) {
  let drawing = false, active = true;
  let pending: symbol | undefined, independent: symbol | undefined;
  let correctable = false, deferred = false;
  let menuSpent = false, retryMenu = false;

  function input() {
    if (!drawing && !busy()) { independent = Symbol(); menuSpent = false; }
  }

  // Pi may start drawing or deliver another input before scheduling returns.
  function schedule(content: boolean, propagate = false) {
    if (!active) return;
    if (!pending && (drawing || busy())) {
      deferred ||= content;
      return;
    }
    content ||= deferred;
    deferred = false;
    let failure: {error: unknown} | undefined;
    while (active) {
      const menu = retryMenu;
      if (menu) { retryMenu = false; menuSpent = true; }
      if (pending || !(menu || content && (independent || correctable))) break;
      const mark = independent, token = pending = Symbol();
      if (content) correctable = false;
      try {
        requestRender();
        if (pending === token && !publishesOnDraw()) pending = undefined;
        break;
      } catch (error) {
        failure ??= {error};
        if (pending !== token) break;
        pending = undefined;
        if (independent === mark) independent = undefined;
        content = !!independent;
      }
    }
    if (propagate && failure) throw failure.error;
  }

  function request() {
    schedule(true, true);
  }

  function flush() {
    const content = deferred;
    if (content || retryMenu) schedule(content);
  }

  return {
    input, request, flush,
    menu(complete: boolean) {
      if (complete) { retryMenu = menuSpent = false; return; }
      if (menuSpent || !active || drawing) return;
      retryMenu = true;
      schedule(false);
    },
    isActive: () => active,
    get drawing() { return drawing; },
    delivered() { menuSpent = false; independent = Symbol(); },
    changed() { schedule(true); },
    begin() {
      correctable = !!independent || !pending;
      pending = independent = undefined;
      deferred = false;
      drawing = true;
    },
    finish() {
      drawing = false;
      flush();
    },
    detach() {
      active = false;
      menuSpent = retryMenu = false;
      correctable = deferred = false;
      pending = independent = undefined;
    },
  };
}
