import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  createCipheriv,
  createHash,
  createHmac,
  createPrivateKey,
  generateKeyPairSync,
  randomBytes,
} from "node:crypto";
import * as nodeCrypto from "node:crypto";
import { utils } from "ssh2";
import { fingerprintOfBlob, parsePrivateKey } from "../../src/main/ssh/keys";
import {
  convertPpkPrivateKey,
  isPpkPrivateKey,
  PUTTYGEN_CONVERT_COMMAND,
} from "../../src/main/ssh/ppk";
import { MeridianError } from "../../src/shared/ipc";

/**
 * PPK fixtures:
 *  - Real PuTTY v2 RSA files are read (not copied) from ssh2's own test
 *    fixtures under `node_modules/ssh2/test/fixtures/` and compared
 *    against ssh2's own parser output and the `.result` expectations.
 *    The encrypted fixture's passphrase (`node.js`) is the one ssh2's
 *    test-protocol-keyparser.js uses for `ppk_*` files.
 *  - Everything else (all v3 files, Ed25519 and ECDSA in both versions)
 *    is produced by the writer below, built from PuTTY's published
 *    "PPK file format" description: v2 SHA-1 derivation + HMAC-SHA1 MAC;
 *    v3 Argon2 (80-byte output split into AES key / IV / MAC key) +
 *    HMAC-SHA256 MAC (empty key when unencrypted). No real PuTTY v3,
 *    Ed25519 or ECDSA .ppk file was available to test against — see the
 *    task report.
 */

function sshString(data: Buffer | string): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

