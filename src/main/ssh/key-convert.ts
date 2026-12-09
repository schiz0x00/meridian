import { createPrivateKey, randomBytes } from "node:crypto";
import type { JsonWebKeyInput } from "node:crypto";
import { MeridianError } from "../../shared/ipc";

/**
 * Conversion of PKCS#8 private keys (`BEGIN PRIVATE KEY` /
 * `BEGIN ENCRYPTED PRIVATE KEY`, as produced by OpenSSL 3, most cloud
 * consoles and `ssh-keygen -m PKCS8`) into forms ssh2's `parseKey`
 * accepts: RSA -> PKCS#1 PEM, ECDSA (P-256/P-384/P-521) -> SEC1 PEM,
 * Ed25519 -> a hand-written unencrypted OpenSSH `openssh-key-v1`
 * container. The converted text is only ever held in memory here and
 * stored in the encrypted secret store by the caller, like every other
 * imported key, so the Ed25519 container needs no passphrase of its own.
 */

export interface ConvertedPrivateKey {
  /** ssh2-parseable private key text (unencrypted). */
  privateKey: string;
  /** Comment embedded in the source file, if any (sanitized, single-line). */
  comment: string;
}

const PKCS8_LABEL_PATTERN = /-----BEGIN (ENCRYPTED )?PRIVATE KEY-----/;
export const ENCRYPTED_PASSPHRASE_REQUIRED_MESSAGE =
  "This private key is encrypted; a passphrase is required.";
export const INCORRECT_PASSPHRASE_MESSAGE =
  "Incorrect passphrase for the encrypted private key.";

/** True when the text carries a PKCS#8 PEM label. */
export function isPkcs8PrivateKey(text: string): boolean {
  return PKCS8_LABEL_PATTERN.test(text);
}

/** SSH wire `string`: uint32BE length prefix + bytes. */
export function sshString(data: Buffer | string): Buffer {
  const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
  const out = Buffer.allocUnsafe(4 + bytes.length);
  out.writeUInt32BE(bytes.length, 0);
  bytes.copy(out, 4);
  return out;
}

function base64UrlToBuffer(value: string): Buffer {
  return Buffer.from(value, "base64url");
}

/**
 * Build an unencrypted OpenSSH `openssh-key-v1` private key for an
 * Ed25519 key from its 32-byte seed and 32-byte public key.
 */
export function buildOpenSshEd25519PrivateKey(
  seed: Buffer,
  publicKey: Buffer,
  comment = "",
): string {
  if (seed.length !== 32 || publicKey.length !== 32) {
    throw new MeridianError("VALIDATION", "Malformed Ed25519 private key");
  }
  const cleanComment = comment.replace(/[\r\n]+/g, " ").trim();
  const publicBlob = Buffer.concat([sshString("ssh-ed25519"), sshString(publicKey)]);

  const checkint = randomBytes(4);
  const sections: Buffer[] = [
    checkint,
    checkint,
    sshString("ssh-ed25519"),
    sshString(publicKey),
    sshString(Buffer.concat([seed, publicKey])),
    sshString(cleanComment),
  ];
  let privateSection = Buffer.concat(sections);
  // Pad with 1,2,3,... to a multiple of the cipher block size (8 for "none").
  const paddingLength = (8 - (privateSection.length % 8)) % 8;
  if (paddingLength > 0) {
    const padding = Buffer.alloc(paddingLength);
    for (let i = 0; i < paddingLength; i += 1) padding[i] = i + 1;
    privateSection = Buffer.concat([privateSection, padding]);
  }

  const keyCount = Buffer.alloc(4);
  keyCount.writeUInt32BE(1, 0);
  const body = Buffer.concat([
    Buffer.from("openssh-key-v1\0", "utf8"),
    sshString("none"),
    sshString("none"),
    sshString(""),
    keyCount,
    sshString(publicBlob),
    sshString(privateSection),
  ]);

  const base64 = body.toString("base64");
  const lines: string[] = [];
  for (let i = 0; i < base64.length; i += 64) lines.push(base64.slice(i, i + 64));
  return [
    "-----BEGIN OPENSSH PRIVATE KEY-----",
    ...lines,
    "-----END OPENSSH PRIVATE KEY-----",
    "",
  ].join("\n");
}

const SUPPORTED_EC_CURVES = new Set([
  "secp256r1",
  "prime256v1",
  "secp384r1",
  "secp521r1",
]);

/** Strip any PEM block from an error message so key material never leaks. */
function safeMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/-----BEGIN[\s\S]*?-----END[^-]*-----/g, "[key]");
}

/**
 * Convert a PKCS#8 private key (plain or passphrase-encrypted) into an
 * ssh2-parseable form using only Node's `crypto`. Throws the same
 * VALIDATION/AUTH_FAILED errors `parsePrivateKey` uses for other formats.
 */
export function convertPkcs8PrivateKey(
  text: string,
  passphrase?: string,
): ConvertedPrivateKey {
  const match = PKCS8_LABEL_PATTERN.exec(text);
  if (!match) {
    throw new MeridianError(
      "VALIDATION",
      "Unable to parse private key: not a PKCS#8 PEM",
    );
  }
  const encrypted = match[1] !== undefined;
  const hasPassphrase = passphrase !== undefined && passphrase.length > 0;
  if (encrypted && !hasPassphrase) {
    throw new MeridianError("VALIDATION", ENCRYPTED_PASSPHRASE_REQUIRED_MESSAGE);
  }

  let keyObject;
  try {
    keyObject = createPrivateKey({
      key: text,
      ...(hasPassphrase ? { passphrase } : {}),
    });
  } catch (error) {
    if (encrypted) {
      throw new MeridianError("AUTH_FAILED", INCORRECT_PASSPHRASE_MESSAGE);
    }
    throw new MeridianError(
      "VALIDATION",
      `Unable to parse private key: ${safeMessage(error)}`,
    );
  }

  const type = keyObject.asymmetricKeyType;
  try {
    switch (type) {
      case "rsa": {
        const pem = keyObject.export({ type: "pkcs1", format: "pem" });
        return { privateKey: pem.trim(), comment: "" };
      }
      case "ec": {
        const curve = keyObject.asymmetricKeyDetails?.namedCurve;
        if (curve === undefined || !SUPPORTED_EC_CURVES.has(curve)) {
          throw new MeridianError(
            "VALIDATION",
            `Unsupported EC curve '${curve ?? "unknown"}' in PKCS#8 private key: only P-256, P-384 and P-521 are supported`,
          );
        }
        const pem = keyObject.export({ type: "sec1", format: "pem" });
        return { privateKey: pem.trim(), comment: "" };
      }
      case "ed25519": {
        const jwk = keyObject.export({ format: "jwk" }) as JsonWebKeyInput & {
          d?: string;
          x?: string;
        };
        if (jwk.d === undefined || jwk.x === undefined) {
          throw new MeridianError("VALIDATION", "Malformed Ed25519 private key");
        }
        const seed = base64UrlToBuffer(jwk.d);
        const publicKey = base64UrlToBuffer(jwk.x);
        return {
          privateKey: buildOpenSshEd25519PrivateKey(seed, publicKey).trim(),
          comment: "",
        };
      }
      default:
        throw new MeridianError(
          "VALIDATION",
          `Unsupported private key type '${type ?? "unknown"}' in PKCS#8 private key`,
        );
    }
  } catch (error) {
    if (error instanceof MeridianError) throw error;
    throw new MeridianError(
      "VALIDATION",
      `Unable to parse private key: ${safeMessage(error)}`,
    );
  }
}
