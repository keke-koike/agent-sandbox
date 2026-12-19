import { randomUUID } from "node:crypto";
import { createSocket } from "node:dgram";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, get } from "node:http";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { once } from "node:events";
import { Address4 } from "ip-address";
import { checkSbx, guest, guestArgs, names, PRIVATE_NETWORKS, sbx, spawnSbx } from "./sbx.ts";
import { resolvePath } from "./project.ts";

async function routedAddress(family: "udp4" | "udp6", destination: string): Promise<string> {
  const socket = createSocket(family);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("error", reject);
      socket.connect(9, destination, resolve);
    });
    return socket.address().address;
  } finally {
    socket.close();
  }
}

async function hostService(
  marker: string,
  address: string,
): Promise<{ server: Server; port: number }> {
  const server = createServer((_request, response) => response.end(marker));
  server.listen(0, address);
  await once(server, "listening");
  const bound = server.address();
  if (!bound || typeof bound === "string") {
    throw new Error("Host service did not bind");
  }
  return { server, port: bound.port };
}

async function readHttp(url: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const request = get(url, { agent: false, timeout: 5000 }, (response) => {
      if (response.statusCode !== 200) {
        response.resume();
        reject(new Error(`Host service returned ${response.statusCode}`));
        return;
      }
      response.setEncoding("utf8");
      let body = "";
      response.on("data", (chunk) => {
        body += chunk;
      });
      response.on("end", () => resolve(body));
      response.on("error", reject);
    });
    request.on("timeout", () => request.destroy(new Error("Host service timed out")));
    request.on("error", reject);
  });
}

async function asyncGuest(
  signal: AbortSignal,
  name: string,
  script: string,
  ...args: string[]
): Promise<void> {
  const child = spawnSbx(guestArgs(name, script, ...args), signal);
  const [status, exitSignal] = await once(child, "exit");
  if (status !== 0) {
    throw new Error(`Network probe failed: ${exitSignal ?? status}`);
  }
}

async function verifyHostAccess(signal: AbortSignal, name: string, marker: string): Promise<void> {
  const servers: Server[] = [];
  try {
    const loopback = await hostService(marker, "127.0.0.1");
    servers.push(loopback.server);
    const hostIp = await routedAddress("udp4", "192.0.2.1");
    const lan = await hostService(marker, hostIp);
    servers.push(lan.server);
    const urls = [`http://${hostIp}:${lan.port}/`];
    const rules = [`${hostIp}/32`];
    let ipv6: string | undefined;
    try {
      ipv6 = await routedAddress("udp6", "2001:db8::1");
    } catch {
      console.log("IPv6 host route unavailable; global IPv6 host access unverified");
    }
    if (ipv6) {
      const service = await hostService(marker, ipv6);
      servers.push(service.server);
      urls.push(`http://[${ipv6}]:${service.port}/`);
      rules.push(`${ipv6}/128`);
    }
    for (const url of urls) {
      if ((await readHttp(url)) !== marker) {
        throw new Error("Host LAN test service is unavailable");
      }
    }
    const url = `http://host.docker.internal:${loopback.port}/`;
    sbx(["policy", "allow", "network", "--sandbox", name, "--protocol", "tcp,udp", "**"]);
    await asyncGuest(signal, name, 'test "$(curl -fsS --max-time 10 "$1")" = "$2"', url, marker);
    const records = sbx(
      ["exec", "--no-progress", name, "getent", "ahostsv4", "host.docker.internal"],
      true,
    );
    if (!records) {
      throw new Error("Cannot resolve the synthetic host address");
    }
    const syntheticIp = new Address4(records.split(/\s+/)[0]).correctForm();
    sbx([
      "policy",
      "deny",
      "network",
      "--sandbox",
      name,
      [...PRIVATE_NETWORKS, ...rules, `${syntheticIp}/32`].join(","),
    ]);
    await asyncGuest(
      signal,
      name,
      `
      command -v curl >/dev/null
      for url in "$@"; do
        if curl -fsS --max-time 10 "$url" >/dev/null; then exit 1; fi
        if curl --noproxy '*' -fsS --max-time 10 "$url" >/dev/null; then exit 1; fi
      done
      curl -fsS --max-time 20 https://registry.npmjs.org/typescript >/dev/null
      curl -fsS --max-time 20 https://pypi.org/pypi/pip/json >/dev/null
    `,
      url,
      `http://127.0.0.1:${loopback.port}/`,
      `http://${syntheticIp}:${loopback.port}/`,
      `http://[::ffff:${syntheticIp}]:${loopback.port}/`,
      `http://[::1]:${loopback.port}/`,
      ...urls,
    );
    console.log("PASS: host control, denied HTTP paths, public registries");
  } finally {
    for (const server of servers) {
      server.close();
    }
  }
}

