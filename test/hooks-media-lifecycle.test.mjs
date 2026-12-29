import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { createTestViteServer, installJsdom, patchGlobals } from "./helpers/vite-dom.mjs";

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

test("music player volume and track object updates stay on the existing audio lifecycle", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true }, { Audio: FakeAudio });
  let root;
  try {
    stopArticleAudio();
    FakeAudio.instances.length = 0;
    const firstTrack = { src: "/audio/lifecycle-a.mp3", title: "A", artist: "Artist" };
    let updateTrack;
    function PlayerHarness() {
      const [track, setTrack] = useState(firstTrack);
      updateTrack = setTrack;
      return createElement(ArticleMusicPlayer, { track, autoplay: false });
    }
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => root.render(createElement(PlayerHarness)));
    const firstAudio = FakeAudio.instances[0];
    assert.ok(firstAudio);
    firstAudio.currentTime = 37;
    firstAudio.paused = false;

    const volumeInput = dom.window.document.querySelector('input[aria-label="文章配乐音量"]');
    assert.ok(volumeInput);
    await act(async () => {
      Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value").set.call(volumeInput, "0.35");
      volumeInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    await act(async () => updateTrack({ ...firstTrack }));
    assert.equal(FakeAudio.instances.length, 1, "changing volume and replacing the track object must not reacquire audio");
    assert.equal(firstAudio.volume, 0.35);
    assert.equal(firstAudio.currentTime, 37, "volume changes must retain playback position");
    assert.equal(firstAudio.paused, false, "volume changes must retain playback state");

    await act(async () => updateTrack({ ...firstTrack, title: "A revised title" }));
    assert.equal(FakeAudio.instances.length, 1, "a new track object with the same source must not restart audio");
    assert.equal(firstAudio.currentTime, 37);

    await act(async () => updateTrack({ ...firstTrack, src: "/audio/lifecycle-b.mp3" }));
    assert.equal(FakeAudio.instances.length, 2, "a source change must acquire the new audio");
    assert.equal(FakeAudio.instances[1].volume, 0.35);
    assert.equal(firstAudio.paused, true);
    assert.equal(firstAudio.listeners.size, 0);

    await act(async () => root.unmount());
    root = null;
    assert.equal(FakeAudio.instances[1].listeners.size, 0);
  } finally {
    if (root) await act(async () => root.unmount());
    stopArticleAudio();
    restore();
  }
});

test("music player reports media load failures and clears the error after recovery", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true }, { Audio: FakeAudio });
  let root;
  try {
    stopArticleAudio();
    FakeAudio.instances.length = 0;
    const track = { src: "/audio/failure.mp3", title: "Failure", artist: "Artist" };
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => root.render(createElement(ArticleMusicPlayer, { track, autoplay: false })));
    const audio = FakeAudio.instances[0];
    assert.ok(audio);

    await act(async () => {
      audio.error = { code: 4 };
      audio.listeners.get("error")?.();
    });
    assert.equal(dom.window.document.querySelector(".article-music-kicker em")?.textContent, "加载失败");

    await act(async () => {
      audio.error = null;
      audio.listeners.get("canplay")?.();
    });
    assert.equal(dom.window.document.querySelector(".article-music-kicker em"), null);

    await act(async () => root.unmount());
    root = null;
  } finally {
    if (root) await act(async () => root.unmount());
    stopArticleAudio();
    restore();
  }
});

test("lightbox close survives closing rerenders and still cleans up on timer or unmount", async () => {
  const { dom, restore } = installJsdom('<div id="root"></div>', { pretendToBeVisual: true });
  const originalSetTimeout = dom.window.setTimeout.bind(dom.window);
  const originalClearTimeout = dom.window.clearTimeout.bind(dom.window);
  const activeTimers = new Map();
  let nextTimerId = 1;
  dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  dom.window.setTimeout = (callback, _delay, ...args) => {
    const id = nextTimerId++;
    activeTimers.set(id, () => callback(...args));
    return id;
  };
  dom.window.clearTimeout = (id) => {
    activeTimers.delete(id);
  };
  const restoreExtra = patchGlobals({
    Node: dom.window.Node,
    HTMLElement: dom.window.HTMLElement,
    KeyboardEvent: dom.window.KeyboardEvent,
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  });
  let root;
  try {
    dom.window.document.body.style.overflow = "auto";
    root = createRoot(dom.window.document.getElementById("root"));
    await act(async () => root.render(createElement(ZoomableImage, { src: "/images/lifecycle.png", alt: "Lifecycle image" })));
    const trigger = dom.window.document.querySelector(".zoomable-image-trigger");
    assert.ok(trigger);

    await act(async () => trigger.click());
    assert.ok(dom.window.document.querySelector(".image-lightbox"));
    assert.equal(dom.window.document.body.style.overflow, "hidden");

    await act(async () => {
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      dom.window.document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    assert.ok(activeTimers.size > 0, "dismissal should stay pending until the close timer fires");
    await act(async () => {
      for (const [id, run] of [...activeTimers]) {
        activeTimers.delete(id);
        run();
      }
    });
    assert.equal(dom.window.document.querySelector(".image-lightbox"), null);
    assert.equal(dom.window.document.body.style.overflow, "auto");

    await act(async () => trigger.click());
    assert.ok(dom.window.document.querySelector(".image-lightbox"));
    const closeButton = dom.window.document.querySelector(".image-lightbox-close");
    assert.ok(closeButton);
    await act(async () => closeButton.click());
    assert.ok(activeTimers.size > 0);
    await act(async () => root.unmount());
    root = null;
    assert.equal(activeTimers.size, 0, "unmount must cancel a pending close timer");
    assert.equal(dom.window.document.body.style.overflow, "auto");
  } finally {
    if (root) await act(async () => root.unmount());
    dom.window.setTimeout = originalSetTimeout;
    dom.window.clearTimeout = originalClearTimeout;
    restoreExtra();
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
