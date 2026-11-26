// BabyTime 只读 MCP 端点的协议层（P10.3）：把一条 JSON-RPC 消息变成一个 HTTP 回复，不碰网络、鉴权和数据库。
// 同时接新版（2026-07-28：无状态，每个请求自带版本）和旧版（initialize 握手）客户端。设计见 docs/PLAN-P10-agent.md。
import type { BabyProfile, GrowthEntry } from "../src/types.ts";
import { ageOn } from "../src/domain/age.ts";
import { AGENT_TOOLS, executeAgentTool } from "../src/domain/agent-tools.ts";
import { localDate } from "../src/domain/date.ts";

export const MCP_MODERN = "2026-07-28";
export const MCP_LEGACY = ["2025-11-25", "2025-06-18", "2025-03-26"];
const MCP_VERSIONS = [MCP_MODERN, ...MCP_LEGACY];
const META = "io.modelcontextprotocol/";
const SERVER = { name: "babytime", version: "1.0.0" };
const INSTRUCTIONS =
  "BabyTime 家庭照护记录，只读。时间是家庭所在时区的本地时间；结果只有时间和数量，没有备注、姓名和生日。要合计或看趋势用 daily_stats，有不止一个宝宝时先调用 list_profiles。";
/** 工具清单只在重新部署时才变。 */
const CACHE = { ttlMs: 60 * 60 * 1000, cacheScope: "public" };

type Row = Record<string, unknown>;
export interface McpData {
  profiles: BabyProfile[];
  entries: GrowthEntry[];
}
export interface McpReply {
  status: number;
  body?: unknown;
}

const record = (value: unknown): Row =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Row) : {};

const READ_ONLY = { readOnlyHint: true };
const TOOLS = [
  ...AGENT_TOOLS.map(({ function: tool }) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: {
      ...tool.parameters,
      properties: {
        ...record(tool.parameters.properties),
        profileId: { type: "string", description: "list_profiles 返回的宝宝 id；不传就是第一个宝宝" },
      },
    },
    annotations: READ_ONLY,
  })),
  {
    name: "list_profiles",
    description: "列出这个家庭的宝宝：id、序号和月龄，不含姓名和生日。有不止一个宝宝时先调用它。",
    inputSchema: { type: "object", additionalProperties: false },
    annotations: READ_ONLY,
  },
];

function callTool(name: string, args: Row, data: McpData, now: Date) {
  const months = (profile: BabyProfile) => {
    const age = ageOn(profile.birthDate, localDate(now));
    return age.valid ? age.months : undefined;
  };
  if (name === "list_profiles")
    return {
      text: JSON.stringify({
        profiles: data.profiles.map((profile, index) => ({
          id: profile.id, label: `宝宝 ${index + 1}`, ageMonths: months(profile),
        })),
      }),
      isError: false,
    };
  const profile =
    args.profileId === undefined
      ? data.profiles[0]
      : data.profiles.find((item) => item.id === args.profileId);
  if (args.profileId !== undefined && !profile)
    return { text: JSON.stringify({ error: "没有这个 profileId，先调用 list_profiles。" }), isError: true };
  const outcome = executeAgentTool(name, args, {
    // 迁移前的旧记录没有 babyId，算作唯一那个宝宝的（与界面的筛法一致）。
    entries: profile
      ? data.entries.filter((entry) => !entry.babyId || entry.babyId === profile.id)
      : data.entries,
    now,
    ageMonths: profile && months(profile),
    refs: new Map(),
  });
  return { text: outcome.result, isError: Boolean(outcome.failed) };
}

/** 规范要求：Mcp-Name 里不能直接放进请求头的值用 =?base64?…?= 包着，比对前先解开。 */
function decoded(value?: string) {
  const match = /^=\?base64\?(.*)\?=$/.exec(value ?? "");
  return match ? Buffer.from(match[1]!, "base64").toString("utf8") : value;
}

export function handleMcp(
  headers: Record<string, string | string[] | undefined>,
  message: Row,
  load: () => McpData,
  now = new Date(),
): McpReply {
  const { id, method } = message;
  const fail = (status: number, code: number, text: string, data?: unknown): McpReply => ({
    status,
    body: {
      jsonrpc: "2.0",
      ...(typeof id === "string" || typeof id === "number" ? { id } : {}),
      error: { code, message: text, ...(data === undefined ? {} : { data }) },
    },
  });
  const result = (value: Row): McpReply => ({ status: 200, body: { jsonrpc: "2.0", id, result: value } });

  if (message.jsonrpc !== "2.0") return fail(400, -32600, "Invalid Request");
  // 通知和旧版客户端回给服务端的响应都不需要回答。
  if (id === undefined && (typeof method === "string" || "result" in message || "error" in message))
    return { status: 202 };
  if (typeof method !== "string" || (typeof id !== "string" && typeof id !== "number"))
    return fail(400, -32600, "Invalid Request");

  const params = record(message.params);
  if (method === "initialize")
    return result({
      protocolVersion: MCP_LEGACY.includes(params.protocolVersion as string)
        ? params.protocolVersion
        : MCP_LEGACY[0],
      capabilities: { tools: {} },
      serverInfo: SERVER,
      instructions: INSTRUCTIONS,
    });

  const header = (name: string) => {
    const value = headers[name];
    return Array.isArray(value) ? value[0] : value;
  };
  const meta = record(params._meta);
  const bodyVersion = meta[`${META}protocolVersion`];
  const headerVersion = header("mcp-protocol-version");
  // 2025-06-18 之前的客户端不带版本头，规范要求按 2025-03-26 处理。
  const version = bodyVersion ?? headerVersion ?? MCP_LEGACY.at(-1);
  if (!MCP_VERSIONS.includes(version as string))
    return fail(400, -32022, "Unsupported protocol version", { supported: MCP_VERSIONS, requested: version });
  const modern = version === MCP_MODERN;
  if (modern) {
    const capabilities = meta[`${META}clientCapabilities`];
    if (typeof bodyVersion !== "string" || capabilities === null || typeof capabilities !== "object")
      return fail(400, -32602, "Invalid params: _meta needs protocolVersion and clientCapabilities");
    if (headerVersion !== bodyVersion) return fail(400, -32020, "Header mismatch: MCP-Protocol-Version");
    if (header("mcp-method") !== method) return fail(400, -32020, "Header mismatch: Mcp-Method");
    if (method === "tools/call" && decoded(header("mcp-name")) !== params.name)
      return fail(400, -32020, "Header mismatch: Mcp-Name");
  }
  const done = (value: Row) =>
    result(modern ? { resultType: "complete", ...value, _meta: { [`${META}serverInfo`]: SERVER } } : value);
  const cache = modern ? CACHE : {};

  if (modern && method === "server/discover")
    return done({ supportedVersions: MCP_VERSIONS, capabilities: { tools: {} }, instructions: INSTRUCTIONS, ...cache });
  if (!modern && method === "ping") return done({});
  if (method === "tools/list") return done({ tools: TOOLS, ...cache });
  if (method === "tools/call") {
    if (!TOOLS.some((tool) => tool.name === params.name))
      return fail(200, -32602, `Unknown tool: ${String(params.name).slice(0, 128)}`);
    const { text, isError } = callTool(params.name as string, record(params.arguments), load(), now);
    return done({ content: [{ type: "text", text }], isError });
  }
  return fail(modern ? 404 : 200, -32601, "Method not found");
}
