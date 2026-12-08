import { describe, expect, it } from "vitest";
import {
  acceptHostKey,
  hostKeyRecordKey,
  removeHostKey,
  verifyHostKey,
} from "../../src/main/ssh/host-keys";
import { fingerprintOfBlob } from "../../src/main/ssh/keys";
import { MeridianError } from "../../src/shared/ipc";
import type { KnownHost, PersistedState } from "../../src/shared/types";

const BLOB = Buffer.from(
  "AAAAC3NzaC1lZDI1NTE5AAAAILyCIGBur6q7oDSlFTgMpNkZruJsCWYFFT3i/i4OY3iB",
  "base64",
);
const FP = fingerprintOfBlob(BLOB);
const HOST = "server.example.com";
const PORT = 22;
const KEY_TYPE = "ssh-ed25519";

function stateWith(knownHosts: Record<string, KnownHost>): PersistedState {
  return { knownHosts } as PersistedState;
}

describe("hostKeyRecordKey", () => {
  it("keys as `${host}:${port}:${keyType}`", () => {
    expect(hostKeyRecordKey(HOST, PORT, KEY_TYPE)).toBe(`${HOST}:${PORT}:${KEY_TYPE}`);
    expect(hostKeyRecordKey("h", 2222, "ssh-rsa")).toBe("h:2222:ssh-rsa");
  });
});

describe("verifyHostKey", () => {
  it("returns unknown for a never-seen key", () => {
    const result = verifyHostKey(stateWith({}), HOST, PORT, BLOB);
    expect(result.status).toBe("unknown");
    expect(result.info.keyType).toBe(KEY_TYPE);
    expect(result.info.fingerprint).toBe(FP);
    expect(result.info.host).toBe(HOST);
    expect(result.info.port).toBe(PORT);
  });

  it("returns trusted when the stored fingerprint matches", () => {
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    const result = verifyHostKey(
      stateWith({
        [key]: {
          host: HOST,
          port: PORT,
          keyType: KEY_TYPE,
          fingerprint: FP,
          addedAt: "x",
        },
      }),
      HOST,
      PORT,
      BLOB,
    );
    expect(result.status).toBe("trusted");
  });

  it("returns mismatch when the stored fingerprint differs", () => {
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    const result = verifyHostKey(
      stateWith({
        [key]: {
          host: HOST,
          port: PORT,
          keyType: KEY_TYPE,
          fingerprint: "SHA256:AAAA",
          addedAt: "x",
        },
      }),
      HOST,
      PORT,
      BLOB,
    );
    expect(result.status).toBe("mismatch");
    expect(result.info.fingerprint).toBe(FP);
  });

  it("does not treat a key on a different port/type as trusted", () => {
    const key = hostKeyRecordKey(HOST, 2222, KEY_TYPE);
    const result = verifyHostKey(
      stateWith({
        [key]: {
          host: HOST,
          port: 2222,
          keyType: KEY_TYPE,
          fingerprint: FP,
          addedAt: "x",
        },
      }),
      HOST,
      PORT,
      BLOB,
    );
    expect(result.status).toBe("unknown");
  });
});

describe("acceptHostKey", () => {
  const info = {
    host: HOST,
    port: PORT,
    keyType: KEY_TYPE,
    fingerprint: FP,
    publicKey: `ssh-ed25519 X`,
  };

  it("adds a new key", () => {
    const next = acceptHostKey(stateWith({}), info, false);
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    expect(next[key]?.fingerprint).toBe(FP);
    expect(next[key]?.host).toBe(HOST);
    expect(next[key]?.port).toBe(PORT);
    expect(next[key]?.keyType).toBe(KEY_TYPE);
    expect(typeof next[key]?.addedAt).toBe("string");
  });

  it("accepts the identical key again", () => {
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    const state = stateWith({
      [key]: {
        host: HOST,
        port: PORT,
        keyType: KEY_TYPE,
        fingerprint: FP,
        addedAt: "x",
      },
    });
    const next = acceptHostKey(state, info, false);
    expect(next[key]?.fingerprint).toBe(FP);
  });

  it("throws CONFLICT for a different key when !replace", () => {
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    const state = stateWith({
      [key]: {
        host: HOST,
        port: PORT,
        keyType: KEY_TYPE,
        fingerprint: "SHA256:OTHER",
        addedAt: "x",
      },
    });
    expect(() => acceptHostKey(state, info, false)).toThrow(MeridianError);
    try {
      acceptHostKey(state, info, false);
      expect.unreachable();
    } catch (error) {
      expect((error as MeridianError).code).toBe("CONFLICT");
    }
  });

  it("replaces a different key when replace=true", () => {
    const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
    const state = stateWith({
      [key]: {
        host: HOST,
        port: PORT,
        keyType: KEY_TYPE,
        fingerprint: "SHA256:OTHER",
        addedAt: "x",
      },
    });
    const next = acceptHostKey(state, info, true);
    expect(next[key]?.fingerprint).toBe(FP);
  });

  it("does not mutate the input state", () => {
    const state = stateWith({});
    acceptHostKey(state, info, false);
    expect(Object.keys(state.knownHosts)).toHaveLength(0);
  });
});

describe("removeHostKey", () => {
  const key = hostKeyRecordKey(HOST, PORT, KEY_TYPE);
  const state = stateWith({
    [key]: { host: HOST, port: PORT, keyType: KEY_TYPE, fingerprint: FP, addedAt: "x" },
  });

  it("removes an existing key", () => {
    const result = removeHostKey(state, HOST, PORT, KEY_TYPE);
    expect(result.removed).toBe(true);
    expect(result.knownHosts[key]).toBeUndefined();
    expect(state.knownHosts[key]).toBeDefined(); // input untouched
  });

  it("reports removed=false when nothing matches", () => {
    const result = removeHostKey(stateWith({}), HOST, PORT, KEY_TYPE);
    expect(result.removed).toBe(false);
  });
});
