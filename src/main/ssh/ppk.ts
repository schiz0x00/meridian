import * as nodeCrypto from "node:crypto";
import {
  createDecipheriv,
  createECDH,
  createHash,
  createHmac,
  createPrivateKey,
} from "node:crypto";
import { MeridianError } from "../../shared/ipc";
import {
  buildOpenSshEd25519PrivateKey,
  sshString,
  ENCRYPTED_PASSPHRASE_REQUIRED_MESSAGE,
  INCORRECT_PASSPHRASE_MESSAGE,
} from "./key-convert";
import type { ConvertedPrivateKey } from "./key-convert";

/**
 * Parser for PuTTY private key files (`PuTTY-User-Key-File-2` and `-3`)
 * covering `ssh-rsa`, `ssh-ed25519` and `ecdsa-sha2-nistp256/384/521`,
 * converted to the same forms as PKCS#8 keys (see `./key-convert`):
 * RSA -> PKCS#1 PEM (via JWK), ECDSA -> SEC1 PEM (via JWK), Ed25519 ->
 * hand-written OpenSSH container. `ssh-dss` v2 files return `null` so
 * the caller can delegate to ssh2, which already handles them.
 *
 * Format (PuTTY manual, appendix "PPK file format"): text headers,
 * base64 public/private blobs of SSH wire strings/mpints, and a
 * trailing `Private-MAC` over length-prefixed
 * `string(type) string(encryption) string(comment) string(public blob)
 * string(private plaintext incl. padding)`. The MAC is always verified
 * before any key material is used; the algorithm is chosen by version:
 *  - v2: HMAC-SHA1 (40 hex chars), key
 *    SHA1("putty-private-key-file-mac-key" || passphrase) with the
 *    passphrase included only when the file is encrypted. Encrypted
 *    v2 keys use AES-256-CBC with a zero IV and key
 *    SHA1(0||pass) || SHA1(1||pass).
 *  - v3, unencrypted: HMAC-SHA256 (64 hex chars) with an empty MAC key.
 *  - v3, encrypted: five headers after the public lines
 *    (`Key-Derivation`, `Argon2-Memory`, `Argon2-Passes`,
 *    `Argon2-Parallelism`, `Argon2-Salt` hex). Argon2 (named flavour,
 *    output 80 bytes, no secret/associated data) output splits into
 *    AES key (0-31), IV (32-47) and MAC key (48-79); the MAC is
 *    HMAC-SHA256 with that MAC key. The passphrase is not hashed into
 *    the v3 MAC key. Argon2 support depends on a runtime feature test
 *    of `crypto.argon2Sync` (never assumed) — see
 *    `PUTTYGEN_CONVERT_COMMAND`.
 */

export const PUTTYGEN_CONVERT_COMMAND = "puttygen key.ppk -O private-openssh -o key";

export const ARGON2_UNAVAILABLE_MESSAGE =
  "This PuTTY version 3 key is encrypted with Argon2, which this runtime " +
  `cannot use. Convert it with: ${PUTTYGEN_CONVERT_COMMAND}, then import ` +
  "the OpenSSH key instead.";

