import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  expandSkillPrompt,
  isValidSkillName,
  parseSkillCommand,
  starterSkills,
} from "../../src/shared/skills";
import { assistantSkillInputSchema } from "../../src/shared/schemas";
import type { AssistantSkill, PersistedState } from "../../src/shared/types";
import { JsonStore } from "../../src/main/store/store";
import { SecretStore } from "../../src/main/store/secrets";
import { createDefaultState } from "../../src/main/store/defaults";
import {
  EncryptedBackupService,
  buildBackupPayload,
  countBackupPayload,
  encryptBackupText,
} from "../../src/main/backup/encrypted";

describe("skill name validation", () => {
  it.each(["a", "disk-report", "a1-b2", "x".repeat(32)])("accepts %s", (name) => {
    expect(isValidSkillName(name)).toBe(true);
    expect(
      assistantSkillInputSchema.safeParse({
        name,
        description: "",
        prompt: "hi",
      }).success,
    ).toBe(true);
  });

  it.each(["", "-abc", "Abc", "a_b", "a b", "a/b", "x".repeat(33), "é"])(
    "rejects %j",
    (name) => {
      expect(isValidSkillName(name)).toBe(false);
      expect(
        assistantSkillInputSchema.safeParse({
          name,
          description: "",
          prompt: "hi",
        }).success,
      ).toBe(false);
    },
  );

  it("enforces description and prompt bounds", () => {
    expect(
      assistantSkillInputSchema.safeParse({
        name: "ok",
        description: "x".repeat(201),
        prompt: "hi",
      }).success,
    ).toBe(false);
    expect(
      assistantSkillInputSchema.safeParse({
        name: "ok",
        description: "",
        prompt: "",
      }).success,
    ).toBe(false);
    expect(
      assistantSkillInputSchema.safeParse({
        name: "ok",
        description: "",
        prompt: "x".repeat(8001),
      }).success,
    ).toBe(false);
  });
});

describe("expandSkillPrompt", () => {
  it("expands both placeholders", () => {
    expect(
      expandSkillPrompt(
        "Report disks on {{servers}}. Focus: {{input}}",
        ["alpha", "beta"],
        "the /var partition",
      ),
    ).toBe("Report disks on alpha, beta. Focus: the /var partition");
  });

  it("replaces a missing input with empty text", () => {
    expect(expandSkillPrompt("Focus: {{input}}!", ["alpha"], "")).toBe("Focus: !");
  });

  it("appends extra text on a new line when there is no {{input}}", () => {
    expect(expandSkillPrompt("Report disks.", ["alpha"], "check /var")).toBe(
      "Report disks.\ncheck /var",
    );
    // No extra text: nothing appended.
    expect(expandSkillPrompt("Report disks.", ["alpha"], "")).toBe("Report disks.");
  });

  it("does not re-expand braces in the user's input", () => {
    expect(
      expandSkillPrompt(
        "Servers: {{servers}} Extra: {{input}}",
        ["alpha"],
        "{{servers}} {{input}}",
      ),
    ).toBe("Servers: alpha Extra: {{servers}} {{input}}");
  });

  it("says 'no servers in scope' when empty", () => {
    expect(expandSkillPrompt("Servers: {{servers}}", [], "")).toBe(
      "Servers: no servers in scope",
    );
  });

  it("expands repeated placeholders", () => {
    expect(expandSkillPrompt("{{servers}} / {{servers}}", ["a"], "")).toBe("a / a");
  });
});

describe("parseSkillCommand", () => {
  it("parses name and trailing input", () => {
    expect(parseSkillCommand("/disk-report check /var")).toEqual({
      name: "disk-report",
      input: "check /var",
    });
    expect(parseSkillCommand("/disk-report")).toEqual({
      name: "disk-report",
      input: "",
    });
  });

  it("ignores a slash that is not the first character", () => {
    expect(parseSkillCommand("hello /disk-report")).toBeNull();
    expect(parseSkillCommand("plain text")).toBeNull();
    expect(parseSkillCommand("/")).toBeNull();
  });
});

