import type { Component, ScrollView, TuiMouseEvent } from "@earendil-works/pi-tui";
import { NativeMethods, reportSafely, type CleanupOutcome } from "../hooks.ts";
import { compacted, restore, sameAction, samePoint, type Offer } from "./compaction.ts";
import { forward, notifyClaim, sameRole, type Dispatch, type Hit, type Participant, type Route, type Surface } from "./target.ts";

type Target = Dispatch["target"];
interface RawMouse { button: number; release: boolean }

export interface MouseHost {
  mouseCapture?: Target | undefined;
  mousePressTarget?: Target | undefined;
  mousePressPoint?: object | undefined;
  mousePressMoved: boolean;
  selectionPressActive: boolean;
  selectionDragged: boolean;
  selectionAnchor?: Anchor;
  selectionInitialRange?: {start: Anchor};
  lastComponentClick?: object | undefined;
  requestRender(): void;
  handleMouseEvent(raw: RawMouse): void;
  handleSelectionMouseEvent(raw: RawMouse): void;
  dispatchMouseToTarget(event: TuiMouseEvent, target: Target): Dispatch | undefined;
  applyMouseDispatchResult(event: TuiMouseEvent, result: Dispatch): boolean;
  clearComponentMouseGesture(): void;
  clearTextSelection(): void;
  resetTextSelection(): void;
}

interface Anchor {scrollView?: ScrollView; row: number}
interface Selection {
  readonly anchor: Anchor;
  readonly range: {start: Anchor} | undefined;
  readonly press: TuiMouseEvent;
  roles: Route;
  offer: Offer | undefined;
}

interface Records {
  readonly target: Target | undefined;
  readonly point: object | undefined;
  readonly capture: Target | undefined;
  readonly anchor: Anchor | undefined;
  readonly selection: Selection | undefined;
}

interface Press {
  readonly button: number;
  click: boolean;
}

interface Turn {
  readonly outer: Turn | undefined;
  readonly fresh: Press | undefined;
  readonly ending: object | undefined;
  readonly before: Records;
  readonly generation: number;
  readonly selection: Selection | undefined;
  transcript: boolean;
  pending?: {event: TuiMouseEvent; hit: Hit};
  clicked?: boolean;
  protectClear?: boolean;
  displaced?: {late: Target; target: Target | undefined; point: object | undefined; moved: boolean};
  hidden?: {target: Target; point: object};
}

interface Continuation {
  readonly route: Route;
  readonly right: { click: boolean };
  readonly attachment: object;
}

function localEvent(event: TuiMouseEvent, original: TuiMouseEvent): TuiMouseEvent {
  return {...event, x: event.screenX - original.screenX + original.x,
    y: event.screenY - original.screenY + original.y, width: original.width, height: original.height};
}

function targetScope(route: Route, target: Target, event: TuiMouseEvent): Route {
  const issuer = route.at(-1)!;
  const {component, originX, originY, width, height} = target;
  const point = issuer.local;
  if (component === issuer.component && point.screenX - point.x === originX && point.screenY - point.y === originY &&
      point.width === width && point.height === height) return route;

  const local = {...event, x: event.screenX - originX, y: event.screenY - originY, width, height};
  if (component === issuer.component) return [...route.slice(0, -1), {...issuer, local}];
  const handle = component.handleMouse;
  return [{component, local, path: [...issuer.path, component, handle],
    valid: () => issuer.valid() && !!handle && component.handleMouse === handle,
    invoke: next => handle?.call(component, next), ...(issuer.failed && {failed: issuer.failed})}];
}

function inert(): Component { return {render: () => [], invalidate() {}}; }

const hooks = ["handleMouseEvent", "handleSelectionMouseEvent", "dispatchMouseToTarget", "applyMouseDispatchResult",
  "clearTextSelection", "clearComponentMouseGesture"] as const;

