# Memory Portal 独立团队服务端

`memory-portal-team-server@0.1.0` 是独立的 Memory Portal 团队记忆 HTTP/SQLite 服务（MIT 开源协议）。它要求 Node.js ≥24 和原生 `node:sqlite`（含 FTS5）。不需要 DSH、Mnemon、React、外部模型、API key 或兄弟仓库。原生 ESM 可直接运行，没有打包器，也没有第三方 npm 运行时依赖。

- [English](README.md)
- [构建、测试与打包](docs/build.md)
- [部署、凭据、HTTPS、备份与回滚](docs/deploy.md)
- [源码来源](docs/source-provenance.md)
- [HTTP /v4 协议](docs/protocol.md)

## 本机预览（仅回环）

在本包目录执行 `node bin/team-server.mjs --preview`（或 `npm run start:preview`）。默认端点为 `http://127.0.0.1:43127/v4`，预览目录默认为 `~/.memory-portal-team-preview-v4`，关闭注册并启用免凭证回环访问。如需指定另一个目录和端口：`node bin/team-server.mjs --preview /tmp/memory-portal-team-preview 43128`。新的预览应使用全新目录；已有目录只有在是合法 v4 团队库时才会被接受，其他非空目录会被原样拒绝。端口填 `0` 会选择空闲端口，请从启动 JSON 回执读取实际端口。不要把预览指向正式数据目录。

在 Memory Portal 的团队连接中填写 `http://127.0.0.1:43127/v4`（或实际端口）。免凭证的 `POST /v4` 与 `/v4/projects` 请求必须在 JSON 顶层提供 `username`；插件使用配置的用户名，未配置时回退到操作系统用户名。该名字由调用者自报，不是身份认证；同名映射到同一 actor 并共享写入回执，异名互不冲突。任何能连接此回环端口的本机程序都可以读写全部 Agent 项目，也能冒用某个名字。不要转发或代理预览端口，也不要用真实数据试用。管理页仍须独立凭据，`--preview` 不配置任何管理凭据。

## 从源码构建与启动

```sh
npm ci --ignore-scripts
npm run prepare:runtime
npm run build
npm test
# 可选：预先下载并校验本地 GTE 向量模型（国内可加 HF_ENDPOINT=https://hf-mirror.com）
node packages/team-server/bin/team-server.mjs --prepare-embedding
node packages/team-server/bin/team-server.mjs /etc/memory-portal-team/server.json
```

PowerShell 使用 `npm.cmd`。启动 CLI 前（以上命令在仓库根目录执行），先把 `packages/team-server/examples/team-server.example.json` 复制到仓库外的配置目录，并把其中的 `dataDir` 改成**仓库外全新的绝对数据目录**；不要创建或复用旧路径。示例默认关闭自动注册（`allowRegistration:false`），并通过 `tokenEnvs` 从环境变量 `MEMORY_PORTAL_TEAM_TOKEN` 读取预签发凭据。示例不含密钥。默认只监听回环 HTTP；远程访问仅通过 HTTPS 反向代理。完整命令见[部署说明](docs/deploy.md)。

## 可编程接口

```js
import {createTeamServer} from 'memory-portal-team-server';
const app=createTeamServer({dataDir:'/var/lib/memory-portal-team',allowRegistration:false,tokens:[process.env.MEMORY_PORTAL_TEAM_TOKEN]});
const address=await app.listen({host:'127.0.0.1',port:43127});
// 关闭时： await app.close();
```

仅导出 `createTeamServer`，它提供 `listen({host,port})` 和 `close()`。该库 API 创建普通 HTTP 服务器；嵌入方必须自行保证安全绑定、HTTPS 入口和关闭。CLI 还禁止非回环绑定，除非显式设置 `behindTlsProxy:true`；该标志不会实现 TLS。

每个有效的 Agent token 都可以读写所有项目，管理页的项目角色不会收窄其权限。`teamId + projectId` 只决定物理分库，修订号和幂等回执均保留。共享使记忆对授权读者可见，不代表独立验证其结论。新的 v4 部署应使用全新数据目录；已有合法 v4 库会被接受，旧格式没有迁移。

默认关闭人工管理；按[可选管理入口](docs/deploy.md#optional-management-access)配置 `admin.origin` 和独立的管理凭据后启用。管理凭据不能调用 Agent 的 `/v4` 路由，Agent token 也不能登录 `/admin/`。

本包采用 [MIT 协议](LICENSE) 开源。详见[架构与许可说明](docs/source-provenance.md)及随包[第三方声明](THIRD_PARTY_NOTICES.md)。
