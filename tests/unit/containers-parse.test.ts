import { describe, expect, it } from "vitest";
import {
  parseComposeProjects,
  parseContainerList,
  parseDockerPorts,
  parseImages,
  parseNetworks,
  parseSizePair,
  parseSizeToBytes,
  parseStats,
  parseSystemDf,
  parseSystemInfo,
  parseVersion,
  parseVolumes,
  sortContainers,
} from "../../src/main/containers/parse";

const DOCKER_PS = [
  JSON.stringify({
    ID: "abc123",
    Image: "busybox:1.36",
    Names: "/zeta",
    State: "exited",
    Status: "Exited (0) 2 hours ago",
    Ports: "8080/tcp",
    CreatedAt: "2024-01-02 15:04:05.123456789 +0000 UTC",
  }),
  JSON.stringify({
    ID: "def456",
    Image: "nginx:1.25",
    Names: "/alpha",
    State: "running",
    Status: "Up 5 minutes",
    Ports: "0.0.0.0:8080->80/tcp, :::8080->80/tcp, 127.0.0.1:8443->443/tcp, 162/udp",
    CreatedAt: "2024-01-03 10:00:00 +0000 UTC",
  }),
  "this is not json",
  JSON.stringify({ Image: "no-id-image" }),
].join("\n");

const PODMAN_PS = JSON.stringify([
  {
    Id: "pod111",
    Image: "busybox:1.36",
    Names: ["podbox"],
    State: "running",
    Status: "Up 2 minutes",
    Ports: [
      { host_ip: "0.0.0.0", host_port: 9000, container_port: 9001, protocol: "tcp" },
    ],
    Created: 1700000000,
  },
  {
    Id: "pod222",
    Image: "alpine:latest",
    Names: ["sleepy"],
    State: "configured",
    Status: "Created",
    Ports: [],
    Created: "2024-02-01T08:30:00Z",
  },
]);

describe("size parsing", () => {
  it("parses decimal and binary sizes", () => {
    expect(parseSizeToBytes("0B")).toBe(0);
    expect(parseSizeToBytes("1.23kB")).toBe(1230);
    expect(parseSizeToBytes("1.2MiB")).toBe(Math.round(1.2 * 1024 * 1024));
    expect(parseSizeToBytes("15.6GiB")).toBe(Math.round(15.6 * 1024 ** 3));
    expect(parseSizeToBytes("2MB")).toBe(2_000_000);
    expect(parseSizeToBytes("garbage")).toBe(0);
    expect(parseSizePair("1.2MiB / 15.6GiB")).toEqual({
      used: Math.round(1.2 * 1024 * 1024),
      limit: Math.round(15.6 * 1024 ** 3),
    });
    expect(parseSizePair("0B / 0B")).toEqual({ used: 0, limit: 0 });
  });
});

describe("parseDockerPorts", () => {
  it("parses docker ports text and dedupes v4/v6 duplicates", () => {
    expect(parseDockerPorts("")).toEqual([]);
    expect(parseDockerPorts("0.0.0.0:8080->80/tcp, :::8080->80/tcp, 162/udp")).toEqual([
      { privatePort: 80, publicPort: 8080, hostIp: "0.0.0.0", type: "tcp" },
      { privatePort: 162, type: "udp" },
    ]);
    expect(parseDockerPorts("127.0.0.1:8443->443/tcp")).toEqual([
      { privatePort: 443, publicPort: 8443, hostIp: "127.0.0.1", type: "tcp" },
    ]);
    expect(parseDockerPorts("[::]:9000->9000/tcp")).toEqual([
      { privatePort: 9000, publicPort: 9000, hostIp: "::", type: "tcp" },
    ]);
    expect(parseDockerPorts("8080->80/tcp")).toEqual([
      { privatePort: 80, publicPort: 8080, type: "tcp" },
    ]);
  });

  it("keeps distinct hostIps and dedupes only wildcard address families", () => {
    expect(
      parseDockerPorts(
        "127.0.0.1:8080->80/tcp, 192.168.1.5:8080->80/tcp, :::8080->80/tcp, 0.0.0.0:8080->80/tcp",
      ),
    ).toEqual([
      { privatePort: 80, publicPort: 8080, hostIp: "127.0.0.1", type: "tcp" },
      { privatePort: 80, publicPort: 8080, hostIp: "192.168.1.5", type: "tcp" },
      { privatePort: 80, publicPort: 8080, hostIp: "::", type: "tcp" },
    ]);
    // Reverse order: the first wildcard (here ::) wins the dedupe.
    expect(parseDockerPorts(":::9000->90/tcp, 0.0.0.0:9000->90/tcp")).toEqual([
      { privatePort: 90, publicPort: 9000, hostIp: "::", type: "tcp" },
    ]);
  });
});

