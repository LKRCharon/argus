import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DeviceReplyAssembler,
  PairingSession,
  SecureChannel,
  deriveChanToken,
  deriveLongTermKey,
  dh,
  fingerprint,
  generateKeyPair,
  parsePairCode,
} from "@agentlink/wire";
import { WsConn } from "../../daemon/src/client";
import { CollaborationClient } from "../src/collaboration-client";
import { CollaborationStore } from "../src/collaboration-store";
import {
  isTrustedTailscaleHost,
  normalizeTailscaleHost,
  sameOrigin,
  validLocalHost,
  verifiedTailscaleOwner,
} from "../src/security";
import { startDesktopServer, type RunningDesktopServer } from "../src/server";
import {
  buildTailscaleCollabSnippet,
  buildTailscaleUrls,
  ensureTailscaleServe,
  grantPeerCapabilities,
  inspectTailscaleStatus,
  readCapabilitiesFile,
  stopTailscaleServe,
  type TailscaleExec,
} from "../src/tailscale";
import { startTailscaleSession, type RunningTailscaleSession } from "../src/tailscale-up";

const tempDirs: string[] = [];
const runningServers: RunningDesktopServer[] = [];
const runningSessions: RunningTailscaleSession[] = [];
const prevHome = process.env.AGENTLINK_HOME;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const session of runningSessions.splice(0)) {
    await session.close();
  }
  for (const srv of runningServers.splice(0)) {
    await srv.close();
  }
  if (prevHome === undefined) delete process.env.AGENTLINK_HOME;
  else process.env.AGENTLINK_HOME = prevHome;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Tailscale security helpers", () => {
  test("validates and canonicalizes Tailscale MagicDNS hosts strictly", () => {
    expect(normalizeTailscaleHost("My-Mac.Tail1234.ts.net.")).toBe("my-mac.tail1234.ts.net");
    expect(normalizeTailscaleHost("my-mac.tail1234.ts.net:443")).toBe("my-mac.tail1234.ts.net");
    expect(normalizeTailscaleHost("my-mac.tail1234.ts.net:8443")).toBe("my-mac.tail1234.ts.net:8443");

    expect(normalizeTailscaleHost("ts.net")).toBeNull();
    expect(normalizeTailscaleHost("tail1234.ts.net")).toBeNull();
    expect(normalizeTailscaleHost("*.tail1234.ts.net")).toBeNull();
    expect(normalizeTailscaleHost("evil.example.com")).toBeNull();
    expect(normalizeTailscaleHost("my-mac.tail1234.ts.net:80")).toBeNull();
    expect(normalizeTailscaleHost("my-mac.tail1234.ts.net/path")).toBeNull();
    expect(normalizeTailscaleHost("user@my-mac.tail1234.ts.net")).toBeNull();
  });

  test("enforces HTTPS-only sameOrigin and owner header on Tailscale hosts", () => {
    const trusted = "my-mac.tail1234.ts.net";
    expect(validLocalHost(trusted, 18943, trusted)).toBe(true);
    expect(validLocalHost(`${trusted}:443`, 18943, trusted)).toBe(true);
    expect(validLocalHost("other-mac.tail1234.ts.net", 18943, trusted)).toBe(false);
    expect(isTrustedTailscaleHost(trusted, null)).toBe(false);

    expect(sameOrigin(new Request("http://127.0.0.1:18943/api/input", {
      headers: { host: trusted, origin: `https://${trusted}` },
    }), trusted)).toBe(true);
    expect(sameOrigin(new Request("http://127.0.0.1:18943/api/input", {
      headers: { host: trusted, origin: `http://${trusted}` },
    }), trusted)).toBe(false);

    expect(verifiedTailscaleOwner(new Request("http://127.0.0.1/", {
      headers: { "Tailscale-User-Login": "Alice@Example.com" },
    }), "alice@example.com")).toBe(true);
    expect(verifiedTailscaleOwner(new Request("http://127.0.0.1/", {
      headers: { "Tailscale-User-Login": "bob@example.com" },
    }), "alice@example.com")).toBe(false);
    expect(verifiedTailscaleOwner(new Request("http://127.0.0.1/"), "alice@example.com")).toBe(false);
  });
});

