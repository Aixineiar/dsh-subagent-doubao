# 贡献指南

## 开发环境

- Windows；
- Node.js 24 或更新；
- DSH 0.4.0-alpha.1（当前验证基线）；本机已安装并登录豆包 CLI（仅端到端测试需要）。

## 本地检查

```sh
npm ci --ignore-scripts
npm run lint
npm run preflight
npm test
```

如果通过本地 `link:` 安装，先在仓库根目录运行 `npm run deps:sync`，按 README 的说明从当前 DSH 安装同步 peer 依赖；它适用于 `npm ci` 后的普通依赖目录。

## 提交与拉取请求

- 提交信息使用 Conventional Commits 前缀，例如 `fix: ...`、`feat: ...`、`docs: ...`。
- 行为改动请补对应单元测试或契约测试，并说明验证结果。
- 不要提交 `node_modules/`、`.deps/`、`.env*`、日志、会话数据或本机路径。
- 安全问题请使用 GitHub 的私密漏洞报告，不要先公开到 issue。