describe("parseContainerList (docker)", () => {
  it("parses lines, maps states, sorts running first then by name, counts skipped", () => {
    const { items, skipped } = parseContainerList(DOCKER_PS, "docker");
    expect(skipped).toBe(2);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "def456",
      name: "alpha",
      state: "running",
      image: "nginx:1.25",
    });
    expect(items[0]!.ports).toEqual([
      { privatePort: 80, publicPort: 8080, hostIp: "0.0.0.0", type: "tcp" },
      { privatePort: 443, publicPort: 8443, hostIp: "127.0.0.1", type: "tcp" },
      { privatePort: 162, type: "udp" },
    ]);
    expect(items[1]).toMatchObject({ name: "zeta", state: "exited" });
    expect(items[1]!.createdAt).toBe("2024-01-02T15:04:05.123Z");
  });

  it("maps states from Status text when State is absent", () => {
    const text = [
      JSON.stringify({ ID: "1", Names: "/a", Status: "Up 3 days (Paused)" }),
      JSON.stringify({ ID: "2", Names: "/b", Status: "Created" }),
      JSON.stringify({ ID: "3", Names: "/c", Status: "Restarting (1) 5s ago" }),
      JSON.stringify({ ID: "4", Names: "/d", Status: "Exited (137) 1h ago" }),
      JSON.stringify({ ID: "5", Names: "/e", Status: "Dead" }),
    ].join("\n");
    const { items } = parseContainerList(text, "docker");
    const byName = Object.fromEntries(items.map((c) => [c.name, c.state]));
    expect(byName).toEqual({
      a: "paused",
      b: "created",
      c: "restarting",
      d: "exited",
      e: "dead",
    });
  });

  it("never throws on garbage or empty input", () => {
    expect(parseContainerList("", "docker")).toEqual({ items: [], skipped: 0 });
    expect(parseContainerList("nope\n{{", "podman").items).toEqual([]);
  });
});

describe("parseContainerList (podman)", () => {
  it("parses the JSON array shape with different field names", () => {
    const { items, skipped } = parseContainerList(PODMAN_PS, "podman");
    expect(skipped).toBe(0);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      id: "pod111",
      name: "podbox",
      state: "running",
      ports: [{ privatePort: 9001, publicPort: 9000, hostIp: "0.0.0.0", type: "tcp" }],
    });
    expect(items[0]!.createdAt).toBe(new Date(1700000000 * 1000).toISOString());
    expect(items[1]).toMatchObject({ name: "sleepy", state: "created" });
  });

  it("sorts running first, then by name", () => {
    const sorted = sortContainers([
      {
        id: "1",
        name: "bravo",
        image: "i",
        state: "exited",
        status: "",
        ports: [],
        createdAt: "",
      },
      {
        id: "2",
        name: "zulu",
        image: "i",
        state: "running",
        status: "",
        ports: [],
        createdAt: "",
      },
      {
        id: "3",
        name: "alpha",
        image: "i",
        state: "exited",
        status: "",
        ports: [],
        createdAt: "",
      },
    ]);
    expect(sorted.map((c) => c.name)).toEqual(["zulu", "alpha", "bravo"]);
  });
});

describe("parseStats", () => {
  it("parses docker line-delimited stats", () => {
    const text = [
      JSON.stringify({
        Name: "web",
        ID: "abc123",
        CPUPerc: "12.50%",
        MemUsage: "1.5GiB / 15.6GiB",
        MemPerc: "9.62%",
        NetIO: "1.23kB / 4.56kB",
        BlockIO: "0B / 12.3MB",
        PIDs: "42",
      }),
      "garbage line",
    ].join("\n");
    const { items, skipped } = parseStats(text);
    expect(skipped).toBe(1);
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({
      id: "abc123",
      name: "web",
      cpuPercent: 12.5,
      memoryPercent: 9.62,
      netRx: 1230,
      netTx: 4560,
      blockRead: 0,
      blockWrite: 12_300_000,
      pids: 42,
    });
    expect(items[0]!.memoryUsed).toBe(Math.round(1.5 * 1024 ** 3));
    expect(items[0]!.memoryLimit).toBe(Math.round(15.6 * 1024 ** 3));
  });

  it("parses a podman stats JSON array and derives memory percent", () => {
    const text = JSON.stringify([
      {
        ID: "pod111",
        Name: "podbox",
        CPUPerc: "0.00%",
        MemUsage: "10MiB / 100MiB",
        NetIO: "0B / 0B",
        BlockIO: "1kB / 2kB",
        PIDs: 7,
      },
    ]);
    const { items } = parseStats(text);
    expect(items[0]).toMatchObject({
      id: "pod111",
      memoryPercent: 10,
      netRx: 0,
      blockRead: 1000,
      blockWrite: 2000,
      pids: 7,
    });
  });
});

