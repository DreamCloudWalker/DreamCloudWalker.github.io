# 神经渲染 Demo 滑块/选项无响应 —— 故障排查记录

## 问题现象

在主教程页面（`index.html`）中打开「神经辐射场(NeRF)」或「高斯泼溅(3DGS)」Demo 后，
拖动交互滑块（位置编码频段 L、采样点数）或切换渲染模式选项，右侧渲染画面**没有任何变化**。

## 排查过程

用无头 Chrome（headless）对整条链路做了端到端验证，确认**代码本身完全正常**：

1. **消息通路完整**：父页面滑块 → `postEmbed()` → `postMessage` → iframe 内 `setupEmbed()` 的
   监听器 → 写入内部滑块值 → 派发 `input` 事件 → 触发 `startRender()` 重绘。全链路逐环节都被验证通过
   （给 iframe 内的 `startRender` 打桩计数，确认每次操作都发火）。
2. **渲染确实响应**：分别在「默认颜色 / 渲染模式=累积密度 / 位置编码 L=0」三种状态下截图，
   三张图的文件大小与哈希各不相同，证明控件变更确实改变了画面。

既然新鲜加载时代码正确，问题就出在**缓存**。

## 根本原因：浏览器缓存了旧版 JS

关键在于这次改造的机制与提交历史：

- iframe 内负责接收父页面控件消息的 `setupEmbed()`（监听 `__embedCtrl` 消息）是在**最新提交
  `72db01d` 才首次加入** `neuralRender.js` / `gsViewer.js` 的。
- 但 `neuralRender.js`（独立的 NeRF 页面）在更早之前就已存在。
- 父页面（`learnOpenGLES.js` 里的 `switchDemo`）加载 iframe 时，用
  `neuralRender.html?embed=1&t=Date.now()` 对 **iframe 的 HTML** 做了缓存绕过，
  **但 HTML 内部引用的 `<script src="neuralRender.js">` 没有带任何版本号**。

于是：曾经打开过独立 NeRF/GS 页面的用户，浏览器会**复用缓存里那份没有 `setupEmbed()` 消息监听器的
旧 `neuralRender.js`**。父页面照常发 `postMessage`，但 iframe 里根本没有监听器接收，
所以拖动滑块、切换选项都毫无反应。

一句话：**HTML 做了缓存刷新，但它引用的 JS 没有，导致新 HTML 配上了旧 JS。**

## 修复方案

给两个被 iframe 嵌入的页面的脚本引用加上版本查询参数，强制失效旧的 JS 缓存：

- `neuralRender.html`：`<script src="neuralRender.js?v=20260713">`
- `gsViewer.html`：`<script src="gsViewer.js?v=20260713">`

## 用户侧操作

首次生效需硬刷新一次（`Ctrl+Shift+R`）以拿到带版本号的新 HTML。

## 后续维护提醒

以后凡是修改 `neuralRender.js` / `gsViewer.js`（或其它被 iframe 以 `?embed=1` 嵌入的页面脚本），
**记得同步递增 HTML 里 `?v=` 的值**，即可避免同类「新 HTML + 旧 JS」的缓存错配问题。