export function supportsGestures(screen: MouseHost): boolean {
  const records = ["mouseCapture", "mousePressTarget", "mousePressPoint", "mousePressMoved", "lastComponentClick"];
  return hooks.every(key => typeof screen[key] === "function") && typeof screen.resetTextSelection === "function" &&
    records.every(key => Object.getOwnPropertyDescriptor(screen, key)?.writable === true);
}

export function gestures(screen: MouseHost, view: ScrollView, current: () => boolean,
    release: (outcome: CleanupOutcome) => void, diagnostic: (error: unknown) => void) {
  const report = (error: unknown) => reportSafely(() => diagnostic(error));
  const methods = new NativeMethods(screen, [...hooks]);
  const {handleMouseEvent, handleSelectionMouseEvent, dispatchMouseToTarget, applyMouseDispatchResult,
    clearTextSelection, clearComponentMouseGesture} = screen;
  const retained = new WeakMap<Target, Continuation>();
  let counters = new WeakMap<Component, {path: Participant["path"]; counter: Component}>();
  let attachment = {}, disposed = false;
  let selection: Selection | undefined, turn: Turn | undefined;
  let generation = 0, publication = 0, reportedStop = false;
  let outstanding: Press | undefined;
  let captureDue: {target: Target; token: object} | undefined;
  let dispatching: Turn | undefined;
  let installing: {turn: Turn | undefined; capture: Target | undefined; transcript: boolean} | undefined;
  let delivering = 0;
  const calls = new WeakMap<Dispatch, Records>();

  function records(): Records {
    return {target: screen.mousePressTarget, point: screen.mousePressPoint, capture: screen.mouseCapture,
      anchor: screen.selectionAnchor, selection};
  }

  function interrupt() {
    generation++;
    if (installing) installing.capture = screen.mouseCapture;
  }

  function transferred(active: Turn) {
    return active.generation !== generation;
  }

  function captureOwner() {
    if (outstanding) return outstanding;
    for (let active = turn; active; active = active.outer)
      if (active.ending) return active.ending;
  }

  function beginRelease(button: number, directed: boolean) {
    if (!directed) {
      // A release before press installation cannot finish the previous
      // selection or leave Pi a late target, even inside a focus callback.
      for (let active = turn; active; active = active.outer) {
        if (!active.fresh || button !== 3 && button !== active.fresh.button) continue;
        if (!transferred(active)) interrupt();
        if (active.fresh.button === 0 && screen.selectionPressActive) cancel(active.before.selection);
        break;
      }
      if (button !== 3 && button !== (outstanding?.button ?? 0)) return;
    }
    const ending = outstanding ?? {};
    outstanding = undefined;
    return ending;
  }

  function consumed(event: TuiMouseEvent): Dispatch {
    const target = {component: inert(), originX: event.screenX - event.x,
      originY: event.screenY - event.y, width: event.width, height: event.height};
    if (event.type === "press") retained.set(target, {route: [], right: {click: false}, attachment});
    return {handled: true, render: true, target};
  }

  function owns(origin: Selection | undefined): origin is Selection {
    return !!origin && origin === selection && (origin.range
      ? origin.range === screen.selectionInitialRange : origin.anchor === screen.selectionAnchor);
  }

  function cancel(origin: Selection | undefined) {
    if (!owns(origin)) return;
    selection = undefined;
    screen.resetTextSelection();
    screen.requestRender();
  }

  function disarm() {
    publication++;
    if (selection) {
      selection.offer = undefined;
      selection.roles = [];
    }
    // A draw can overlap inside the press handler, before Pi installs its target.
    for (let active = turn; active; active = active.outer)
      if (active.fresh) active.fresh.click = false;
    for (const target of [screen.mousePressTarget, screen.mouseCapture]) {
      const direct = target && retained.get(target);
      if (direct) direct.right.click = false;
    }
  }

  function reset() {
    interrupt();
    disarm();
    reportedStop = false;
    attachment = {};
    counters = new WeakMap();
    if (screen.selectionPressActive) cancel(selection);
    selection = undefined;
    const press = screen.mousePressTarget, capture = screen.mouseCapture;
    if (press && retained.has(press) || capture && retained.has(capture)) {
      if ((!press || retained.has(press)) && (!capture || retained.has(capture))) clearComponentMouseGesture.call(screen);
      else {
        if (press && retained.has(press)) screen.mousePressTarget = screen.mousePressPoint = undefined;
        if (capture && retained.has(capture)) screen.mouseCapture = undefined;
      }
    }
    outstanding = captureDue = undefined;
    if (installing) installing.capture = screen.mouseCapture;
  }

  function restrict(origin: Selection, next: Offer | undefined) {
    const prior = origin.offer;
    if (!prior) return;
    if (!next || !samePoint(prior, next) || !next.valid() || !prior.valid()) origin.offer = undefined;
    else if (prior.span && !sameAction(prior, next)) origin.offer = {...prior, span: undefined};
  }

  function publish(hit?: Surface) {
    publication++;
    const origin = selection;
    if (!hit || !owns(origin) || !origin.offer || screen.selectionDragged || turn?.clicked && turn.selection === origin) return;
    const y = (origin.range?.start ?? origin.anchor).row;
    try { restrict(origin, hit({...origin.press, y})?.offer); }
    catch (error) { origin.offer = undefined; report(error); }
  }

  // Pi compares target.component for click counts, but saves the whole target for
  // dispatch. Only the latter carries the authority to finish a particular press.
  function retain(result: Dispatch, event: TuiMouseEvent, route: Route, right: Continuation["right"]): Dispatch {
    const original = result.target, issuer = route.at(-1)!;
    const delegatedTarget = original.component !== issuer.component;
    const scope = targetScope(route, original, event);
    if (delegatedTarget && event.type !== "press") right = {click: false};
    const path = scope.at(-1)!.path;
    const previous = counters.get(original.component);
    const counter = previous && previous.path.length === path.length && path.every((v, i) => v === previous.path[i])
      ? previous.counter : inert();
    counters.set(original.component, {path, counter});
    const target = {...original, component: counter};
    retained.set(target, {route: scope, right, attachment});
    return {...result, target, focusTarget: result.focusTarget ?? original.component};
  }

  function deliver(event: TuiMouseEvent, route: Route, direct?: Continuation, displayed?: Route): Dispatch | undefined {
    const phase = event.type, press = phase === "press", click = phase === "click";
    const free = phase === "wheel" || phase === "move";
    const start = generation, origin = displayed && turn?.selection;
    const live = () => start === generation && !disposed && current() && (!origin || owns(origin));
    const counted = direct && click ? screen.lastComponentClick : undefined;
    const failed = () => {
      if (direct) direct.right.click = false;
      if (counted && counted === screen.lastComponentClick) screen.lastComponentClick = undefined;
      if (origin && click) cancel(origin);
      return consumed(event);
    };
    for (let index = 0; index < route.length; index++) {
      const role = route[index]!;
      if (role.kind && !press && !click) continue;
      const point = displayed?.[index];
      if (displayed && (!point || !sameRole(role, point, phase === "drag"))) return;
      let eligible = false;
      try { eligible = role.valid(); }
      catch (error) {
        reportSafely(() => role.failed?.());
        report(error);
      }
      if (!live()) return failed();
      if (!eligible) {
        if (free || direct && !click && !press) continue;
        return press || direct && click ? failed() : undefined;
      }
      const local = localEvent(event, point?.local ?? role.local);
      try {
        let result = forward(role.component, local, role.invoke(local));
        if (!live()) return failed();
        if (!result) continue;
        result = notifyClaim(role, result, direct?.route.at(-1), report, live);
        if (!live()) return failed();
        if (press || result.capture) result = retain(result, event, route.slice(0, index + 1),
          direct?.right ?? (press && turn?.fresh || {click: false}));
        return live() ? result : failed();
      } catch (error) {
        reportSafely(() => role.failed?.());
        report(error);
        return failed();
      }
    }
  }

  function activate(origin: Selection, event: TuiMouseEvent, hit: Hit) {
    const start = generation, frame = publication;
    const live = () => start === generation && frame === publication && current() && !disposed && owns(origin);
    try {
      if (event.button === "left" && origin.offer) {
        restrict(origin, hit.offer);
        const offer = origin.offer;
        if (offer && compacted(offer) && live()) {
          const local = {...event, x: offer.local.x, y: offer.local.y, width: offer.local.width, height: offer.local.height};
          const response = restore(offer, local, live);
          screen.requestRender();
          if (response === "interrupted" || !live()) { cancel(origin); return consumed(event); }
          const result = forward(offer.restoreOwner(), local, response);
          if (!result) return;
          const claim = notifyClaim(offer, result, undefined, report, live);
          return live() ? claim : consumed(event);
        }
        if (!live()) return consumed(event);
      }
      if (!hit.stop) return deliver(event, origin.roles, undefined, hit.roles);
    } catch (error) {
      report(error);
      cancel(origin);
      return consumed(event);
    }
  }

  function offer(event: TuiMouseEvent, hit: Hit): Dispatch | undefined {
    const active = turn;
    if (hit.stop && !reportedStop) {
      reportedStop = true;
      const start = generation;
      report(hit.stop);
      if (start !== generation) return consumed(event);
    }
    if (event.type === "wheel" || event.type === "move") return deliver(event, hit.roles);
    if (event.type === "press") {
      let candidates = hit;
      if (hit.stop) candidates = {roles: []};
      else if (hit.offer) {
        try {
          if (hit.offer.displayedCompact || compacted(hit.offer)) candidates = {roles: [], offer: hit.offer};
        } catch (error) { report(error); return consumed(event); }
      }
      if (active && transferred(active)) return consumed(event);
      const result = deliver(event, candidates.roles);
      if (!result && active?.fresh && event.button === "left") active.pending = {event, hit: candidates};
      return result;
    }
    const origin = active?.selection;
    if (!active || !owns(origin) || screen.selectionDragged ||
        event.type !== "click" && !screen.selectionPressActive) return;
    const click = event.type === "click";
    if (click) {
      if (active.clicked) return consumed(event);
      active.clicked = true;
    }
    const result = click ? activate(origin, event, hit) :
      hit.stop ? undefined : deliver(event, origin.roles, undefined, hit.roles);
    if (!owns(origin)) return consumed(event);
    if (result) {
      if (click) screen.requestRender();
      else cancel(origin);
    }
    return result;
  }

  function route(event: TuiMouseEvent, hit: Hit = {roles: []}) {
    if (turn) turn.transcript = true;
    const before = records();
    delivering++;
    try {
      const result = offer(event, hit);
      if (result) calls.set(result, before);
      return result;
    } finally { delivering--; }
  }

  function dispatch(this: MouseHost, event: TuiMouseEvent, target: Target) {
    const outer = dispatching;
    dispatching = turn;
    try {
      const session = retained.get(target);
      if (this !== screen || !session) return dispatchMouseToTarget.call(this, event, target);
      return dispatchRetained(event, session);
    } finally { dispatching = outer; }
  }

  function dispatchRetained(event: TuiMouseEvent, session: Continuation) {
    if (disposed || session.attachment !== attachment || !current()) return;
    if (turn) turn.transcript = true;
    const {right, route} = session;
    if (event.type === "click") {
      if (!right.click) return;
      right.click = false;
    } else if (event.type === "drag" || event.type === "press") right.click = false;
    const before = records();
    const result = deliver(event, route, session);
    if (result) calls.set(result, before);
    if (!right.click && event.type !== "click" && before.target === screen.mousePressTarget &&
        before.point === screen.mousePressPoint) screen.mousePressPoint = undefined;
    if (event.type === "release") hideNewPoint(turn);
    return result;
  }

  function hideNewPoint(active: Turn | undefined) {
    const target = screen.mousePressTarget, point = screen.mousePressPoint;
    if (active?.ending && target && point && target !== active.before.target) {
      active.hidden = {target, point};
      screen.mousePressPoint = undefined;
    }
  }

  function installed(event: TuiMouseEvent, target: Target, before: Records) {
    const now = retained.get(target);
    const old = before.target && retained.get(before.target);
    const prior = before.capture && retained.get(before.capture);
    if (event.type !== "wheel" && now && now.right === (prior ?? old)?.right) return;
    if (!now && !old && !prior && !before.selection && !turn?.transcript && !delivering && !installing?.transcript) return;
    if (turn) turn.transcript = true;
    const token = captureOwner();
    if (token) captureDue = {target, token};
    if (event.type === "press" && turn?.fresh) return;
    if (old) old.right.click = false;
    if (prior) prior.right.click = false;
    if (before.target && before.target === screen.mousePressTarget && before.point === screen.mousePressPoint)
      screen.mousePressPoint = undefined;
    interrupt();
    if (before.selection && owns(before.selection)) cancel(before.selection);
    else if (now && before.anchor && before.anchor === screen.selectionAnchor && screen.selectionPressActive) {
      screen.resetTextSelection();
      screen.requestRender();
    }
  }

  function apply(this: MouseHost, event: TuiMouseEvent, result: Dispatch) {
    if (this !== screen) return applyMouseDispatchResult.call(this, event, result);
    const before = calls.get(result) ?? records();
    const outer = installing, start = generation;
    const pending = {turn, capture: screen.mouseCapture, transcript: calls.has(result) || !!outer?.transcript};
    const counted = event.type === "click" && pending.transcript ? screen.lastComponentClick : undefined;
    installing = pending;
    const stale = turn?.transcript && transferred(turn) && event.type !== "wheel";
    try { return applyMouseDispatchResult.call(this, event, stale ? consumed(event) : result); }
    finally {
      installing = outer;
      // Pi sets focus before writing capture. A wheel can take over in the
      // setter without entering handleMouseEvent, even if this call also captures.
      if (!stale && result.capture && screen.mouseCapture === result.target) {
        if (start !== generation) screen.mouseCapture = pending.capture;
        else installed(event, result.target, before);
      }
      if (counted && screen.lastComponentClick === counted && start !== generation) screen.lastComponentClick = undefined;
      if (turn?.transcript && transferred(turn)) {
        if (event.type === "click") turn.protectClear = screen.selectionAnchor !== turn.before.anchor;
        if (event.type === "press" && turn.fresh) {
          turn.protectClear = true;
          turn.displaced = {late: result.target, target: screen.mousePressTarget,
            point: screen.mousePressPoint, moved: screen.mousePressMoved};
        }
      }
      if (event.type === "release") hideNewPoint(turn);
      if (outer) outer.capture = screen.mouseCapture;
      if (disposed && !outer && !turn) release(methods.release());
    }
  }

  function finish(active: Turn) {
    const displaced = active.displaced;
    if (displaced && screen.mousePressTarget === displaced.late) {
      screen.mousePressTarget = displaced.target;
      screen.mousePressPoint = displaced.point;
      screen.mousePressMoved = displaced.moved;
    }
    const {hidden, ending, before} = active;
    if (hidden && screen.mousePressTarget === hidden.target) screen.mousePressPoint = hidden.point;
    if (ending) {
      if (captureDue?.token === ending) {
        if (captureDue.target === screen.mouseCapture) screen.mouseCapture = undefined;
        captureDue = undefined;
      }
      if (before.target && before.target === screen.mousePressTarget && retained.has(before.target))
        screen.mousePressTarget = screen.mousePressPoint = undefined;
      if (before.capture && before.capture === screen.mouseCapture && retained.has(before.capture))
        screen.mouseCapture = undefined;
    }
    const anchor = screen.selectionAnchor;
    const fresh = active.fresh;
    if (fresh && !transferred(active) &&
        (screen.mousePressTarget || screen.selectionPressActive && anchor && anchor !== before.anchor)) {
      outstanding = fresh;
      if (screen.mouseCapture) captureDue = {target: screen.mouseCapture, token: fresh};
      selection = undefined;
      if (fresh.click && screen.selectionPressActive && anchor?.scrollView === view && active.pending) {
        const {hit, event} = active.pending;
        selection = {anchor, range: screen.selectionInitialRange, press: event, roles: hit.roles, offer: hit.offer};
      }
    } else if (fresh && fresh === outstanding && !screen.mouseCapture) {
      outstanding = undefined;
    }
    if (!screen.selectionPressActive || !owns(selection)) selection = undefined;
  }

  function handle(this: MouseHost, raw: RawMouse) {
    if (this !== screen || disposed || !current()) return handleMouseEvent.call(this, raw);
    const outer = turn;
    const press = !raw.release && !(raw.button & 32);
    const directed = !!(screen.mousePressTarget || screen.mouseCapture);
    const button = raw.button & 3;
    const primary = button === 0 || raw.release && button === 3;
    const fresh = press && !directed ? {button, click: true} : undefined;
    if (press) interrupt();
    // Reserve the release before calling out. An ignored nested press can
    // interrupt delivery without taking the release away from this press.
    if (fresh) outstanding ??= fresh;
    const ending = raw.release ? beginRelease(button, directed) : undefined;
    // An overlay can cancel the pending transcript selection without ever
    // dispatching to the document. Remember that ownership before it runs.
    const active: Turn = {outer, fresh, before: records(), generation, ending, transcript: owns(selection),
      selection: !press && !directed && primary ? selection : undefined};
    turn = active;
    try { return handleMouseEvent.call(this, raw); }
    finally {
      turn = outer;
      finish(active);
      if (outer && active.transcript) outer.transcript = true;
      if (installing) installing.capture = screen.mouseCapture;
      if (disposed && !outer && !installing) { reset(); release(methods.release()); }
    }
  }

  function dispose() {
    disposed = true;
    reset();
    if (!turn && !installing) release(methods.release());
  }
  try {
    methods.install("handleMouseEvent", handle);
    methods.install("handleSelectionMouseEvent", function (this: MouseHost, raw: RawMouse) {
      // An overlay may decline after starting another gesture. Stop the
      // old press before Pi overwrites the new anchor or its click count.
      if (this === screen && turn?.transcript && transferred(turn) &&
          (turn.fresh || screen.selectionAnchor !== turn.before.anchor)) return;
      return handleSelectionMouseEvent.call(this, raw);
    });
    methods.install("dispatchMouseToTarget", dispatch);
    methods.install("applyMouseDispatchResult", apply);
    methods.install("clearTextSelection", function (this: MouseHost) {
      if (this === screen && turn?.protectClear) {
        turn.protectClear = false;
        return;
      }
      return clearTextSelection.call(this);
    });
    methods.install("clearComponentMouseGesture", function (this: MouseHost) {
      if (this === screen) {
        // Only a direct release clears both slots after dispatch and focus.
        // A clear inside either callback (or during selection) is a reset.
        const active = turn;
        const completing = active?.ending && (active.before.target || active.before.capture) &&
          dispatching !== active && installing?.turn !== active;
        if (completing && active.transcript && outstanding) return;
        if (screen.mouseCapture) retained.delete(screen.mouseCapture);
        if (screen.mousePressTarget) retained.delete(screen.mousePressTarget);
        if (!completing) {
          interrupt();
          outstanding = captureDue = undefined;
          selection = undefined;
        }
      }
      const result = clearComponentMouseGesture.call(this);
      if (this === screen && installing) installing.capture = screen.mouseCapture;
      return result;
    });
    return {route, reset, dispose, publish, disarm};
  } catch (error) {
    dispose();
    throw error;
  }
}
