import assert from "node:assert/strict";
import test from "node:test";
import {
  AVATAR_MAX_BYTES as SERVER_AVATAR_MAX_BYTES,
  AVATAR_TOTAL_MAX_BYTES,
} from "../functions/api/[[path]].ts";
import { ApiError, normalizeNickname, normalizeUsername, validatePassword } from "../functions/_lib/community.ts";
import {
  AVATAR_INPUT_MAX_BYTES,
  AVATAR_MAX_BYTES,
  AVATAR_OUTPUT_SIZE,
  validateAvatarFile,
} from "../src/community/api.ts";

function rejected(fn, ...args) {
  assert.throws(() => fn(...args), ApiError);
}

test("usernames accept letters and digits in any combination with a length limit", () => {
  assert.equal(normalizeUsername("abc"), "abc");
  assert.equal(normalizeUsername("123"), "123");
  assert.equal(normalizeUsername("a1b2C3"), "a1b2C3");
  assert.equal(normalizeUsername("  Alice2026  "), "Alice2026");
  rejected(normalizeUsername, "ab");
  rejected(normalizeUsername, "abc_def");
  rejected(normalizeUsername, "abc!@#");
  rejected(normalizeUsername, "中文123");
  rejected(normalizeUsername, "a".repeat(21));
});

test("nicknames accept letters from any language plus digits and spaces", () => {
  assert.equal(normalizeNickname("丰"), "丰");
  assert.equal(normalizeNickname("中文"), "中文");
  assert.equal(normalizeNickname("A中文2026"), "A中文2026");
  assert.equal(normalizeNickname("Alice  中文"), "Alice 中文");
  rejected(normalizeNickname, "中文!");
  rejected(normalizeNickname, "中文🙂");
  rejected(normalizeNickname, "丰".repeat(11));
});

test("passwords accept letters and digits only with a length limit", () => {
  assert.equal(validatePassword("abc123"), "abc123");
  assert.equal(validatePassword("1234567890"), "1234567890");
  for (const value of [123456, null, undefined, true, ["123456"], {}]) rejected(validatePassword, value);
  rejected(validatePassword, "abc12");
  rejected(validatePassword, "abc_123456");
  rejected(validatePassword, "abc123!");
  rejected(validatePassword, "a".repeat(21));
});

test("avatar limits keep raw input separate from the stored WebP", () => {
  assert.equal(AVATAR_INPUT_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(AVATAR_MAX_BYTES, 100 * 1024);
  assert.equal(SERVER_AVATAR_MAX_BYTES, AVATAR_MAX_BYTES);
  assert.equal(AVATAR_TOTAL_MAX_BYTES, 100 * 1024 * 1024);
  assert.equal(AVATAR_OUTPUT_SIZE, 512);
});

test("avatar selection rejects files larger than 10 MB before decoding", async () => {
  const oversized = new Blob([
    new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
    new Uint8Array(AVATAR_INPUT_MAX_BYTES),
  ], { type: "image/webp" });

  await assert.rejects(validateAvatarFile(oversized), (error) => {
    assert.equal(error.status, 413);
    assert.equal(error.code, "avatar_input_too_large");
    return true;
  });
});

test("avatar selection still accepts supported image signatures within the input limit", async () => {
  const webp = new Blob([
    new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]),
  ], { type: "image/webp" });

  assert.equal(await validateAvatarFile(webp), "image/webp");
});
