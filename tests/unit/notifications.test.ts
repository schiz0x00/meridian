import { describe, expect, it } from "vitest";
import { decideNotification } from "../../src/main/notifications";

const base = {
  alerts: true,
  scripts: true,
  desktop: true,
  alertResolved: true,
  scriptsUnfocused: true,
};

describe("decideNotification (T10d M4)", () => {
  it("alerts notify when unlocked, with caller text", () => {
    const d = decideNotification({
      kind: "alert",
      locked: false,
      windowFocused: true,
      settings: base,
      title: "Alert fired: CPU high",
      body: "CPU 93% on web-1",
    });
    expect(d).toEqual({
      title: "Alert fired: CPU high",
      body: "CPU 93% on web-1",
      redacted: false,
    });
  });

  it("alerts are redacted while locked (no server/rule names or values)", () => {
    const d = decideNotification({
      kind: "alert",
      locked: true,
      windowFocused: false,
      settings: base,
      title: "Alert fired: CPU high",
      body: "CPU 93% on web-1",
    });
    expect(d?.redacted).toBe(true);
    expect(d?.title).not.toContain("web-1");
    expect(d?.body).not.toContain("93%");
  });

  it("desktop master switch and alerts toggle gate alerts", () => {
    expect(
      decideNotification({
        kind: "alert",
        locked: false,
        windowFocused: false,
        settings: { ...base, desktop: false },
      }),
    ).toBeNull();
    expect(
      decideNotification({
        kind: "alert",
        locked: false,
        windowFocused: false,
        settings: { ...base, alerts: false },
      }),
    ).toBeNull();
  });

  it("resolutions notify only with alertResolved on (legacy: critical only)", () => {
    expect(
      decideNotification({
        kind: "alert-resolved",
        locked: false,
        windowFocused: false,
        settings: { ...base, alertResolved: false },
        severity: "critical",
      }),
    ).toBeNull();
    expect(
      decideNotification({
        kind: "alert-resolved",
        locked: false,
        windowFocused: false,
        settings: base,
        severity: "warning",
        title: "Alert resolved: x",
        body: "x",
      })?.title,
    ).toBe("Alert resolved: x");
    // Legacy undefined toggle: critical only.
    expect(
      decideNotification({
        kind: "alert-resolved",
        locked: false,
        windowFocused: false,
        settings: { alerts: true, scripts: true, desktop: true },
        severity: "critical",
      }),
    ).not.toBeNull();
    expect(
      decideNotification({
        kind: "alert-resolved",
        locked: false,
        windowFocused: false,
        settings: { alerts: true, scripts: true, desktop: true },
        severity: "warning",
      }),
    ).toBeNull();
  });

  it("resolutions are redacted while locked", () => {
    const d = decideNotification({
      kind: "alert-resolved",
      locked: true,
      windowFocused: false,
      settings: base,
      severity: "critical",
      title: "Alert resolved: CPU on web-1",
      body: "CPU 93% on web-1",
    });
    expect(d?.redacted).toBe(true);
    expect(d?.body).not.toContain("web-1");
  });

  it("script-finished notifies only when unfocused and toggled on", () => {
    expect(
      decideNotification({
        kind: "script-finished",
        locked: false,
        windowFocused: true,
        settings: base,
        batchName: "deploy",
      }),
    ).toBeNull();
    expect(
      decideNotification({
        kind: "script-finished",
        locked: false,
        windowFocused: false,
        settings: { ...base, scriptsUnfocused: false },
        batchName: "deploy",
      }),
    ).toBeNull();
    const d = decideNotification({
      kind: "script-finished",
      locked: false,
      windowFocused: false,
      settings: base,
      batchName: "deploy",
      batchStatus: "completed",
    });
    expect(d).toEqual({
      title: "Script batch finished",
      body: "deploy finished.",
      redacted: false,
    });
  });

  it("script-finished while locked carries no batch name or output", () => {
    const d = decideNotification({
      kind: "script-finished",
      locked: true,
      windowFocused: false,
      settings: base,
      batchName: "deploy-secret-command",
    });
    expect(d?.redacted).toBe(true);
    expect(d?.body).not.toContain("deploy-secret-command");
  });
});