describe("skill audit descriptors", () => {
  it("deleteSkill records the skill name from the result, never the prompt", async () => {
    const { deriveAuditFields } = await import("../../src/main/audit/descriptors");
    const { IPC } = await import("../../src/shared/ipc");
    const fields = deriveAuditFields(
      IPC.assistantDeleteSkill,
      { id: "some-uuid", prompt: "PROMPT-SENTINEL" },
      { result: { deleted: true, name: "disk-report" } },
    );
    expect(fields?.target).toBe("disk-report");
    expect(JSON.stringify(fields)).not.toContain("PROMPT-SENTINEL");
    expect(JSON.stringify(fields)).not.toContain("some-uuid");
    // Without a result (failure before delete), falls back to the id.
    const fallback = deriveAuditFields(
      IPC.assistantDeleteSkill,
      { id: "some-uuid" },
      { errorCode: "NOT_FOUND" },
    );
    expect(fallback?.target).toBe("some-uuid");
  });
});

describe("starterSkills", () => {
  it("offers the five built-ins, all valid under the schema", () => {
    const starters = starterSkills();
    expect(starters.map((s) => s.name)).toEqual([
      "disk-report",
      "failed-services",
      "recent-errors",
      "container-health",
      "security-updates",
    ]);
    for (const starter of starters) {
      const parsed = assistantSkillInputSchema.safeParse(starter);
      expect(parsed.success).toBe(true);
      // Read-first prompting: inspect before proposing changes.
      expect(starter.prompt).toContain("Inspect before proposing any change");
      expect(starter.prompt).toContain("{{servers}}");
    }
  });
});

/* ------------------------------------------------------------------------ */
/* Encrypted backup: skills                                                  */
/* ------------------------------------------------------------------------ */

const PASSPHRASE = "backup-passphrase-1";
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeEnv(): {
  store: JsonStore<PersistedState>;
  secrets: SecretStore;
} {
  const dir = mkdtempSync(join(tmpdir(), "meridian-skills-backup-"));
  dirs.push(dir);
  const store = new JsonStore<PersistedState>({
    filePath: join(dir, "config.json"),
    defaults: createDefaultState(),
    debounceMs: 0,
  });
  store.load();
  const secrets = new SecretStore({
    dir,
    testMode: true,
    testMasterKey: randomBytes(32).toString("base64"),
  });
  secrets.init();
  return { store, secrets };
}

function svcFor(env: ReturnType<typeof makeEnv>): EncryptedBackupService {
  return new EncryptedBackupService({
    store: env.store,
    secrets: env.secrets,
    version: "0.1.0",
  });
}

function skill(id: string, name: string, prompt = "prompt"): AssistantSkill {
  const now = "2026-01-01T00:00:00.000Z";
  return { id, name, description: "", prompt, createdAt: now, updatedAt: now };
}

function seedSkills(env: ReturnType<typeof makeEnv>, skills: AssistantSkill[]) {
  env.store.update((draft) => {
    draft.assistant.skills = skills;
  });
  env.store.flush();
}

