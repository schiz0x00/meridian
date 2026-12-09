import { describe, expect, it } from "vitest";
import type {
  ContainerStats,
  ContainerTemplate,
  DockerContainer,
} from "../../src/shared/types";
import {
  actionLabel,
  appendToLogBuffer,
  countRunning,
  emptyLogBuffer,
  emptyRunForm,
  filterContainers,
  filterLogLines,
  findStats,
  formToRunSpec,
  formToTemplateInput,
  formatPort,
  formatPorts,
  hasRunFormErrors,
  logTextToBuffer,
  mergeStats,
  requiresConfirm,
  sortContainers,
  stateLabel,
  stateTone,
  stripAnsi,
  templateToForm,
  unavailableInfo,
  validActionsForState,
  validateCommand,
  validateContainerName,
  validateEnvEntry,
  validateImageReference,
  validateLabel,
  validateMount,
  validateNetworkName,
  validatePortMapping,
  validateRunForm,
} from "../../src/renderer/src/lib/containers";

function container(partial: Partial<DockerContainer>): DockerContainer {
  return {
    id: "abc123",
    name: "web",
    image: "busybox:1.36",
    state: "running",
    status: "Up 2 minutes",
    ports: [],
    createdAt: "2026-01-01T00:00:00.000Z",
    ...partial,
  };
}

describe("state presentation", () => {
  it("maps states to labels and tones", () => {
    expect(stateLabel("running")).toBe("Running");
    expect(stateLabel("exited")).toBe("Exited");
    expect(stateTone("running")).toBe("mint");
    expect(stateTone("paused")).toBe("amber");
    expect(stateTone("dead")).toBe("red");
    expect(stateTone("created")).toBe("blue");
  });

  it("valid actions per state", () => {
    expect(validActionsForState("running")).toEqual([
      "stop",
      "restart",
      "pause",
      "kill",
      "remove",
    ]);
    expect(validActionsForState("paused")).toEqual(["unpause", "kill", "remove"]);
    expect(validActionsForState("exited")).toEqual(["start", "restart", "remove"]);
    expect(validActionsForState("created")).toEqual(["start", "remove"]);
    expect(validActionsForState("dead")).toEqual(["remove"]);
    expect(validActionsForState("restarting")).toContain("stop");
  });

  it("confirm-required actions", () => {
    expect(requiresConfirm("stop")).toBe(true);
    expect(requiresConfirm("kill")).toBe(true);
    expect(requiresConfirm("remove")).toBe(true);
    expect(requiresConfirm("start")).toBe(false);
    expect(actionLabel("unpause")).toBe("Unpause");
  });
});

describe("ports", () => {
  it("formats public/private ports", () => {
    expect(formatPort({ privatePort: 80, publicPort: 8080, type: "tcp" })).toBe(
      "8080->80/tcp",
    );
    expect(formatPort({ privatePort: 443, type: "tcp" })).toBe("443/tcp");
    expect(formatPorts([])).toBe("—");
    expect(
      formatPorts([
        { privatePort: 80, publicPort: 8080, type: "tcp" },
        { privatePort: 53, publicPort: 5353, type: "udp" },
      ]),
    ).toBe("8080->80/tcp, 5353->53/udp");
  });
});

describe("filtering and sorting", () => {
  const list = [
    container({ id: "1", name: "db", image: "postgres:16", state: "exited" }),
    container({ id: "2", name: "web", image: "busybox:1.36", state: "running" }),
    container({ id: "3", name: "cache", image: "redis:7", state: "paused" }),
  ];

  it("filters by query across name/image/status", () => {
    expect(
      filterContainers(list, { query: "web", state: "all" }).map((c) => c.name),
    ).toEqual(["web"]);
    expect(filterContainers(list, { query: "POSTGRES", state: "all" })).toHaveLength(1);
    expect(
      filterContainers(list, { query: "", state: "running" }).map((c) => c.name),
    ).toEqual(["web"]);
    expect(filterContainers(list, { query: "zzz", state: "all" })).toEqual([]);
  });

  it("sorts running first then name", () => {
    expect(sortContainers(list).map((c) => c.name)).toEqual(["web", "cache", "db"]);
    expect(countRunning(list)).toBe(1);
  });
});