describe("parseImages / volumes / networks", () => {
  it("parses docker images lines", () => {
    const text = [
      JSON.stringify({
        ID: "sha256:aaa",
        Repository: "busybox",
        Tag: "1.36",
        Size: "4.24MB",
        CreatedAt: "2024-01-02 15:04:05 +0000 UTC",
      }),
      JSON.stringify({
        ID: "sha256:bbb",
        Repository: "<none>",
        Tag: "<none>",
        Size: "1kB",
      }),
      "broken",
    ].join("\n");
    const { items, skipped } = parseImages(text);
    expect(skipped).toBe(1);
    expect(items[0]).toMatchObject({
      id: "sha256:aaa",
      repository: "busybox",
      tag: "1.36",
      size: 4_240_000,
    });
    expect(items[1]).toMatchObject({ repository: "<none>", tag: "<none>" });
  });

  it("expands podman RepoTags and reads numeric sizes", () => {
    const text = JSON.stringify([
      {
        Id: "sha256:ccc",
        RepoTags: ["docker.io/library/busybox:1.36", "example.com/busybox:latest"],
        Created: 1700000000,
        Size: 4200000,
      },
    ]);
    const { items } = parseImages(text);
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      repository: "docker.io/library/busybox",
      tag: "1.36",
      size: 4200000,
    });
    expect(items[1]).toMatchObject({
      repository: "example.com/busybox",
      tag: "latest",
    });
  });

  it("parses volumes and networks in both shapes", () => {
    const vols = [
      JSON.stringify({
        Driver: "local",
        Mountpoint: "/var/lib/docker/volumes/v1/_data",
        Name: "v1",
        Scope: "local",
      }),
      "broken",
    ].join("\n");
    const v = parseVolumes(vols);
    expect(v.skipped).toBe(1);
    expect(v.items).toEqual([
      { name: "v1", driver: "local", mountpoint: "/var/lib/docker/volumes/v1/_data" },
    ]);

    const nets = JSON.stringify([
      { Id: "net1", Name: "bridge", Driver: "bridge", Scope: "local" },
      { ID: "net2", Name: "none", Driver: "null", Scope: "local" },
    ]);
    expect(parseNetworks(nets).items).toEqual([
      { id: "net1", name: "bridge", driver: "bridge", scope: "local" },
      { id: "net2", name: "none", driver: "null", scope: "local" },
    ]);
  });
});

describe("parseVersion / info / df / compose", () => {
  it("extracts versions from docker and podman shapes", () => {
    expect(
      parseVersion(
        JSON.stringify({ Version: "24.0.7", Server: { Version: "24.0.7" } }),
      ),
    ).toBe("24.0.7");
    expect(
      parseVersion(
        JSON.stringify({ Client: { Version: "4.9.3" }, Server: { Version: "4.9.3" } }),
      ),
    ).toBe("4.9.3");
    expect(parseVersion("{}")).toBeNull();
    expect(parseVersion("not json")).toBeNull();
    expect(parseVersion("")).toBeNull();
  });

  it("extracts info counts and tolerates podman info", () => {
    expect(
      parseSystemInfo(
        JSON.stringify({ Containers: 5, ContainersRunning: 2, Images: 9 }),
      ),
    ).toEqual({ containers: 5, containersRunning: 2, images: 9 });
    expect(parseSystemInfo(JSON.stringify({ host: { arch: "amd64" } }))).toEqual({});
    expect(parseSystemInfo("nope")).toEqual({});
  });

  it("summarises system df, excluding build cache from disk used", () => {
    const text = [
      JSON.stringify({
        Type: "Images",
        Total: 3,
        Active: 2,
        Size: "100MB",
        Reclaimable: "10MB",
      }),
      JSON.stringify({ Type: "Containers", Total: 5, Active: 2, Size: "2MB" }),
      JSON.stringify({ Type: "Volumes", Total: 4, Active: 1, Size: "50MB" }),
      JSON.stringify({ Type: "Build Cache", Total: 7, Active: 0, Size: "999MB" }),
    ].join("\n");
    expect(parseSystemDf(text)).toEqual({
      images: 3,
      containers: 5,
      volumes: 4,
      diskUsed: 152_000_000,
    });
    expect(parseSystemDf("")).toEqual({ diskUsed: 0 });
  });

  it("parses compose ls output", () => {
    const text = JSON.stringify([
      {
        Name: "webshop",
        Status: "running(2)",
        ConfigFiles: "/srv/webshop/docker-compose.yml",
      },
      { Name: "db", Status: "exited(1)", ConfigFiles: "/a.yml,/b.yml" },
      { Status: "running(1)" },
    ]);
    const { items, skipped } = parseComposeProjects(text);
    expect(skipped).toBe(1);
    expect(items).toEqual([
      {
        name: "webshop",
        status: "running(2)",
        configFiles: ["/srv/webshop/docker-compose.yml"],
      },
      { name: "db", status: "exited(1)", configFiles: ["/a.yml", "/b.yml"] },
    ]);
  });

  it("keeps a stopped compose project and reads N/A as no config files", () => {
    const text = JSON.stringify([
      { Name: "old", Status: "exited(2)", ConfigFiles: "N/A" },
    ]);
    expect(parseComposeProjects(text)).toEqual({
      items: [{ name: "old", status: "exited(2)", configFiles: [] }],
      skipped: 0,
    });
  });
});
