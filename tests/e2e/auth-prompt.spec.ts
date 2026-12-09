/**
 * Interactive sign-in prompt through the real UI (T12b): an in-process ssh2
 * server (ephemeral port, generated host key) asks for a verification code
 * during the server form's Test connection; the dialog answers it.
 */
import { generateKeyPairSync } from "node:crypto";
import type { AddressInfo } from "node:net";
import { expect, test } from "@playwright/test";
import type { Server as SshServer } from "ssh2";
import { Server } from "ssh2";
import { closeApp, gotoHash, launchApp } from "./helpers/app";

const PASSWORD = "correct-password";
const CODE = "123456";

test("test connection answers the server verification-code prompt in the dialog", async () => {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const sshServer: SshServer = new Server(
    {
      hostKeys: [
        {
          key: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
        },
      ],
    },
    (client) => {
      client.on("authentication", (ctx) => {
        ctx.on("abort", () => undefined);
        if (ctx.method === "keyboard-interactive") {
          ctx.prompt(
            [
              { prompt: "Password:", echo: false },
              { prompt: "Verification code:", echo: false },
            ],
            "in-process test server",
            "",
            (answers) => {
              if (answers[0] === PASSWORD && answers[1] === CODE) {
                ctx.accept();
              } else {
                ctx.reject();
              }
            },
          );
          return;
        }
        ctx.reject(["keyboard-interactive"]);
      });
      client.on("session", (accept) => {
        const session = accept();
        session.on("exec", (acceptExec) => {
          const stream = acceptExec();
          stream.write("ok\n");
          stream.exit(0);
          stream.end();
        });
        session.on("shell", (acceptShell) => {
          const stream = acceptShell();
          stream.exit(0);
          stream.end();
        });
      });
      client.on("error", () => undefined);
    },
  );
  await new Promise<void>((resolve) => {
    sshServer.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (sshServer.address() as AddressInfo).port;

  const { app, page, userData } = await launchApp("meridian-auth-e2e-");
  try {
    await gotoHash(page, "#/servers");
    await page.getByTestId("add-server-button").click();
    await page.getByTestId("server-form").waitFor({ state: "visible" });
    await page.getByTestId("server-name").fill("prompt-e2e");
    await page.getByTestId("server-host").fill("127.0.0.1");
    await page.getByTestId("server-port").fill(String(port));
    await page.getByTestId("server-username").fill("tester");
    await page.getByTestId("server-auth-type").locator("button").first().click();
    await page.getByRole("option", { name: "Password" }).click();
    await page.getByTestId("server-password").fill(PASSWORD);

    await page.getByTestId("server-test-connection").click();
    // First attempt: unknown host key.
    await page.getByTestId("hostkey-trust-prompt").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await page.getByTestId("trust-host-key").click();

    // Second attempt asks for the verification code in the dialog.
    await page.getByTestId("auth-prompt-dialog").waitFor({
      state: "visible",
      timeout: 30_000,
    });
    await expect(page.getByText("prompt-e2e is asking")).toBeVisible();
    const field = page.getByTestId("auth-prompt-field-0");
    await expect(field).toHaveAttribute("autocomplete", "one-time-code");
    await field.fill(CODE);
    await page.getByTestId("auth-prompt-submit").click();

    await expect(page.getByTestId("test-result-success")).toBeVisible({
      timeout: 30_000,
    });
  } finally {
    await closeApp(app, userData);
    await new Promise<void>((resolve) => sshServer.close(() => resolve()));
  }
});
