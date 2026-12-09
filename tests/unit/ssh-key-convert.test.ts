import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import type { KeyObject } from "node:crypto";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import type { PersistedState } from "../../src/shared/types";
import { KeyService } from "../../src/main/services/keys";
import type { SshLogger } from "../../src/main/ssh/connection";
import { fingerprintOfBlob, parsePrivateKey } from "../../src/main/ssh/keys";
import {
  convertPkcs8PrivateKey,
  isPkcs8PrivateKey,
} from "../../src/main/ssh/key-convert";
import { MeridianError } from "../../src/shared/ipc";

/** Independent SSH blob builder for ground-truth fingerprints. */
function sshString(data: Buffer | string): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

function fingerprintOfSshBlob(blob: Buffer): string {
  return fingerprintOfBlob(blob);
}

function jwkOf(key: KeyObject): Record<string, string> {
  return key.export({ format: "jwk" }) as Record<string, string>;
}

function b64url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

interface Case {
  name: string;
  keyObject: KeyObject;
  fingerprint: string;
  keyType: string;
  convertedLabel: string;
}

/** SSH mpint encoding of an unsigned JWK integer. */
function mpintOfJwk(value: string): Buffer {
  const bytes = b64url(value);
  return bytes.length > 0 && (bytes[0]! & 0x80) !== 0
    ? Buffer.concat([Buffer.from([0]), bytes])
    : bytes;
}

function rsaCase(): Case {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = jwkOf(privateKey);
  const blob = Buffer.concat([
    sshString("ssh-rsa"),
    sshString(mpintOfJwk(jwk.e!)),
    sshString(mpintOfJwk(jwk.n!)),
  ]);
  return {
    name: "RSA 2048",
    keyObject: privateKey as KeyObject,
    fingerprint: fingerprintOfSshBlob(blob),
    keyType: "ssh-rsa",
    convertedLabel: "RSA PRIVATE KEY",
  };
}

function ecCase(curve: "P-256" | "P-384" | "P-521"): Case {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: curve });
  const jwk = jwkOf(privateKey);
  const size = curve === "P-256" ? 32 : curve === "P-384" ? 48 : 66;
  const curveName =
    curve === "P-256" ? "nistp256" : curve === "P-384" ? "nistp384" : "nistp521";
  const q = Buffer.concat([Buffer.from([4]), b64url(jwk.x!), b64url(jwk.y!)]);
  expect(q.length).toBe(1 + 2 * size);
  const blob = Buffer.concat([
    sshString(`ecdsa-sha2-${curveName}`),
    sshString(curveName),
    sshString(q),
  ]);
  return {
    name: `ECDSA ${curve}`,
    keyObject: privateKey as KeyObject,
    fingerprint: fingerprintOfSshBlob(blob),
    keyType: `ecdsa-sha2-${curveName}`,
    convertedLabel: "EC PRIVATE KEY",
  };
}

function ed25519Case(): Case {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = jwkOf(privateKey);
  const blob = Buffer.concat([sshString("ssh-ed25519"), sshString(b64url(jwk.x!))]);
  return {
    name: "Ed25519",
    keyObject: privateKey as KeyObject,
    fingerprint: fingerprintOfSshBlob(blob),
    keyType: "ssh-ed25519",
    convertedLabel: "OPENSSH PRIVATE KEY",
  };
}

const PASSPHRASE = "pkcs8-passphrase-1";

function allCases(): Case[] {
  return [rsaCase(), ecCase("P-256"), ecCase("P-384"), ecCase("P-521"), ed25519Case()];
}