/** SSH mpint encoding of unsigned magnitude bytes. */
function sshMpint(unsigned: Buffer): Buffer {
  let bytes = unsigned;
  while (bytes.length > 1 && bytes[0] === 0) bytes = bytes.subarray(1);
  if (bytes.length === 1 && bytes[0] === 0) return sshString(Buffer.alloc(0));
  if ((bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return sshString(Buffer.from(bytes));
}

function b64url(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

function wrap64(base64: string): string[] {
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64));
  return lines;
}

type ArgonFlavour = "Argon2id" | "Argon2i" | "Argon2d";

interface ArgonParams {
  flavour: ArgonFlavour;
  salt: Buffer;
  passes: number;
  memoryKiB: number;
  parallelism: number;
}

interface PpkWriteOptions {
  version: 2 | 3;
  keyType: string;
  comment: string;
  publicBlob: Buffer;
  privatePlaintext: Buffer;
  passphrase?: string;
  argon?: ArgonParams;
  /** Displayed Argon2-Memory header value (derivation still uses `argon`). */
  memoryHeaderOverride?: number;
  /** Displayed Argon2-Passes header value. */
  passesHeaderOverride?: number;
  /** Displayed Argon2-Parallelism header value. */
  parallelismHeaderOverride?: number;
  /** Displayed Argon2-Salt hex (derivation still uses `argon.salt`). */
  saltHeaderOverride?: string;
  /** Omit one header line named e.g. "Argon2-Salt" from the written file. */
  omitHeader?: string;
  /** Encrypt v3 with a zero IV instead of the derived IV (negative test). */
  forceZeroIv?: boolean;
  /** MAC key for an unencrypted v3 file (defaults to the empty key). */
  macKeyOverride?: Buffer;
}

function macDataFor(
  keyType: string,
  encryption: string,
  comment: string,
  publicBlob: Buffer,
  privatePlaintext: Buffer,
): Buffer {
  return Buffer.concat([
    sshString(keyType),
    sshString(encryption),
    sshString(comment),
    sshString(publicBlob),
    sshString(privatePlaintext),
  ]);
}

function v2Key(passphrase: string): Buffer {
  const pass = Buffer.from(passphrase, "utf8");
  const first = createHash("sha1").update(Buffer.alloc(4)).update(pass).digest();
  const second = createHash("sha1")
    .update(Buffer.from([0, 0, 0, 1]))
    .update(pass)
    .digest();
  return Buffer.concat([first, second]).subarray(0, 32);
}

type Argon2SyncFn = (
  algorithm: string,
  parameters: {
    message: string | Buffer;
    nonce: Buffer;
    parallelism: number;
    tagLength: number;
    memory: number;
    passes: number;
  },
) => Buffer;

function runtimeArgon2Sync(): Argon2SyncFn | null {
  const fn = (nodeCrypto as unknown as { argon2Sync?: unknown }).argon2Sync;
  return typeof fn === "function" ? (fn as Argon2SyncFn) : null;
}

const FLAVOUR_ALGORITHMS: Record<ArgonFlavour, string> = {
  Argon2id: "argon2id",
  Argon2i: "argon2i",
  Argon2d: "argon2d",
};

/** Feature-probe a flavour exactly as the parser does (80-byte output). */
function runtimeArgon2ForFlavour(flavour: ArgonFlavour): Argon2SyncFn | null {
  const fn = runtimeArgon2Sync();
  if (fn === null) return null;
  try {
    const out = fn(FLAVOUR_ALGORITHMS[flavour], {
      message: "meridian-ppk-test-probe",
      nonce: Buffer.from("meridian-ppk-salt"),
      parallelism: 1,
      tagLength: 80,
      memory: 1024,
      passes: 1,
    });
    return Buffer.isBuffer(out) && out.length === 80 ? fn : null;
  } catch {
    return null;
  }
}

function deriveV3(argon: ArgonParams, passphrase: string): Buffer {
  const fn = runtimeArgon2ForFlavour(argon.flavour);
  if (fn === null) {
    throw new Error(`test writer: runtime lacks ${argon.flavour}`);
  }
  return fn(FLAVOUR_ALGORITHMS[argon.flavour], {
    message: Buffer.from(passphrase, "utf8"),
    nonce: argon.salt,
    parallelism: argon.parallelism,
    tagLength: 80,
    memory: argon.memoryKiB,
    passes: argon.passes,
  });
}

function writePpk(options: PpkWriteOptions): string {
  const { version, keyType, comment, publicBlob } = options;
  const passphrase = options.passphrase;
  const encrypted = passphrase !== undefined;
  const encryption = encrypted ? "aes256-cbc" : "none";
  // Pad the private plaintext to a 16-byte multiple (random padding,
  // covered by the MAC like PuTTY's own padding).
  const padLength = 16 - (options.privatePlaintext.length % 16);
  const padded = Buffer.concat([options.privatePlaintext, randomBytes(padLength)]);

  let stored = padded;
  let v3MacKey = Buffer.alloc(0);
  if (encrypted) {
    if (version === 3) {
      if (!options.argon)
        throw new Error("test writer: v3 encrypted needs argon params");
      const output = deriveV3(options.argon, passphrase);
      const aesKey = output.subarray(0, 32);
      const iv =
        options.forceZeroIv === true ? Buffer.alloc(16) : output.subarray(32, 48);
      v3MacKey = Buffer.from(output.subarray(48, 80));
      const cipher = createCipheriv(
        "aes-256-cbc",
        Buffer.from(aesKey),
        Buffer.from(iv),
      );
      cipher.setAutoPadding(false);
      stored = Buffer.concat([cipher.update(padded), cipher.final()]);
    } else {
      const cipher = createCipheriv(
        "aes-256-cbc",
        Buffer.from(v2Key(passphrase)),
        Buffer.alloc(16),
      );
      cipher.setAutoPadding(false);
      stored = Buffer.concat([cipher.update(padded), cipher.final()]);
    }
  }

  const data = macDataFor(keyType, encryption, comment, publicBlob, padded);
  let mac: string;
  if (version === 2) {
    const key = createHash("sha1")
      .update("putty-private-key-file-mac-key")
      .update(encrypted ? Buffer.from(passphrase, "utf8") : Buffer.alloc(0))
      .digest();
    mac = createHmac("sha1", key).update(data).digest("hex");
  } else {
    const macKey = options.macKeyOverride ?? v3MacKey;
    mac = createHmac("sha256", macKey).update(data).digest("hex");
  }

  const publicLines = wrap64(publicBlob.toString("base64"));
  const privateLines = wrap64(stored.toString("base64"));
  const lines = [
    `PuTTY-User-Key-File-${version}: ${keyType}`,
    `Encryption: ${encryption}`,
    `Comment: ${comment}`,
    `Public-Lines: ${publicLines.length}`,
    ...publicLines,
  ];
  if (version === 3 && encrypted && options.argon) {
    const a = options.argon;
    lines.push(
      `Key-Derivation: ${a.flavour}`,
      `Argon2-Memory: ${options.memoryHeaderOverride ?? a.memoryKiB}`,
      `Argon2-Passes: ${options.passesHeaderOverride ?? a.passes}`,
      `Argon2-Parallelism: ${options.parallelismHeaderOverride ?? a.parallelism}`,
      `Argon2-Salt: ${options.saltHeaderOverride ?? a.salt.toString("hex")}`,
    );
  }
  lines.push(
    `Private-Lines: ${privateLines.length}`,
    ...privateLines,
    `Private-MAC: ${mac}`,
    "",
  );
  const kept =
    options.omitHeader !== undefined
      ? lines.filter((l) => !l.startsWith(`${options.omitHeader}:`))
      : lines;
  return kept.join("\n");
}

/* ------------------------------------------------------------------ */
/* Key material (via Node JWK exports)                                 */
/* ------------------------------------------------------------------ */

interface Material {
  keyType: string;
  publicBlob: Buffer;
  privatePlaintext: Buffer;
  fingerprint: string;
  convertedLabel: string;
}

function mpintBlob(bytes: Buffer): Buffer {
  return sshMpint(bytes);
}

function rsaMaterial(): Material {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = privateKey.export({ format: "jwk" }) as Record<string, string>;
  const publicBlob = Buffer.concat([
    sshString("ssh-rsa"),
    mpintBlob(b64url(jwk.e!)),
    mpintBlob(b64url(jwk.n!)),
  ]);
  const privatePlaintext = Buffer.concat([
    sshMpint(b64url(jwk.d!)),
    sshMpint(b64url(jwk.p!)),
    sshMpint(b64url(jwk.q!)),
    sshMpint(b64url(jwk.qi!)),
  ]);
  return {
    keyType: "ssh-rsa",
    publicBlob,
    privatePlaintext,
    fingerprint: fingerprintOfBlob(publicBlob),
    convertedLabel: "RSA PRIVATE KEY",
  };
}

function ecMaterial(curve: "P-256" | "P-384" | "P-521", wrongScalar = false): Material {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: curve });
  const jwk = privateKey.export({ format: "jwk" }) as Record<string, string>;
  const curveName =
    curve === "P-256" ? "nistp256" : curve === "P-384" ? "nistp384" : "nistp521";
  const keyType = `ecdsa-sha2-${curveName}`;
  const q = Buffer.concat([Buffer.from([4]), b64url(jwk.x!), b64url(jwk.y!)]);
  const publicBlob = Buffer.concat([
    sshString(keyType),
    sshString(curveName),
    sshString(q),
  ]);
  const scalar = wrongScalar ? randomBytes(32) : b64url(jwk.d!);
  return {
    keyType,
    publicBlob,
    privatePlaintext: sshMpint(scalar),
    fingerprint: fingerprintOfBlob(publicBlob),
    convertedLabel: "EC PRIVATE KEY",
  };
}

