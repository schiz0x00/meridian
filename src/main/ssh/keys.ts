import { createHash } from "node:crypto";
import { utils } from "ssh2";
import type { ParsedKey } from "ssh2";
import { MeridianError } from "../../shared/ipc";
import type { HostKeyInfo } from "../../shared/types";
import { convertPkcs8PrivateKey, isPkcs8PrivateKey } from "./key-convert";
import { convertPpkPrivateKey, isPpkPrivateKey } from "./ppk";

/* -------------------------------------------------------------------------- */
/* Fingerprints                                                                */
/* -------------------------------------------------------------------------- */

/** SSH key type string stored as the first SSH string inside the public blob. */
export function keyTypeOfBlob(blob: Buffer): string {
  if (blob.length < 4) {
    throw new MeridianError("VALIDATION", "Malformed SSH key blob: too short");
  }
  const len = blob.readUInt32BE(0);
  if (len <= 0 || 4 + len > blob.length) {
    throw new MeridianError("VALIDATION", "Malformed SSH key blob: bad type field");
  }
  return blob.subarray(4, 4 + len).toString("utf8");
}

/** OpenSSH public-key line for a raw SSH wire blob: `<type> <base64>`. */
export function publicKeyOfBlob(blob: Buffer): string {
  return `${keyTypeOfBlob(blob)} ${blob.toString("base64")}`;
}

/** `SHA256:` + unpadded base64 of the SHA-256 digest of the raw blob. */
export function fingerprintOfBlob(blob: Buffer): string {
  const digest = createHash("sha256").update(blob).digest("base64");
  return `SHA256:${digest.replace(/=+$/, "")}`;
}

/** Parse a raw host-key blob into HostKeyInfo; caller supplies host/port. */
export function parseHostKeyBlob(blob: Buffer, host = "", port = 0): HostKeyInfo {
  return {
    host,
    port,
    keyType: keyTypeOfBlob(blob),
    fingerprint: fingerprintOfBlob(blob),
    publicKey: publicKeyOfBlob(blob),
  };
}

/* -------------------------------------------------------------------------- */
/* OpenSSH randomart ("drunken bishop")                                        */
/* -------------------------------------------------------------------------- */

const RANDOMART_WIDTH = 17;
const RANDOMART_HEIGHT = 9;
const RANDOMART_CHARS = " .o+=*BOX@%&#/^SE";
const RANDOMART_START = RANDOMART_CHARS.indexOf("S");
const RANDOMART_END = RANDOMART_CHARS.indexOf("E");
const RANDOMART_MAX_COUNT = RANDOMART_CHARS.indexOf("^");

/**
 * OpenSSH "drunken bishop" randomart over the SHA-256 digest of `blob`.
 * 17x9 field; a bishop starting at the centre moves one diagonal step per
 * 2-bit token (LSB-first pairs; lower token = left/right, upper = up/down;
 * 1 = right/down); positions clamp at the walls; `S` marks the start, `E` the
 * end. Returns 9 lines of 17 characters joined with `\n`.
 */
export function randomArt(blob: Buffer): string {
  const digest = createHash("sha256").update(blob).digest();
  const field: number[][] = Array.from({ length: RANDOMART_HEIGHT }, () =>
    new Array<number>(RANDOMART_WIDTH).fill(0),
  );
  let x = RANDOMART_WIDTH >> 1;
  let y = RANDOMART_HEIGHT >> 1;
  const startX = x;
  const startY = y;

  for (const byte of digest) {
    let input = byte;
    for (let step = 0; step < 4; step++) {
      const move = input & 0x3;
      input >>= 2;
      x += (move & 0x1) === 1 ? 1 : -1;
      y += (move & 0x2) === 2 ? 1 : -1;
      if (x < 0) x = 0;
      if (x > RANDOMART_WIDTH - 1) x = RANDOMART_WIDTH - 1;
      if (y < 0) y = 0;
      if (y > RANDOMART_HEIGHT - 1) y = RANDOMART_HEIGHT - 1;
      const row = field[y];
      if (row) row[x] = (row[x] ?? 0) + 1;
    }
  }

  const rendered = field.map((row) =>
    row.map((count) => RANDOMART_CHARS[Math.min(count, RANDOMART_MAX_COUNT)] ?? " "),
  );
  // Overlay start/end markers last; `S`/`E` can never be confused with counts.
  const startRow = rendered[startY];
  if (startRow) startRow[startX] = RANDOMART_CHARS[RANDOMART_START] ?? "S";
  const endRow = rendered[y];
  if (endRow) endRow[x] = RANDOMART_CHARS[RANDOMART_END] ?? "E";

  return rendered.map((row) => row.join("")).join("\n");
}

