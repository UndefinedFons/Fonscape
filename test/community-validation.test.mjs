import assert from "node:assert/strict";
import test from "node:test";
import { AVATAR_MAX_BYTES as SERVER_AVATAR_MAX_BYTES, AVATAR_TOTAL_MAX_BYTES } from "../functions/api/[[path]].ts";
import { ApiError, normalizeNickname, normalizeUsername, validatePassword } from "../functions/_lib/community.ts";
import { AVATAR_INPUT_MAX_BYTES, AVATAR_MAX_BYTES, AVATAR_OUTPUT_SIZE, validateAvatarFile } from "../src/community/api.ts";

test("account usernames, nicknames, and passwords enforce strict formats and types", () => {
  assert.equal(normalizeUsername("  Alice2026  "), "Alice2026");
  for (const bad of ["ab", "abc_def", "中文123", "a".repeat(21)]) assert.throws(() => normalizeUsername(bad), ApiError);
  assert.equal(normalizeNickname("Alice  中文"), "Alice 中文");
  for (const bad of ["中文!", "中文🙂", "丰".repeat(11)]) assert.throws(() => normalizeNickname(bad), ApiError);
  assert.equal(validatePassword("abc123"), "abc123");
  for (const bad of [123456, null, "abc12", "abc_123456", "a".repeat(21)]) assert.throws(() => validatePassword(bad), ApiError);
});

test("avatar limits stay aligned and reject oversized files before decoding", async () => {
  assert.equal(AVATAR_INPUT_MAX_BYTES, 10 * 1024 * 1024);
  assert.equal(SERVER_AVATAR_MAX_BYTES, AVATAR_MAX_BYTES);
  assert.equal(AVATAR_TOTAL_MAX_BYTES, 100 * 1024 * 1024);
  assert.equal(AVATAR_OUTPUT_SIZE, 512);
  const header = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]);
  assert.equal(await validateAvatarFile(new Blob([header], { type: "image/webp" })), "image/webp");
  await assert.rejects(
    validateAvatarFile(new Blob([header, new Uint8Array(AVATAR_INPUT_MAX_BYTES)], { type: "image/webp" })),
    (error) => error.status === 413 && error.code === "avatar_input_too_large",
  );
});
