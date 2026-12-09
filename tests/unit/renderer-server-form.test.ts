import { describe, expect, it } from "vitest";
import type { ServerSnapshot } from "../../src/shared/types";
import {
  buildServerInput,
  createDefaultServerForm,
  firstInvalidServerField,
  isAdvancedServerField,
  parseTags,
  serverFormFromSnapshot,
  serverProxyHelpText,
  toServerInput,
  toUpdateOptions,
  validateServerForm,
  visibleServerFieldErrors,
  type ServerFormState,
} from "../../src/renderer/src/lib/server-form";

function validPasswordForm(overrides: Partial<ServerFormState> = {}): ServerFormState {
  return {
    ...createDefaultServerForm(),
    name: "Local",
    host: "127.0.0.1",
    port: "2222",
    username: "tester",
    authType: "password",
    password: "secret",
    ...overrides,
  };
}

function snapshot(overrides: Partial<ServerSnapshot> = {}): ServerSnapshot {
  return {
    id: "srv-1",
    name: "Fixture",
    host: "127.0.0.1",
    port: 2222,
    username: "tester",
    authType: "key",
    keyId: "key-1",
    groupIds: ["g1"],
    tags: ["web", "prod"],
    notes: "note",
    terminalType: "ssh",
    sftpDefaultDir: "/home/tester",
    metricsEnabled: true,
    containersEnabled: false,
    containerRuntime: "docker",
    agentForwarding: false,
    keepaliveSeconds: 30,
    hiddenDisks: [],
    hasPassword: true,
    hasKey: true,
    hasKeyPassphrase: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("createDefaultServerForm", () => {
  it("defaults port 22, sftp /, password auth", () => {
    const form = createDefaultServerForm();
    expect(form.port).toBe("22");
    expect(form.sftpDefaultDir).toBe("/");
    expect(form.authType).toBe("password");
    expect(form.groupIds).toEqual([]);
    expect(form.clearPassword).toBe(false);
    expect(form.clearPassphrase).toBe(false);
  });
});

describe("validateServerForm required fields and port bounds", () => {
  it("flags missing name/host/username", () => {
    const errors = validateServerForm(createDefaultServerForm());
    expect(errors.name).toBeTruthy();
    expect(errors.host).toBeTruthy();
    expect(errors.username).toBeTruthy();
  });

  it.each(["0", "65536", "-1", "abc", "22.5", ""])("flags invalid port %j", (port) => {
    const errors = validateServerForm(validPasswordForm({ port }));
    expect(errors.port).toBeTruthy();
  });

  it("accepts boundary ports 1 and 65535", () => {
    expect(validateServerForm(validPasswordForm({ port: "1" })).port).toBeUndefined();
    expect(
      validateServerForm(validPasswordForm({ port: "65535" })).port,
    ).toBeUndefined();
  });

  it("flags relative sftp dir and bad MAC", () => {
    const errors = validateServerForm(
      validPasswordForm({ sftpDefaultDir: "relative/path", wolMac: "not-a-mac" }),
    );
    expect(errors.sftpDefaultDir).toBeTruthy();
    expect(errors.wolMac).toBeTruthy();
  });

  it("flags failover host without port and vice versa", () => {
    const hostOnly = validateServerForm(
      validPasswordForm({ failoverHost: "backup.example.com" }),
    );
    expect(hostOnly.failoverPort).toBeTruthy();
    const portOnly = validateServerForm(validPasswordForm({ failoverPort: "22" }));
    expect(portOnly.failoverHost).toBeTruthy();
  });

  it("flags out-of-range keepalive", () => {
    expect(
      validateServerForm(validPasswordForm({ keepaliveSeconds: "3601" }))
        .keepaliveSeconds,
    ).toBeTruthy();
    expect(
      validateServerForm(validPasswordForm({ keepaliveSeconds: "-1" }))
        .keepaliveSeconds,
    ).toBeTruthy();
  });
});

describe("auth validation", () => {
  it("key auth requires a key", () => {
    const errors = validateServerForm(
      validPasswordForm({ authType: "key", keyId: "", password: "" }),
    );
    expect(errors.keyId).toBeTruthy();
  });

  it("key auth with a key validates", () => {
    const errors = validateServerForm(
      validPasswordForm({ authType: "key", keyId: "key-1", password: "" }),
    );
    expect(errors.keyId).toBeUndefined();
    expect(Object.keys(errors)).toEqual([]);
  });

  it("password auth requires a password on create", () => {
    const errors = validateServerForm(validPasswordForm({ password: "" }));
    expect(errors.password).toBeTruthy();
  });
});

describe("toServerInput optional-field omission", () => {
  it("omits empty optional fields instead of sending empty strings", () => {
    const input = toServerInput(validPasswordForm());
    expect(input.jumpServerId).toBeUndefined();
    expect(input.failover).toBeUndefined();
    expect(input.startupScript).toBeUndefined();
    expect(input.wolMac).toBeUndefined();
    expect(input.keyId).toBeUndefined();
    expect(input.proxyId).toBeUndefined();
    expect(input.password).toBe("secret");
    expect(input.passphrase).toBeUndefined();
  });

  it("includes set optionals and omits blank secrets", () => {
    const input = toServerInput(
      validPasswordForm({
        password: "",
        jumpServerId: "jump-1",
        failoverHost: "backup.example.com",
        failoverPort: "2200",
        failoverJumpServerId: "jump-2",
        startupScript: "echo hi",
        wolMac: "AA:BB:CC:DD:EE:FF",
        tagsText: "web, prod,, web",
        groupIds: ["g1"],
      }),
    );
    expect(input.password).toBeUndefined();
    expect(input.jumpServerId).toBe("jump-1");
    expect(input.failover).toEqual({
      host: "backup.example.com",
      port: 2200,
      jumpServerId: "jump-2",
    });
    expect(input.startupScript).toBe("echo hi");
    expect(input.wolMac).toBe("AA:BB:CC:DD:EE:FF");
    expect(input.tags).toEqual(["web", "prod"]);
    expect(input.groupIds).toEqual(["g1"]);
  });

  it("key auth includes keyId and passphrase only when set", () => {
    const input = toServerInput(
      validPasswordForm({
        authType: "key",
        keyId: "key-9",
        password: "",
        passphrase: "pp",
      }),
    );
    expect(input.keyId).toBe("key-9");
    expect(input.passphrase).toBe("pp");
    expect(input.password).toBeUndefined();
  });

  it("trims name/host/username and parses numbers", () => {
    const input = toServerInput(
      validPasswordForm({ name: "  X  ", host: "  h.example.com ", username: "  u " }),
    );
    expect(input.name).toBe("X");
    expect(input.host).toBe("h.example.com");
    expect(input.username).toBe("u");
    expect(input.port).toBe(2222);
    expect(input.keepaliveSeconds).toBe(30);
  });
});

describe("parseTags", () => {
  it("splits, trims, drops empties and de-duplicates", () => {
    expect(parseTags(" a, b ,,a , c ")).toEqual(["a", "b", "c"]);
    expect(parseTags("")).toEqual([]);
  });
});

describe("edit mode secret handling", () => {
  it("snapshot form starts with blank secrets and prefilled fields", () => {
    const form = serverFormFromSnapshot(snapshot());
    expect(form.password).toBe("");
    expect(form.passphrase).toBe("");
    expect(form.name).toBe("Fixture");
    expect(form.keyId).toBe("key-1");
    expect(form.tagsText).toBe("web, prod");
    expect(form.port).toBe("2222");
  });

  it("blank secrets are valid in edit when a secret is stored, and omitted from input", () => {
    const base = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined }),
    );
    const context = { isEdit: true, hasPassword: true, hasKeyPassphrase: true };
    expect(validateServerForm(base, context)).toEqual({});
    const built = buildServerInput(base, context);
    expect(built.input).not.toBeNull();
    expect(built.input?.password).toBeUndefined();
    expect(built.input?.passphrase).toBeUndefined();
    // Password auth + a stored key passphrase: the passphrase is stale for
    // this auth type and is cleared on save (see auth-switch tests below).
    expect(built.options).toEqual({ clearPassword: false, clearPassphrase: true });
  });

  it("clear flags flow into update options", () => {
    // Key auth: clearing the passphrase with a blank field is valid.
    const form = serverFormFromSnapshot(snapshot());
    const cleared = { ...form, clearPassphrase: true };
    expect(toUpdateOptions(cleared)).toEqual({
      clearPassword: false,
      clearPassphrase: true,
    });
    const built = buildServerInput(cleared, {
      isEdit: true,
      hasPassword: true,
      hasKeyPassphrase: true,
    });
    expect(built.input).not.toBeNull();
    expect(built.options.clearPassphrase).toBe(true);
    expect(built.input?.passphrase).toBeUndefined();
  });

  it("password auth: Clear plus a blank password is a validation error", () => {
    const form = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined }),
    );
    const cleared = { ...form, clearPassword: true, password: "" };
    const context = { isEdit: true, hasPassword: true, hasKeyPassphrase: false };
    expect(validateServerForm(cleared, context).password).toBe("Password is required");
    const built = buildServerInput(cleared, context);
    expect(built.input).toBeNull();
    // Typing a replacement password clears the flag and validates again.
    const replaced = { ...cleared, password: "new-secret" };
    expect(validateServerForm(replaced, context).password).toBeUndefined();
  });

  it("edit with no stored password still requires one", () => {
    const form = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined, hasPassword: false }),
    );
    const errors = validateServerForm(form, { isEdit: true, hasPassword: false });
    expect(errors.password).toBeTruthy();
  });

  it("typing a new secret includes it in the input", () => {
    const form = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined }),
    );
    const input = toServerInput({ ...form, password: "new-secret" });
    expect(input.password).toBe("new-secret");
  });
});