describe("Tailscale CLI discovery & Serve manager", () => {
  test("parses tailscale status --json including owner login and online peers", () => {
    const fakeExec: TailscaleExec = (_bin, args) => {
      if (args[0] === "status") {
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            BackendState: "Running",
            Self: {
              HostName: "kairong-mac",
              DNSName: "kairong-mac.tail999.ts.net.",
              TailscaleIPs: ["100.64.0.10", "fd7a:115c::10"],
              UserID: 42,
            },
            User: {
              "42": { LoginName: "kairong@github" },
            },
            Peer: {
              "peer-1": {
                HostName: "work-win",
                DNSName: "work-win.tail999.ts.net.",
                OS: "windows",
                TailscaleIPs: ["100.64.0.20"],
                Online: true,
              },
              "peer-2": {
                HostName: "phone",
                DNSName: "phone.tail999.ts.net.",
                OS: "android",
                TailscaleIPs: ["100.64.0.30"],
                Online: true,
              },
            },
          }),
        };
      }
      return { status: 1, stdout: "", stderr: "unexpected" };
    };

    const status = inspectTailscaleStatus({ binary: "/fake/tailscale", exec: fakeExec });
    expect(status.installed).toBe(true);
    expect(status.running).toBe(true);
    expect(status.dnsName).toBe("kairong-mac.tail999.ts.net");
    expect(status.selfLogin).toBe("kairong@github");
    expect(status.ipv4).toBe("100.64.0.10");
    expect(status.peers).toHaveLength(2);

    const snippet = buildTailscaleCollabSnippet(
      { hostName: status.selfHostName, dnsName: status.dnsName },
      status.peers,
    );
    expect(snippet).toEqual([
      { id: "kairong-mac", name: "kairong-mac", upstream: "https://kairong-mac.tail999.ts.net" },
      { id: "work-win", name: "work-win", upstream: "https://work-win.tail999.ts.net" },
    ]);

    const urls = buildTailscaleUrls(status.dnsName!, 443, "1234-ABCDEF");
    expect(urls.origin).toBe("https://kairong-mac.tail999.ts.net");
    expect(urls.relayUrl).toBe("wss://kairong-mac.tail999.ts.net/ws");
    expect(urls.androidPairUri).toBe("argus://pair?code=1234-ABCDEF&relay=wss%3A%2F%2Fkairong-mac.tail999.ts.net%2Fws");
  });

  test("ensureTailscaleServe is idempotent and refuses to overwrite conflicting ports", () => {
    const calls: string[][] = [];
    const execConflict: TailscaleExec = (_bin, args) => {
      calls.push(args);
      if (args[0] === "serve" && args[1] === "status") {
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            Web: {
              "my-mac.tail999.ts.net:443": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } },
              },
            },
          }),
        };
      }
      return { status: 0, stdout: "", stderr: "" };
    };

    expect(() => ensureTailscaleServe({
      binary: "/fake/tailscale",
      dnsName: "my-mac.tail999.ts.net",
      localPort: 18943,
      httpsPort: 443,
      exec: execConflict,
    })).toThrow("--https-port 8443");

    // Different HTTPS port succeeds without touching 443
    const ok = ensureTailscaleServe({
      binary: "/fake/tailscale",
      dnsName: "my-mac.tail999.ts.net",
      localPort: 18943,
      httpsPort: 8443,
      exec: execConflict,
    });
    expect(ok).toMatchObject({ configured: true, alreadyConfigured: false, host: "my-mac.tail999.ts.net:8443" });
    expect(calls[calls.length - 1]).toEqual(["serve", "--bg", "--https=8443", "http://127.0.0.1:18943"]);

    // Exact match is idempotent
    const execExisting: TailscaleExec = (_bin, args) => {
      if (args[0] === "serve" && args[1] === "status") {
        return {
          status: 0,
          stderr: "",
          stdout: JSON.stringify({
            Web: {
              "my-mac.tail999.ts.net:443": {
                Handlers: { "/": { Proxy: "http://127.0.0.1:18943" } },
              },
            },
          }),
        };
      }
      throw new Error("should not call serve --bg again");
    };
    expect(ensureTailscaleServe({
      binary: "/fake/tailscale",
      dnsName: "my-mac.tail999.ts.net",
      localPort: 18943,
      httpsPort: 443,
      exec: execExisting,
    })).toMatchObject({ configured: true, alreadyConfigured: true });

    const stopped = stopTailscaleServe({
      binary: "/fake/tailscale",
      httpsPort: 8443,
      exec: (_bin, args) => {
        expect(args).toEqual(["serve", "--https=8443", "off"]);
        return { status: 0, stdout: "", stderr: "" };
      },
    });
    expect(stopped.ok).toBe(true);
  });

  test("grantPeerCapabilities atomically persists and preserves existing peers", () => {
    const dir = makeTempDir("argus-ts-caps-");
    const capPath = join(dir, "desktop-capabilities.json");
    expect(readCapabilitiesFile(capPath)).toEqual({ peers: {}, appView: false });
    expect(existsSync(capPath)).toBe(false);
    const first = grantPeerCapabilities(capPath, "PEER-ONE");
    expect(first.peers["PEER-ONE"]).toEqual(["desktop.read", "desktop.control", "desktop.approve"]);
    const second = grantPeerCapabilities(capPath, "PEER-TWO", { appView: true });
    expect(second.peers["PEER-ONE"]).toEqual(["desktop.read", "desktop.control", "desktop.approve"]);
    expect(second.peers["PEER-TWO"]).toEqual(["desktop.read", "desktop.control", "desktop.approve", "view.read", "view.control"]);
    expect(JSON.parse(readFileSync(capPath, "utf8")).appView).toBe(true);
  });
});