describe("stats merge", () => {
  const stats: ContainerStats[] = [
    {
      id: "abc123full",
      name: "web",
      cpuPercent: 2.5,
      memoryUsed: 1024,
      memoryLimit: 2048,
      memoryPercent: 50,
      netRx: 10,
      netTx: 20,
      blockRead: 0,
      blockWrite: 0,
      pids: 3,
    },
  ];

  it("merges by id prefix and by name", () => {
    const merged = mergeStats([container({})], stats);
    expect(merged[0]?.cpuPercent).toBe(2.5);
    expect(merged[0]?.memoryUsed).toBe(1024);
    expect(merged[0]?.memoryLimit).toBe(2048);
  });

  it("leaves unmatched containers untouched", () => {
    const merged = mergeStats([container({ id: "other", name: "nope" })], stats);
    expect(merged[0]?.cpuPercent).toBeUndefined();
  });

  it("finds stats for a container", () => {
    expect(findStats(stats, container({}))?.cpuPercent).toBe(2.5);
    expect(findStats(stats, container({ id: "x", name: "y" }))).toBeUndefined();
  });
});

describe("log buffer", () => {
  it("handles partial lines across chunks", () => {
    let buf = emptyLogBuffer();
    buf = appendToLogBuffer(buf, "hello wor");
    expect(buf.lines).toEqual([]);
    expect(buf.partial).toBe("hello wor");
    buf = appendToLogBuffer(buf, "ld\nsecond\nthi");
    expect(buf.lines).toEqual(["hello world", "second"]);
    expect(buf.partial).toBe("thi");
    buf = appendToLogBuffer(buf, "rd\n");
    expect(buf.lines).toEqual(["hello world", "second", "third"]);
    expect(buf.partial).toBe("");
  });

  it("strips CR from CRLF lines", () => {
    const buf = appendToLogBuffer(emptyLogBuffer(), "a\r\nb\r\n");
    expect(buf.lines).toEqual(["a", "b"]);
  });

  it("caps at the last N lines", () => {
    let buf = emptyLogBuffer();
    buf = appendToLogBuffer(buf, "1\n2\n3\n4\n5\n", 3);
    expect(buf.lines).toEqual(["3", "4", "5"]);
  });

  it("logTextToBuffer splits one-shot text", () => {
    const buf = logTextToBuffer("x\ny\nz", 5000);
    expect(buf.lines).toEqual(["x", "y"]);
    expect(buf.partial).toBe("z");
  });

  it("filters lines case-insensitively", () => {
    expect(filterLogLines(["Tick-1", "tock", "TICK-2"], "tick")).toEqual([
      "Tick-1",
      "TICK-2",
    ]);
    expect(filterLogLines(["a"], "")).toEqual(["a"]);
  });

  it("strips ANSI escapes", () => {
    const esc = String.fromCharCode(27);
    expect(stripAnsi(`${esc}[31mred${esc}[0m plain`)).toBe("red plain");
    expect(stripAnsi("no codes")).toBe("no codes");
  });
});

describe("validation mirrors backend grammar", () => {
  it("container names", () => {
    expect(validateContainerName("web-1")).toBeNull();
    expect(validateContainerName("meridian-e2e-abc")).toBeNull();
    expect(validateContainerName("-bad")).not.toBeNull();
    expect(validateContainerName("bad name")).not.toBeNull();
    expect(validateContainerName("_bad")).not.toBeNull();
    expect(validateContainerName("")).not.toBeNull();
  });

  it("image references", () => {
    expect(validateImageReference("busybox:1.36")).toBeNull();
    expect(validateImageReference("docker.io/library/busybox:latest")).toBeNull();
    expect(validateImageReference("localhost:5000/my/img:v1")).toBeNull();
    expect(validateImageReference("localhost:5000/myimg")).toBeNull();
    expect(validateImageReference("registry.example.com:5000/team/app")).toBeNull();
    expect(validateImageReference("Busybox")).not.toBeNull();
    expect(validateImageReference("-bad")).not.toBeNull();
    expect(validateImageReference("bad image")).not.toBeNull();
    expect(validateImageReference("img:")).not.toBeNull();
    expect(validateImageReference("")).not.toBeNull();
  });

  it("port mappings", () => {
    expect(validatePortMapping("8080:80")).toBeNull();
    expect(validatePortMapping("127.0.0.1:8080:80/tcp")).toBeNull();
    expect(validatePortMapping("8080:80/udp")).toBeNull();
    expect(validatePortMapping("badport")).not.toBeNull();
    expect(validatePortMapping("99999:80")).not.toBeNull();
    expect(validatePortMapping("80")).not.toBeNull();
    expect(validatePortMapping("999.1.1.1:8080:80")).not.toBeNull();
    expect(validatePortMapping("-8080:80")).not.toBeNull();
  });

  it("env, labels, mounts, networks", () => {
    expect(validateEnvEntry("FOO=bar")).toBeNull();
    expect(validateEnvEntry("1FOO=bar")).not.toBeNull();
    expect(validateEnvEntry("FOO")).not.toBeNull();
    expect(validateLabel("app=web")).toBeNull();
    expect(validateLabel("bad key=v")).not.toBeNull();
    expect(validateLabel("novalue")).not.toBeNull();
    expect(validateMount("data:/data:ro")).toBeNull();
    expect(validateMount("/host/path:/data")).toBeNull();
    expect(validateMount("data:relative")).not.toBeNull();
    expect(validateMount("data:/data:xx")).not.toBeNull();
    expect(validateMount("/:/data")).not.toBeNull();
    expect(validateNetworkName("none")).toBeNull();
    expect(validateNetworkName("bad net")).not.toBeNull();
  });

  it("command quoting", () => {
    expect(validateCommand("sh -c 'echo tick-$i'")).toBeNull();
    expect(validateCommand('echo "hi there"')).toBeNull();
    expect(validateCommand("echo 'unterminated")).not.toBeNull();
    expect(validateCommand('echo "unterminated')).not.toBeNull();
    expect(validateCommand("echo trailing\\")).not.toBeNull();
  });
});