describe("buildServerInput", () => {
  it("returns null input with errors when invalid", () => {
    const built = buildServerInput(createDefaultServerForm());
    expect(built.input).toBeNull();
    expect(Object.keys(built.errors).length).toBeGreaterThan(0);
  });

  it("returns a schema-valid input when valid", () => {
    const built = buildServerInput(validPasswordForm());
    expect(built.errors).toEqual({});
    expect(built.input?.name).toBe("Local");
  });
});

describe("auth-switch stale secret clearing (update options)", () => {
  const editContext = { isEdit: true, hasPassword: true, hasKeyPassphrase: true };

  it("key auth edit with a stored password sends clearPassword", () => {
    const form = serverFormFromSnapshot(snapshot({ authType: "key" }));
    expect(form.clearPassword).toBe(false);
    expect(toUpdateOptions(form, editContext)).toEqual({
      clearPassword: true,
      clearPassphrase: false,
    });
    const built = buildServerInput(form, editContext);
    expect(built.input).not.toBeNull();
    expect(built.options.clearPassword).toBe(true);
  });

  it("password auth edit with a stored passphrase sends clearPassphrase", () => {
    const form = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined }),
    );
    expect(toUpdateOptions(form, editContext)).toEqual({
      clearPassword: false,
      clearPassphrase: true,
    });
  });

  it("no auto-clear when the stored credential matches the auth type", () => {
    const pw = serverFormFromSnapshot(
      snapshot({ authType: "password", keyId: undefined }),
    );
    expect(
      toUpdateOptions(pw, { isEdit: true, hasPassword: true, hasKeyPassphrase: false }),
    ).toEqual({ clearPassword: false, clearPassphrase: false });
    const key = serverFormFromSnapshot(snapshot({ authType: "key" }));
    expect(
      toUpdateOptions(key, {
        isEdit: true,
        hasPassword: false,
        hasKeyPassphrase: true,
      }),
    ).toEqual({ clearPassword: false, clearPassphrase: false });
  });

  it("create mode never auto-clears", () => {
    const form = validPasswordForm({ authType: "key", keyId: "k1", password: "" });
    expect(toUpdateOptions(form)).toEqual({
      clearPassword: false,
      clearPassphrase: false,
    });
    expect(toUpdateOptions(form, {})).toEqual({
      clearPassword: false,
      clearPassphrase: false,
    });
  });
});

