import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BackupCounts } from "../../src/shared/ipc";
import type { AuditEntry } from "../../src/shared/types";

const listAuditMock = vi.fn();
const clearAuditMock = vi.fn();

vi.mock("../../src/renderer/src/api/client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../src/renderer/src/api/client")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      listAudit: (...a: unknown[]) => listAuditMock(...a),
      clearAudit: (...a: unknown[]) => clearAuditMock(...a),
    },
  };
});

import { useAuditStore } from "../../src/renderer/src/state/audit";
import {
  auditActionGroup,
  auditActionLabel,
  auditOutcomeLabel,
  backupCountsRows,
  filterAuditEntries,
  formatCount,
  humanizeAuditDetail,
  isTokenExpiredError,
  pluralize,
  mergeAuditEntries,
  replaceWarning,
  summarizeBackupCounts,
  summarizeRestoreResult,
  totalBackupRecords,
} from "../../src/renderer/src/lib/security";

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    t: "2026-01-01T10:00:00.000Z",
    action: "server.create",
    outcome: "ok",
    ...overrides,
  };
}

const counts: BackupCounts = {
  servers: 2,
  groups: 1,
  keys: 3,
  snippets: 0,
  containerTemplates: 0,
  tunnels: 0,
  alertRules: 1,
  proxyProfiles: 0,
  providers: 0,
  knownHosts: 4,
  secrets: 5,
};

beforeEach(() => {
  useAuditStore.getState().reset();
  useAuditStore.setState({ outcome: "all" });
  listAuditMock.mockReset();
  clearAuditMock.mockReset();
});

describe("audit action labels and grouping", () => {
  it("maps known actions to human labels and falls back to the raw id", () => {
    expect(auditActionLabel("backup.exportEncrypted")).toBe(
      "Encrypted backup exported",
    );
    expect(auditActionLabel("lock.setPasscode")).toBe("Passcode set");
    expect(auditActionLabel("lock.unlockFailed")).toBe("Unlock failed");
    expect(auditActionLabel("something.else")).toBe("something.else");
  });

  it("groups actions by prefix", () => {
    expect(auditActionGroup("server.delete")).toBe("servers");
    expect(auditActionGroup("hostkey.accept")).toBe("servers");
    expect(auditActionGroup("key.generate")).toBe("keys");
    expect(auditActionGroup("sftp.remove")).toBe("files");
    expect(auditActionGroup("container.action")).toBe("containers");
    expect(auditActionGroup("scripts.run")).toBe("scripts");
    expect(auditActionGroup("tunnel.start")).toBe("tunnels");
    expect(auditActionGroup("lock.removePasscode")).toBe("security");
    expect(auditActionGroup("settings.security")).toBe("security");
    expect(auditActionGroup("backup.restoreEncrypted")).toBe("backup");
    expect(auditActionGroup("assistant.saveProvider")).toBe("assistant");
    expect(auditActionGroup("mystery.action")).toBe("other");
  });

  it("labels outcomes", () => {
    expect(auditOutcomeLabel("ok")).toBe("Success");
    expect(auditOutcomeLabel("error")).toBe("Failed");
  });
});

describe("audit filtering and merging", () => {
  const entries: AuditEntry[] = [
    entry({ action: "backup.exportEncrypted", target: "b1" }),
    entry({
      t: "2026-01-01T09:00:00.000Z",
      action: "lock.unlockFailed",
      outcome: "error",
      detail: "lockout retryAfterMs=30000",
    }),
    entry({
      t: "2026-01-01T08:00:00.000Z",
      action: "server.delete",
      target: "web-1",
    }),
  ];

  it("filters by outcome", () => {
    const out = filterAuditEntries(entries, {
      outcome: "error",
      group: "all",
      search: "",
    });
    expect(out.map((e) => e.action)).toEqual(["lock.unlockFailed"]);
  });

  it("filters by action group", () => {
    const out = filterAuditEntries(entries, {
      outcome: "all",
      group: "backup",
      search: "",
    });
    expect(out.map((e) => e.action)).toEqual(["backup.exportEncrypted"]);
  });

  it("searches label, target and detail", () => {
    expect(
      filterAuditEntries(entries, { outcome: "all", group: "all", search: "web-1" }),
    ).toHaveLength(1);
    expect(
      filterAuditEntries(entries, { outcome: "all", group: "all", search: "lockout" }),
    ).toHaveLength(1);
    expect(
      filterAuditEntries(entries, {
        outcome: "all",
        group: "all",
        search: "encrypted backup",
      }),
    ).toHaveLength(1);
  });

  it("mergeAuditEntries de-duplicates and keeps newest first", () => {
    const merged = mergeAuditEntries([entries[0]!], entries);
    expect(merged).toHaveLength(3);
    expect(merged[0]!.t >= merged[1]!.t).toBe(true);
  });
});

