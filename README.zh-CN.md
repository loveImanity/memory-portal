# Memory Portal

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js >=24](https://img.shields.io/badge/Node.js-%3E%3D24.22.3-green.svg)](https://nodejs.org/)
[![DSH 0.4](https://img.shields.io/badge/DSH-0.4.x-informational.svg)](#环境要求)

**面向 [DeepSeek Harness（DSH）](https://github.com/deepseek-ai) 的本地优先个人与团队记忆插件，内置独立 HTTP `/v4` 团队记忆服务、原生 Node.js SQLite 存储与本地多语言 ONNX 语义检索。**

[English](README.md) · [架构概览](docs/architecture.md) · [安装插件](docs/deploy-dsh.md) · [部署团队服务](docs/deploy-team-server.md) · [配置说明](docs/configuration.md) · [学习与同步机制](docs/review-behavior.md)

---

## 核心特性

- **本地优先、零第三方运行时依赖**：基于原生 ESM 和 Node.js 原生 `node:sqlite`（FTS5 + WAL），无需额外数据库、向量服务或 Mnemon。
- **两条独立学习线**：
  - **前台主动学习（Active Learning）**：向符合资格的根 Agent 提供 `memory_portal_write`（新增、追加证据、建立关联）与 `memory_portal_feedback`。
  - **任务级复盘（Review Agent）**：用受限只读工具调查已完成轮次，仅通过 `submit_review` 原子提交结构化记忆。
- **显式隐私边界与双触发同步**：每条新记忆必须显式标注 `shareScope: 'personal' | 'shareable'`。个人记忆绝不离开本机；可共享记忆仅在提交后或真实读取发现缺失时异步同步，修改配置从不隐式扫库上传。
- **仅人类可禁用/恢复**：人类可在本地或团队项目维度禁用/恢复卡片；Agent 不可篡改不可变正文或绕过禁用。
- **本地多语言语义检索**：通过 ONNX Runtime Web（WASM）在本地运行量化版 `gte-multilingual-base`，全资产强校验 SHA-256。npm 轻量包在首次使用时自动下载模型（支持 `HF_ENDPOINT` 国内镜像）；GitHub Releases 同时提供开箱即用的完整离线 `.tgz` 归档。

## 架构概览

```mermaid
flowchart LR
  subgraph DSH["DeepSeek Harness (DSH 0.4)"]
    UI["Memory Portal 界面\n(记忆工作台 & 设置页)"]
    AL["前台主动学习\n(memory_portal_write / feedback)"]
    RA["任务级 Review Agent\n(受限只读调查 -> submit_review)"]
    EMB1["本地 GTE ONNX\n(768 维向量)"]
    DB1[("个人 SQLite v4 库\nDSH_HOME/.memory-portal-learning-04")]
    UI --> DB1
    AL --> DB1
    RA --> DB1
    DB1 --- EMB1
  end

  subgraph Team["可选团队服务端 (普通 Node >=24)"]
    API["HTTP /v4 接口与 /admin 管理页"]
    EMB2["本地 GTE ONNX\n(同向量空间)"]
    DB2[("团队 SQLite v4 库\n按 teamId / projectId 隔离")]
    API --> DB2
    DB2 --- EMB2
  end

  DB1 -- "仅 shareable 卡片\n(写入 / 读取补传双触发)" --> API
```

## 环境要求

| 包名 | Node.js | DSH | 说明 |
|---|---|---|---|
| `memory-portal`（DSH 插件） | `^24.22.3 \|\| >=26.13.1` | `>=0.4.0-rc.2 <0.5.0-0` | 按 DSH 0.4 原生工作区 ID 隔离（v4 目录格式） |
| `memory-portal-team-server` | `>=24` | 无需安装 | 独立 HTTP `/v4` + SQLite CLI 与编程库 |

## 快速开始

### 1. 安装 DSH 插件（`memory-portal`）

- **通过 npm 安装（轻量包约 4 MB，首次使用语义功能时自动下载并校验模型）**：
  在 DSH 插件管理中安装 `memory-portal`。
- **离线安装（运行时零联网）**：
  从 [GitHub Releases](https://github.com/loveImanity/memory-portal/releases) 下载 `memory-portal-0.1.0-offline.tgz` 与 `SHA256SUMS.txt`，校验哈希后在 DSH 插件管理中导入本地压缩包。

插件安装后行状态启用、但业务总开关（`enabled`）默认关闭，你可以先在设置页确认存储目录、工作区排除规则及可选团队连接，再开启运行。详见 [docs/deploy-dsh.md](docs/deploy-dsh.md)。

### 2. 启动可选团队服务（`memory-portal-team-server`）

```bash
# 从 npm 全局安装
npm install -g memory-portal-team-server

# 一键启动仅回环预览服务（http://127.0.0.1:43127/v4）
memory-portal-team-server --preview
```

生产环境部署（HTTPS 反向代理、预签发 Bearer Token、可选 `/admin` 管理页）：

```bash
# 可选：预先下载并校验本地 GTE 向量模型（国内可加 HF_ENDPOINT=https://hf-mirror.com）
HF_ENDPOINT=https://hf-mirror.com memory-portal-team-server --prepare-embedding

# 复制并修改 examples/team-server.example.json 后启动
memory-portal-team-server /etc/memory-portal-team/server.json
```

详见 [docs/deploy-team-server.md](docs/deploy-team-server.md) 与 [packages/team-server/docs/deploy.md](packages/team-server/docs/deploy.md)。

### 3. 本地向量模型缓存与国内镜像

通过 npm 安装的轻量包会在首次触发语义检索/分词时，自动将 3 个纯数据模型文件（`tokenizer.json`、`tokenizer_config.json`、`model_quantized.onnx`）下载到 `~/.cache/memory-portal/local-embedding/`（可通过 `MEMORY_PORTAL_EMBEDDING_DIR` 或 `XDG_CACHE_HOME` 自定义），并逐一校验固定 SHA-256：

- **国内镜像加速**：设置 `HF_ENDPOINT=https://hf-mirror.com`
- **严格离线模式**：设置 `MEMORY_PORTAL_OFFLINE=1`（搭配预热缓存或 Release 的 `-offline.tgz` 离线包使用）

## 本地开发与测试

```bash
npm ci --ignore-scripts
npm run prepare:runtime   # 从 node_modules 复制并校验 WASM/分词运行时
npm run build             # 构建插件前端 bundle 并检查团队服务 ESM
npm run test:unit         # 运行纯 Node 单元测试与边界测试（无需安装 DSH）
```

如需运行依赖本机 DSH 的原生宿主契约测试与离线发布打包验收，详见 [docs/verification.md](docs/verification.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。

## 文档导航

- [架构概览](docs/architecture.md)
- [安装 DSH 插件](docs/deploy-dsh.md)
- [配置说明](docs/configuration.md)
- [学习、复盘、同步与恢复机制](docs/review-behavior.md)
- [部署团队服务](docs/deploy-team-server.md) · [HTTP `/v4` 协议](packages/team-server/docs/protocol.md)
- [本地向量模型与离线打包](docs/local-embedding-packaging.md)
- [构建验证与发布门禁](docs/verification.md)
- [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [变更日志](CHANGELOG.md)

## 开源协议

基于 [MIT 协议](LICENSE) 开源 © loveImanity。第三方模型与运行时许可声明见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
