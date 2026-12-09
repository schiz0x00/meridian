import { describe, expect, it } from "vitest";
import { generateKeyPairSync } from "node:crypto";
import { Client, Server, utils } from "ssh2";
import type { Connection } from "ssh2";
import { parsePrivateKey } from "../../src/main/ssh/keys";

/**
 * Integration: a converted Ed25519 key (PKCS#8 input) authenticates
 * against a throwaway in-process ssh2 `Server`. The server authorises
 * strictly by comparing the offered public-key blob; nothing touches
 * the real `~/.ssh/authorized_keys`.
 */

interface ServerHandle {
  port: number;
  close: () => Promise<void>;
}

function startAuthServer(expectedPublicBlob: Buffer): Promise<ServerHandle> {
  const hostKey = utils.generateKeyPairSync("ed25519").private;
  const server = new Server({ hostKeys: [hostKey] }, (client: Connection) => {
    client.on("authentication", (ctx) => {
      if (ctx.method === "publickey") {
        const offered = ctx.key.data;
        if (offered.equals(expectedPublicBlob)) {
          ctx.accept();
          return;
        }
      }
      ctx.reject();
    });
    client.on("ready", () => {
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec, _rejectExec, _info) => {
          const stream = acceptExec();
          stream.write("meridian-pkcs8-ok\n");
          stream.end();
        });
      });
    });
    client.on("error", () => undefined);
  });
  return new Promise<ServerHandle>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        reject(new Error("test server did not bind a TCP port"));
        return;
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done());
          }),
      });
    });
  });
}

function execEcho(
  port: number,
  privateKey: string,
  passphrase?: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const conn = new Client();
    let stdout = "";
    conn
      .on("ready", () => {
        conn.exec("echo meridian-pkcs8-ok", (err, stream) => {
          if (err) {
            conn.end();
            reject(err);
            return;
          }
          stream
            .on("data", (chunk: Buffer) => {
              stdout += chunk.toString("utf8");
            })
            .on("close", () => {
              conn.end();
              resolve(stdout);
            });
        });
      })
      .on("error", (err) => reject(err))
      .connect({
        host: "127.0.0.1",
        port,
        username: "tester",
        privateKey,
        ...(passphrase !== undefined ? { passphrase } : {}),
        readyTimeout: 10_000,
      });
  });
}

describe("converted PKCS#8 Ed25519 key against a throwaway ssh2 Server", () => {
  it("logs in with a key imported from unencrypted PKCS#8", async () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8 = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
    expect(pkcs8).toContain("BEGIN PRIVATE KEY");
    const parsed = parsePrivateKey(pkcs8);
    expect(parsed.keyType).toBe("ssh-ed25519");
    expect(parsed.privateKey).toContain("BEGIN OPENSSH PRIVATE KEY");
    const expectedBlob = Buffer.from(parsed.publicKey.split(/\s+/)[1]!, "base64");
    const server = await startAuthServer(expectedBlob);
    try {
      const out = await execEcho(server.port, parsed.privateKey);
      expect(out).toContain("meridian-pkcs8-ok");
    } finally {
      await server.close();
    }
  });

  it("logs in with a key imported from passphrase-encrypted PKCS#8", async () => {
    const passphrase = "pkcs8-integration-passphrase";
    const { privateKey } = generateKeyPairSync("ed25519");
    const pkcs8 = privateKey.export({
      type: "pkcs8",
      format: "pem",
      cipher: "aes-256-cbc",
      passphrase,
    }) as string;
    expect(pkcs8).toContain("BEGIN ENCRYPTED PRIVATE KEY");
    const parsed = parsePrivateKey(pkcs8, passphrase);
    const expectedBlob = Buffer.from(parsed.publicKey.split(/\s+/)[1]!, "base64");
    const server = await startAuthServer(expectedBlob);
    try {
      // The stored form is the unencrypted converted text.
      const out = await execEcho(server.port, parsed.privateKey);
      expect(out).toContain("meridian-pkcs8-ok");
      // ssh2 also tolerates the original passphrase alongside it.
      const out2 = await execEcho(server.port, parsed.privateKey, passphrase);
      expect(out2).toContain("meridian-pkcs8-ok");
    } finally {
      await server.close();
    }
  });
});
