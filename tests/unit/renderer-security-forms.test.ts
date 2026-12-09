import { describe, expect, it } from "vitest";
import {
  formatCountdown,
  lockoutMessage,
  secretStrength,
  validatePasscodeForm,
  validatePassphraseForm,
  validateRestorePassphrase,
} from "../../src/renderer/src/lib/security";

describe("countdown formatting", () => {
  it("formats sub-minute lockouts in seconds (rounded up)", () => {
    expect(formatCountdown(0)).toBe("0 s");
    expect(formatCountdown(1)).toBe("1 s");
    expect(formatCountdown(27_200)).toBe("28 s");
    expect(formatCountdown(28_000)).toBe("28 s");
    expect(formatCountdown(59_999)).toBe("1 m 0 s");
  });

  it("formats longer lockouts as minutes and seconds", () => {
    expect(formatCountdown(60_000)).toBe("1 m 0 s");
    expect(formatCountdown(65_000)).toBe("1 m 5 s");
    expect(formatCountdown(15 * 60_000)).toBe("15 m 0 s");
  });

  it("lockoutMessage matches the lock-screen wording", () => {
    expect(lockoutMessage(28_000)).toBe("Try again in 28 s");
  });

  it("handles invalid input", () => {
    expect(formatCountdown(-5)).toBe("0 s");
    expect(formatCountdown(Number.NaN)).toBe("0 s");
  });
});

describe("passcode form validation", () => {
  it("accepts a matching pair at minimum length when setting a new passcode", () => {
    expect(
      validatePasscodeForm({
        next: "123456",
        confirm: "123456",
        requireCurrent: false,
      }),
    ).toEqual({});
  });

  it("rejects too-short and too-long passcodes", () => {
    expect(
      validatePasscodeForm({ next: "12345", confirm: "12345", requireCurrent: false })
        .next,
    ).toMatch(/at least 6/);
    const long = "a".repeat(129);
    expect(
      validatePasscodeForm({ next: long, confirm: long, requireCurrent: false }).next,
    ).toMatch(/at most 128/);
  });

  it("requires the current passcode when changing", () => {
    const missing = validatePasscodeForm({
      next: "newpass1",
      confirm: "newpass1",
      requireCurrent: true,
    });
    expect(missing.current).toBeTruthy();
    const empty = validatePasscodeForm({
      current: "",
      next: "newpass1",
      confirm: "newpass1",
      requireCurrent: true,
    });
    expect(empty.current).toBeTruthy();
    const ok = validatePasscodeForm({
      current: "oldpass1",
      next: "newpass1",
      confirm: "newpass1",
      requireCurrent: true,
    });
    expect(ok).toEqual({});
  });

  it("flags a mismatched confirmation", () => {
    expect(
      validatePasscodeForm({
        next: "newpass1",
        confirm: "newpass2",
        requireCurrent: false,
      }).confirm,
    ).toMatch(/do not match/);
  });
});

describe("passphrase form validation", () => {
  it("requires at least 10 characters and a matching confirmation", () => {
    expect(validatePassphraseForm("short", "short").passphrase).toMatch(/at least 10/);
    expect(
      validatePassphraseForm("long-enough-pass", "different-pass").confirm,
    ).toMatch(/do not match/);
    expect(validatePassphraseForm("long-enough-pass", "long-enough-pass")).toEqual({});
  });

  it("restore passphrase only rejects empty input", () => {
    expect(validateRestorePassphrase("")).toBeTruthy();
    expect(validateRestorePassphrase("anything")).toBeUndefined();
  });
});

describe("secret strength", () => {
  it("classifies empty, weak, fair and strong secrets", () => {
    expect(secretStrength("")).toBe("empty");
    expect(secretStrength("abc")).toBe("weak");
    expect(secretStrength("abcdefghij")).toBe("fair");
    expect(secretStrength("Correct-Horse-Battery-42!")).toBe("strong");
  });
});