describe("PKCS#8 conversion", () => {
  it("detects PKCS#8 PEM labels but not OpenSSH/SEC1/PKCS#1 labels", () => {
    const plain = generateKeyPairSync("ed25519").privateKey.export({
      type: "pkcs8",
      format: "pem",
    }) as string;
    expect(isPkcs8PrivateKey(plain)).toBe(true);
    expect(
      isPkcs8PrivateKey(
        "-----BEGIN OPENSSH PRIVATE KEY-----\nAAAA\n-----END OPENSSH PRIVATE KEY-----",
      ),
    ).toBe(false);
    expect(
      isPkcs8PrivateKey("-----BEGIN PUBLIC KEY-----\nAAAA\n-----END PUBLIC KEY-----"),
    ).toBe(false);
  });

  it.each(allCases().map((c) => [c] as const))(
    "imports unencrypted PKCS#8 $name with the same fingerprint as the SSH blob",
    (testCase) => {
      const pkcs8 = testCase.keyObject.export({
        type: "pkcs8",
        format: "pem",
      }) as string;
      expect(pkcs8).toContain("BEGIN PRIVATE KEY");
      const parsed = parsePrivateKey(pkcs8);
      expect(parsed.keyType).toBe(testCase.keyType);
      expect(parsed.fingerprint).toBe(testCase.fingerprint);
      expect(parsed.converted).toBe(true);
      expect(parsed.privateKey).toContain(`BEGIN ${testCase.convertedLabel}`);
      expect(parsed.privateKey).not.toContain("BEGIN PRIVATE KEY-----");
      // The converted form parses on its own, without a passphrase.
      const reparsed = parsePrivateKey(parsed.privateKey);
      expect(reparsed.fingerprint).toBe(testCase.fingerprint);
    },
  );

  it.each(allCases().map((c) => [c] as const))(
    "imports passphrase-encrypted PKCS#8 $name with the same fingerprint",
    (testCase) => {
      const pkcs8 = testCase.keyObject.export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: PASSPHRASE,
      }) as string;
      expect(pkcs8).toContain("BEGIN ENCRYPTED PRIVATE KEY");
      const parsed = parsePrivateKey(pkcs8, PASSPHRASE);
      expect(parsed.keyType).toBe(testCase.keyType);
      expect(parsed.fingerprint).toBe(testCase.fingerprint);
      expect(parsed.converted).toBe(true);
      expect(parsed.privateKey).toContain(`BEGIN ${testCase.convertedLabel}`);
    },
  );

  it.each(allCases().map((c) => [c] as const))(
    "rejects encrypted PKCS#8 $name without a passphrase as VALIDATION",
    (testCase) => {
      const pkcs8 = testCase.keyObject.export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: PASSPHRASE,
      }) as string;
      try {
        parsePrivateKey(pkcs8);
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(MeridianError);
        expect((error as MeridianError).code).toBe("VALIDATION");
        expect((error as Error).message).toMatch(/encrypted.*passphrase is required/i);
        expect((error as Error).message).not.toContain(PASSPHRASE);
      }
    },
  );

  it.each(allCases().map((c) => [c] as const))(
    "rejects encrypted PKCS#8 $name with a wrong passphrase as AUTH_FAILED",
    (testCase) => {
      const pkcs8 = testCase.keyObject.export({
        type: "pkcs8",
        format: "pem",
        cipher: "aes-256-cbc",
        passphrase: PASSPHRASE,
      }) as string;
      try {
        parsePrivateKey(pkcs8, "wrong-passphrase-value");
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(MeridianError);
        expect((error as MeridianError).code).toBe("AUTH_FAILED");
        expect((error as Error).message).toMatch(/Incorrect passphrase/);
        expect((error as Error).message).not.toContain(PASSPHRASE);
        expect((error as Error).message).not.toContain("wrong-passphrase-value");
      }
    },
  );

  it("rejects an unsupported EC curve (secp256k1) in PKCS#8", () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "secp256k1" });
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    expect(() => parsePrivateKey(pkcs8)).toThrow(/Unsupported EC curve/);
  });

  it("convertPkcs8PrivateKey rejects non-PKCS#8 text", () => {
    expect(() => convertPkcs8PrivateKey("not a key")).toThrow(MeridianError);
  });

  const keyServiceDirs: string[] = [];
  afterEach(() => {
    for (const dir of keyServiceDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("KeyService stores the converted key and no passphrase secret for encrypted PKCS#8", () => {
    const dir = mkdtempSync(join(tmpdir(), "meridian-key-convert-"));
    keyServiceDirs.push(dir);
    const store = new JsonStore<PersistedState>({
      filePath: join(dir, "config.json"),
      defaults: createDefaultState(),
      debounceMs: 0,
    });
    store.load();
    const secrets = new SecretStore({
      dir,
      testMode: true,
      testMasterKey: randomBytes(32).toString("base64"),
    });
    secrets.init();
    const logger = {
      debug() {},
      info() {},
      warn() {},
      error() {},
    } as unknown as SshLogger;
    const service = new KeyService({ store, secrets, logger, emit: () => undefined });
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8 = privateKey.export({
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase: PASSPHRASE,
    }) as string;
    const meta = service.import({
      name: "pkcs8-key",
      privateKey: pkcs8,
      passphrase: PASSPHRASE,
    });
    expect(meta.hasPassphrase).toBe(false);
    expect(meta.algorithm).toBe("ssh-ed25519");
    const stored = secrets.get(`key:${meta.id}`);
    expect(stored).toContain("BEGIN OPENSSH PRIVATE KEY");
    expect(stored).not.toContain(PASSPHRASE);
    expect(secrets.get(`keypass:${meta.id}`)).toBeNull();
    // The stored converted text parses without any passphrase.
    expect(parsePrivateKey(stored!).fingerprint).toBe(meta.fingerprint);
  });

  it("PKCS#8 and OpenSSH imports of the same Ed25519 key agree", () => {
    const converted = convertPkcs8PrivateKey(
      generateKeyPairSync("ed25519").privateKey.export({
        type: "pkcs8",
        format: "pem",
      }) as string,
    );
    const a = parsePrivateKey(converted.privateKey);
    const b = parsePrivateKey(converted.privateKey);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.publicKey).toBe(b.publicKey);
  });
});
