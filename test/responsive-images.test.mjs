import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import sharp from "sharp";
import {
  extractLocalRasterSources,
  generateResponsiveImages,
  isLocalRasterSource,
  MAX_RESPONSIVE_VARIANT_BYTES,
  orientedImageDimensions,
  RESPONSIVE_VARIANT_TARGET_BYTES,
  renderResponsiveVariant,
  renderResponsiveVariantBuffer,
  responsiveVariantExtension,
  safeLocalSourcePath,
  selectResponsiveWidths,
  shouldKeepResponsiveVariant,
  sourceAssetPath,
} from "../scripts/generate-responsive-images.ts";
import { registerResponsiveImages, responsiveImageDimensions, responsiveImageProps, responsiveImageUrl } from "../src/responsiveImages.ts";

test("Markdown extraction and local asset guards block traversal and symlinks", async () => {
  const markdown = [
    "![正文图](/assets/posts/body.png)",
    "![重复图](/assets/posts/body.png)",
    "`![代码](/assets/posts/code.png)`",
    "![远程](https://example.com/remote.png)",
  ].join("\n");
  assert.deepEqual(extractLocalRasterSources(markdown), ["/assets/posts/body.png"]);
  assert.equal(isLocalRasterSource("/assets/cover.jpg"), true);
  assert.equal(isLocalRasterSource("/assets/logo.svg"), false);
  assert.equal(responsiveVariantExtension("/assets/cover.png"), ".webp");
  assert.equal(responsiveVariantExtension("/assets/cover.svg"), null);
  assert.throws(() => sourceAssetPath("/assets/../../private.webp"), /越出 public 目录/u);

  const dir = await mkdtemp(join(tmpdir(), "fonscape-img-link-"));
  const linkPath = resolve("public", "assets", `.responsive-link-${process.pid}.png`);
  try {
    const outside = join(dir, "outside.png");
    await writeFile(outside, "nope");
    await symlink(outside, linkPath);
    await assert.rejects(() => safeLocalSourcePath(`/assets/.responsive-link-${process.pid}.png`), /符号链接/u);
  } finally {
    await rm(linkPath, { force: true });
    await rm(dir, { recursive: true, force: true });
  }
});

