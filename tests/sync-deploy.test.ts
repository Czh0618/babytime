import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { copyFile, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

/** 与 scripts/deploy.sh 用的是同一份清单。 */
const files = execFileSync(process.execPath, ["scripts/sync-files.ts"], { encoding: "utf8" })
  .trim()
  .split("\n");

test("同步服务的部署清单只有服务端和只读查询用到的领域代码", () => {
  for (const needed of ["server/sync.ts", "server/mcp.ts", "src/domain/agent-tools.ts"])
    assert.ok(files.includes(needed), needed);
  for (const file of files) assert.match(file, /^(server|src\/domain|src\/data)\/[\w.-]+\.ts$/, file);
  // 只读服务不该带上修改记录、解析口述、界面状态这些代码。
  assert.deepEqual(files.filter((file) => /agent-edit|records|voice-parser|workspace|\/lib\//.test(file)), []);
});

test("按清单拷出去的目录不依赖仓库里别的文件：能启动，健康检查与 MCP 都能回答", async () => {
  // macOS 的临时目录是符号链接，入口文件靠比较真实路径判断自己是不是被直接运行。
  const dir = await mkdtemp(join(await realpath(tmpdir()), "babytime-sync-"));
  const port = await new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });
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
      BABYTIME_SYNC_KEY: "k".repeat(40),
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