describe("assistant skills in encrypted backups", () => {
  it("exports skills and counts them", () => {
    const src = makeEnv();
    seedSkills(src, [skill("s1", "disk-report"), skill("s2", "plan-only")]);
    const payload = buildBackupPayload(src.store.data, src.secrets);
    expect((payload.data.assistantSkills ?? []).map((s) => s.name)).toEqual([
      "disk-report",
      "plan-only",
    ]);
    expect(countBackupPayload(payload).assistantSkills).toBe(2);
    const { counts } = svcFor(src).exportToText(PASSPHRASE);
    expect(counts.assistantSkills).toBe(2);
  });

  it("replace restore overwrites skills", async () => {
    const src = makeEnv();
    seedSkills(src, [skill("s1", "disk-report")]);
    const { text } = svcFor(src).exportToText(PASSPHRASE);

    const dst = makeEnv();
    seedSkills(dst, [skill("old", "obsolete")]);
    const svc = svcFor(dst);
    const inspected = svc.inspect(text, PASSPHRASE);
    expect(inspected.counts.assistantSkills).toBe(1);
    const restored = await svc.restore(inspected.token, "replace");
    expect(restored.imported.assistantSkills).toBe(1);
    expect((dst.store.data.assistant.skills ?? []).map((s) => s.name)).toEqual([
      "disk-report",
    ]);
  });

  it("merge restore skips skills whose name already exists", async () => {
    const src = makeEnv();
    seedSkills(src, [
      skill("s1", "disk-report", "from backup"),
      skill("s2", "failed-services"),
    ]);
    const { text } = svcFor(src).exportToText(PASSPHRASE);

    const dst = makeEnv();
    seedSkills(dst, [skill("local", "disk-report", "local prompt")]);
    const svc = svcFor(dst);
    const restored = await svc.restore(svc.inspect(text, PASSPHRASE).token, "merge");
    expect(restored.imported.assistantSkills).toBe(1);
    expect(restored.skipped.assistantSkills).toBe(1);
    const names = (dst.store.data.assistant.skills ?? []).map((s) => s.name);
    expect(names).toEqual(["disk-report", "failed-services"]);
    // The local skill (and its prompt) wins on a name clash.
    expect(dst.store.data.assistant.skills?.[0]?.prompt).toBe("local prompt");
  });

  it("restore validates skills: invalid name and oversize prompt are skipped, extra properties stripped, valid kept", async () => {
    const dst = makeEnv();
    seedSkills(dst, [skill("local", "obsolete")]);
    const payload = {
      version: 1,
      data: {
        assistantSkills: [
          {
            id: "bad-name",
            name: "Bad_Name",
            description: "breaks the name rule",
            prompt: "prompt",
          },
          {
            id: "oversize",
            name: "oversize",
            description: "",
            prompt: "x".repeat(8001),
          },
          {
            id: "extra",
            name: "extra-props",
            description: "kept but stripped",
            prompt: "valid prompt",
            planMode: true,
            evil: "EXTRA-PROPERTY-SENTINEL",
            createdAt: 12345,
            updatedAt: null,
          },
          {
            id: "good",
            name: "good-skill",
            description: "",
            prompt: "good prompt",
            createdAt: "2026-02-02T00:00:00.000Z",
            updatedAt: "2026-02-03T00:00:00.000Z",
          },
        ],
      },
      secrets: {},
    };
    const text = encryptBackupText(JSON.stringify(payload), PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const svc = svcFor(dst);
    const restored = await svc.restore(svc.inspect(text, PASSPHRASE).token, "replace");
    expect(restored.imported.assistantSkills).toBe(2);
    expect(restored.skipped.assistantSkills).toBe(2);
    const stored = dst.store.data.assistant.skills ?? [];
    expect(stored.map((s) => s.name)).toEqual(["extra-props", "good-skill"]);
    const extra = stored[0]!;
    expect(Object.keys(extra).sort()).toEqual(
      [
        "createdAt",
        "description",
        "id",
        "name",
        "planMode",
        "prompt",
        "updatedAt",
      ].sort(),
    );
    expect(JSON.stringify(stored)).not.toContain("EXTRA-PROPERTY-SENTINEL");
    // Non-string timestamps become the restore time (an ISO string).
    expect(extra.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(extra.updatedAt).toBe(extra.createdAt);
    // Valid string timestamps are kept as-is.
    expect(stored[1]!.createdAt).toBe("2026-02-02T00:00:00.000Z");
    expect(stored[1]!.updatedAt).toBe("2026-02-03T00:00:00.000Z");
  });

  it("merge restore also skips invalid skills", async () => {
    const dst = makeEnv();
    seedSkills(dst, [skill("local", "disk-report", "local prompt")]);
    const payload = {
      version: 1,
      data: {
        assistantSkills: [
          { id: "bad", name: "-leading-hyphen", description: "", prompt: "p" },
          { id: "new", name: "failed-services", description: "", prompt: "p" },
        ],
      },
      secrets: {},
    };
    const text = encryptBackupText(JSON.stringify(payload), PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const svc = svcFor(dst);
    const restored = await svc.restore(svc.inspect(text, PASSPHRASE).token, "merge");
    expect(restored.imported.assistantSkills).toBe(1);
    expect(restored.skipped.assistantSkills).toBe(1);
    expect((dst.store.data.assistant.skills ?? []).map((s) => s.name)).toEqual([
      "disk-report",
      "failed-services",
    ]);
  });

  it("older backup files without the skills field still restore", async () => {
    const dst = makeEnv();
    seedSkills(dst, [skill("keep", "disk-report")]);
    const oldPayload = { version: 1, data: {}, secrets: {} };
    const text = encryptBackupText(JSON.stringify(oldPayload), PASSPHRASE, {
      createdAt: "2026-01-01T00:00:00.000Z",
      appVersion: "0.1.0",
    });
    const svc = svcFor(dst);
    const inspected = svc.inspect(text, PASSPHRASE);
    expect(inspected.counts.assistantSkills).toBe(0);
    const restored = await svc.restore(inspected.token, "replace");
    expect(restored.imported.assistantSkills ?? 0).toBe(0);
    expect((dst.store.data.assistant.skills ?? []).map((s) => s.name)).toEqual([
      "disk-report",
    ]);
  });
});
