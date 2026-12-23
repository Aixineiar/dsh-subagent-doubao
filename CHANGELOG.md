# 更新记录

## 0.4.0 — 适配 DSH 0.4.0-alpha.1

适配 DSH 0.4.0-alpha.1：支持范围提高到 `^0.4.0-alpha.1`，不再声明支持 DSH 0.2.x / 0.3.x。继续使用旧版 DSH 请留在插件 `0.3.2`。

### 兼容性

- `engines.dsh` 由 `>=0.2.3-alpha.4 <0.4.0-0` 改为 `^0.4.0-alpha.1`。
- `peerDependencies` 中 `@deepseek-ai/dsh-llm`、`@deepseek-ai/dsh-storage-domain`、`@deepseek-ai/dsh-subprocess`、`@deepseek-ai/dsh-tools` 改为 `^0.4.0-alpha.1`，`@deepseek-ai/schemastery` 改为 `^3.20.2-alpha.3`。
- 按 DSH 0.4.0-alpha.1 的 subagent 契约，从可选一次性 provider 及本地兼容镜像的能力声明中移除已删除的 `outputSchema` 字段，并移除 `SubagentResult.structured` 的镜像透传。插件自有的 `doubao_send` 结果 `structured` 字段与 MCP `submit_result` 桥接工具不属于宿主 subagent 结果类型，保持不变。
- 兼容性测试同步更新，并新增结构化字段不再透传的回归断言。
- README 与 CONTRIBUTING 的验证基线更新为 DSH 0.4.0-alpha.1。