function ed25519Material(): Material {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as Record<string, string>;
  const pub = b64url(jwk.x!);
  const publicBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(pub)]);
  return {
    keyType: "ssh-ed25519",
    publicBlob,
    // PuTTY stores the Ed25519 private key as one SSH string.
    privatePlaintext: sshString(b64url(jwk.d!)),
    fingerprint: fingerprintOfBlob(publicBlob),
    convertedLabel: "OPENSSH PRIVATE KEY",
  };
}

/** Ed25519 material from a chosen seed and a chosen stored field form. */
function ed25519MaterialFromSeed(seed: Buffer, field: Buffer): Material {
  // Node rejects OKP JWK imports carrying only `d`; wrap the seed in a
  // PKCS#8 DER container to derive the public key.
  const der = Buffer.concat([
    Buffer.from("302e020100300506032b657004220420", "hex"),
    seed,
  ]);
  const keyObject = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
  const jwk = keyObject.export({ format: "jwk" }) as Record<string, string>;
  const pub = b64url(jwk.x!);
  const publicBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(pub)]);
  return {
    keyType: "ssh-ed25519",
    publicBlob,
    privatePlaintext: sshString(field),
    fingerprint: fingerprintOfBlob(publicBlob),
    convertedLabel: "OPENSSH PRIVATE KEY",
  };
}

