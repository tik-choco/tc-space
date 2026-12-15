# TC Space (tc-space)

[English](README.md) · [日本語](README.ja.md) · [简体中文](README.zh.md)

TC Space 是一个使用可公开发布的素材搭建的 P2P 元宇宙，也是 tc-vrsns 的后继项目。项目采用 Preact、Vite 和 TypeScript。

在线访问：https://tik-choco.github.io/tc-space/

> 本仓库原名 `tc-vrsns2`。为了兼容已保存的数据和旧版本的用户，存储键、IndexedDB 名称、P2P 房间名和共享总线标识符仍保留 `tc-vrsns2` / `vrsns2` 前缀。

- 使用 mistlib（P2P/WASM）同步玩家状态，并提供文字聊天和语音聊天。
- 行走和奔跑使用项目原创的动作片段，待机、跳跃和下落动画由代码生成。默认头像由基本几何体组成。
- 兼容 tc-storage，可读取快照中的引用并通过 CID 获取 VRM 数据。VRM、个人资料和 DID 遵循共享数据契约。
- 渲染循环使用 `renderer.setAnimationLoop`，与 WebXR VR 模式共用（详见[英文说明](README.md#immersive-vr)）。

## 项目定位

TC Space 提供一个可以用虚拟形象加入的共享空间。角色资料由 tc-town 管理。TC Space 以只读方式访问共享总线上的 `character-index`，并将所选角色的 VRM 用作虚拟形象。

## 架构

| 层 | 路径 | 职责 |
|---|---|---|
| 世界 | `src/world/` | 使用 three.js 和 @pixiv/three-vrm 实现场景、角色控制、程序化动画和远端玩家动作插值 |
| 网络 | `src/net/` | `RoomSession` 负责加入房间、状态同步（AOI／`updatePosition`）、文字和语音聊天，以及验证对等节点的输入 |
| 存储与个人资料 | `src/storage/` `src/profile/` `src/interop/` | 按照数据契约复用和调整共享代码 |
| 界面 | `src/ui/` `src/app.tsx` | Preact 界面，通过 `useSession` 统一接入会话 |
| 共享 | `src/shared/types.ts` `src/lib/mistNode.ts` | 跨层共享的类型，以及每个页面一个 MistNode 实例 |

## 本地开发

```sh
npm install
cp .env.example .env
npm run dev
```

创建 `.env` 是可选步骤。如需在本地开发引擎，请设置 `MISTLIB_LOCAL`。引擎和 JavaScript 封装分别由 npm 包 `@tik-choco/mistlib` 和 `@tik-choco/mistlib-web` 提供。`main` 是发布分支，`develop` 是开发分支。

更多内容请参阅英文版的[网络](README.md#networking)、[Web Storage 键](README.md#web-storage-keys)和[许可证](README.md#license)。