export type Argon2SyncFn = (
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

/**
 * Test seam / dependency injection for the Argon2 feature test. When
 * `argon2Sync` is provided it replaces the runtime detection (`null`
 * forces the unavailable path); when omitted, `crypto.argon2Sync` is
 * feature-tested for real.
 */
export interface PpkParseOptions {
  argon2Sync?: Argon2SyncFn | null;
}

const MAC_KEY_CONTEXT = "putty-private-key-file-mac-key";
const ZERO_IV = Buffer.alloc(16);
const EMPTY = Buffer.alloc(0);

/** Upper bounds for Argon2 parameters stated by an (untrusted) v3 file. */
const MAX_ARGON2_MEMORY_KIB = 1024 * 1024; // 1 GiB
const MAX_ARGON2_PASSES = 1000;
const MAX_ARGON2_PARALLELISM = 64;
const MAX_ARGON2_SALT_BYTES = 64;

/** Argon2 flavour name (lowercased header value) -> Node algorithm name. */
const ARGON2_FLAVOURS: Record<string, string> = {
  argon2id: "argon2id",
  argon2i: "argon2i",
  argon2d: "argon2d",
};

interface CryptoWithArgon2 {
  argon2Sync?: unknown;
}

function runtimeArgon2Sync(): Argon2SyncFn | null {
  const fn = (nodeCrypto as unknown as CryptoWithArgon2).argon2Sync;
  return typeof fn === "function" ? (fn as Argon2SyncFn) : null;
}

/**
 * Feature-test one Argon2 flavour with an 80-byte output (the exact
 * output length v3 derivation needs). Never assume availability.
 */
function probeArgon2Flavour(fn: Argon2SyncFn, algorithm: string): boolean {
  try {
    const out = fn(algorithm, {
      message: "meridian-ppk-feature-test",
      nonce: Buffer.from("meridian-ppk-salt"),
      parallelism: 1,
      tagLength: 80,
      memory: 1024,
      passes: 1,
    });
    return Buffer.isBuffer(out) && out.length === 80;
  } catch {
    return false;
  }
}

const runtimeFlavourCache = new Map<string, Argon2SyncFn | null>();

function runtimeArgon2ForFlavour(algorithm: string): Argon2SyncFn | null {
  const cached = runtimeFlavourCache.get(algorithm);
  if (cached !== undefined) return cached;
  const fn = runtimeArgon2Sync();
  const result = fn !== null && probeArgon2Flavour(fn, algorithm) ? fn : null;
  runtimeFlavourCache.set(algorithm, result);
  return result;
}

function resolveArgon2ForFlavour(
  algorithm: string,
  options?: PpkParseOptions,
): Argon2SyncFn | null {
  if (options && "argon2Sync" in options) {
    const fn = options.argon2Sync ?? null;
    if (fn === null) return null;
    return probeArgon2Flavour(fn, algorithm) ? fn : null;
  }
  return runtimeArgon2ForFlavour(algorithm);
}

/* ------------------------------------------------------------------ */
/* SSH wire reader                                                     */
/* ------------------------------------------------------------------ */

class SshReader {
  private pos = 0;
  constructor(private readonly buf: Buffer) {}

  get remaining(): number {
    return this.buf.length - this.pos;
  }

  readString(): Buffer {
    if (this.remaining < 4) {
      throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
    }
    const len = this.buf.readUInt32BE(this.pos);
    this.pos += 4;
    if (len > this.remaining) {
      throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
    }
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return Buffer.from(out);
  }

  /** Read an mpint and return its unsigned big-endian magnitude bytes. */
  readMpint(): Buffer {
    return unsignedBytes(this.readString());
  }
}

/** Strip SSH mpint sign padding / leading zeros from a magnitude. */
export function unsignedBytes(raw: Buffer): Buffer {
  let start = 0;
  while (start < raw.length - 1 && raw[start] === 0) start += 1;
  const trimmed = raw.length === 0 ? Buffer.from([0]) : raw.subarray(start);
  return Buffer.from(trimmed);
}

function toBase64Url(bytes: Buffer): string {
  return bytes.toString("base64url");
}

function bigintOf(bytes: Buffer): bigint {
  return BigInt(`0x${bytes.toString("hex") || "0"}`);
}

function minimalBytes(value: bigint): Buffer {
  if (value === 0n) return Buffer.from([0]);
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  return Buffer.from(hex, "hex");
}

/* ------------------------------------------------------------------ */
/* Header / blob parsing                                               */
/* ------------------------------------------------------------------ */

const FIRST_LINE_PATTERN = /^PuTTY-User-Key-File-([23]):\s*(.+?)\s*$/m;

export function isPpkPrivateKey(text: string): boolean {
  return FIRST_LINE_PATTERN.test(text.trimStart());
}

interface ParsedPpk {
  version: 2 | 3;
  keyType: string;
  encryption: string;
  comment: string;
  headers: Map<string, string>;
  publicBlob: Buffer;
  privateBlob: Buffer;
  macHex: string;
}

function parsePpk(text: string): ParsedPpk {
  const lines = text.split(/\r?\n/);
  let index = 0;
  // Skip leading blank lines.
  while (index < lines.length && (lines[index] ?? "").trim() === "") index += 1;
  const first = FIRST_LINE_PATTERN.exec(lines[index] ?? "");
  if (!first) {
    throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
  }
  const version = Number(first[1]) as 2 | 3;
  const keyType = (first[2] ?? "").trim();
  index += 1;

  const headers = new Map<string, string>();
  const readHeader = (): boolean => {
    const line = lines[index] ?? "";
    const colon = line.indexOf(":");
    if (colon <= 0) return false;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, value);
    index += 1;
    return true;
  };

  // Headers until Public-Lines.
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (/^Public-Lines:/i.test(line)) break;
    if (!readHeader()) break;
  }
  const encryption = (headers.get("encryption") ?? "").toLowerCase();
  const comment = headers.get("comment") ?? "";

  const readBlobLines = (headerName: string): Buffer => {
    const line = lines[index] ?? "";
    const headerMatch = new RegExp(`^${headerName}:\\s*(\\d+)\\s*$`, "i").exec(line);
    if (!headerMatch) {
      throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
    }
    const count = Number(headerMatch[1]);
    index += 1;
    const parts: string[] = [];
    for (let i = 0; i < count; i += 1) {
      const blobLine = (lines[index] ?? "").trim();
      index += 1;
      if (blobLine.length === 0) {
        throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
      }
      parts.push(blobLine);
    }
    return Buffer.from(parts.join(""), "base64");
  };

  const publicBlob = readBlobLines("Public-Lines");

  // V3 encrypted files carry their key-derivation headers here, between
  // the public lines and Private-Lines.
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (/^Private-Lines:/i.test(line)) break;
    if (!readHeader()) break;
  }
  const privateBlob = readBlobLines("Private-Lines");

  let macHex = "";
  while (index < lines.length) {
    const line = lines[index] ?? "";
    index += 1;
    if (line.trim() === "") continue;
    const colon = line.indexOf(":");
    if (colon <= 0) continue;
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    headers.set(name, value);
    if (name === "private-mac") macHex = value.toLowerCase();
  }
  if (macHex.length === 0) {
    throw new MeridianError(
      "VALIDATION",
      "Malformed PuTTY private key: missing Private-MAC",
    );
  }
  // The MAC length must match the version exactly (v2: 40, v3: 64).
  const expectedMacLength = version === 2 ? 40 : 64;
  if (!/^[0-9a-f]+$/.test(macHex) || macHex.length !== expectedMacLength) {
    throw new MeridianError(
      "VALIDATION",
      `Malformed PuTTY private key: Private-MAC must be ${expectedMacLength} hex characters for version ${version}`,
    );
  }
  if (encryption !== "none" && encryption !== "aes256-cbc") {
    throw new MeridianError(
      "VALIDATION",
      `Unsupported PuTTY key encryption '${encryption}'`,
    );
  }
  return {
    version,
    keyType,
    encryption,
    comment,
    headers,
    publicBlob,
    privateBlob,
    macHex,
  };
}

