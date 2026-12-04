# 第三方组件与许可证

本仓库随包分发以下第三方组件，运行时统一打包在 `public/runtime/rootfs.tar.gz` 中。
各组件的版权归其各自作者所有。

| 组件 | 版本 | 许可证 | 来源 |
| --- | --- | --- | --- |
| AFFiNE | 0.27.4 | MIT | <https://github.com/toeverything/AFFiNE> |
| Node.js | 22.x（随 AFFiNE 镜像） | MIT | <https://github.com/nodejs/node> |
| PostgreSQL | 17.12 | PostgreSQL License | <https://www.postgresql.org/about/licence/> |
| pgvector | 0.8.7 | PostgreSQL License | <https://github.com/pgvector/pgvector> |
| Redis | 7.4.12 | RSALv2 / SSPLv1（双许可证，见下文） | <https://github.com/redis/redis> |
| Prisma（AFFiNE 依赖） | 随 AFFiNE | Apache-2.0 | <https://github.com/prisma/prisma> |
| Yjs（AFFiNE 依赖） | 随 AFFiNE | MIT | <https://github.com/yjs/yjs> |
| socket.io / engine.io（AFFiNE 依赖） | 随 AFFiNE | MIT | <https://github.com/socketio/socket.io> |

## 说明

- **AFFiNE** 以 MIT 许可证发布；本仓库只做打包、启动编排与运行期兼容处理，未修改上游业务代码。
- **PostgreSQL** 使用 PostgreSQL License（类 BSD）。
- **pgvector** 使用 PostgreSQL License。
- **Redis 7.4** 采用 RSALv2 与 SSPLv1 双许可证。本应用把 Redis 作为本地后端组件随包分发，
  用于队列与协作状态；如再分发或对外提供服务，请遵守 RSALv2 / SSPLv1 的条款。
- **Node.js** 以 MIT 许可证发布；随 AFFiNE 官方镜像一起打包。
- AFFiNE 自身的前端依赖（Prisma、Yjs、socket.io 等）的许可证清单见上游仓库
  `node_modules` 中各包的 `LICENSE` 文件。

如果对许可证有疑问，请以各组件官方仓库中的 LICENSE 文本为准。