test("resizing preserves aspect ratio, normalizes EXIF orientation, and caps generated widths at two", async () => {
  const dir = await mkdtemp(join(tmpdir(), "fonscape-img-resize-"));
  try {
    const source = await sharp({ create: { width: 100, height: 50, channels: 4, background: "#d97aa8" } }).png().toBuffer();
    const smallerPath = join(dir, "small.webp");
    const largerPath = join(dir, "large.webp");
    await renderResponsiveVariant(source, smallerPath, 60, sharp);
    await renderResponsiveVariant(source, largerPath, 200, sharp);
    const [smaller, larger] = await Promise.all([sharp(smallerPath).metadata(), sharp(largerPath).metadata()]);
    assert.deepEqual([smaller.width, smaller.height, smaller.format], [60, 30, "webp"]);
    assert.deepEqual([larger.width, larger.height], [100, 50]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
  assert.deepEqual(orientedImageDimensions({ width: 1600, height: 900, orientation: 6 }), { width: 900, height: 1600 });
  assert.deepEqual(selectResponsiveWidths([128, 256, 384, 640, 960, 1600], { preferSmall: true }), [128, 1600]);
  assert.equal(shouldKeepResponsiveVariant(10_000, 9_000), true);
  assert.equal(shouldKeepResponsiveVariant(10_000, 9_001), false);
});

test("WebP encoding adapts down to meet budget limits and rejects uncompressible output", async () => {
  const makeFakeSharp = (sizeForQuality) => () => {
    let quality = 96;
    return {
      rotate() { return this; },
      resize() { return this; },
      keepIccProfile() { return this; },
      webp(options) { quality = options.quality; return this; },
      async toBuffer() { return Buffer.alloc(sizeForQuality(quality)); },
    };
  };
  const target = await renderResponsiveVariantBuffer(Buffer.from("s"), "a.webp", 1600, makeFakeSharp((q) => (q === 96 ? RESPONSIVE_VARIANT_TARGET_BYTES + 1 : RESPONSIVE_VARIANT_TARGET_BYTES)));
  assert.ok(target.byteLength <= RESPONSIVE_VARIANT_TARGET_BYTES);
  const hard = await renderResponsiveVariantBuffer(Buffer.from("s"), "b.webp", 1600, makeFakeSharp((q) => (q >= 92 ? MAX_RESPONSIVE_VARIANT_BYTES + 1 : MAX_RESPONSIVE_VARIANT_BYTES)));
  assert.ok(hard.byteLength <= MAX_RESPONSIVE_VARIANT_BYTES);
  await assert.rejects(renderResponsiveVariantBuffer(Buffer.from("s"), "c.webp", 1600, makeFakeSharp(() => MAX_RESPONSIVE_VARIANT_BYTES + 1)), /超过 2 MiB 上限/u);
});

test("registered responsive metadata resolves synchronously and falls back for unknown sources", () => {
  registerResponsiveImages({
    "/assets/registered.jpg": {
      width: 1800,
      height: 1200,
      candidates: [
        { src: "/fonscape/generated-images/registered-small.webp", width: 640 },
        { src: "/fonscape/generated-images/registered-large.webp", width: 1600 },
      ],
    },
  });
  assert.deepEqual(responsiveImageProps("/assets/registered.jpg", "100vw"), {
    src: "/fonscape/generated-images/registered-small.webp",
    srcSet: "/fonscape/generated-images/registered-small.webp 640w, /fonscape/generated-images/registered-large.webp 1600w",
    sizes: "100vw",
  });
  assert.deepEqual(responsiveImageDimensions("/assets/registered.jpg"), { width: 1800, height: 1200 });
  assert.deepEqual(responsiveImageProps("/assets/unknown.png", "100vw"), { src: "/assets/unknown.png" });
  assert.equal(responsiveImageUrl("/assets/unknown.png", 640), "/assets/unknown.png");
});

test("responsive generation reuses cache, regenerates missing output, and recovers from corrupt cache", async () => {
  const id = `${process.pid}-${Date.now()}`;
  const source = `/assets/resp-cache-${id}.jpg`;
  const sourcePath = resolve("public", source.slice(1));
  const cacheDirectory = await mkdtemp(join(resolve("."), ".resp-cache-"));
  const generatedDirectory = await mkdtemp(join(resolve("public"), ".resp-out-"));
  const manifestDirectory = await mkdtemp(join(resolve("."), ".resp-manifest-"));
  const buffer = Buffer.alloc(1200 * 900 * 3);
  for (let i = 0; i < buffer.length; i += 3) {
    buffer[i] = (i * 47) & 255;
    buffer[i + 1] = (i * 19) & 255;
    buffer[i + 2] = (i * 7) & 255;
  }
  const counted = (counter) => Object.assign((...args) => { counter.value += 1; return sharp(...args); }, { versions: sharp.versions });
  const opts = {
    cacheDirectory,
    generatedDirectory,
    manifestDirectory,
    sourceTargets: { criticalSources: new Set([source]), targets: new Map([[source, new Set(["detail"])]]) },
  };
  try {
    await writeFile(sourcePath, await sharp(buffer, { raw: { width: 1200, height: 900, channels: 3 } }).jpeg({ quality: 100 }).toBuffer());
    const coldCount = { value: 0 };
    await generateResponsiveImages({ ...opts, sharpLibrary: counted(coldCount) });
    const cachePath = join(cacheDirectory, "manifest.json");
    const firstAccepted = JSON.parse(await readFile(cachePath, "utf8")).entries.find((e) => e.outcome === "accepted");
    assert.ok(firstAccepted);
    const outPath = join(generatedDirectory, firstAccepted.fileName);
    const expectedBytes = await readFile(outPath);

    const warmCount = { value: 0 };
    await generateResponsiveImages({ ...opts, sharpLibrary: counted(warmCount) });
    assert.ok(warmCount.value < coldCount.value);

    await rm(outPath);
    await assert.rejects(generateResponsiveImages({ ...opts, check: true }), /缺少响应式图片候选/u);
    await generateResponsiveImages(opts);
    assert.deepEqual(await readFile(outPath), expectedBytes);

    await writeFile(cachePath, "{broken");
    await generateResponsiveImages(opts);
    assert.deepEqual(await readFile(outPath), expectedBytes);
  } finally {
    await rm(sourcePath, { force: true });
    await rm(cacheDirectory, { recursive: true, force: true });
    await rm(generatedDirectory, { recursive: true, force: true });
    await rm(manifestDirectory, { recursive: true, force: true });
  }
});

test("responsive generator rejects check and manifestOnly together", async () => {
  await assert.rejects(generateResponsiveImages({ check: true, manifestOnly: true }), /不能同时使用/u);
});