/* ------------------------------------------------------------------ */
/* MAC + decryption                                                    */
/* ------------------------------------------------------------------ */

function macData(ppk: ParsedPpk, privatePlaintext: Buffer): Buffer {
  return Buffer.concat([
    sshString(ppk.keyType),
    sshString(ppk.encryption),
    sshString(ppk.comment),
    sshString(ppk.publicBlob),
    sshString(privatePlaintext),
  ]);
}

/** V2 MAC key: SHA1(context || passphrase), passphrase only when encrypted. */
function v2MacHex(data: Buffer, passphraseBytes: Buffer): string {
  const key = createHash("sha1")
    .update(MAC_KEY_CONTEXT)
    .update(passphraseBytes)
    .digest();
  return createHmac("sha1", key).update(data).digest("hex");
}

/** V3 MAC: HMAC-SHA256 with the given MAC key (empty when unencrypted). */
function v3MacHex(data: Buffer, macKey: Buffer): string {
  return createHmac("sha256", macKey).update(data).digest("hex");
}

function macMatches(expectedHex: string, actualHex: string): boolean {
  const expected = Buffer.from(expectedHex, "utf8");
  const actual = Buffer.from(actualHex, "utf8");
  if (expected.length !== actual.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i += 1)
    diff |= (expected[i] ?? 0) ^ (actual[i] ?? 0);
  return diff === 0;
}

