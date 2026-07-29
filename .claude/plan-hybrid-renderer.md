# 混合渲染 Demo：换 3DGS 场景 + 从高斯点云自动生成碰撞体

## 目标
1. 把 3DGS 场景从 Bookstore 换成 **Venetian Balcony - walkable**（LOD/octree 格式，入口 `lod-meta.json`）。
2. 从高斯**位置数据**（`means_l.webp`+`means_u.webp`）在 JS 侧解码出约 40 万个高斯中心点，
   据此**自动算出地面高度 + 若干墙/障碍 AABB 碰撞盒**，替换原来手写的 Bookstore 碰撞盒。
3. 自动生成的碰撞体保留原有编辑器交互：编辑模式可见、可选、可调中心/半尺寸、可增删、可导出。

## 关键事实（已核实）
- `lod-meta.json` 走 PlayCanvas 的 `parsers.octree`（流式 LOD），GPU 常驻、CPU 侧拿不到全量 centers。
  → 所以**不依赖引擎 API**，直接解码原始 SOG 位置图自己复原点云。
- 位置逆量子化式（取自引擎 `gsplatSogCentersPS` shader）：
  - 每像素一个高斯；`means_l` 存低字节、`means_u` 存高字节。
  - `n = (L + 256*U) / 257`（L,U 为 texelFetch 出的 0..255 整数，逐通道）
  - `v = mix(mins, maxs, n)`（mins/maxs = `0_0/meta.json` 的 `means.mins/maxs`）
  - `center = sign(v) * (exp(|v|) - 1)`（对数编码，需还原）
- SOG 是 Y-down 约定，现有代码对 gsplat 实体绕 X 翻 180° 校正。

## 实现步骤（全部改 hybridRender.js，少量改 hybridRender.html/注释）

### 1. 换场景 URL
- `GSPLAT_URL` → `'gaussian/Venetian Balcony - walkable/lod-meta.json'`
- `loadGSplat` 里 asset 名与 `findByName('bookstore')` 相关引用统一改名（如 `'venetian'`）；
  更新 `__hybridDbg` 里的 `findByName`。

### 2. 归一化改为单一数据源
- 新增 `computeSceneTransform(points)`：从解码点云算 rotX180 后的 AABB → 统一缩放到
  `ROOM_SPAN` 米、地板贴 y=0、水平居中，得到 `{rotX:180, scale:s, offset:[ox,oy,oz]}`。
- `loadGSplat` 用这份 transform 设置 gsplat 实体（替代现在读 `resource.aabb` 的逻辑，
  octree 下更可靠），**碰撞生成也用同一份 transform**，保证盒子与可视高斯对齐。

### 3. 解码点云（新函数 `decodeGaussianCenters()`）
- 用 `Image`+离屏 `canvas.getImageData` 分别读 `means_l.webp`、`means_u.webp`。
- 读 `0_0/meta.json` 拿 `count` 与 `means.mins/maxs`。
- 遍历前 `count` 个像素，按逆量子化式还原每点 raw 局部坐标。
- 返回 `Float32Array` 点云（raw 局部空间）。

### 4. 从点云生成碰撞（新函数 `generateCollidersFromPoints(points, transform)`）
- 先把点变换到世界空间（应用 transform）。
- **地面高度**：世界 Y 直方图找主平面（点最密的低层 bin）→ `groundY`。
- **墙/障碍**：在 `groundY` 之上一定高度带内，做 XZ 占据网格（如 0.4m 一格），
  统计每格点数；超过密度阈值的格 = 实心。连通域聚类 → 每簇取包围盒 → AABB 盒
  （过滤太小的噪点簇）。同时用点云世界水平范围生成四周边界墙，防止走出场景。
- 产出 `{ groundY, spawn, spawnYaw, boxes:[{name:'自动-…', c, h}] }`。

### 5. level 数据流
- `DEFAULT_LEVEL` 改为**由自动生成结果填充**（首帧算完回填）；删掉 Bookstore 的硬编码盒。
- 加载顺序：解码点云 → 生成 autoLevel → 若 localStorage 有存档用存档，否则用 autoLevel。
- 编辑器「重置为默认」→ 重置到 autoLevel（而非旧硬编码）。
- 编辑器加一个按钮「🔄 从高斯重算碰撞」：重跑生成并覆盖当前 level（方便调参后重算）。

### 6. 文案/注释同步
- html 里 warn/导读中「书店/167 万高斯」等文案改为 Venetian Balcony 与新点数，
  并补一句说明：碰撞盒是**从高斯点云自动生成、再可手工微调**（不是纯手摆）。
- js 顶部注释、`loadGSplat`/`buildColliders` 注释同步更新。

## 验证
- 本地 `python -m http.server` 打开 `hybridRender.html`：场景应正常渲染、角色落在地面、
  走到墙/障碍被挡；勾「显示碰撞代理」和进编辑模式能看到自动生成的盒子并可调。
- `window.__hybridDbg()` 检查 gsplat/char/colliders 就位。

## 风险 / 权衡
- 曲面/斜面/栏杆被近似为轴对齐盒，非精确；聚类阈值需按实际点云微调（已给编辑器兜底）。
- 低透明度飘浮高斯可能造成噪点盒 → 用「每格最小点数」阈值过滤（v1 不额外解码 opacity）。
- WebP 解码是异步，纳入 loadGSplat 的 Promise 链，失败则回退到一套占位默认盒。
