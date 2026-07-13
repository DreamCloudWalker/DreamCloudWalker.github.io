## 神经渲染栏目的嵌入方案与踩坑复盘

本文记录如何在这个 **WebGL1** 教程站里新增「神经渲染」栏目（《神经辐射场 NeRF》《高斯泼溅 3DGS》两个 Demo），以及把渲染窗口从主画布切换成独立 WebGL2/WebGPU 页面时踩到的坑。

### 一、核心约束：同一个 canvas 不能换渲染上下文

主教程站的渲染窗口是一个取了 **WebGL1** 上下文的 `<canvas id="glcanvas">`。一个关键事实：

> 同一个 canvas 元素一旦取得某种渲染上下文（WebGL1），就**无法再取** WebGL2 或 WebGPU 上下文。

而 NeRF 用 WebGL2（浮点纹理 + `texelFetch` 跑 MLP）、3DGS 用 WebGPU（compute shader 做双调排序），主画布都承载不了。因此渲染区必须换用**另一块画布**。

### 二、方案：iframe 承载 + embed 模式 + postMessage 驱动控件

`neuralRender.html` / `gsViewer.html` 本就是完整独立页面，各有自己的上下文和一堆同名全局变量（`gl`、`main()` 等），内联进主页面必然冲突。所以用 **iframe 隔离**：

- 切到 NeRF/3DGS 时，隐藏主画布容器（`id_canvas_container`），显示 iframe 容器（`id_embed_demo`），iframe 加载对应页面；切走时清空 iframe 的 `src` 释放其 GPU 上下文。
- iframe 以 `?embed=1` 打开：目标页面通过 CSS 只保留画布本身，隐藏它自己的标题、导读、控件面板。
- 控件改由**主教程页面**在渲染窗口下方提供（横排紧凑面板），通过 `postMessage` 把参数变更发给 iframe；iframe 内的监听把值写进对应 `<input>` 并派发原生 `input`/`change` 事件，从而**复用页面已有的 `bindUI` 逻辑**，无需重写一套参数更新代码。

涉及文件：`index.html`（菜单项、iframe 容器、控件面板）、`learnOpenGLES.js`（`switchDemo` 的 `NeRF`/`GaussianSplat` 分支、`postEmbed()`）、`neuralRender.html`+`neuralRender.js`、`gsViewer.html`+`gsViewer.js`（embed 模式）、`language/strings_*.properties`（i18n）。

### 三、三个踩坑与根因

#### 坑 1：NeRF 渲染窗口只显示导读文字，看不到渲染画面

**现象**：把「神经渲染是什么？」那个折叠收起后能看到画布，说明渲染本身正常，只是 `.embed` 类没生效、导读没被隐藏。

**真凶：缓存了旧版 `learnOpenGLES.js`**。最早那版 `switchDemo` 里 iframe 的 `src` 写的是 `'neuralRender.html'`（**不带** `?embed=1`）。浏览器一直用缓存的旧 JS → iframe 加载的是不带 embed 参数的页面 → 页面内脚本判定 `embed !== '1'` → 不加 `.embed` 类 → 整页导读全部显示，把画布挤到下方。

这个 bug 一开始被误判成「时序问题」（`setupEmbed()` 排在 `await 权重加载` 之后）。时序确实也该修，但**不是本次现象的根因**——用无头 Chrome 加载全新页面验证 `<body class="embed">` 正确生成、`.primer` 被隐藏，证明服务端代码没问题，问题在客户端缓存。

**修复（两层防缓存）**：
1. iframe `src` 加时间戳：`'neuralRender.html?embed=1&t=' + Date.now()`，每次切换强制拉最新页面。
2. 主 JS 脚本标签加版本号：`<script src="learnOpenGLES.js?v=nr2">`，强制浏览器重新下载主 JS——否则第 1 点也用不上，因为旧 JS 根本不含加时间戳的逻辑。
3. 稳健兜底：在两个页面 `<body>` 最前放**内联脚本同步加 `.embed` 类**，与权重加载 / `load` 事件 / 主 JS 全部解耦。

> 经验：当"服务端代码正确、客户端行为不对"时，优先怀疑缓存；用无头浏览器 dump 全新加载的 DOM 能一锤定音，避免在源码里反复空改。

#### 坑 2：3DGS 控件跑到「神经渲染入门」文字后面

**现象**：切到 3DGS，控件出现在 NeRF 的「神经渲染入门」说明文字之后。

**真凶：blog 文字区串台**。`switchDemo` 复位时只隐藏了两个控件面板（`id_nerf_demo`/`id_gs_demo`），**漏隐藏**了两个 blog 文字区（`id_nerf_blog`/`id_gs_blog`）。于是切到 3DGS 时 NeRF 的说明文字残留可见，3DGS 控件插在其后。

**修复**：复位时一并隐藏 `id_nerf_blog`、`id_gs_blog`。这样每个 Demo 只显示「自己的控件 + 自己的文字」，DOM 顺序天然是 **渲染窗口 → 控件 → 该 Demo 文字**，控件即在文字前面。

#### 坑 3：控件竖排太高，调参时渲染画面滚出视野

**修复**：把两个控件面板从竖排多行改成**横向 `flex-wrap` 紧凑一条**，紧贴渲染窗口下方，拖滑块时画面仍在视野内。

### 四、小结

| 问题 | 表象 | 根因 | 修复 |
|------|------|------|------|
| NeRF 显示文字 | 导读全露、画布被挤走 | 缓存旧 JS，iframe src 不带 `?embed=1` | src 加时间戳 + 主 JS 加版本号 + body 内联脚本兜底 |
| 3DGS 控件位置 | 控件在 NeRF 文字后 | 复位漏隐藏 blog 文字区 | 复位时隐藏 `id_nerf_blog`/`id_gs_blog` |
| 控件占高 | 调参时画面滚走 | 控件竖排 | 改横排 `flex-wrap` |

最本质的一条：**改动没生效时，先排除缓存，再改代码**。这次前几轮修复其实早已正确，只是被缓存的旧 `learnOpenGLES.js` 挡住，导致误以为逻辑有问题而反复空改。
