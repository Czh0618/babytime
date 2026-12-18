# AGENTS.md

## 常用命令

- `npm run check`：类型检查
- `npm test`：全量测试（`node --test tests/*.test.ts`）
- `npm run build`：类型检查并生产构建
- `npm run dev`：本地开发服务器

## 硬约束

- 联网出口仅 `src/lib/ai-service.ts`、`src/lib/sync-service.ts`、`src/lib/media-sync.ts`，由 `tests/productize.test.ts` 守卫，新增出口须同步 `docs/PRIVACY.md`。
- 备份与工作区数据严格校验入口为 `src/domain/workspace-schema.ts`。
- 服务器代码只依赖 Node 标准库，部署文件清单由 `scripts/sync-files.ts` 收集依赖闭包。
- 共享 helper 归口 `src/domain/`，由 `tests/duplicate-helpers.test.ts` 守卫禁止重复定义。
- 外部依赖、隐私边界与真机待验证项见 `docs/PRIVACY.md`、`docs/VALIDATION.md`。

## 园丁规则

1. 一次只消灭一类杂草，先定范围与停止条件，不顺手重构无关代码。
2. 新杂草先写约束与回放守卫测试（旧红新绿），不清理历史旧账。
3. 所有改动经 owner 批准后合并，不自动 merge 或 push 主干。