const COMMENT = "ppk-test@example";
const PASSPHRASE = "ppk-passphrase-1";

function cast(
  material: Material,
  version: 2 | 3,
  passphrase?: string,
  argon?: ArgonParams,
): string {
  return writePpk({
    version,
    keyType: material.keyType,
    comment: COMMENT,
    publicBlob: material.publicBlob,
    privatePlaintext: material.privatePlaintext,
    ...(passphrase !== undefined ? { passphrase } : {}),
    ...(argon !== undefined ? { argon } : {}),
  });
}

function smallArgon(flavour: ArgonFlavour = "Argon2id"): ArgonParams {
  return {
    flavour,
    salt: randomBytes(16),
    passes: 1,
    memoryKiB: 1024,
    parallelism: 1,
  };
}

function skipIfFlavourUnavailable(flavour: ArgonFlavour): boolean {
  if (runtimeArgon2ForFlavour(flavour) !== null) return false;
  console.log(`Argon2 flavour ${flavour} unavailable in this runtime; skipping`);
  return true;
}

describe("real PuTTY v2 files from ssh2's own fixtures", () => {
  const fixturesDir = join(process.cwd(), "node_modules/ssh2/test/fixtures");
  const keyParserDir = join(fixturesDir, "keyParser");

  function readFixture(path: string): string {
    return readFileSync(path, "utf8");
  }

  function ssh2PublicLine(fileText: string, passphrase?: string): string {
    const parsed = utils.parseKey(fileText, passphrase);
    if (parsed instanceof Error) throw parsed;
    return `ssh-rsa ${parsed.getPublicSSH().toString("base64")}`;
  }

  it("imports id_rsa.ppk (unencrypted) with the same public key ssh2 produces", () => {
    const text = readFixture(join(fixturesDir, "id_rsa.ppk"));
    const parsed = parsePrivateKey(text);
    expect(parsed.keyType).toBe("ssh-rsa");
    expect(parsed.publicKey).toBe(ssh2PublicLine(text));
    expect(parsed.comment).toBe("rsa-key-20150522");
  });

  it("imports keyParser/ppk_rsa (unencrypted) matching ssh2 and its .result", () => {
    const text = readFixture(join(keyParserDir, "ppk_rsa"));
    const expected = JSON.parse(readFixture(join(keyParserDir, "ppk_rsa.result"))) as {
      publicSSH: string;
      comment: string;
    };
    const parsed = parsePrivateKey(text);
    expect(parsed.publicKey).toBe(`ssh-rsa ${expected.publicSSH}`);
    expect(parsed.publicKey).toBe(ssh2PublicLine(text));
    expect(parsed.comment).toBe(expected.comment);
    expect(parsed.fingerprint).toBe(
      fingerprintOfBlob(Buffer.from(expected.publicSSH, "base64")),
    );
  });

  it("imports keyParser/ppk_rsa_enc (passphrase 'node.js') matching ssh2 and its .result", () => {
    const text = readFixture(join(keyParserDir, "ppk_rsa_enc"));
    const expected = JSON.parse(
      readFixture(join(keyParserDir, "ppk_rsa_enc.result")),
    ) as { publicSSH: string; comment: string };
    const parsed = parsePrivateKey(text, "node.js");
    expect(parsed.publicKey).toBe(`ssh-rsa ${expected.publicSSH}`);
    expect(parsed.publicKey).toBe(ssh2PublicLine(text, "node.js"));
    expect(parsed.comment).toBe(expected.comment);
    expect(parsed.converted).toBe(true);
  });

  it("rejects ppk_rsa_enc with a wrong passphrase and without one", () => {
    const text = readFixture(join(keyParserDir, "ppk_rsa_enc"));
    expect(() => parsePrivateKey(text, "not-the-passphrase")).toThrow(
      expect.objectContaining({ code: "AUTH_FAILED" }),
    );
    expect(() => parsePrivateKey(text)).toThrow(/passphrase is required/i);
  });
});

