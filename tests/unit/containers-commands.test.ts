import { describe, expect, it } from "vitest";
import {
  buildActionCommand,
  buildComposeActionCommand,
  buildComposeLsCommand,
  buildImagesCommand,
  buildInspectCommand,
  buildLogsCommand,
  buildNetworksCommand,
  buildPullCommand,
  buildRemoveImageCommand,
  buildRunCommand,
  buildStatsCommand,
  buildSystemDfCommand,
  buildVersionCommand,
  buildVolumesCommand,
  buildListContainersCommand,
  normalizeTail,
  tokenizeCommand,
  validateComposeProject,
  validateContainerIdOrName,
  validateEnvEntry,
  validateImageReference,
  validateLabel,
  validateMount,
  validatePortMapping,
  validateRunSpec,
} from "../../src/main/containers/commands";
import { shellQuote } from "../../src/main/services/keys";
import type { ContainerRunSpec } from "../../src/shared/types";
import { imageReferenceSchema } from "../../src/shared/schemas";

function validSpec(overrides: Partial<ContainerRunSpec> = {}): ContainerRunSpec {
  return {
    image: "busybox:1.36",
    ports: [],
    env: [],
    mounts: [],
    labels: [],
    ...overrides,
  };
}

describe("validators", () => {
  it("accepts valid container ids and rejects injection attempts", () => {
    expect(validateContainerIdOrName("abc-123_def.1")).toBe("abc-123_def.1");
    for (const bad of [
      "; rm -rf /",
      "$(rm -rf /)",
      "`id`",
      "-evil",
      "a b",
      "a\nb",
      "a;id",
      "",
      "x".repeat(129),
    ]) {
      expect(() => validateContainerIdOrName(bad)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
    }
  });

  it("validates image references", () => {
    expect(validateImageReference("busybox")).toBe("busybox");
    expect(validateImageReference("busybox:1.36")).toBe("busybox:1.36");
    expect(validateImageReference("docker.io/library/nginx:1.25")).toBe(
      "docker.io/library/nginx:1.25",
    );
    expect(validateImageReference("localhost:5000/my/img:v1")).toBe(
      "localhost:5000/my/img:v1",
    );
    const digest = `img@sha256:${"a".repeat(64)}`;
    expect(validateImageReference(digest)).toBe(digest);
    for (const bad of [
      "; rm -rf /",
      "$(id)",
      "`id`",
      "-f",
      "img\npayload",
      "img name",
      "img;id",
      "img|cat",
      "img&&id",
      "",
      `${"a".repeat(256)}`,
      "img:",
      "img@sha256:xyz",
    ]) {
      expect(() => validateImageReference(bad)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
    }
  });

  it("image reference grammar: table-driven valid and invalid references (T9b)", () => {
    const hex64 = "a".repeat(64);
    const valid = [
      "busybox",
      "busybox:1.36",
      "busybox:latest",
      "docker.io/library/nginx:1.25",
      "localhost:5000/myimg",
      "registry.example.com:5000/team/app",
      "host:5000/img:tag",
      `host:5000/img@sha256:${hex64}`,
      `host:5000/img:v1@sha256:${hex64}`,
      `img@sha256:${hex64}`,
      `img:v1@sha256:${hex64}`,
      "myregistry/myimage",
      "myregistry:443/myimage:2.0",
      "a/b/c/d/e",
      "registry-1.example.com:8443/a/b:c-d_e.f",
      "localhost/myimg",
      "localhost:5000/myimg:v2",
      "127.0.0.1:5000/img",
      "my-img_1/my.img:v1.2.3-beta.1",
      "img:_private",
      "img:UPPER_Tag-1.2",
      "a1/b2",
      "x",
      `docker.io/library/busybox@sha256:${hex64}`,
      "example.com:1/img",
      "host-name.example.com/img",
      "img:5000",
      "my__img/img2",
      "a.b/c",
    ];
    expect(valid.length).toBeGreaterThanOrEqual(25);
    for (const ref of valid) {
      expect(validateImageReference(ref), ref).toBe(ref);
      expect(imageReferenceSchema.safeParse(ref).success, `zod: ${ref}`).toBe(true);
    }
    const invalid = [
      "",
      "-img",
      "img name",
      "img;rm",
      "IMG",
      "BusyBox",
      "library/NGINX",
      "img..",
      "a..b/img",
      "a//b",
      "/img",
      "img/",
      "img:",
      "img:<tag>",
      `img:${"a".repeat(129)}`,
      "img@sha256:xyz",
      "img@sha256:",
      "img@",
      `img@@sha256:${hex64}`,
      "host:abc/img",
      "host:0/img",
      "host:65536/img",
      "host:999999/img",
      "host:/img",
      "-host:5000/img",
      "img/-bad",
      "img/bad-",
      "img/.hidden",
      "img:tag:extra",
      "img\npayload",
      "a".repeat(256),
      "ho_st:5000/img",
      `img@sha256:${"g".repeat(64)}`,
      "a/b@c",
      "img:$tag",
      "example.com/UPPER/img",
    ];
    expect(invalid.length).toBeGreaterThanOrEqual(25);
    for (const ref of invalid) {
      expect(() => validateImageReference(ref), ref).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
      expect(imageReferenceSchema.safeParse(ref).success, `zod: ${ref}`).toBe(false);
    }
  });

  it("validates compose projects, env, labels, mounts and ports", () => {
    expect(validateComposeProject("my-project_1")).toBe("my-project_1");
    expect(() => validateComposeProject("MyProject")).toThrow();
    expect(() => validateComposeProject("-x")).toThrow();
    expect(() => validateComposeProject("a;b")).toThrow();

    expect(validateEnvEntry("FOO=bar baz")).toBe("FOO=bar baz");
    expect(validateEnvEntry("EMPTY=")).toBe("EMPTY=");
    expect(() => validateEnvEntry("1FOO=x")).toThrow();
    expect(() => validateEnvEntry("FOO")).toThrow();
    expect(() => validateEnvEntry("A=x\nB=y")).toThrow();

    expect(validateLabel("meridian.test=1")).toBe("meridian.test=1");
    expect(validateLabel("a.b-c_d=e=f")).toBe("a.b-c_d=e=f");
    expect(() => validateLabel("noequals")).toThrow();
    expect(() => validateLabel("=value")).toThrow();

    expect(validateMount("/host/path:/data:ro")).toBe("/host/path:/data:ro");
    expect(validateMount("myvol:/data")).toBe("myvol:/data");
    expect(validateMount("/a:/b:rw")).toBe("/a:/b:rw");
    // A bare word is a valid volume name, so it is accepted as a source.
    expect(validateMount("relative:/data")).toBe("relative:/data");
    expect(() => validateMount("./rel:/data")).toThrow();
    expect(() => validateMount("/host:relative")).toThrow();
    expect(() => validateMount("/host:/data:bad")).toThrow();
    expect(() => validateMount("-v:/data")).toThrow();
    expect(() => validateMount("/:/data")).toThrow();

    expect(validatePortMapping("8080:80")).toBe("8080:80");
    expect(validatePortMapping("127.0.0.1:8080:80/tcp")).toBe("127.0.0.1:8080:80/tcp");
    expect(validatePortMapping("53:53/udp")).toBe("53:53/udp");
    for (const bad of [
      "0:80",
      "8080:0",
      "65536:80",
      "8080:80/sctp",
      "-8080:80",
      "8080-8090:80",
      "80",
      "a:b:c:d",
      "999.1.1.1:80:80",
      "8080:80\n",
    ]) {
      expect(() => validatePortMapping(bad)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
    }
  });

  it("normalizes tail", () => {
    expect(normalizeTail(undefined)).toBe(500);
    expect(normalizeTail(0)).toBe(0);
    expect(normalizeTail(99999)).toBe(5000);
    expect(() => normalizeTail(-1)).toThrow();
    expect(() => normalizeTail(1.5)).toThrow();
  });
});

describe("tokenizeCommand", () => {
  it("tokenizes plain, quoted and escaped input without expansion", () => {
    expect(tokenizeCommand("")).toEqual([]);
    expect(tokenizeCommand("echo hello world")).toEqual(["echo", "hello", "world"]);
    expect(tokenizeCommand(`sh -c 'echo a; echo b'`)).toEqual([
      "sh",
      "-c",
      "echo a; echo b",
    ]);
    expect(tokenizeCommand('echo "a b" c')).toEqual(["echo", "a b", "c"]);
    expect(tokenizeCommand("echo a\\ b")).toEqual(["echo", "a b"]);
    expect(tokenizeCommand("echo 'it'\"'\"'s'")).toEqual(["echo", "it's"]);
    expect(tokenizeCommand("echo $(id) `whoami` $HOME")).toEqual([
      "echo",
      "$(id)",
      "`whoami`",
      "$HOME",
    ]);
    expect(tokenizeCommand('echo "" x')).toEqual(["echo", "", "x"]);
  });

  it("rejects unterminated quotes and trailing backslash", () => {
    expect(() => tokenizeCommand("echo 'oops")).toThrowError(
      expect.objectContaining({ code: "VALIDATION" }),
    );
    expect(() => tokenizeCommand('echo "oops')).toThrow();
    expect(() => tokenizeCommand("echo \\")).toThrow();
  });
});

describe("command builders", () => {
  it("builds list/version/stats/images/volumes/networks/df commands", () => {
    expect(buildVersionCommand("docker")).toBe(
      `docker version --format ${shellQuote("{{json .}}")}`,
    );
    expect(buildListContainersCommand("docker")).toBe(
      `docker ps -a --no-trunc --format ${shellQuote("{{json .}}")}`,
    );
    expect(buildListContainersCommand("podman")).toBe(
      `podman ps -a --format ${shellQuote("json")}`,
    );
    expect(buildStatsCommand("docker")).toBe(
      `docker stats --no-stream --format ${shellQuote("{{json .}}")}`,
    );
    expect(buildImagesCommand("podman")).toBe(
      `podman images --format ${shellQuote("json")}`,
    );
    expect(buildVolumesCommand("docker")).toContain("volume ls");
    expect(buildNetworksCommand("docker")).toContain("network ls");
    expect(buildSystemDfCommand("docker")).toContain("system df");
  });

  it("lists stopped compose projects too", () => {
    expect(buildComposeLsCommand("docker")).toBe(
      `docker compose ls --all --format ${shellQuote("json")}`,
    );
    expect(buildComposeLsCommand("podman")).toBe(
      `podman compose ls --all --format ${shellQuote("json")}`,
    );
  });

  it("quotes every caller value in action/inspect/logs/pull/rmi commands", () => {
    expect(buildActionCommand("docker", "abc", "stop")).toBe(
      `docker stop -- ${shellQuote("abc")}`,
    );
    expect(
      buildActionCommand("docker", "abc", "remove", {
        force: true,
        removeVolumes: true,
      }),
    ).toBe(`docker rm -f -v -- ${shellQuote("abc")}`);
    expect(buildActionCommand("podman", "abc", "restart")).toBe(
      `podman restart -- ${shellQuote("abc")}`,
    );
    expect(buildInspectCommand("docker", "abc")).toBe(
      `docker inspect -- ${shellQuote("abc")}`,
    );
    expect(buildLogsCommand("docker", "abc", { tail: 10, timestamps: true })).toBe(
      `docker logs --tail ${shellQuote("10")} --timestamps -- ${shellQuote("abc")} 2>&1`,
    );
    expect(buildLogsCommand("docker", "abc", { follow: true })).toBe(
      `docker logs --tail ${shellQuote("500")} -f -- ${shellQuote("abc")} 2>&1`,
    );
    expect(buildPullCommand("docker", "busybox:1.36")).toBe(
      `docker pull -- ${shellQuote("busybox:1.36")}`,
    );
    expect(buildRemoveImageCommand("docker", "sha256:abc", true)).toBe(
      `docker rmi -f -- ${shellQuote("sha256:abc")}`,
    );
  });

  it("rejects injection attempts in ids and references at build time", () => {
    for (const bad of ["; rm -rf /", "$(id)", "`id`", "-f", "a\nb", "a b"]) {
      expect(() => buildActionCommand("docker", bad, "stop")).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
      expect(() => buildInspectCommand("docker", bad)).toThrow();
      expect(() => buildLogsCommand("docker", bad)).toThrow();
      expect(() => buildPullCommand("docker", bad)).toThrow();
    }
    expect(() => buildActionCommand("docker", "abc", "nuke" as never)).toThrow();
    expect(() => buildVersionCommand("evil" as never)).toThrow();
  });

  it("builds compose commands with a quoted project", () => {
    expect(
      buildComposeActionCommand("docker", "proj1", "up", ["/srv/a/compose.yml"]),
    ).toBe(
      `docker compose -p ${shellQuote("proj1")} -f ${shellQuote("/srv/a/compose.yml")} up -d`,
    );
    expect(buildComposeActionCommand("docker", "proj1", "down")).toBe(
      `docker compose -p ${shellQuote("proj1")} down`,
    );
    expect(() => buildComposeActionCommand("docker", "Bad;Project", "up")).toThrow();
    expect(() => buildComposeActionCommand("docker", "-x", "up")).toThrow();
    expect(() => buildComposeActionCommand("docker", "ok", "nuke" as never)).toThrow();
  });

  it("passes every compose config file to up, quoted and in order", () => {
    expect(
      buildComposeActionCommand("podman", "proj1", "up", [
        "/srv/my app/compose.yml",
        "/srv/bob's/override.yml",
      ]),
    ).toBe(
      `podman compose -p 'proj1' -f '/srv/my app/compose.yml' -f '/srv/bob'\\''s/override.yml' up -d`,
    );
  });

  it("rejects compose up without usable config files", () => {
    const bad = [
      undefined,
      [],
      ["compose.yml"],
      ["-"],
      ["/srv/a.yml", "b.yml"],
      ["/srv/a\nb.yml"],
      ["/srv/a\0b.yml"],
    ];
    for (const files of bad) {
      expect(() =>
        buildComposeActionCommand("docker", "proj1", "up", files),
      ).toThrowError(expect.objectContaining({ code: "VALIDATION" }));
    }
  });

  it("leaves config files out of compose down, stop and restart", () => {
    for (const action of ["down", "stop", "restart"] as const) {
      expect(buildComposeActionCommand("docker", "proj1", action, ["/a.yml"])).toBe(
        `docker compose -p 'proj1' ${action}`,
      );
    }
  });

  it("builds a run command with every spec value quoted as inert arguments", () => {
    const cmd = buildRunCommand(
      "docker",
      validSpec({
        name: "meridian-it-x",
        network: "none",
        restartPolicy: "always",
        ports: ["127.0.0.1:8080:80/tcp"],
        env: ["GREETING=hello; rm -rf /"],
        mounts: ["/data:/mnt:ro"],
        labels: ["meridian.test=1"],
        command: "sh -c 'echo $(id); echo `whoami`'",
      }),
    );
    expect(cmd).toContain(`--name ${shellQuote("meridian-it-x")}`);
    expect(cmd).toContain(`--network ${shellQuote("none")}`);
    expect(cmd).toContain(`--restart ${shellQuote("always")}`);
    expect(cmd).toContain(`-p ${shellQuote("127.0.0.1:8080:80/tcp")}`);
    // The hostile-looking env value arrives as ONE inert quoted argument.
    expect(cmd).toContain(`-e ${shellQuote("GREETING=hello; rm -rf /")}`);
    expect(cmd).toContain(`-v ${shellQuote("/data:/mnt:ro")}`);
    expect(cmd).toContain(`--label ${shellQuote("meridian.test=1")}`);
    expect(cmd).toContain(shellQuote("busybox:1.36"));
    expect(cmd).toContain(shellQuote("sh"));
    expect(cmd).toContain(shellQuote("-c"));
    expect(cmd).toContain(shellQuote("echo $(id); echo `whoami`"));
    expect(cmd.startsWith("docker run -d")).toBe(true);
  });

  it("rejects hostile run specs", () => {
    for (const spec of [
      validSpec({ image: "; rm -rf /" }),
      validSpec({ image: "-v=x" }),
      validSpec({ name: ";id" }),
      validSpec({ ports: ["99999:80"] }),
      validSpec({ env: ["BAD-KEY=x"] }),
      validSpec({ mounts: ["./rel:/data"] }),
      validSpec({ labels: ["noequals"] }),
      validSpec({ network: "none;id" }),
      validSpec({ command: "echo 'unterminated" }),
      validSpec({ command: "echo hi\necho bye" }),
      validSpec({ env: ["A=x\0y"] }),
    ]) {
      expect(() => buildRunCommand("docker", spec)).toThrowError(
        expect.objectContaining({ code: "VALIDATION" }),
      );
      expect(() => validateRunSpec(spec)).toThrow();
    }
  });
});
