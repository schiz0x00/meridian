// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { createElement } from "react";
import type { ComponentType } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useAlertsStore } from "../../src/renderer/src/state/alerts";

/* The node tsconfig has no jsx flag, so the .tsx form is loaded dynamically. */
const formSpecifier: string = "../../src/renderer/src/components/AlertRuleForm";
const { AlertRuleForm } = (await import(formSpecifier)) as {
  AlertRuleForm: ComponentType<Record<string, unknown>>;
};

const servers = [
  {
    id: "s1",
    name: "web-1",
    groupIds: [],
    customMetrics: [
      { label: "Queue depth", command: "q", unit: "jobs" },
      { label: "Backups", command: "b", unit: "" },
    ],
  },
];

afterEach(() => {
  cleanup();
});

describe("AlertRuleForm custom metric", () => {
  it("suggests metrics, warns without a match and saves the exact rule", async () => {
    const createRule = vi.fn().mockResolvedValue(true);
    useAlertsStore.setState({ createRule });
    render(
      createElement(AlertRuleForm, {
        open: true,
        onClose: () => {},
        servers,
        groups: [],
      }),
    );
    expect(screen.queryByTestId("alert-rule-custom-metric")).toBeNull();

    fireEvent.click(screen.getByTestId("alert-rule-metric").querySelector("button")!);
    fireEvent.click(screen.getByRole("option", { name: "Custom metric" }));

    const input = screen.getByTestId("alert-rule-custom-metric") as HTMLInputElement;
    const list = document.getElementById(input.getAttribute("list")!)!;
    expect(Array.from(list.querySelectorAll("option"), (o) => o.value)).toEqual([
      "Backups",
      "Queue depth",
    ]);

    fireEvent.change(input, { target: { value: "Queue" } });
    expect(screen.getByTestId("alert-rule-custom-match").textContent).toBe(
      "No server in scope has this metric. The rule can't fire until one does.",
    );
    fireEvent.change(input, { target: { value: "Queue depth" } });
    expect(screen.getByTestId("alert-rule-custom-match").textContent).toBe(
      "1 server in scope has this metric.",
    );

    const threshold = screen.getByTestId("alert-rule-threshold");
    expect(threshold.hasAttribute("min")).toBe(false);
    fireEvent.change(threshold, { target: { value: "-5" } });
    fireEvent.change(screen.getByTestId("alert-rule-name"), {
      target: { value: "Backlog" },
    });
    fireEvent.click(screen.getByTestId("alert-rule-submit"));

    await waitFor(() => expect(createRule).toHaveBeenCalledTimes(1));
    expect(createRule.mock.calls[0]![0]).toStrictEqual({
      name: "Backlog",
      metric: "custom",
      customMetricLabel: "Queue depth",
      operator: "gte",
      threshold: -5,
      durationSeconds: 60,
      scope: "all",
      severity: "warning",
      cooldownSeconds: 300,
      enabled: true,
    });
  });
});
