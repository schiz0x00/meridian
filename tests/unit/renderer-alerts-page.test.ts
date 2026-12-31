// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AlertRule, BootstrapSnapshot } from "../../src/shared/types";
import { useAlertsStore } from "../../src/renderer/src/state/alerts";
import { useAppStore } from "../../src/renderer/src/state/app";

/* The node tsconfig has no jsx flag, so the .tsx page is loaded dynamically. */
const pageSpecifier: string = "../../src/renderer/src/pages/Alerts";
const { Alerts } = (await import(pageSpecifier)) as { Alerts: ComponentType };

function rule(id: string, customMetricLabel: string): AlertRule {
  return {
    id,
    name: id,
    metric: "custom",
    customMetricLabel,
    operator: "gt",
    threshold: 1000,
    durationSeconds: 60,
    scope: "all",
    severity: "warning",
    cooldownSeconds: 300,
    enabled: true,
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
  };
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("Alerts rule list with custom metrics", () => {
  it("flags a rule whose metric no server in scope has", () => {
    vi.stubGlobal("matchMedia", () => ({
      matches: false,
      addEventListener: () => {},
      removeEventListener: () => {},
    }));
    const server = {
      id: "s1",
      name: "web-1",
      groupIds: [],
      customMetrics: [{ label: "Queue depth", command: "q", unit: "jobs" }],
    };
    useAppStore.setState({
      snapshot: { servers: [server], groups: [] } as never as BootstrapSnapshot,
    });
    useAlertsStore.setState({
      loaded: true,
      rules: [rule("known", "Queue depth"), rule("renamed", "Backlog")],
    });
    render(createElement(Alerts));
    fireEvent.click(screen.getByRole("tab", { name: /Rules/ }));

    expect(screen.getByTestId("rule-summary-known").textContent).toBe(
      "Queue depth > 1000 jobs for 60s on all servers",
    );
    expect(screen.queryByTestId("rule-unmatched-known")).toBeNull();
    expect(screen.getByTestId("rule-summary-renamed").textContent).toBe(
      "Backlog > 1000 for 60s on all servers",
    );
    expect(screen.getByTestId("rule-unmatched-renamed").textContent).toBe(
      "No server in scope has this metric",
    );
  });
});
