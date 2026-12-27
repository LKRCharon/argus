/**
 * agentlink daemon CLI
 *
 *   agentlink init                生成/查看设备身份
 *   agentlink pair [--watch]      生成配对码，可在配对后进入 Host 监听
 *   agentlink probe <配对码>       模拟手机端加入并发送 echo 验证链路
 *   agentlink up                  常驻在线，等待已配对设备连接
 *   agentlink mesh status         查看 Mesh 配置与本机资源（不会输出私钥）
 *   agentlink mesh request ...    发送一个 typed Mesh 任务
 *   agentlink control             启动 Seoul 本地 Mesh Console
 *   agentlink peers               列出已配对设备
  agentlink rename <指纹> <名称>  重命名已配对设备
  agentlink forget <指纹>        移除已配对设备
 *
 * 环境变量：
 *   AGENTLINK_RELAY   relay 地址（默认 ws://127.0.0.1:8787/ws）
 *   AGENTLINK_HOME    配置目录（默认 ~/.agentlink）
 */

import { fingerprint } from "@agentlink/wire";
import { listPeers, loadOrCreateIdentity, renamePeer, removePeer } from "./store";
import { runAgent, runJoin, runPair, runProbe, runUp } from "./client";
import { runWatch } from "./watcher/serve";
import { runMeshApprove, runMeshGrant, runMeshRequest, runMeshResources, runMeshStatus } from "./mesh/cli";
import { MeshController } from "./control/controller";
import { startControlServer } from "./control/server";
import { DelegationService, createMarkSecSnapshot, startDelegationServer } from "./delegation";
import { runTailscaleCli } from "../../desktop-bridge/src/tailscale-up";

const [cmd, ...args] = process.argv.slice(2);

function usage(): void {
  console.log(`agentlink daemon

用法:
  agentlink init                生成/查看设备身份
  agentlink pair [--watch]      生成配对码，--watch 配对后直接进入 Host 监听
  agentlink join <NNNN-XXXXXX>  控制端加入配对码，只保存对端并退出
  agentlink probe <NNNN-XXXXXX> 模拟手机端加入并发送 echo
  agentlink up                  常驻在线，等待已配对设备连接
  agentlink tailscale [up|status|down] 零云服务器 Tailscale 一键模式（内置中继 + HTTPS）
  agentlink mesh status         查看 Mesh 配置与本机资源（不会输出私钥）
  agentlink mesh resources      查看已配对目标的资源与 runner 能力
  agentlink mesh grant ...       由本地资源所有者签发 grant
  agentlink mesh approve ...     由本地资源所有者签发 approval
  agentlink mesh request ...     发送一个 typed Mesh 任务
  agentlink control               启动 Seoul 本地 Mesh Console
  agentlink delegation serve      启动独立 MarkSec 委托网关与本地控制台
  agentlink delegation snapshot-marksec --source 路径 --cache 路径
  agentlink peers               列出已配对设备
  agentlink rename <指纹> <名称>  重命名已配对设备
  agentlink forget <指纹>        移除已配对设备

环境变量: AGENTLINK_RELAY, AGENTLINK_HOME`);
}