describe("firstInvalidServerField / advanced fields", () => {
  it("returns the first invalid field in display order", () => {
    expect(firstInvalidServerField({ host: "x", name: "y" })).toBe("name");
    expect(firstInvalidServerField({ port: "x", username: "y" })).toBe("username");
    expect(firstInvalidServerField({ password: "x", host: "y" })).toBe("host");
    expect(firstInvalidServerField({ wolMac: "x", keyId: "y" })).toBe("keyId");
  });

  it("falls back to advanced fields, then unknown keys, then null", () => {
    expect(firstInvalidServerField({ keepaliveSeconds: "x" })).toBe("keepaliveSeconds");
    expect(firstInvalidServerField({ mystery: "x" })).toBe("mystery");
    expect(firstInvalidServerField({})).toBeNull();
  });

  it("classifies advanced fields", () => {
    expect(isAdvancedServerField("sftpDefaultDir")).toBe(true);
    expect(isAdvancedServerField("keepaliveSeconds")).toBe(true);
    expect(isAdvancedServerField("failoverPort")).toBe(true);
    expect(isAdvancedServerField("name")).toBe(false);
    expect(isAdvancedServerField("password")).toBe(false);
  });
});

describe("proxyId round-trip (T10e)", () => {
  it("includes proxyId in the input when set and omits it when blank", () => {
    expect(toServerInput(validPasswordForm({ proxyId: "proxy-1" })).proxyId).toBe(
      "proxy-1",
    );
    expect(toServerInput(validPasswordForm({ proxyId: "" })).proxyId).toBeUndefined();
    expect(toServerInput(validPasswordForm({ proxyId: "  " })).proxyId).toBeUndefined();
  });

  it("restores proxyId from a snapshot (and defaults blank without one)", () => {
    expect(serverFormFromSnapshot(snapshot({ proxyId: "proxy-9" })).proxyId).toBe(
      "proxy-9",
    );
    expect(serverFormFromSnapshot(snapshot()).proxyId).toBe("");
    expect(createDefaultServerForm().proxyId).toBe("");
  });

  it("validates a proxyId through buildServerInput", () => {
    const built = buildServerInput(validPasswordForm({ proxyId: "proxy-1" }));
    expect(built.errors.proxyId).toBeUndefined();
    expect(built.input?.proxyId).toBe("proxy-1");
  });

  it("classifies proxyId as an advanced field", () => {
    expect(isAdvancedServerField("proxyId")).toBe(true);
  });

  it("states that a jump server takes precedence over a proxy", () => {
    const neither = serverProxyHelpText(validPasswordForm());
    expect(neither).toContain("jump server takes precedence over a proxy");
    const both = serverProxyHelpText(
      validPasswordForm({ jumpServerId: "jump-1", proxyId: "proxy-1" }),
    );
    expect(both).toContain("jump server will be used");
    expect(both).toContain("proxy will not apply");
    const proxyOnly = serverProxyHelpText(validPasswordForm({ proxyId: "proxy-1" }));
    expect(proxyOnly).toContain("route through this SOCKS5 proxy");
  });

  it("mentions failover precedence when a failover host is set", () => {
    const text = serverProxyHelpText(
      validPasswordForm({
        proxyId: "proxy-1",
        failoverHost: "backup.example.com",
        failoverPort: "22",
      }),
    );
    expect(text).toContain("failover is tried once");
    expect(text).toContain("otherwise this proxy still applies");
  });
});

describe("visibleServerFieldErrors", () => {
  const errors = { name: "Name is required", host: "Host is required" };

  it("shows nothing before touch or attempt", () => {
    expect(visibleServerFieldErrors(errors, {}, false)).toEqual({});
    expect(visibleServerFieldErrors(errors, new Set(), false)).toEqual({});
  });

  it("shows only touched fields", () => {
    expect(visibleServerFieldErrors(errors, { host: true }, false)).toEqual({
      host: "Host is required",
    });
    expect(visibleServerFieldErrors(errors, new Set(["name"]), false)).toEqual({
      name: "Name is required",
    });
  });

  it("shows all errors after an attempt", () => {
    expect(visibleServerFieldErrors(errors, {}, true)).toEqual(errors);
  });
});