describe("audit detail humanizer", () => {
  it("maps bare AUTH_FAILED for a failed unlock to plain language", () => {
    expect(humanizeAuditDetail("AUTH_FAILED", "lock.unlockFailed")).toBe(
      "Incorrect passcode",
    );
  });

  it("maps the lockout detail with its trailing code", () => {
    expect(
      humanizeAuditDetail(
        "lockout retryAfterMs=30000 (AUTH_FAILED)",
        "lock.unlockFailed",
      ),
    ).toBe("Locked out for 30 s after repeated failures");
    expect(
      humanizeAuditDetail("lockout retryAfterMs=900000", "lock.unlockFailed"),
    ).toBe("Locked out for 15 m 0 s after repeated failures");
  });

  it("maps backup auth failures and leading CODE: messages", () => {
    expect(humanizeAuditDetail("AUTH_FAILED", "backup.inspectEncrypted")).toBe(
      "Wrong passphrase or damaged backup file",
    );
    expect(
      humanizeAuditDetail("AUTH_FAILED: Wrong passphrase or damaged backup file"),
    ).toBe("Wrong passphrase or damaged backup file");
    expect(humanizeAuditDetail("LOCKED: App is locked")).toBe("App is locked");
    expect(humanizeAuditDetail("NETWORK")).toBe("Network error");
    expect(humanizeAuditDetail("NOT_FOUND")).toBe("Not found");
  });

  it("maps bare enum detail values from the descriptors", () => {
    expect(humanizeAuditDetail("exposed", "tunnel.create")).toBe(
      "Exposed to the network",
    );
    expect(humanizeAuditDetail("local", "tunnel.create")).toBe("Local only");
    expect(humanizeAuditDetail("approved", "assistant.toolApproval")).toBe("Approved");
    expect(humanizeAuditDetail("merge", "backup.import")).toBe("Merge");
  });

  it("drops a trailing parenthetical code but keeps the body", () => {
    expect(humanizeAuditDetail("/etc/passwd (PERMISSION_DENIED)", "sftp.remove")).toBe(
      "/etc/passwd",
    );
  });

  it("falls back to the raw text for anything unknown", () => {
    expect(humanizeAuditDetail("some-custom-detail", "server.create")).toBe(
      "some-custom-detail",
    );
    expect(humanizeAuditDetail("", "server.create")).toBe("");
    expect(humanizeAuditDetail("ed25519", "key.generate")).toBe("ed25519");
  });
});

describe("audit store", () => {
  it("load passes the outcome filter and records hasMore on a full page", async () => {
    const page = Array.from({ length: 100 }, (_, i) =>
      entry({ t: `2026-01-01T10:${String(99 - i).padStart(2, "0")}:00.000Z` }),
    );
    listAuditMock.mockResolvedValue(page);
    await useAuditStore.getState().load("error");
    expect(listAuditMock).toHaveBeenCalledWith({ limit: 100, outcome: "error" });
    expect(useAuditStore.getState().entries).toHaveLength(100);
    expect(useAuditStore.getState().hasMore).toBe(true);
  });

  it("loadMore pages with the oldest timestamp as before", async () => {
    useAuditStore.setState({
      entries: [entry({ t: "2026-01-01T10:00:00.000Z" })],
      hasMore: true,
    });
    listAuditMock.mockResolvedValue([
      entry({ t: "2026-01-01T09:00:00.000Z", action: "server.delete" }),
    ]);
    await useAuditStore.getState().loadMore();
    expect(listAuditMock).toHaveBeenCalledWith(
      expect.objectContaining({ before: "2026-01-01T10:00:00.000Z" }),
    );
    expect(useAuditStore.getState().entries).toHaveLength(2);
  });

  it("prepend inserts live entries, de-duplicates, and respects the outcome filter", () => {
    const store = useAuditStore.getState();
    store.prepend(entry({ t: "2026-01-02T00:00:00.000Z" }));
    store.prepend(entry({ t: "2026-01-02T00:00:00.000Z" }));
    expect(useAuditStore.getState().entries).toHaveLength(1);

    useAuditStore.setState({ outcome: "error", entries: [] });
    useAuditStore.getState().prepend(entry({ outcome: "ok" }));
    expect(useAuditStore.getState().entries).toHaveLength(0);
    useAuditStore.getState().prepend(entry({ outcome: "error" }));
    expect(useAuditStore.getState().entries).toHaveLength(1);
  });

  it("clear empties the entries and surfaces errors", async () => {
    clearAuditMock.mockResolvedValue(undefined);
    useAuditStore.setState({ entries: [entry()] });
    expect(await useAuditStore.getState().clear()).toBe(true);
    expect(useAuditStore.getState().entries).toEqual([]);

    clearAuditMock.mockRejectedValue(new Error("INTERNAL: boom"));
    expect(await useAuditStore.getState().clear()).toBe(false);
    expect(useAuditStore.getState().error).toBe("boom");
  });
});