describe("run form", () => {
  it("validates required image and bad rows inline", () => {
    const form = emptyRunForm();
    const errors = validateRunForm(form, "run");
    expect(errors.image).toBeTruthy();
    expect(hasRunFormErrors(errors)).toBe(true);

    const bad = {
      ...emptyRunForm(),
      image: "busybox:1.36",
      name: "bad name",
      ports: ["not-a-port"],
      env: ["1BAD=x"],
      mounts: ["vol:relative"],
      labels: ["noequals"],
    };
    const badErrors = validateRunForm(bad, "run");
    expect(badErrors.name).toBeTruthy();
    expect(badErrors.ports[0]).toBeTruthy();
    expect(badErrors.env[0]).toBeTruthy();
    expect(badErrors.mounts[0]).toBeTruthy();
    expect(badErrors.labels[0]).toBeTruthy();
  });

  it("accepts a clean form and builds a spec", () => {
    const form: ReturnType<typeof emptyRunForm> = {
      ...emptyRunForm(),
      image: "busybox:1.36",
      name: "meridian-e2e-1",
      command: "sh -c 'echo tick'",
      ports: ["", "8080:80"],
      env: ["A=1", ""],
      mounts: [],
      labels: ["meridian.test=1"],
      restartPolicy: "always",
      network: "none",
    };
    expect(hasRunFormErrors(validateRunForm(form, "run"))).toBe(false);
    const spec = formToRunSpec(form);
    expect(spec).toEqual({
      name: "meridian-e2e-1",
      image: "busybox:1.36",
      command: "sh -c 'echo tick'",
      ports: ["8080:80"],
      env: ["A=1"],
      mounts: [],
      labels: ["meridian.test=1"],
      restartPolicy: "always",
      network: "none",
    });
  });

  it("omits empty optional fields and restart 'no'", () => {
    const spec = formToRunSpec({
      ...emptyRunForm(),
      image: "busybox:1.36",
      restartPolicy: "no",
    });
    expect(spec.name).toBeUndefined();
    expect(spec.command).toBeUndefined();
    expect(spec.network).toBeUndefined();
    expect(spec.restartPolicy).toBeUndefined();
    expect(spec.ports).toEqual([]);
  });

  it("template mode requires a template name but allows spaces", () => {
    const form = { ...emptyRunForm(), image: "busybox:1.36" };
    expect(validateRunForm(form, "template").name).toBeTruthy();
    const named = { ...form, name: "Tick worker template" };
    expect(validateRunForm(named, "template").name).toBeUndefined();
    const input = formToTemplateInput(named, ["s1"]);
    expect(input).toMatchObject({ name: "Tick worker template", serverIds: ["s1"] });
  });

  it("round-trips a template to a form", () => {
    const template: ContainerTemplate = {
      id: "t1",
      name: "ticker",
      image: "busybox:1.36",
      command: "sh -c 'echo tick'",
      ports: ["8080:80"],
      env: [],
      mounts: ["data:/data:ro"],
      labels: ["meridian.test=1"],
      serverIds: ["s1"],
      restartPolicy: "on-failure",
      network: "none",
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    };
    const form = templateToForm(template);
    expect(form.image).toBe("busybox:1.36");
    expect(form.env).toEqual([""]);
    expect(form.restartPolicy).toBe("on-failure");
    expect(formToTemplateInput(form, template.serverIds).mounts).toEqual([
      "data:/data:ro",
    ]);
  });
});

describe("unavailable info", () => {
  it("describes each reason with its own guidance", () => {
    expect(unavailableInfo("disabled", "docker").title).toMatch(/disabled/);
    expect(unavailableInfo("not-installed", "docker").title).toMatch(/not installed/);
    const perm = unavailableInfo("permission-denied", "docker", "alice");
    expect(perm.body).toContain("docker");
    expect(perm.body).toContain("alice");
    expect(unavailableInfo("daemon-unavailable", "podman").title).toMatch(/Podman/);
  });
});
