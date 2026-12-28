# 客户端源码分片（`src/client/`）

本目录将原本单文件 9,530 行的 `lib/client.js` 按原有分区（`§1`–`§11`）拆分为 22 个有序源码分片，便于阅读与维护；运行时与 npm 发布产物仍为单一 `lib/client.js`（`package.json` 的 `files` 不包含 `src/`）。其中 `16b-calendar-plans.js` 是从 `16-views-behavior.js` 里分出来的日历定时计划 UI（时间/日期/重复选择器、编辑弹窗与冲突预警），两者同属行为设置这一块、仍共用同一个闭包。

## 拼装与校验

- 重新拼装：`npm run build:client`（调用 `scripts/build-client.mjs`，零第三方依赖，按原字节顺序拼接）
- 漂移校验：`npm run check:client`（已纳入 `npm test` 首步；确保 `src/client/*.js` 与 `lib/client.js` 逐字节一致，且无孤儿/缺失分片）

## 维护约定

1. **只改 `src/client/*.js`，不要手改 `lib/client.js`**；改完运行 `npm run build:client`，再跑 `npm run lint` 与 `npm test`。
2. 各分片处于同一 `window.__ModuleLoader__.load` 工厂闭包内，不是独立 ESM 模块；ESLint 与回归测试继续针对完整拼装后的 `lib/client.js` 执行。
3. 如需增删或调整分片顺序，同步修改 `scripts/build-client.mjs` 中的 `CLIENT_PARTS`。
