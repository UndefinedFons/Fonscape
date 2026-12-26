import assert from "node:assert/strict";
import test from "node:test";
import React, { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { createTestViteServer, installJsdom, patchGlobals } from "./helpers/vite-dom.mjs";

const internals = React.__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
const sameDependencies = (left, right) => left && right && left.length === right.length && left.every((value, index) => Object.is(value, right[index]));

let server;
let ArticleMusicPlayer;
let stopArticleAudio;
let ZoomableImage;
let AvatarCropper;

test.before(async () => {
  server = await createTestViteServer();
  const [musicModule, lightboxModule, cropperModule] = await Promise.all([
    server.ssrLoadModule("/src/ArticleMusicPlayer.tsx"),
    server.ssrLoadModule("/src/ZoomableImage.tsx"),
    server.ssrLoadModule("/src/community/AvatarCropper.tsx"),
  ]);
  ArticleMusicPlayer = musicModule.ArticleMusicPlayer;
  stopArticleAudio = musicModule.stopArticleAudio;
  ZoomableImage = lightboxModule.ZoomableImage;
  AvatarCropper = cropperModule.AvatarCropper;
});

test.after(async () => {
  await server?.close();
});

function createHookRunner() {
  const slots = [];
  const dispatcher = {
    useRef(initialValue) {
      const index = dispatcher.cursor++;
      if (!slots[index]) slots[index] = { kind: "ref", current: initialValue };
      return slots[index];
    },
    useState(initialValue) {
      const index = dispatcher.cursor++;
      if (!slots[index]) {
        const slot = { kind: "state", value: typeof initialValue === "function" ? initialValue() : initialValue };
        slot.set = (nextValue) => {
          slot.value = typeof nextValue === "function" ? nextValue(slot.value) : nextValue;
        };
        slots[index] = slot;
      }
      return [slots[index].value, slots[index].set];
    },
    useCallback(callback, dependencies) {
      const index = dispatcher.cursor++;
      const previous = slots[index];
      if (!previous || !sameDependencies(previous.dependencies, dependencies)) slots[index] = { kind: "callback", callback, dependencies };
      return slots[index].callback;
    },
    useEffect(effect, dependencies) {
      const index = dispatcher.cursor++;
      const previous = slots[index];
      const changed = !previous || !sameDependencies(previous.dependencies, dependencies);
      slots[index] = { kind: "effect", dependencies, cleanup: previous?.cleanup };
      dispatcher.pending.push({ changed, effect, previousCleanup: previous?.cleanup, slot: slots[index] });
    },
    useLayoutEffect(effect, dependencies) {
      dispatcher.useEffect(effect, dependencies);
    },
  };
  return {
    render(Component, props) {
      dispatcher.cursor = 0;
      dispatcher.pending = [];
      const previousDispatcher = internals.H;
      internals.H = dispatcher;
      try {
        return Component(props);
      } finally {
        internals.H = previousDispatcher;
      }
    },
    flushEffects() {
      for (const pending of dispatcher.pending) {
        if (!pending.changed) continue;
        pending.previousCleanup?.();
        const cleanup = pending.effect();
        pending.slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
      dispatcher.pending = [];
    },
    unmount() {
      slots.filter((slot) => slot?.kind === "effect").forEach((slot) => slot.cleanup?.());
    },
  };
}

function findElement(root, predicate) {
  if (!root || typeof root !== "object") return null;
  if (predicate(root)) return root;
  const children = root.props?.children ?? root.children;
  for (const child of Array.isArray(children) ? children : [children]) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

class FakeAudio {
  static instances = [];

  constructor(src) {
    this.src = src;
    this.readyState = 0;
    this.duration = Number.NaN;
    this.currentTime = 0;
    this.paused = true;
    this.ended = false;
    this.volume = 1;
    this.error = null;
    this.listeners = new Map();
    FakeAudio.instances.push(this);
  }

  load() {}

  play() {
    this.paused = false;
    return Promise.resolve();
  }

  pause() {
    this.paused = true;
  }

  addEventListener(type, listener) {
    this.listeners.set(type, listener);
  }

  removeEventListener(type, listener) {
    if (this.listeners.get(type) === listener) this.listeners.delete(type);
  }
}

function createLightboxEnvironment() {
  const listeners = new Map();
  const timers = new Map();
  const animationFrames = [];
  let nextTimer = 1;
  let clearTimeoutCalls = 0;
  const document = {
    body: { style: { overflow: "auto" }, nodeType: 1 },
    addEventListener(type, listener) {
      listeners.set(type, listener);
    },
    removeEventListener(type, listener) {
      if (listeners.get(type) === listener) listeners.delete(type);
    },
  };
  const window = {
    setTimeout(callback, delay) {
      const id = nextTimer++;
      timers.set(id, { callback, delay });
      return id;
    },
    clearTimeout(id) {
      clearTimeoutCalls += 1;
      timers.delete(id);
    },
  };
  return {
    document,
    window,
    listeners,
    timers,
    animationFrames,
    get clearTimeoutCalls() { return clearTimeoutCalls; },
    requestAnimationFrame(callback) {
      animationFrames.push(callback);
      return animationFrames.length;
    },
    runTimer(id) {
      const timer = timers.get(id);
      timers.delete(id);
      timer?.callback();
    },
  };
}

test("music player volume and track object updates stay on the existing audio lifecycle", async () => {
  const restoreAudio = patchGlobals({ Audio: FakeAudio });
  try {
    stopArticleAudio();
    FakeAudio.instances.length = 0;
    const runner = createHookRunner();
    const firstTrack = { src: "/audio/lifecycle-a.mp3", title: "A", artist: "Artist" };
    let tree = runner.render(ArticleMusicPlayer, { track: firstTrack, autoplay: false });
    runner.flushEffects();
    const firstAudio = FakeAudio.instances[0];
    assert.ok(firstAudio);
    firstAudio.currentTime = 37;
    firstAudio.paused = false;

    const volumeInput = findElement(tree, (element) => element.type === "input" && element.props?.["aria-label"] === "文章配乐音量");
    volumeInput.props.onInput({ target: { value: "0.35" } });
    tree = runner.render(ArticleMusicPlayer, { track: { ...firstTrack }, autoplay: false });
    runner.flushEffects();
    assert.equal(FakeAudio.instances.length, 1, "changing volume and replacing the track object must not reacquire audio");
    assert.equal(firstAudio.volume, 0.35);
    assert.equal(firstAudio.currentTime, 37, "volume changes must retain playback position");
    assert.equal(firstAudio.paused, false, "volume changes must retain playback state");

    tree = runner.render(ArticleMusicPlayer, { track: { ...firstTrack, title: "A revised title" }, autoplay: false });
    runner.flushEffects();
    assert.equal(FakeAudio.instances.length, 1, "a new track object with the same source must not restart audio");
    assert.equal(firstAudio.currentTime, 37);

    tree = runner.render(ArticleMusicPlayer, { track: { ...firstTrack, src: "/audio/lifecycle-b.mp3" }, autoplay: false });
    runner.flushEffects();
    assert.equal(FakeAudio.instances.length, 2, "a source change must acquire the new audio");
    assert.equal(FakeAudio.instances[1].volume, 0.35);
    assert.equal(firstAudio.paused, true);
    assert.equal(firstAudio.listeners.size, 0);
    runner.unmount();
    assert.equal(FakeAudio.instances[1].listeners.size, 0);
  } finally {
    stopArticleAudio();
    restoreAudio();
  }
});

test("music player reports media load failures and clears the error after recovery", async () => {
  const restoreAudio = patchGlobals({ Audio: FakeAudio });
  try {
    stopArticleAudio();
    FakeAudio.instances.length = 0;
    const runner = createHookRunner();
    const props = { track: { src: "/audio/failure.mp3", title: "Failure", artist: "Artist" }, autoplay: false };
    let tree = runner.render(ArticleMusicPlayer, props);
    runner.flushEffects();
    const audio = FakeAudio.instances[0];
    assert.ok(audio);

    audio.error = { code: 4 };
    audio.listeners.get("error")?.();
    tree = runner.render(ArticleMusicPlayer, props);
    runner.flushEffects();
    assert.ok(findElement(tree, (element) => element.type === "em" && element.props?.children === "加载失败"));

    audio.error = null;
    audio.listeners.get("canplay")?.();
    tree = runner.render(ArticleMusicPlayer, props);
    runner.flushEffects();
    assert.equal(findElement(tree, (element) => element.type === "em" && element.props?.children === "加载失败"), null);

    runner.unmount();
  } finally {
    stopArticleAudio();
    restoreAudio();
  }
});

test("lightbox close survives closing rerenders and still cleans up on timer or unmount", async () => {
  const environment = createLightboxEnvironment();
  const restore = patchGlobals({
    window: environment.window,
    document: environment.document,
    requestAnimationFrame: environment.requestAnimationFrame,
  });
  try {
    const runner = createHookRunner();
    const props = { src: "/images/lifecycle.png", alt: "Lifecycle image" };
    let tree = runner.render(ZoomableImage, props);
    runner.flushEffects();
    const trigger = findElement(tree, (element) => element.type === "button" && element.props?.className?.includes("zoomable-image-trigger"));
    trigger.props.onClick();
    tree = runner.render(ZoomableImage, props);
    runner.flushEffects();
    assert.equal(environment.document.body.style.overflow, "hidden");
    const escape = environment.listeners.get("keydown");
    assert.ok(escape);
    escape({ key: "Escape" });
    escape({ key: "Escape" });
    tree = runner.render(ZoomableImage, props);
    runner.flushEffects();
    assert.equal(environment.clearTimeoutCalls, 0, "the closing rerender must not cancel the close timer");
    assert.equal(environment.timers.size, 1);
    const [closeTimerId] = environment.timers.keys();
    environment.runTimer(closeTimerId);
    tree = runner.render(ZoomableImage, props);
    runner.flushEffects();
    assert.equal(findElement(tree, (element) => element.type === "div" && element.props?.className?.includes("image-lightbox")), null);
    assert.equal(environment.document.body.style.overflow, "auto");
    assert.equal(environment.listeners.has("keydown"), false);

    trigger.props.onClick();
    tree = runner.render(ZoomableImage, props);
    runner.flushEffects();
    const closeButton = findElement(tree, (element) => element.type === "button" && element.props?.className === "image-lightbox-close");
    closeButton.props.onClick();
    runner.render(ZoomableImage, props);
    runner.flushEffects();
    assert.equal(environment.timers.size, 1);
    runner.unmount();
    assert.equal(environment.timers.size, 0, "unmount must cancel a pending close timer");
    assert.equal(environment.document.body.style.overflow, "auto");
    assert.equal(environment.listeners.has("keydown"), false);
  } finally {
    restore();
  }
});

test("crop preview follows rotation and aspect changes without decoding again for crop-box movement", async () => {
  const images = [];
  const rotations = [];
  class PreviewImage {
    naturalWidth = 800;
    naturalHeight = 600;
    constructor() { images.push(this); }
  }
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true }, { Image: PreviewImage });
  dom.window.HTMLCanvasElement.prototype.getContext = () => ({
    clearRect() {}, save() {}, translate() {}, drawImage() {}, restore() {},
    rotate(value) { rotations.push(value); },
  });
  let root;
  try {
    let change;
    function CropPreview() {
      const [crop, setCrop] = useState({ url: "blob:local-crop", width: 800, height: 600, rotation: 0, stageAspect: 1, cropX: 0, cropY: 0, cropSize: 1 });
      change = setCrop;
      return createElement(AvatarCropper, { crop, onChange: setCrop, onApply() {}, onCancel() {}, busy: false });
    }
    root = createRoot(document.getElementById("root"));
    await act(async () => root.render(createElement(CropPreview)));
    const canvas = document.querySelector("canvas");
    images[0].onload();
    assert.equal(canvas.height, 640);
    await act(async () => change((crop) => ({ ...crop, cropX: 0.2, cropSize: 0.5 })));
    assert.equal(images.length, 1, "moving the crop box must not decode the source again");
    await act(async () => document.querySelector(".avatar-rotate-button").click());
    assert.equal(images[0].onload, null);
    images[1].onload();
    assert.equal(rotations.at(-1), Math.PI / 2);
    assert.equal(canvas.height, Math.round(640 / 0.75));
    await act(async () => change((crop) => ({ ...crop, stageAspect: 2 })));
    assert.equal(images[1].onload, null);
    images[2].onload();
    assert.equal(canvas.height, 320);
    await act(async () => root.unmount());
    root = null;
    assert.equal(images[2].onload, null, "unmount must release the pending image callback");
  } finally {
    if (root) await act(async () => root.unmount());
    restore();
  }
});