function flagValue(argv: string[], flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  switch (cmd) {
    case "init": {
      const id = loadOrCreateIdentity();
      console.log(`设备身份已就绪，指纹: ${fingerprint(id.publicKey)}`);
      break;
    }
    case "pair": {
      const watchAfterPair = args.includes("--watch");
      await runPair({
        json: args.includes("--json"),
        // The historical default keeps the echo service alive. A host instead
        // reconnects through runWatch so the real Codex bridge owns the channel.
        serve: !watchAfterPair && !args.includes("--no-serve"),
      });
      if (watchAfterPair) {
        const hookPort = flagValue(args, "--hook-port");
        await runWatch(hookPort ? { hookPort: Number(hookPort) } : {});
      }
      break;
    }
    case "probe": {
      const code = args[0];
      if (!code) {
        console.error("用法: agentlink probe <NNNN-XXXXXX>");
        process.exit(1);
      }
      await runProbe(code);
      break;
    }
    case "join": {
      const code = args[0];
      if (!code) {
        console.error("用法: agentlink join <NNNN-XXXXXX>");
        process.exit(1);
      }
      await runJoin(code);
      break;
    }
    case "up": {
      await runUp();
      break;
    }
    case "agent": {
      const name = args[0];
      if (name !== "qoder" && name !== "codex") {
        console.error("用法: agentlink agent <qoder|codex> [--prompt 文本] [--cwd 目录]");
        process.exit(1);
      }
      const prompt = flagValue(args, "--prompt");
      const cwd = flagValue(args, "--cwd") ?? process.cwd();
      const model = flagValue(args, "--model");
      await runAgent(name, { cwd, prompt, model });
      break;
    }
    case "watch": {
      const hookPort = flagValue(args, "--hook-port");
      await runWatch(hookPort ? { hookPort: Number(hookPort) } : {});
      break;
    }
    case "tailscale": {
      await runTailscaleCli(args);
      break;
    }
    case "control": {
      const controller = new MeshController({ relayUrl: process.env.AGENTLINK_RELAY });
      const server = await startControlServer(controller, { distDir: process.env.ARGUS_CONTROL_DIST });
      const stop = () => server.stop();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await new Promise(() => {});
      break;
    }
    case "delegation": {
      if (args[0] === "snapshot-marksec") {
        const sourceRoot = flagValue(args, "--source");
        const cacheRoot = flagValue(args, "--cache");
        if (!sourceRoot || !cacheRoot) {
          console.error("用法: agentlink delegation snapshot-marksec --source /path --cache /path");
          process.exit(1);
        }
        const result = createMarkSecSnapshot({ sourceRoot, cacheRoot });
        console.log(JSON.stringify({
          type: "marksec-snapshot",
          snapshot: result.snapshot,
          sha256: result.sha256,
          files: result.files,
          bytes: result.bytes,
          createdAt: result.createdAt,
        }));
        break;
      }
      if (args[0] !== "serve") {
        console.error("用法: agentlink delegation <serve|snapshot-marksec>");
        process.exit(1);
      }
      const service = new DelegationService();
      const server = startDelegationServer(service, {
        distDir: process.env.ARGUS_DELEGATION_DIST,
      });
      const stop = () => server.stop();
      process.once("SIGINT", stop);
      process.once("SIGTERM", stop);
      await new Promise(() => {});
      break;
    }
    case "mesh": {
      const subcommand = args[0];
      const subargs = args.slice(1);
      if (subcommand === "status") {
        runMeshStatus(subargs);
      } else if (subcommand === "resources") {
        await runMeshResources(subargs);
      } else if (subcommand === "grant") {
        runMeshGrant(subargs);
      } else if (subcommand === "approve") {
        runMeshApprove(subargs);
      } else if (subcommand === "request") {
        await runMeshRequest(subargs);
      } else {
        console.error("用法: agentlink mesh <status|resources|grant|approve|request> ...");
        process.exit(1);
      }
      break;
    }
    case "rename": {
      const positional = args.filter((a) => !a.startsWith("--"));
      const [fp, ...nameParts] = positional;
      const name = nameParts.join(" ");
      if (!fp || !name) {
        console.error("用法: agentlink rename <指纹> <新名称>");
        process.exit(1);
      }
      const ok = renamePeer(fp, name);
      if (args.includes("--json") || process.env.AGENTLINK_JSON) {
        process.stdout.write(JSON.stringify({ type: ok ? "renamed" : "error", fingerprint: fp, deviceName: name }) + "\n");
      } else {
        console.log(ok ? `已重命名为 ${name}` : `未找到设备 ${fp}`);
      }
      if (!ok) process.exit(1);
      break;
    }
    case "forget": {
      const fp = args.filter((a) => !a.startsWith("--"))[0];
      if (!fp) {
        console.error("用法: agentlink forget <指纹>");
        process.exit(1);
      }
      const ok = removePeer(fp);
      if (args.includes("--json") || process.env.AGENTLINK_JSON) {
        process.stdout.write(JSON.stringify({ type: ok ? "forgotten" : "error", fingerprint: fp }) + "\n");
      } else {
        console.log(ok ? `已移除设备 ${fp}` : `未找到设备 ${fp}`);
      }
      if (!ok) process.exit(1);
      break;
    }
    case "peers": {
      const peers = Object.values(listPeers());
      if (args.includes("--json")) {
        process.stdout.write(JSON.stringify({ type: "peers", peers }) + "\n");
        break;
      }
      if (peers.length === 0) {
        console.log("尚未配对任何设备");
      } else {
        for (const p of peers) {
          console.log(`${p.deviceName} (${p.platform})  [${p.fingerprint}]  配对于 ${new Date(p.pairedAt).toLocaleString()}`);
        }
      }
      break;
    }
    default:
      usage();
      if (cmd) process.exit(1);
  }
}

main().catch((e) => {
  console.error(`错误: ${e?.message ?? e}`);
  process.exit(1);
});
