# 杂草账本

| 日期 | 杂草类别 | 信号/样本 | 根因 | 约束落点 | 回放结果 | 状态 |
| --- | --- | --- | --- | --- | --- | --- |
| 2026-12-18 | 重复模式 | 日期偏移三处：`src/domain/vaccines.ts:226` 的 `addDays`、`src/domain/agent-tools.ts:82` 的 `shiftDate`、`server/bot/tools.ts:291` 的 `shiftDate`；`clampInt` 两处：`src/domain/agent-tools.ts:88`、`server/bot/tools.ts:297`；`fail` 两处：`src/domain/agent-tools.ts:76`、`server/bot/tools.ts:283` | 本机助手与云端 Bot 各自复制工具结果、参数与日期 helper，共享模块未收口且缺少守卫约束 | `src/domain/date.ts` 共享 `addDays`；`src/domain/agent-tools.ts` 导出 `clampInt` 与 `fail`；守卫测试 `tests/duplicate-helpers.test.ts` | 旧代码 `node --test tests/duplicate-helpers.test.ts` 3/3 失败，拦出 3 个文件共 6 处重复定义；改为共享实现后 3/3 通过；注入重复定义探针仍 3/3 拦截；`npm test` 610/610、`npm run check`、`npm run build` 通过 | 已合并 |
