import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { collectSyncFiles } from "../scripts/sync-files.ts";

const files = execFileSync(process.execPath, ["scripts/sync-files.ts"], { encoding: "utf8" })
  .trim()
  .split("\n");

test("同步服务的部署清单只含服务端、Bot、领域与数据代码，MCP 独立闭包仍保持只读最小集", () => {
  for (const needed of ["server/sync.ts", "server/mcp.ts", "server/bot/runtime.ts", "src/domain/agent-tools.ts",
    "server/observations/routes.ts", "server/bot/delivery.ts", "server/bot/report-refresh.ts", "src/domain/sound-events.ts"]) {
    assert.ok(files.includes(needed), needed);
  }
  for (const file of files) {
    assert.match(file, /^(server(?:\/(?:bot|observations))?|src\/domain|src\/data)\/[\w.-]+\.ts$/, file);
  }
  assert.deepEqual(files.filter((file) => /\/lib\/|workspace/.test(file)), []);

  const mcpFiles = collectSyncFiles("server/mcp.ts");
  assert.deepEqual(
    mcpFiles.filter((file) => /server\/bot|agent-edit|records|voice-parser|workspace|\/lib\//.test(file)),
    [],
  );
});

test("按清单拷出去的目录不依赖仓库里别的文件：能启动，健康检查、MCP 与 Bot 状态接口都能回答", async () => {
  const dir = await mkdtemp(join(await realpath(tmpdir()), "babytime-sync-"));
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
  const key = "k".repeat(40);
  const token = "m".repeat(40);
  for (const file of files) {
    await mkdir(dirname(join(dir, file)), { recursive: true });
    await copyFile(file, join(dir, file));
  }
  const child = spawn(process.execPath, [join(dir, "server/sync.ts")], {
    env: {
      PATH: process.env.PATH,
      BABYTIME_SYNC_DB: join(dir, "sync.db"),
      BABYTIME_MEDIA_DIR: join(dir, "media"),
      BABYTIME_SYNC_KEY: key,
      BABYTIME_MCP_TOKEN: token,
      BABYTIME_SYNC_ALLOW_HTTP: "1",
      BABYTIME_SYNC_PORT: String(port),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  try {
    await new Promise<void>((resolve, reject) => {
      let output = "";
      const seen = (chunk: Buffer) => {
        output += chunk;
        if (output.includes("listening")) resolve();
      };
      child.stdout.on("data", seen);
      child.stderr.on("data", seen);
      child.once("exit", (code) => reject(new Error(`同步服务没有启动（退出码 ${code}）：${output}`)));
      setTimeout(() => reject(new Error(`同步服务 10 秒内没有就绪：${output}`)), 10_000).unref();
    });
    const base = `http://127.0.0.1:${port}`;
    assert.equal(((await (await fetch(`${base}/sync/health`)).json()) as { ok: boolean }).ok, true);
    const botStatus = await fetch(`${base}/sync/bot/status`, {
      headers: { authorization: `Bearer ${key}` },
    });
    assert.equal(botStatus.status, 200);
    assert.equal(((await botStatus.json()) as { ok: boolean }).ok, true);
    const rpc = async (method: string, params?: unknown) => {
      const response = await fetch(`${base}/sync/mcp`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      });
      return ((await response.json()) as { result: Record<string, any> }).result;
    };
    assert.equal((await rpc("tools/list")).tools.length, 3);
    const stats = await rpc("tools/call", { name: "daily_stats", arguments: { days: 1 } });
    assert.equal(stats.isError, false);
    assert.equal(JSON.parse(stats.content[0].text).days.length, 1);
  } finally {
    child.kill();
    await rm(dir, { recursive: true, force: true });
  }
});
