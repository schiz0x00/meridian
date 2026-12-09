import { describe, expect, it } from "vitest";
import { AUDIT_DESCRIPTORS } from "../../src/main/audit/descriptors";
import { auditActionLabel } from "../../src/renderer/src/lib/security";

/**
 * Every action the main process can write to the audit log must have a
 * plain-language label in the viewer; otherwise the raw id (e.g.
 * `lock.unlock`) is what the user reads.
 */
describe("audit action labels", () => {
  const fromDescriptors = AUDIT_DESCRIPTORS.map((d) => d.action);
  // Written directly by services rather than derived from an IPC descriptor.
  const fromServices = ["lock.unlock", "lock.lock"];

  it("covers every audited action", () => {
    const missing = [...new Set([...fromDescriptors, ...fromServices])].filter(
      (action) => auditActionLabel(action) === action,
    );
    expect(missing).toEqual([]);
  });
});