/* -------------------------------------------------------------------------- */
/* Private key parsing                                                         */
/* -------------------------------------------------------------------------- */

export interface ParsedPrivateKey {
  /** SSH key type, e.g. `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`. */
  keyType: string;
  /** `<type> <base64>` public key line. */
  publicKey: string;
  /** `SHA256:...` fingerprint of the public blob. */
  fingerprint: string;
  /** OpenSSH randomart for the public blob. */
  randomart: string;
  /** Comment embedded in the key file, if any (sanitized, single-line). */
  comment: string;
  /** The private key material to store (trimmed) — the converted form
   * when the input was PKCS#8 or a PuTTY `.ppk` file, else the original.
   * Never logged. */
  privateKey: string;
  /** True when `privateKey` is a converted, unencrypted form: no
   * passphrase needs to be stored alongside it. */
  converted?: boolean;
}

const NO_PASSPHRASE_MESSAGE_PATTERN = /no passphrase given/i;
const BAD_PASSPHRASE_MESSAGE_PATTERN =
  /bad passphrase|integrity check failed|failed to decrypt|could not decrypt|decryption failed/i;
const ENCRYPTED_KEY_MESSAGE_PATTERN = /encrypted/i;

/** Parse and validate an SSH private key; reject encrypted keys without a passphrase. */
export function parsePrivateKey(
  privateKey: string,
  passphrase?: string,
): ParsedPrivateKey {
  const trimmed = typeof privateKey === "string" ? privateKey.trim() : "";
  if (trimmed.length === 0) {
    throw new MeridianError("VALIDATION", "Private key is empty");
  }

  // PKCS#8 PEM and PuTTY `.ppk` files are converted first to a form
  // ssh2 parses; the converted text is what gets stored (in the
  // encrypted secret store). PuTTY `ssh-dss` v2 returns null here and
  // falls through to ssh2's own PPK handling below.
  let keyText = trimmed;
  let converted = false;
  let convertedComment = "";
  if (isPpkPrivateKey(trimmed)) {
    const convertedKey = convertPpkPrivateKey(trimmed, passphrase);
    if (convertedKey !== null) {
      keyText = convertedKey.privateKey;
      convertedComment = convertedKey.comment;
      converted = true;
    }
  } else if (isPkcs8PrivateKey(trimmed)) {
    const convertedKey = convertPkcs8PrivateKey(trimmed, passphrase);
    keyText = convertedKey.privateKey;
    convertedComment = convertedKey.comment;
    converted = true;
  }

  let parsed: ParsedKey | Error;
  try {
    parsed = utils.parseKey(
      keyText,
      converted || passphrase === undefined ? undefined : passphrase,
    );
  } catch (error) {
    throw new MeridianError(
      "VALIDATION",
      `Unable to parse private key: ${safeMessage(error)}`,
    );
  }

  if (parsed instanceof Error) {
    const message = parsed.message || "unknown key parse error";
    if (passphrase === undefined || passphrase.length === 0) {
      if (NO_PASSPHRASE_MESSAGE_PATTERN.test(message)) {
        throw new MeridianError(
          "VALIDATION",
          "This private key is encrypted; a passphrase is required.",
        );
      }
      if (ENCRYPTED_KEY_MESSAGE_PATTERN.test(message)) {
        throw new MeridianError(
          "VALIDATION",
          "This private key is encrypted; a passphrase is required.",
        );
      }
      throw new MeridianError("VALIDATION", `Unable to parse private key: ${message}`);
    }
    if (
      BAD_PASSPHRASE_MESSAGE_PATTERN.test(message) ||
      NO_PASSPHRASE_MESSAGE_PATTERN.test(message) ||
      ENCRYPTED_KEY_MESSAGE_PATTERN.test(message)
    ) {
      throw new MeridianError(
        "AUTH_FAILED",
        "Incorrect passphrase for the encrypted private key.",
      );
    }
    throw new MeridianError("VALIDATION", `Unable to parse private key: ${message}`);
  }

  if (parsed.isPrivateKey?.() === false) {
    throw new MeridianError("VALIDATION", "Expected a private key, not a public key");
  }

  let publicSsh: Buffer;
  try {
    publicSsh = parsed.getPublicSSH();
  } catch (error) {
    throw new MeridianError(
      "VALIDATION",
      `Unable to read public material from private key: ${safeMessage(error)}`,
    );
  }

  const rawComment =
    typeof (parsed as { comment?: unknown }).comment === "string"
      ? ((parsed as { comment?: string }).comment as string)
      : "";
  return {
    keyType: parsed.type,
    publicKey: publicKeyOfBlob(publicSsh),
    fingerprint: fingerprintOfBlob(publicSsh),
    randomart: randomArt(publicSsh),
    comment: sanitizeComment(convertedComment || rawComment),
    privateKey: keyText,
    converted,
  };
}