async function verifyOtherVm(
  signal: AbortSignal,
  source: string,
  target: string,
  workspace: string,
  marker: string,
): Promise<void> {
  writeFileSync(join(workspace, "fixture.txt"), marker);
  const port = "18765";
  // The shell kit supplies Python; use its standard HTTP server as a disposable guest service.
  const server = spawnSbx([
    "exec",
    "--no-progress",
    target,
    "python3",
    "-m",
    "http.server",
    port,
    "--bind",
    "0.0.0.0",
    "--directory",
    workspace,
  ]);
  const completion = once(server, "exit");
  // Observe a spawn failure immediately, even while the positive control runs.
  completion.catch(() => {});
  try {
    await asyncGuest(
      signal,
      target,
      `
      for i in 1 2 3 4 5 6 7 8 9 10; do
        if test "$(curl -fsS --max-time 2 "$1" 2>/dev/null)" = "$2"; then exit 0; fi
        sleep 1
      done
      exit 1
    `,
      `http://127.0.0.1:${port}/fixture.txt`,
      marker,
    );
    const address = sbx(
      [
        "exec",
        target,
        "python3",
        "-c",
        "import socket; s=socket.socket(socket.AF_INET,socket.SOCK_DGRAM); s.connect(('192.0.2.1',9)); print(s.getsockname()[0])",
      ],
      true,
    );
    const ip = new Address4(address).correctForm();
    await asyncGuest(
      signal,
      source,
      `
      if curl -fsS --max-time 5 "$1" >/dev/null; then exit 1; fi
      if curl --noproxy '*' -fsS --max-time 5 "$1" >/dev/null; then exit 1; fi
    `,
      `http://${ip}:${port}/fixture.txt`,
    );
    console.log("PASS: controlled service in separate VM is inaccessible");
  } finally {
    server.kill();
    const timer = setTimeout(() => server.kill("SIGKILL"), 15000);
    try {
      await completion;
    } finally {
      clearTimeout(timer);
    }
  }
}

async function disposable(
  name: string,
  workspace: string,
  action: () => Promise<void>,
): Promise<void> {
  if (names().has(name)) {
    throw new Error(`Sandbox already exists: ${name}`);
  }
  sbx([
    "create",
    "--name",
    name,
    "--cpus",
    "2",
    "--memory",
    "4g",
    "--skills",
    "off",
    "--static-mcp",
    "none",
    "shell",
    workspace,
  ]);
  try {
    await action();
  } finally {
    sbx(["rm", "--force", name]);
  }
}

export async function verifyNetwork(): Promise<void> {
  checkSbx();
  const nonce = randomUUID().replaceAll("-", "");
  const first = resolvePath(mkdtempSync(join(tmpdir(), "agent-network-probe-")));
  const second = resolvePath(mkdtempSync(join(tmpdir(), "agent-network-probe-")));
  const controller = new AbortController();
  const interrupt = () => controller.abort(new Error("Network verification interrupted"));
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  const name = `agent-probe-${nonce}-a`;
  const other = `agent-probe-${nonce}-b`;
  try {
    await disposable(name, first, async () => {
      guest(name, 'test -z "${SSH_AUTH_SOCK:-}"');
      await verifyHostAccess(controller.signal, name, nonce);
      controller.signal.throwIfAborted();
      sbx(["stop", name]);
      await disposable(other, second, () =>
        verifyOtherVm(controller.signal, name, other, second, nonce),
      );
    });
    controller.signal.throwIfAborted();
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", interrupt);
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
}