describe("Unified DesktopServer with Tailscale host guard & embedded relay", () => {
  test("default Tailscale mode redirects / to ?transport=paired, blocks direct /api/*, and serves /ws", async () => {
    const dataRoot = makeTempDir("argus-ts-srv-");
    const srv = startDesktopServer({
      port: 0,
      dataRoot,
      tailscaleHost: "my-mac.tail999.ts.net",
      tailscaleDirectWeb: false,
      embedRelay: true,
      disableTelegram: true,
    });
    runningServers.push(srv);

    // Loopback /api/status works as always
    const localRes = await fetch(`http://127.0.0.1:${srv.port}/api/status`);
    expect(localRes.status).toBe(200);

    // Foreign Host rejected
    const foreignRes = await fetch(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { Host: "evil.example.com" },
    });
    expect(foreignRes.status).toBe(403);

    // Tailscale Host: / redirects to /?transport=paired
    const rootRes = await fetch(`http://127.0.0.1:${srv.port}/`, {
      headers: { Host: "my-mac.tail999.ts.net" },
      redirect: "manual",
    });
    expect(rootRes.status).toBe(302);
    expect(rootRes.headers.get("location")).toBe("/?transport=paired");

    // Tailscale Host: direct /api/status blocked in default E2EE paired mode
    const apiRes = await fetch(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { Host: "my-mac.tail999.ts.net" },
    });
    expect(apiRes.status).toBe(403);

    // Health endpoint reports embedded relay stats
    const healthRes = await fetch(`http://127.0.0.1:${srv.port}/health`, {
      headers: { Host: "my-mac.tail999.ts.net" },
    });
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json() as any;
    expect(health.ok).toBe(true);
    expect(health.relay).toBeTruthy();
  });

  test("direct-web mode enforces Tailscale-User-Login + HTTPS sameOrigin", async () => {
    const dataRoot = makeTempDir("argus-ts-direct-");
    const srv = startDesktopServer({
      port: 0,
      dataRoot,
      tailscaleHost: "my-mac.tail999.ts.net",
      tailscaleDirectWeb: true,
      tailscaleOwnerLogin: "kairong@github",
      embedRelay: true,
      disableTelegram: true,
    });
    runningServers.push(srv);

    // Missing or wrong Tailscale-User-Login rejected
    expect((await fetch(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { Host: "my-mac.tail999.ts.net" },
    })).status).toBe(403);
    expect((await fetch(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { Host: "my-mac.tail999.ts.net", "Tailscale-User-Login": "intruder@github" },
    })).status).toBe(403);

    // Matching owner login succeeds
    const okRes = await fetch(`http://127.0.0.1:${srv.port}/api/status`, {
      headers: { Host: "my-mac.tail999.ts.net", "Tailscale-User-Login": "kairong@github" },
    });
    expect(okRes.status).toBe(200);

    // POST requires https:// Origin + X-Argus-Token + matching owner login
    const sessRes = await fetch(`http://127.0.0.1:${srv.port}/api/session`, {
      headers: { Host: "my-mac.tail999.ts.net", "Tailscale-User-Login": "kairong@github" },
    });
    const { token } = await sessRes.json() as { token: string };

    // HTTP origin rejected
    const httpOriginRes = await fetch(`http://127.0.0.1:${srv.port}/api/alerts/action`, {
      method: "POST",
      headers: {
        Host: "my-mac.tail999.ts.net",
        Origin: "http://my-mac.tail999.ts.net",
        "Tailscale-User-Login": "kairong@github",
        "X-Argus-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dismiss: true, alertId: "missing" }),
    });
    expect(httpOriginRes.status).toBe(403);

    // HTTPS origin accepted
    const httpsOriginRes = await fetch(`http://127.0.0.1:${srv.port}/api/alerts/action`, {
      method: "POST",
      headers: {
        Host: "my-mac.tail999.ts.net",
        Origin: "https://my-mac.tail999.ts.net",
        "Tailscale-User-Login": "kairong@github",
        "X-Argus-Token": token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ dismiss: true, alertId: "missing" }),
    });
    expect(httpsOriginRes.status).toBe(200);
  });

  test("CollaborationClient accepts Tailscale HTTPS upstreams and rejects non-Tailscale remote URLs", async () => {
    const dir = makeTempDir("argus-ts-collab-");
    const store = new CollaborationStore(join(dir, "collab.sqlite"));
    try {
      expect(() => new CollaborationClient(
        [{ id: "evil", name: "Evil", upstream: "https://evil.example.com" }],
        store,
      )).toThrow();
      expect(() => new CollaborationClient(
        [{ id: "http-ts", name: "Insecure", upstream: "http://win-pc.tail999.ts.net" }],
        store,
      )).toThrow();

      const client = new CollaborationClient(
        [{ id: "win", name: "Windows", upstream: "https://win-pc.tail999.ts.net" }],
        store,
        async (url) => {
          expect(url.href).toBe("https://win-pc.tail999.ts.net/api/status");
          return Response.json({ desktopConnected: true, platform: "win32" });
        },
      );
      const devices = await client.listDevices();
      expect(devices).toEqual([{ id: "win", name: "Windows", connected: true, platform: "win32" }]);
    } finally {
      store.close();
    }
  });

  test("zero-VPS startTailscaleSession pairs a peer over embedded /ws, auto-grants capabilities, and serves live RPC", async () => {
    const home = makeTempDir("argus-ts-home-");
    const dataRoot = makeTempDir("argus-ts-data-");
    process.env.AGENTLINK_HOME = home;

    let capturedCode = "";
    let resolveCode!: (code: string) => void;
    const codeReady = new Promise<string>((resolve) => { resolveCode = resolve; });

    const session = await startTailscaleSession({
      port: 0,
      httpsPort: 443,
      noServe: true,
      hostOverride: "my-mac.tail999.ts.net",
      pair: true,
      disableTelegram: true,
      dataRoot,
      capabilitiesPath: join(home, "desktop-capabilities.json"),
      onBanner: (lines) => {
        const line = lines.find((l) => l.includes("配对码"));
        const match = line?.match(/(\d{4}-[A-Z0-9]{6})/);
        if (match?.[1]) {
          capturedCode = match[1];
          resolveCode(capturedCode);
        }
      },
    });
    runningSessions.push(session);

    const codeDisplay = await codeReady;
    const parsed = parsePairCode(codeDisplay);
    expect(parsed).toBeTruthy();

    // Simulate a remote browser/Android client pairing over the embedded relay /ws
    const clientIdentity = generateKeyPair();
    const clientFp = fingerprint(clientIdentity.publicKey);
    const pairConn = await WsConn.connect(session.localRelayUrl);
    try {
      pairConn.send({ op: "join-pair", nameplate: parsed!.nameplate });
      const joined = await pairConn.wait((m) => m.op === "pair-joined");
      expect(joined.role).toBe("B");

      const pairing = new PairingSession({
        role: "B",
        secret: parsed!.secret,
        identity: clientIdentity,
        device: { name: "Test Android", platform: "android" },
      });

      let pairResult: any;
      while (!pairResult) {
        const msg = await pairConn.wait((m) => m.op === "pair-data", 10_000);
        const { replies, result } = await pairing.handle(msg.data);
        for (const r of replies) pairConn.send({ op: "pair-data", data: r });
        if (result) pairResult = result;
      }

      // Host automatically grants capabilities and attaches the peer live — no restart!
      const longTermKey = deriveLongTermKey(dh(clientIdentity.secretKey, pairResult.peerIdentityPub));
      const chanConn = await WsConn.connect(session.localRelayUrl);
      try {
        chanConn.send({ op: "join-chan", token: deriveChanToken(longTermKey), endpoint: "android" });
        await chanConn.wait((m) => m.op === "chan-joined");
        const chan = new SecureChannel(longTermKey);
        const assembler = new DeviceReplyAssembler();
        const receive = async (timeoutMs = 10_000) => {
          for (;;) {
            const frame = await chanConn.wait((m) => m.op === "chan-data", timeoutMs);
            const payload = await chan.open<any>(frame.data.enc);
            if (payload.kind !== "device-chunk") return payload;
            const assembled = assembler.accept(payload);
            if (assembled) return assembled;
          }
        };

        // Relay buffers non-online frames until the host attaches and joins the channel.
        chanConn.send({
          op: "chan-data",
          data: {
            enc: await chan.seal({
              kind: "device-hello",
              v: 1,
              nonce: randomUUID(),
              requester: clientFp,
              target: pairResult.peerFingerprint,
            }),
          },
        });
        const ready = await receive();
        expect(ready.kind).toBe("device-ready");
        expect(ready.capabilities).toContain("desktop.read");
        expect(ready.capabilities).toContain("desktop.control");
        expect(ready.capabilities).toContain("desktop.approve");

        // Send a real typed RPC: desktop.status
        const requestId = randomUUID();
        chanConn.send({
          op: "chan-data",
          data: {
            enc: await chan.seal({
              kind: "device-request",
              v: 1,
              requestId,
              requester: clientFp,
              target: pairResult.peerFingerprint,
              session: ready.session,
              capability: "desktop.read",
              operation: "desktop.status",
              params: {},
              deadlineAt: Date.now() + 8_000,
            }),
          },
        });
        const reply = await receive();
        expect(reply.kind).toBe("device-reply");
        expect(reply.requestId).toBe(requestId);
        expect(reply.result?.transport).toBe("paired-e2ee");
        expect(reply.result?.streaming).toBe(true);
        expect(reply.result?.platform).toBe(process.platform);
      } finally {
        chanConn.close();
      }
    } finally {
      pairConn.close();
    }
  });
});