describe("PuTTY PPK writer round-trips (published format; v3 restated per PuTTY manual appendix)", () => {
  it("detects PPK text", () => {
    expect(isPpkPrivateKey(cast(ed25519Material(), 3))).toBe(true);
    expect(isPpkPrivateKey("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe(false);
  });

  const materials: Array<[string, () => Material]> = [
    ["RSA", rsaMaterial],
    ["ECDSA P-256", () => ecMaterial("P-256")],
    ["ECDSA P-384", () => ecMaterial("P-384")],
    ["ECDSA P-521", () => ecMaterial("P-521")],
    ["Ed25519", ed25519Material],
  ];

  it.each(materials)("%s: v2 unencrypted round-trip", (_name, make) => {
    const material = make();
    const parsed = parsePrivateKey(cast(material, 2));
    expect(parsed.keyType).toBe(material.keyType);
    expect(parsed.fingerprint).toBe(material.fingerprint);
    expect(parsed.comment).toBe(COMMENT);
    expect(parsed.converted).toBe(true);
    expect(parsed.privateKey).toContain(`BEGIN ${material.convertedLabel}`);
  });

  it.each(materials)("%s: v3 unencrypted round-trip", (_name, make) => {
    const material = make();
    const parsed = parsePrivateKey(cast(material, 3));
    expect(parsed.keyType).toBe(material.keyType);
    expect(parsed.fingerprint).toBe(material.fingerprint);
    expect(parsed.comment).toBe(COMMENT);
    expect(parsed.converted).toBe(true);
  });

  it.each(materials)(
    "%s: v2 encrypted (AES-256-CBC/SHA-1 KDF) round-trip",
    (_name, make) => {
      const material = make();
      const parsed = parsePrivateKey(cast(material, 2, PASSPHRASE), PASSPHRASE);
      expect(parsed.fingerprint).toBe(material.fingerprint);
      expect(parsed.keyType).toBe(material.keyType);
    },
  );

  it.each(materials.filter(([name]) => name !== "RSA"))(
    "%s: v3 encrypted (Argon2id, 80-byte split) round-trip when Argon2id is available",
    (_name, make) => {
      if (skipIfFlavourUnavailable("Argon2id")) return;
      const material = make();
      const parsed = parsePrivateKey(
        cast(material, 3, PASSPHRASE, smallArgon("Argon2id")),
        PASSPHRASE,
      );
      expect(parsed.fingerprint).toBe(material.fingerprint);
      expect(parsed.keyType).toBe(material.keyType);
    },
  );

  it("v3 encrypted RSA round-trip when Argon2id is available", () => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const material = rsaMaterial();
    const parsed = parsePrivateKey(
      cast(material, 3, PASSPHRASE, smallArgon("Argon2id")),
      PASSPHRASE,
    );
    expect(parsed.fingerprint).toBe(material.fingerprint);
  });

  it.each(["Argon2id", "Argon2i", "Argon2d"] as const)(
    "v3 encrypted Ed25519 round-trip for flavour %s",
    (flavour) => {
      if (skipIfFlavourUnavailable(flavour)) return;
      const material = ed25519Material();
      const parsed = parsePrivateKey(
        cast(material, 3, PASSPHRASE, smallArgon(flavour)),
        PASSPHRASE,
      );
      expect(parsed.keyType).toBe("ssh-ed25519");
      expect(parsed.fingerprint).toBe(material.fingerprint);
    },
  );

  it("Ed25519: accepts the reversed-bytes seed field (candidate b)", () => {
    const seed = randomBytes(32);
    const field = Buffer.from(seed).reverse();
    const material = ed25519MaterialFromSeed(seed, field);
    const parsed = parsePrivateKey(cast(material, 3));
    expect(parsed.fingerprint).toBe(material.fingerprint);
  });

  it("Ed25519: accepts a big-endian field with stripped leading zero (candidate c)", () => {
    // Seed whose reversed (big-endian) form starts with 0x00, stripped.
    const seed = Buffer.concat([randomBytes(30), Buffer.from([0xab, 0x00])]);
    const reversed = Buffer.from(seed).reverse();
    let start = 0;
    while (start < reversed.length - 1 && reversed[start] === 0) start += 1;
    const field = reversed.subarray(start);
    expect(field.length).toBeLessThan(32);
    const material = ed25519MaterialFromSeed(seed, Buffer.from(field));
    const parsed = parsePrivateKey(cast(material, 3));
    expect(parsed.fingerprint).toBe(material.fingerprint);
  });

  it("Ed25519: rejects a field that derives a different public key (mandatory verification)", () => {
    const material = ed25519Material();
    const wrong = { ...material, privatePlaintext: sshString(randomBytes(32)) };
    expect(() => parsePrivateKey(cast(wrong, 3))).toThrow(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => parsePrivateKey(cast(wrong, 3))).toThrow(/does not match/);
  });

  it("ECDSA: rejects a scalar that does not derive the public point", () => {
    const material = ecMaterial("P-256", true);
    expect(() => parsePrivateKey(cast(material, 3))).toThrow(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => parsePrivateKey(cast(material, 3))).toThrow(/does not match/);
  });

  it("rejects encrypted v2 without a passphrase as VALIDATION (passphrase required)", () => {
    const text = cast(rsaMaterial(), 2, PASSPHRASE);
    try {
      parsePrivateKey(text);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toMatch(/encrypted.*passphrase is required/i);
    }
  });

  it("rejects encrypted v3 without a passphrase as VALIDATION (passphrase required)", () => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const text = cast(ed25519Material(), 3, PASSPHRASE, smallArgon());
    try {
      parsePrivateKey(text);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toMatch(/encrypted.*passphrase is required/i);
    }
  });

  it("rejects a wrong passphrase for v2 encrypted keys as AUTH_FAILED, leaking nothing", () => {
    const text = cast(rsaMaterial(), 2, PASSPHRASE);
    try {
      parsePrivateKey(text, "wrong-passphrase");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("AUTH_FAILED");
      expect((error as Error).message).not.toContain(PASSPHRASE);
      expect((error as Error).message).not.toContain("wrong-passphrase");
    }
  });

  it("rejects a wrong passphrase for v3 encrypted keys as AUTH_FAILED", () => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const text = cast(ed25519Material(), 3, PASSPHRASE, smallArgon());
    try {
      parsePrivateKey(text, "wrong-passphrase");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("AUTH_FAILED");
      expect((error as Error).message).not.toContain(PASSPHRASE);
    }
  });

  it("v3 encrypted with Argon2 unavailable fails with the exact puttygen command", () => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const material = ed25519Material();
    const text = cast(material, 3, PASSPHRASE, smallArgon());
    try {
      convertPpkPrivateKey(text, PASSPHRASE, { argon2Sync: null });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toContain(PUTTYGEN_CONVERT_COMMAND);
      expect((error as Error).message).toContain(
        "puttygen key.ppk -O private-openssh -o key",
      );
      expect((error as Error).message).not.toContain(PASSPHRASE);
    }
  });

  it("rejects a tampered Private-MAC on an unencrypted v2 file", () => {
    const text = cast(rsaMaterial(), 2);
    const tampered = text.replace(
      /Private-MAC: ([0-9a-f])/,
      (_m, c: string) => `Private-MAC: ${c === "0" ? "1" : "0"}`,
    );
    expect(tampered).not.toBe(text);
    expect(() => parsePrivateKey(tampered)).toThrow(MeridianError);
    try {
      parsePrivateKey(tampered);
    } catch (error) {
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toMatch(/integrity check failed/i);
    }
  });

  it("rejects a tampered Private-MAC on an unencrypted v3 file", () => {
    const text = cast(ed25519Material(), 3);
    const tampered = text.replace(
      /Private-MAC: ([0-9a-f])/,
      (_m, c: string) => `Private-MAC: ${c === "0" ? "1" : "0"}`,
    );
    expect(() => parsePrivateKey(tampered)).toThrow(/integrity check failed/i);
  });

  it("rejects a v3 unencrypted file whose MAC used a non-empty key", () => {
    const material = ed25519Material();
    const wrongKey = createHash("sha256")
      .update("putty-private-key-file-mac-key")
      .digest();
    const text = writePpk({
      version: 3,
      keyType: material.keyType,
      comment: COMMENT,
      publicBlob: material.publicBlob,
      privatePlaintext: material.privatePlaintext,
      macKeyOverride: wrongKey,
    });
    expect(() => parsePrivateKey(text)).toThrow(/integrity check failed/i);
  });

  it("rejects a v3 encrypted file written with a zero IV instead of the derived IV", () => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const material = ed25519Material();
    const text = writePpk({
      version: 3,
      keyType: material.keyType,
      comment: COMMENT,
      publicBlob: material.publicBlob,
      privatePlaintext: material.privatePlaintext,
      passphrase: PASSPHRASE,
      argon: smallArgon("Argon2id"),
      forceZeroIv: true,
    });
    expect(() => parsePrivateKey(text, PASSPHRASE)).toThrow(
      expect.objectContaining({ code: "AUTH_FAILED" }),
    );
  });

  it.each([
    "Key-Derivation",
    "Argon2-Memory",
    "Argon2-Passes",
    "Argon2-Parallelism",
    "Argon2-Salt",
  ])("rejects an encrypted v3 file missing the %s header, naming it", (header) => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const material = ed25519Material();
    const text = writePpk({
      version: 3,
      keyType: material.keyType,
      comment: COMMENT,
      publicBlob: material.publicBlob,
      privatePlaintext: material.privatePlaintext,
      passphrase: PASSPHRASE,
      argon: smallArgon("Argon2id"),
      omitHeader: header,
    });
    try {
      parsePrivateKey(text, PASSPHRASE);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toContain(header);
    }
  });

  it.each([
    ["Argon2-Memory", { memoryHeaderOverride: 1024 * 1024 + 1 }],
    ["Argon2-Passes", { passesHeaderOverride: 1001 }],
    ["Argon2-Parallelism", { parallelismHeaderOverride: 65 }],
    ["Argon2-Salt", { saltHeaderOverride: "ab".repeat(65) }],
  ] as const)("rejects over-limit %s before deriving", (header, overrides) => {
    if (skipIfFlavourUnavailable("Argon2id")) return;
    const material = ed25519Material();
    const text = writePpk({
      version: 3,
      keyType: material.keyType,
      comment: COMMENT,
      publicBlob: material.publicBlob,
      privatePlaintext: material.privatePlaintext,
      passphrase: PASSPHRASE,
      argon: smallArgon("Argon2id"),
      ...overrides,
    });
    try {
      parsePrivateKey(text, PASSPHRASE);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(MeridianError);
      expect((error as MeridianError).code).toBe("VALIDATION");
      expect((error as Error).message).toContain(header);
    }
  });

  it("rejects a tampered private blob (MAC mismatch) on an encrypted v2 file", () => {
    const material = rsaMaterial();
    const text = cast(material, 2, PASSPHRASE);
    const lines = text.split("\n");
    const start = lines.findIndex((l) => l.startsWith("Private-Lines:")) + 1;
    const line = lines[start]!;
    lines[start] = (line[0] === "A" ? "B" : "A") + line.slice(1);
    expect(() => parsePrivateKey(lines.join("\n"), PASSPHRASE)).toThrow(MeridianError);
  });

  it("rejects a tampered public blob (MAC mismatch) on an unencrypted file", () => {
    const text = cast(ed25519Material(), 2);
    const lines = text.split("\n");
    const start = lines.findIndex((l) => l.startsWith("Public-Lines:")) + 1;
    const line = lines[start]!;
    lines[start] = (line[0] === "A" ? "B" : "A") + line.slice(1);
    expect(() => parsePrivateKey(lines.join("\n"))).toThrow(/integrity check failed/i);
  });

  it("rejects a v3 file whose MAC length does not match the version", () => {
    const text = cast(ed25519Material(), 3);
    const shortened = text.replace(
      /Private-MAC: ([0-9a-f]{40})[0-9a-f]+/,
      "Private-MAC: $1",
    );
    expect(shortened).not.toBe(text);
    expect(() => parsePrivateKey(shortened)).toThrow(/Private-MAC/);
  });

  it("rejects an unsupported key type in a v3 file", () => {
    const text = writePpk({
      version: 3,
      keyType: "ssh-dss",
      comment: COMMENT,
      publicBlob: sshString("ssh-dss"),
      privatePlaintext: sshString("x"),
    });
    expect(() => parsePrivateKey(text)).toThrow(/Unsupported PuTTY key type/);
  });

  it("malformed PPK text is a validation error, not a crash", () => {
    expect(() => parsePrivateKey("PuTTY-User-Key-File-2: ssh-rsa\nnonsense")).toThrow(
      MeridianError,
    );
  });
});