function decryptAes256Cbc(ciphertext: Buffer, key: Buffer, iv: Buffer): Buffer {
  const decipher = createDecipheriv("aes-256-cbc", key, iv);
  decipher.setAutoPadding(false);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

function deriveV2Key(passphraseBytes: Buffer): Buffer {
  const zero = Buffer.alloc(4);
  const one = Buffer.from([0, 0, 0, 1]);
  const first = createHash("sha1").update(zero).update(passphraseBytes).digest();
  const second = createHash("sha1").update(one).update(passphraseBytes).digest();
  return Buffer.concat([first, second]).subarray(0, 32);
}

/* ------------------------------------------------------------------ */
/* V3 Argon2 headers                                                   */
/* ------------------------------------------------------------------ */

interface V3Derivation {
  algorithm: string;
  memoryKiB: number;
  passes: number;
  parallelism: number;
  salt: Buffer;
}

function malformedV3Header(displayName: string): MeridianError {
  return new MeridianError(
    "VALIDATION",
    `Missing or malformed PuTTY v3 header '${displayName}'`,
  );
}

function requiredV3Header(headers: Map<string, string>, displayName: string): string {
  const value = headers.get(displayName.toLowerCase());
  if (value === undefined || value.trim() === "") {
    throw malformedV3Header(displayName);
  }
  return value.trim();
}

function numericV3Header(headers: Map<string, string>, displayName: string): number {
  const raw = requiredV3Header(headers, displayName);
  if (!/^\d+$/.test(raw)) throw malformedV3Header(displayName);
  return Number(raw);
}

/**
 * Read and validate the five required headers of an encrypted v3 file.
 * Absurd parameters are rejected before any derivation so a hostile
 * file cannot make the app allocate or spin without limit.
 */
function v3DerivationParams(headers: Map<string, string>): V3Derivation {
  const flavourRaw = requiredV3Header(headers, "Key-Derivation");
  const algorithm = ARGON2_FLAVOURS[flavourRaw.toLowerCase()];
  if (algorithm === undefined) throw malformedV3Header("Key-Derivation");

  const memoryKiB = numericV3Header(headers, "Argon2-Memory");
  if (memoryKiB < 1 || memoryKiB > MAX_ARGON2_MEMORY_KIB) {
    throw new MeridianError(
      "VALIDATION",
      `PuTTY v3 header 'Argon2-Memory' value ${memoryKiB} is out of range (1..${MAX_ARGON2_MEMORY_KIB} KiB)`,
    );
  }
  const passes = numericV3Header(headers, "Argon2-Passes");
  if (passes < 1 || passes > MAX_ARGON2_PASSES) {
    throw new MeridianError(
      "VALIDATION",
      `PuTTY v3 header 'Argon2-Passes' value ${passes} is out of range (1..${MAX_ARGON2_PASSES})`,
    );
  }
  const parallelism = numericV3Header(headers, "Argon2-Parallelism");
  if (parallelism < 1 || parallelism > MAX_ARGON2_PARALLELISM) {
    throw new MeridianError(
      "VALIDATION",
      `PuTTY v3 header 'Argon2-Parallelism' value ${parallelism} is out of range (1..${MAX_ARGON2_PARALLELISM})`,
    );
  }
  const saltHex = requiredV3Header(headers, "Argon2-Salt");
  if (!/^[0-9a-fA-F]+$/.test(saltHex) || saltHex.length % 2 !== 0) {
    throw malformedV3Header("Argon2-Salt");
  }
  const salt = Buffer.from(saltHex, "hex");
  if (salt.length < 1 || salt.length > MAX_ARGON2_SALT_BYTES) {
    throw new MeridianError(
      "VALIDATION",
      `PuTTY v3 header 'Argon2-Salt' must be at most ${MAX_ARGON2_SALT_BYTES} bytes`,
    );
  }
  return { algorithm, memoryKiB, passes, parallelism, salt };
}

function decryptV3Encrypted(
  ppk: ParsedPpk,
  passphrase: string,
  options?: PpkParseOptions,
): Buffer {
  const params = v3DerivationParams(ppk.headers);
  const argon2Sync = resolveArgon2ForFlavour(params.algorithm, options);
  if (argon2Sync === null) {
    throw new MeridianError("VALIDATION", ARGON2_UNAVAILABLE_MESSAGE);
  }
  let output: Buffer;
  try {
    output = argon2Sync(params.algorithm, {
      message: Buffer.from(passphrase, "utf8"),
      nonce: params.salt,
      parallelism: params.parallelism,
      tagLength: 80,
      memory: params.memoryKiB,
      passes: params.passes,
    });
  } catch {
    throw new MeridianError("VALIDATION", "PuTTY v3 Argon2 derivation failed");
  }
  if (!Buffer.isBuffer(output) || output.length !== 80) {
    throw new MeridianError("VALIDATION", "PuTTY v3 Argon2 derivation failed");
  }
  // Split: AES key 0-31, IV 32-47, MAC key 48-79.
  const key = Buffer.from(output.subarray(0, 32));
  const iv = Buffer.from(output.subarray(32, 48));
  const macKey = Buffer.from(output.subarray(48, 80));
  let plaintext: Buffer;
  try {
    plaintext = decryptAes256Cbc(ppk.privateBlob, key, iv);
  } catch {
    throw new MeridianError("AUTH_FAILED", INCORRECT_PASSPHRASE_MESSAGE);
  }
  if (!macMatches(ppk.macHex, v3MacHex(macData(ppk, plaintext), macKey))) {
    throw new MeridianError("AUTH_FAILED", INCORRECT_PASSPHRASE_MESSAGE);
  }
  return plaintext;
}

/** Decrypt (if needed) + MAC-verify; returns the private plaintext. */
function privatePlaintext(
  ppk: ParsedPpk,
  passphrase: string | undefined,
  options?: PpkParseOptions,
): Buffer {
  const encrypted = ppk.encryption !== "none";
  const hasPassphrase = passphrase !== undefined && passphrase.length > 0;
  if (encrypted && !hasPassphrase) {
    throw new MeridianError("VALIDATION", ENCRYPTED_PASSPHRASE_REQUIRED_MESSAGE);
  }
  if (!encrypted) {
    const data = macData(ppk, ppk.privateBlob);
    const ok =
      ppk.version === 2
        ? macMatches(ppk.macHex, v2MacHex(data, EMPTY))
        : macMatches(ppk.macHex, v3MacHex(data, EMPTY));
    if (!ok) {
      throw new MeridianError(
        "VALIDATION",
        "PuTTY private key integrity check failed (Private-MAC mismatch)",
      );
    }
    return ppk.privateBlob;
  }
  const pass = passphrase as string;
  if (ppk.version === 3) {
    // decryptV3Encrypted performs the single derivation + MAC check.
    return decryptV3Encrypted(ppk, pass, options);
  }
  const passphraseBytes = Buffer.from(pass, "utf8");
  let plaintext: Buffer;
  try {
    plaintext = decryptAes256Cbc(
      ppk.privateBlob,
      deriveV2Key(passphraseBytes),
      ZERO_IV,
    );
  } catch {
    throw new MeridianError("AUTH_FAILED", INCORRECT_PASSPHRASE_MESSAGE);
  }
  if (!macMatches(ppk.macHex, v2MacHex(macData(ppk, plaintext), passphraseBytes))) {
    throw new MeridianError("AUTH_FAILED", INCORRECT_PASSPHRASE_MESSAGE);
  }
  return plaintext;
}

/* ------------------------------------------------------------------ */
/* Per-type conversion                                                 */
/* ------------------------------------------------------------------ */

function convertRsa(ppk: ParsedPpk, privatePlain: Buffer): string {
  const pub = new SshReader(ppk.publicBlob);
  pub.readString(); // key type
  const e = pub.readMpint();
  const n = pub.readMpint();
  const priv = new SshReader(privatePlain);
  const d = priv.readMpint();
  const p = priv.readMpint();
  const q = priv.readMpint();
  const iqmp = priv.readMpint();
  const pBig = bigintOf(p);
  const qBig = bigintOf(q);
  if (pBig <= 1n || qBig <= 1n) {
    throw new MeridianError("VALIDATION", "Malformed PuTTY RSA private key");
  }
  const dBig = bigintOf(d);
  const dp = minimalBytes(dBig % (pBig - 1n));
  const dq = minimalBytes(dBig % (qBig - 1n));
  let keyObject;
  try {
    keyObject = createPrivateKey({
      key: {
        kty: "RSA",
        n: toBase64Url(n),
        e: toBase64Url(e),
        d: toBase64Url(d),
        p: toBase64Url(p),
        q: toBase64Url(q),
        dp: toBase64Url(dp),
        dq: toBase64Url(dq),
        qi: toBase64Url(iqmp),
      },
      format: "jwk",
    });
  } catch {
    throw new MeridianError("VALIDATION", "Malformed PuTTY RSA private key");
  }
  return keyObject.export({ type: "pkcs1", format: "pem" }).trim();
}

const EC_CURVES: Record<string, { crv: string; size: number; ecdhName: string }> = {
  "ecdsa-sha2-nistp256": { crv: "P-256", size: 32, ecdhName: "prime256v1" },
  "ecdsa-sha2-nistp384": { crv: "P-384", size: 48, ecdhName: "secp384r1" },
  "ecdsa-sha2-nistp521": { crv: "P-521", size: 66, ecdhName: "secp521r1" },
};

function padLeft(bytes: Buffer, size: number): Buffer {
  if (bytes.length === size) return bytes;
  if (bytes.length > size) return bytes.subarray(bytes.length - size);
  return Buffer.concat([Buffer.alloc(size - bytes.length), bytes]);
}

function convertEc(ppk: ParsedPpk, privatePlain: Buffer): string {
  const info = EC_CURVES[ppk.keyType];
  if (!info) {
    throw new MeridianError(
      "VALIDATION",
      `Unsupported PuTTY key type '${ppk.keyType}'`,
    );
  }
  const pub = new SshReader(ppk.publicBlob);
  pub.readString(); // key type
  pub.readString(); // curve name
  const q = pub.readString();
  if (q.length !== 1 + 2 * info.size || q[0] !== 4) {
    throw new MeridianError("VALIDATION", "Malformed PuTTY ECDSA public key");
  }
  const x = q.subarray(1, 1 + info.size);
  const y = q.subarray(1 + info.size);
  const priv = new SshReader(privatePlain);
  const d = padLeft(priv.readMpint(), info.size);
  // Mandatory verification: the public point derived from the scalar
  // alone must equal the public blob's point.
  let derivedQ: Buffer;
  try {
    const ecdh = createECDH(info.ecdhName);
    ecdh.setPrivateKey(Buffer.from(d));
    derivedQ = ecdh.getPublicKey();
  } catch {
    throw new MeridianError("VALIDATION", "Malformed PuTTY ECDSA private key");
  }
  if (!derivedQ.equals(q)) {
    throw new MeridianError(
      "VALIDATION",
      "Malformed PuTTY ECDSA private key: private scalar does not match the public point",
    );
  }
  let keyObject;
  try {
    keyObject = createPrivateKey({
      key: {
        kty: "EC",
        crv: info.crv,
        d: toBase64Url(d),
        x: toBase64Url(Buffer.from(x)),
        y: toBase64Url(Buffer.from(y)),
      },
      format: "jwk",
    });
  } catch {
    throw new MeridianError("VALIDATION", "Malformed PuTTY ECDSA private key");
  }
  return keyObject.export({ type: "sec1", format: "pem" }).trim();
}

/**
 * Candidate Ed25519 seeds from PuTTY's single private SSH string, in
 * order: (a) the bytes as-is when 32 long, (b) the bytes reversed,
 * (c) the field read as a big-endian integer written as 32 bytes
 * little-endian (covers a stripped or added leading zero).
 */
function ed25519SeedCandidates(field: Buffer): Buffer[] {
  const candidates: Buffer[] = [];
  const seen = new Set<string>();
  const push = (candidate: Buffer): void => {
    if (candidate.length !== 32) return;
    const key = candidate.toString("hex");
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(Buffer.from(candidate));
  };
  push(field);
  push(Buffer.from(field).reverse());
  const value = bigintOf(field);
  const littleEndian = Buffer.alloc(32);
  for (let i = 0; i < 32; i += 1) {
    littleEndian[i] = Number((value >> BigInt(i * 8)) & 0xffn);
  }
  push(littleEndian);
  return candidates;
}

/**
 * Derive the Ed25519 public key for a seed with Node. Node rejects
 * OKP JWK imports that carry only `d`, so the seed is wrapped in a
 * PKCS#8 DER container (PrivateKeyInfo with the Ed25519 OID) instead.
 */
function deriveEd25519PublicKey(seed: Buffer): Buffer | null {
  try {
    const der = Buffer.concat([
      Buffer.from("302e020100300506032b657004220420", "hex"),
      seed,
    ]);
    const keyObject = createPrivateKey({ key: der, format: "der", type: "pkcs8" });
    const derived = keyObject.export({ format: "jwk" }) as { x?: string };
    return derived.x === undefined ? null : Buffer.from(derived.x, "base64url");
  } catch {
    return null;
  }
}

/** True when Node derives `publicKey` from `seed` (mandatory check). */
function ed25519SeedDerivesPublic(seed: Buffer, publicKey: Buffer): boolean {
  const derived = deriveEd25519PublicKey(seed);
  return derived !== null && derived.equals(publicKey);
}

function convertEd25519(ppk: ParsedPpk, privatePlain: Buffer): string {
  const pub = new SshReader(ppk.publicBlob);
  pub.readString(); // key type
  const publicKey = pub.readString();
  if (publicKey.length !== 32) {
    throw new MeridianError("VALIDATION", "Malformed PuTTY Ed25519 public key");
  }
  // PuTTY stores the Ed25519 private key as one SSH string.
  const priv = new SshReader(privatePlain);
  const field = priv.readString();
  let seed: Buffer | null = null;
  for (const candidate of ed25519SeedCandidates(field)) {
    if (ed25519SeedDerivesPublic(candidate, publicKey)) {
      seed = candidate;
      break;
    }
  }
  if (seed === null) {
    throw new MeridianError(
      "VALIDATION",
      "Malformed PuTTY Ed25519 private key: private key does not match the public key",
    );
  }
  return buildOpenSshEd25519PrivateKey(seed, publicKey, ppk.comment).trim();
}

/* ------------------------------------------------------------------ */
/* Entry point                                                         */
/* ------------------------------------------------------------------ */

/**
 * Convert a PuTTY v2/v3 private key file to an ssh2-parseable form.
 * Returns `null` for `ssh-dss` v2 files (delegated to ssh2 by the caller).
 */
export function convertPpkPrivateKey(
  text: string,
  passphrase?: string,
  options?: PpkParseOptions,
): ConvertedPrivateKey | null {
  const ppk = parsePpk(text.trim());
  if (ppk.keyType === "ssh-dss") {
    if (ppk.version === 2) return null;
    throw new MeridianError("VALIDATION", "Unsupported PuTTY key type 'ssh-dss'");
  }
  const known =
    ppk.keyType === "ssh-rsa" ||
    ppk.keyType === "ssh-ed25519" ||
    EC_CURVES[ppk.keyType] !== undefined;
  if (!known) {
    throw new MeridianError(
      "VALIDATION",
      `Unsupported PuTTY key type '${ppk.keyType}'`,
    );
  }
  const privatePlain = privatePlaintext(ppk, passphrase, options);
  let privateKey: string;
  try {
    switch (ppk.keyType) {
      case "ssh-rsa":
        privateKey = convertRsa(ppk, privatePlain);
        break;
      case "ssh-ed25519":
        privateKey = convertEd25519(ppk, privatePlain);
        break;
      default:
        privateKey = convertEc(ppk, privatePlain);
    }
  } catch (error) {
    if (error instanceof MeridianError) throw error;
    throw new MeridianError("VALIDATION", "Malformed PuTTY private key");
  }
  return {
    privateKey,
    comment: ppk.comment.replace(/[\r\n]+/g, " ").trim(),
  };
}