/** Single-line comment: embedded newlines would corrupt public-key lines. */
function sanitizeComment(comment: string): string {
  return comment.replace(/[\r\n]+/g, " ").trim();
}

/* -------------------------------------------------------------------------- */
/* Key generation                                                              */
/* -------------------------------------------------------------------------- */

export type KeyAlgorithm = "ed25519" | "rsa-2048" | "rsa-4096";

export interface GeneratedKeyPair {
  /** OpenSSH-format private key (possibly encrypted with `passphrase`). */
  privateKey: string;
  /** `<type> <base64> [comment]` public key line. */
  publicKey: string;
  /** SSH key type, e.g. `ssh-ed25519`. */
  keyType: string;
  /** `SHA256:...` fingerprint. */
  fingerprint: string;
  /** OpenSSH randomart. */
  randomart: string;
}

const KEYGEN_CIPHER = "aes256-ctr";
const KEYGEN_ROUNDS = 16;

export const KEYGEN_MAX_ATTEMPTS = 5;

/**
 * Generate a key pair and re-parse it, retrying when the output does not
 * parse. ssh2's generator occasionally (measured: about 1 in 150 for
 * passphrase-protected aes256-ctr keys) emits an encrypted key that its own
 * parser rejects as malformed; a fresh generation succeeds.
 */
export function generateValidatedPair<P extends { private: string }, R>(
  generate: () => P,
  parse: (privateKey: string) => R,
  maxAttempts = KEYGEN_MAX_ATTEMPTS,
): { pair: P; reparsed: R } {
  for (let attempt = 1; ; attempt += 1) {
    const pair = generate();
    try {
      return { pair, reparsed: parse(pair.private) };
    } catch (error) {
      if (attempt >= maxAttempts) throw error;
    }
  }
}

/** Generate an SSH key pair in-process (no external `ssh-keygen`). */
export function generateKeyPair(
  algorithm: KeyAlgorithm,
  comment?: string,
  passphrase?: string,
): GeneratedKeyPair {
  if (algorithm !== "ed25519" && algorithm !== "rsa-2048" && algorithm !== "rsa-4096") {
    throw new MeridianError(
      "VALIDATION",
      `Unknown key algorithm '${String(algorithm)}'`,
    );
  }
  const type = algorithm === "ed25519" ? "ed25519" : "rsa";
  const opts: Record<string, unknown> = {};
  if (type === "rsa") opts.bits = algorithm === "rsa-2048" ? 2048 : 4096;
  const cleanComment = comment !== undefined ? sanitizeComment(comment) : undefined;
  if (cleanComment !== undefined && cleanComment.length > 0)
    opts.comment = cleanComment;
  if (passphrase !== undefined && passphrase.length > 0) {
    opts.passphrase = passphrase;
    opts.cipher = KEYGEN_CIPHER;
    opts.rounds = KEYGEN_ROUNDS;
  }

  // Re-parse to obtain normalized public material + fingerprint; validates output.
  const { pair, reparsed } = generateValidatedPair(
    () => {
      try {
        return utils.generateKeyPairSync(type as "ed25519" | "rsa", opts as never);
      } catch (error) {
        throw new MeridianError(
          "INTERNAL",
          `Key generation failed: ${safeMessage(error)}`,
        );
      }
    },
    (privateKey) => parsePrivateKey(privateKey, passphrase),
  );
  const publicLine = cleanComment
    ? `${reparsed.publicKey} ${cleanComment}`.trimEnd()
    : reparsed.publicKey;
  // ssh2 already embeds the comment in `pair.public`; prefer its output when
  // it matches, else fall back to re-derived material.
  const publicKey = pair.public.trim().length > 0 ? pair.public.trim() : publicLine;

  return {
    privateKey: pair.private,
    publicKey,
    keyType: reparsed.keyType,
    fingerprint: reparsed.fingerprint,
    randomart: reparsed.randomart,
  };
}

function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  // Never leak key material in error messages.
  return message.replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[key]");
}