describe("backup review model", () => {
  it("rows include every collection with its label and value", () => {
    const rows = backupCountsRows(counts);
    expect(rows).toHaveLength(13);
    expect(rows.find((r) => r.key === "assistantSkills")?.label).toBe(
      "Assistant skills",
    );
    expect(rows.find((r) => r.key === "servers")).toEqual({
      key: "servers",
      label: "Servers",
      value: 2,
    });
    expect(rows.find((r) => r.key === "secrets")?.value).toBe(5);
  });

  it("summarizes non-zero counts and totals records", () => {
    expect(summarizeBackupCounts(counts)).toBe(
      "2 servers, 1 group, 3 keys, 1 alert rule, 4 known hosts, 5 stored secrets",
    );
    expect(totalBackupRecords(counts)).toBe(16);
    const empty: BackupCounts = {
      servers: 0,
      groups: 0,
      keys: 0,
      snippets: 0,
      containerTemplates: 0,
      tunnels: 0,
      alertRules: 0,
      proxyProfiles: 0,
      providers: 0,
      knownHosts: 0,
      secrets: 0,
    };
    expect(summarizeBackupCounts(empty)).toBe("No records");
  });

  it("replace warning names the overwritten collections", () => {
    const warning = replaceWarning(counts);
    expect(warning).toContain("servers");
    expect(warning).toContain("stored secrets");
    expect(warning).toContain("will be removed");
  });

  it("summarizeRestoreResult reports imported and (on merge) skipped counts", () => {
    const skipped: BackupCounts = {
      ...counts,
      servers: 1,
      keys: 0,
      groups: 0,
      alertRules: 0,
      knownHosts: 0,
      secrets: 0,
    };
    expect(
      summarizeRestoreResult({
        ...counts,
        mode: "merge",
        imported: counts,
        skipped,
      }),
    ).toContain("Skipped 1 record that already existed");
    expect(
      summarizeRestoreResult({
        ...counts,
        mode: "replace",
        imported: counts,
        skipped,
      }),
    ).not.toContain("Skipped");
  });

  it("pluralizes counts correctly (singular only for exactly 1)", () => {
    expect(formatCount(1, "server")).toBe("1 server");
    expect(formatCount(2, "server")).toBe("2 servers");
    expect(formatCount(0, "server")).toBe("0 servers");
    expect(formatCount(1, "stored secret", "stored secrets")).toBe("1 stored secret");
    expect(formatCount(5, "stored secret", "stored secrets")).toBe("5 stored secrets");
    expect(pluralize(1, "key", "keys")).toBe("key");
    expect(pluralize(3, "key", "keys")).toBe("keys");
    // The singular forms the review surfaced:
    expect(
      summarizeBackupCounts({
        ...counts,
        servers: 1,
        secrets: 1,
        groups: 0,
        keys: 0,
        alertRules: 0,
        knownHosts: 0,
      }),
    ).toBe("1 server, 1 stored secret");
  });

  it("recognizes expired-token errors", () => {
    expect(
      isTokenExpiredError(new Error("NOT_FOUND: Backup token is unknown or expired")),
    ).toBe(true);
    expect(isTokenExpiredError(new Error("AUTH_FAILED: nope"))).toBe(false);
    expect(isTokenExpiredError("nope")).toBe(false);
  });
});
