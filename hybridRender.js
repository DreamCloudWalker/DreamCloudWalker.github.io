// ============================================================================
// hybridRender.js —— 混合渲染器（PlayCanvas 2.20.6）
// ----------------------------------------------------------------------------
// 把三种异构渲染/物理元素融合进同一个场景：
//   ① 3DGS 神经渲染场景（Venetian Balcony，40 万高斯，LOD/SOGS 格式）—— gsplat 组件
//   ② 骨骼蒙皮角色（alvin，含 Walking/Jump 动画的 GLB）—— render + anim 组件
//   ③ 从高斯点云推断出的「容纳盒」碰撞代理（盒内可行走、盒底=地面、四壁挡人）—— 只做物理
//
// 与 gsViewer.js（底层手写 WebGPU）互为对照：那篇讲 3DGS 底层原理，本篇讲系统集成。
//
// 关键教学点：3DGS 没有显式几何，物理引擎「摸不到」它。但高斯本身是「带位置的点」，
// 所以我们解码高斯中心点云、取鲁棒包围盒，自动生成「一个与走廊对齐的容纳长方体」作为
// 默认碰撞；再在编辑模式下用六面拖拽箭头（gizmo）手动把盒子拉到与真实空间吻合。
// ============================================================================

import * as pc from './public/playcanvas/playcanvas.mjs';

// LOD 场景入口是 lod-meta.json（octree 流式加载）；高斯位置原始数据在 0_0/ 里的
// means_l.webp + means_u.webp，我们额外解码它来做碰撞（不依赖引擎内部 API）。
const GSPLAT_DIR = 'gaussian/Venetian Balcony - walkable/';
const GSPLAT_URL = GSPLAT_DIR + 'lod-meta.json';      // LOD 入口
const SOG_META   = GSPLAT_DIR + '0_0/meta.json';      // 单层 SOG 元数据（含 means 量化范围）
const CHAR_URL   = 'model/alvin_animated.glb';        // 含 Walking/Jump 的蒙皮角色

// embed 模式：被 index.html 以 iframe(?embed=1) 嵌入时隐藏本页 UI，控件走 postMessage。
const isEmbed = new URLSearchParams(location.search).get('embed') === '1';

const statusEl = document.getElementById('status');
function setStatus(s) { if (statusEl) statusEl.textContent = s; }

// ---------------------------------------------------------------------------
// 关卡配置（单一数据源）：地面高度 + 出生点 + 碰撞盒。
// 碰撞不靠肉眼纯手摆：加载时解码高斯点云、取鲁棒包围盒，自动生成「一个容纳长方体」
// （见 generateContainerFromBounds），盒内可走、盒底即地面、四壁挡人，作为 autoLevel。
// 运行时优先读 localStorage（编辑器实时保存），否则用 autoLevel，再退回 FALLBACK_LEVEL。
// 编辑器可拖动六面箭头 / 滑块微调该盒，或「从高斯重算」重新生成。
//
// 盒 kind：'container'（容纳盒，角色被约束在盒内，盒底=地面）/'solid'（实心障碍，向外推出）。
// ---------------------------------------------------------------------------
// 关卡数据版本：结构/坐标系变化时递增，使旧的 localStorage 存档自动失效，
// 避免旧结构（v1 漂浮点撑爆包围盒的错误盒子；v2 聚类拆出的错位小盒）覆盖新配置。
// v3：碰撞模型改为「容纳盒（container）+ 可选实心障碍（solid）」，盒子新增 kind 字段。
const LEVEL_VERSION = 3;
const FALLBACK_LEVEL = {
    v: LEVEL_VERSION,
    groundY: 0,                        // 可站立地面高度
    spawn: [0, 0],                     // 出生点 XZ
    spawnYaw: 180,                     // 出生朝向（度）
    boxes: []                          // 自动生成失败时无障碍，仅靠地面
};
let autoLevel = null;                  // 首帧从高斯点云自动生成的关卡（作为默认值）
const LEVEL_KEY = 'hybridLevel';
function loadLevel() {
    try {
        const s = localStorage.getItem(LEVEL_KEY);
        if (s) {
            const p = JSON.parse(s);
            if (p && p.v === LEVEL_VERSION) return p;   // 仅接受当前版本的存档
        }
    } catch (e) { /* localStorage 不可用则用默认 */ }
    // 优先自动生成结果，其次占位；深拷贝避免改到源对象。
    return JSON.parse(JSON.stringify(autoLevel || FALLBACK_LEVEL));
}
function saveLevel() {
    try { if (level) level.v = LEVEL_VERSION; localStorage.setItem(LEVEL_KEY, JSON.stringify(level)); } catch (e) {}
}
let level = null;                      // 在自动生成完成后（buildColliders 前）赋值

// ---- 全局状态 --------------------------------------------------------------
let app = null;
let cameraEntity = null;
let charEntity = null;              // 角色根实体（我们自己创建，用于移动/碰撞）
let charVisual = null;              // GLB 实例化出的可视网格（挂在 charEntity 下）
let colliderRoot = null;            // 碰撞代理可视化的父节点
let groundPlane = null;             // 编辑模式下的半透明地面辅助平面
const colliders = [];               // 墙体 AABB 列表：{min, max, vis, box}（box 指向 level.boxes 项）
let groundY = 0;                    // 地面高度（运行时取自 level.groundY）
// 归一化后房间水平 16m、层高约 2m，用接近真人的角色尺寸才协调（早期场景被外点压扁
// 时曾缩到 0.567，现改用鲁棒包围盒、场景恢复正常大小，角色也随之恢复到 ~1.6m）。
const charRadius = 0.0825;          // 角色水平碰撞半径（圆柱），缩小 4 倍
const charHeight = 0.4;             // 角色高度（相机瞄准与碰撞胶囊高度用），缩小 4 倍
// 地面相对容纳盒底面的抬高量：把可站立地面抬高半个角色身高（盒底偏高/有底噪时更贴合）。
const GROUND_LIFT = charHeight * 0.5;
let sceneScale = 1;                 // 场景归一化缩放系数（computeSceneTransform 里算出）
let sceneTransform = null;          // {rotX, scale, offset:[x,y,z]}：点云 raw→世界的统一变换
let gaussianPoints = null;          // 解码出的高斯中心点云（raw 局部空间，Float32Array）
let charScale = 1;                  // 角色归一化缩放系数（loadCharacter 里据包围盒算出）

// 控件状态
let moveSpeed = 1.0;                // 移动速度倍率（基准 2.5 m/s）
let showCollider = false;
let curClip = 'Idle';

// 相机（第三人称轨道跟随）。初始相机距离 = 2 个角色高度（贴近角色的近景取景）。
let camYaw = 1.5, camPitch = 0.35, camDist = 2.5 * charHeight;
let dragging = false, lastX = 0, lastY = 0;

// 编辑模式：相机脱离角色、自由飞行，可视化调整地面/碰撞盒。
let editMode = new URLSearchParams(location.search).get('edit') === '1';
let selectedBox = -1;              // 当前编辑的碰撞盒索引（-1 表示未选）
const flyPos = [0, 3, 12];         // 自由飞行相机位置
let flyYaw = Math.PI, flyPitch = 0.2;   // 自由飞行朝向

// 六面拖拽箭头 gizmo：编辑模式下选中盒时，在 ±X/±Y/±Z 六个面中心生成一个圆锥箭头，
// 拖动某个箭头即沿该轴推拉对应的面（对面固定），实时改盒尺寸/中心。
let gizmoRoot = null;              // 箭头父节点
const gizmoArrows = [];            // [{entity, axis:0|1|2, dir:+1|-1}]
let gizmoDrag = null;              // 拖拽中：{axis, dir, startFace, ...}

// 键盘输入状态
const keys = {};

// 跳跃状态
let velY = 0, onGround = true;
const GRAVITY = -14, JUMP_V = 6.0;

// ---------------------------------------------------------------------------
async function main() {
    const canvas = document.getElementById('pccanvas');

    // 优先 WebGPU（与 gsViewer 一致的技术基调），失败回退 WebGL2。
    let device;
    try {
        device = await pc.createGraphicsDevice(canvas, {
            deviceTypes: ['webgpu', 'webgl2'],
            antialias: true,
            preserveDrawingBuffer: true
        });
    } catch (e) {
        device = await pc.createGraphicsDevice(canvas, { deviceTypes: ['webgl2'], antialias: true, preserveDrawingBuffer: true });
    }

    app = new pc.Application(canvas, {
        graphicsDevice: device,
        keyboard: new pc.Keyboard(window),
        mouse: new pc.Mouse(canvas)
    });
    app.setCanvasFillMode(pc.FILLMODE_NONE);
    app.setCanvasResolution(pc.RESOLUTION_AUTO);
    app.start();

    setupScene();
    setupCamera();
    setupInput();
    setupEmbed();
    bindLocalUI();

    setStatus('解码高斯点云并推断碰撞…');
    // 先解码高斯位置点云 → 据此算出统一归一化变换（gsplat 可视与碰撞共用）+ 自动碰撞。
    // 解码失败不致命：回退到无变换与占位关卡，场景仍能加载。
    try {
        gaussianPoints = await decodeGaussianCenters();
        sceneTransform = computeSceneTransform(gaussianPoints);
        autoLevel = generateContainerFromBounds();
    } catch (e) {
        console.warn('高斯点云解码/碰撞生成失败，使用占位关卡：', e);
        gaussianPoints = null;
        sceneTransform = null;
        autoLevel = null;
    }

    setStatus('加载 3DGS 场景与角色…');
    try {
        await Promise.all([loadGSplat(), loadCharacter()]);
    } catch (e) {
        setStatus('加载失败：' + e.message);
        console.error(e);
        return;
    }

    level = loadLevel();               // 存档优先，其次 autoLevel，再次占位
    buildColliders();
    setStatus('就绪：点击画布，用 WASD/方向键移动，空格跳。');

    // 若 URL 带 ?edit=1，加载完成后进入编辑模式并同步按钮/面板。
    if (editMode) {
        editMode = false;                 // 让 setEditMode 走完整的进入流程
        const btn = document.getElementById('btn-edit');
        setEditMode(true);
        if (btn) { btn.textContent = '✓ 退出编辑模式'; btn.classList.add('on'); }
        const ed = document.getElementById('editor');
        if (ed) ed.classList.remove('off');
    }

    // 调试钩子：供无头测试核对渲染管线对象是否真正就位（不依赖像素读取）。
    window.__app = app;
    window.__appRoot = app.root;
    window.__hybridDbg = () => {
        const gs = app.root.findByName('venetian');
        return {
            device: app.graphicsDevice.deviceType,
            gsplat: !!(gs && gs.gsplat && gs.gsplat.asset),
            gsplatEnabled: !!(gs && gs.enabled),
            char: !!(charVisual && charVisual.findComponents && charVisual.findComponents('render').length > 0),
            charMeshes: charVisual && charVisual.findComponents ? charVisual.findComponents('render').length : 0,
            charEnabled: !!(charEntity && charEntity.enabled),
            anim: !!(charEntity && charEntity.anim && charEntity.anim.baseLayer),
            colliders: colliders.length,
            charPos: charEntity ? charEntity.getPosition().toString() : null,
            points: gaussianPoints ? gaussianPoints.length / 3 : 0,
            sceneTransform: sceneTransform,
            autoLevel: autoLevel ? { groundY: autoLevel.groundY, spawn: autoLevel.spawn, boxCount: autoLevel.boxes.length } : null
        };
    };

    app.on('update', onUpdate);
}

// ---------------------------------------------------------------------------
// 场景：环境光 + 方向光。3DGS 自带烘焙颜色，但角色是标准 PBR 材质，需要光照。
// ---------------------------------------------------------------------------
function setupScene() {
    app.scene.ambientLight = new pc.Color(0.5, 0.5, 0.55);

    const light = new pc.Entity('light');
    light.addComponent('light', {
        type: 'directional',
        color: new pc.Color(1, 1, 0.95),
        intensity: 1.1,
        castShadows: true,
        shadowBias: 0.05,
        shadowDistance: 20,
        shadowResolution: 1024
    });
    light.setEulerAngles(55, 30, 0);
    app.root.addChild(light);
}

// ---------------------------------------------------------------------------
// 相机：第三人称轨道跟随。用一个空实体做相机，onUpdate 里每帧根据 yaw/pitch/dist
// 和角色位置计算相机位姿（看向角色胸口）。
// ---------------------------------------------------------------------------
function setupCamera() {
    cameraEntity = new pc.Entity('camera');
    cameraEntity.addComponent('camera', {
        clearColor: new pc.Color(0.02, 0.02, 0.04),
        farClip: 100,
        nearClip: 0.05,
        fov: 55
    });
    app.root.addChild(cameraEntity);
}

// ---------------------------------------------------------------------------
// 归一化变换（单一数据源）：3DGS 训练场景用任意单位，原始包围盒可上百单位大。
// 若不归一化，1.7m 的角色会小到看不见、相机被埋进高斯云里。我们从解码出的点云算出
// 「绕 X 翻 180°（SuperSplat 的 Y-down 约定）→ 缩放到 ROOM_SPAN 米 → 地板贴 y=0、
// 水平居中」这一套变换，gsplat 可视实体与碰撞生成都用它，保证盒子和高斯严丝合缝。
//
// PlayCanvas 对实体应用顺序为 平移∘旋转∘缩放，故：
//   world = offset + rot180(scale * raw) = offset + scale * (rawx, -rawy, -rawz)
// worldFromRaw 与实体 set(EulerAngles/Scale/Position) 严格对应。
// ---------------------------------------------------------------------------
const ROOM_SPAN = 16;                 // 归一化后水平较大边的目标米数
// 3DGS 场景常带大量离群的「漂浮高斯」（天空/远景残影），若用全量 min/max 求包围盒，
// 会被极少数外点撑大数倍：scale 被压小（场景压扁）、地板 offset 被最低的漂浮点带偏。
// 因此用分位数（robust bounds）剔除两端各 ROBUST_P 比例的外点，只按「主体内容」归一化。
const ROBUST_P = 0.01;
let sceneBounds = null;               // 鲁棒世界包围盒 {minX,maxX,minY,maxY,minZ,maxZ}，供碰撞生成复用
function robustRange(sortedAsc, p) {
    const n = sortedAsc.length;
    const lo = sortedAsc[Math.min(n - 1, Math.max(0, Math.floor(p * n)))];
    const hi = sortedAsc[Math.min(n - 1, Math.max(0, Math.floor((1 - p) * n)))];
    return [lo, hi];
}
function computeSceneTransform(points) {
    // 收集「翻转后」坐标 rc=(x,-y,-z) 的三轴分量并排序，取分位数得到鲁棒范围。
    const n = points.length / 3;
    const xs = new Float32Array(n), ys = new Float32Array(n), zs = new Float32Array(n);
    for (let i = 0; i < n; i++) {
        xs[i] = points[i * 3];
        ys[i] = -points[i * 3 + 1];
        zs[i] = -points[i * 3 + 2];
    }
    xs.sort(); ys.sort(); zs.sort();   // Float32Array.sort 默认数值升序
    const [mnx, mxx] = robustRange(xs, ROBUST_P);
    const [mny, mxy] = robustRange(ys, ROBUST_P);
    const [mnz, mxz] = robustRange(zs, ROBUST_P);

    const horiz = Math.max(mxx - mnx, mxz - mnz);
    const s = horiz > 1e-3 ? ROOM_SPAN / horiz : 1;
    sceneScale = s;
    const ox = -((mnx + mxx) / 2) * s;      // 水平居中
    const oy = -mny * s;                    // 地板（鲁棒最低点）贴 0
    const oz = -((mnz + mxz) / 2) * s;
    // 保存归一化后（乘 s、加 offset）的世界包围盒，供碰撞生成直接复用，避免再受外点影响。
    sceneBounds = {
        minX: ox + mnx * s, maxX: ox + mxx * s,
        minY: oy + mny * s, maxY: oy + mxy * s,
        minZ: oz + mnz * s, maxZ: oz + mxz * s
    };
    return { scale: s, offset: [ox, oy, oz] };
}

// 把一个 raw 局部点变换到世界坐标（与 gsplat 实体位姿一致）。
function worldFromRaw(t, x, y, z) {
    return [t.offset[0] + t.scale * x,
            t.offset[1] + t.scale * (-y),
            t.offset[2] + t.scale * (-z)];
}

// ---------------------------------------------------------------------------
// 解码高斯中心点云：读 0_0/meta.json 拿量化范围 + 点数，解码 means_l/means_u 两张
// webp（低/高字节），按引擎 gsplatSogCenters shader 的逆量化式还原每个高斯中心：
//   n = (L + 256*U) / 257
//   v = mix(mins, maxs, n)
//   center = sign(v) * (exp(|v|) - 1)      // 位置用对数编码，需还原
// 返回 raw 局部空间的 Float32Array（长度 = count*3）。
// ---------------------------------------------------------------------------
async function decodeGaussianCenters() {
    const meta = await fetch(SOG_META).then(r => {
        if (!r.ok) throw new Error('读取 SOG meta 失败: ' + r.status);
        return r.json();
    });
    const count = meta.count;
    const mins = meta.means.mins, maxs = meta.means.maxs;

    const [lo, hi] = await Promise.all([
        loadImageData(GSPLAT_DIR + '0_0/' + meta.means.files[0]),
        loadImageData(GSPLAT_DIR + '0_0/' + meta.means.files[1])
    ]);
    const L = lo.data, U = hi.data;     // RGBA，逐像素一个高斯，xyz 用 rgb 三通道

    const out = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
        const p = i * 4;
        for (let c = 0; c < 3; c++) {
            const n = (L[p + c] + 256 * U[p + c]) / 257;   // 0..255（因 L,U∈[0,255]）
            const t = n / 255;                              // 归一化到 0..1
            const v = mins[c] + t * (maxs[c] - mins[c]);
            out[i * 3 + c] = Math.sign(v) * (Math.exp(Math.abs(v)) - 1);
        }
    }
    return out;
}

// 用 <img> + 离屏 canvas 读一张（webp）图的像素。
function loadImageData(url) {
    return new Promise((resolve, reject) => {
        const img = new Image();
        img.onload = () => {
            const cv = document.createElement('canvas');
            cv.width = img.naturalWidth; cv.height = img.naturalHeight;
            const ctx = cv.getContext('2d', { willReadFrequently: true });
            ctx.drawImage(img, 0, 0);
            resolve(ctx.getImageData(0, 0, cv.width, cv.height));
        };
        img.onerror = () => reject(new Error('图片解码失败: ' + url));
        img.src = url;
    });
}

// ---------------------------------------------------------------------------
// 从高斯点云生成默认碰撞：走廊/房间这类场景，最贴合直觉的碰撞就是「一个和空间对齐的
// 长方体」——人在盒内行走，盒底是地面，四壁把人挡住。所以我们不再做直方图/网格聚类
// （那会把一个连续空间拆成一堆错位小盒），而是直接用鲁棒 sceneBounds（已剔除漂浮外点）
// 生成「一个 container 盒」，覆盖整个房间。默认贴合后，用户在编辑器里拖六面箭头微调即可。
//   · groundY = 盒底（sceneBounds.minY，即鲁棒最低点，已被归一化贴到 y=0 附近）。
//   · 出生点 = 盒中心 XZ。
// 生成结果仍是普通 level.boxes，可在编辑器里选中/拖拽/增删/导出/重算，也可再加 solid 障碍。
// ---------------------------------------------------------------------------
function generateContainerFromBounds() {
    const b = sceneBounds || {
        minX: -ROOM_SPAN / 2, maxX: ROOM_SPAN / 2,
        minY: 0, maxY: 3, minZ: -ROOM_SPAN / 2, maxZ: ROOM_SPAN / 2
    };
    const cx = (b.minX + b.maxX) / 2, cy = (b.minY + b.maxY) / 2, cz = (b.minZ + b.maxZ) / 2;
    const hx = Math.max(0.5, (b.maxX - b.minX) / 2);
    const hy = Math.max(0.5, (b.maxY - b.minY) / 2);
    const hz = Math.max(0.5, (b.maxZ - b.minZ) / 2);
    // 出生点默认在盒中心，再沿 +X 挪两个角色身高（更贴近走廊入口的取景），
    // 并夹到盒内壁避免越界。
    const spawnX = Math.min(cx + charHeight * 2, b.maxX - charRadius);
    return {
        v: LEVEL_VERSION,
        groundY: +b.minY.toFixed(3),
        // spawn: [+spawnX.toFixed(2), +cz.toFixed(2)],
        spawn: [-1.3, -1.3],
        spawnYaw: 90,
        boxes: [{
            name: '容纳盒',
            kind: 'container',
            c: [+cx.toFixed(2), +cy.toFixed(2), +cz.toFixed(2)],
            h: [+hx.toFixed(2), +hy.toFixed(2), +hz.toFixed(2)]
        }]
    };
}

// ---------------------------------------------------------------------------
// 加载 3DGS 场景（LOD/octree，入口 lod-meta.json）。PlayCanvas 内置 gsplat 加载器
// 会读元数据及其引用的 webp。归一化位姿用 computeSceneTransform 算好的 sceneTransform
// （与碰撞生成同源），未解码成功时退回一个仅翻转的兜底位姿。
// ---------------------------------------------------------------------------
function loadGSplat() {
    return new Promise((resolve, reject) => {
        const asset = new pc.Asset('venetian', 'gsplat', { url: GSPLAT_URL });
        asset.once('load', () => {
            const e = new pc.Entity('venetian');
            e.addComponent('gsplat', { asset });

            if (sceneTransform) {
                const t = sceneTransform;
                e.setLocalEulerAngles(180, 0, 0);               // SuperSplat Y-down 校正
                e.setLocalScale(t.scale, t.scale, t.scale);
                e.setLocalPosition(t.offset[0], t.offset[1], t.offset[2]);
            } else {
                // 兜底：点云没解码成功，尽量用引擎自带包围盒归一化。
                const ab = e.gsplat.resource && e.gsplat.resource.aabb;
                e.setLocalEulerAngles(180, 0, 0);
                if (ab) {
                    const c = ab.center, h = ab.halfExtents;
                    const horiz = Math.max(h.x, h.z) * 2;
                    const s = horiz > 1e-3 ? ROOM_SPAN / horiz : 1;
                    sceneScale = s;
                    e.setLocalScale(s, s, s);
                    const floorY = -c.y * s - h.y * s;
                    e.setLocalPosition(-c.x * s, -floorY, c.z * s);
                }
            }
            app.root.addChild(e);
            resolve();
        });
        asset.once('error', err => reject(new Error('3DGS 加载失败: ' + err)));
        app.assets.add(asset);
        app.assets.load(asset);
    });
}

// ---------------------------------------------------------------------------
// 加载角色 GLB（含 Walking/Jump 动画）。用一个空的 charEntity 作为「物理体」承载
// 移动与碰撞，GLB 实例化出的可视网格作为它的子节点（便于单独缩放/偏移/隐藏）。
// ---------------------------------------------------------------------------
function loadCharacter() {
    return new Promise((resolve, reject) => {
        const asset = new pc.Asset('alvin', 'container', { url: CHAR_URL });
        asset.once('load', () => {
            charEntity = new pc.Entity('character');
            app.root.addChild(charEntity);

            // 实例化蒙皮渲染实体（带 render 组件的层级）。
            charVisual = asset.resource.instantiateRenderEntity();
            charEntity.addChild(charVisual);

            // 按真实包围盒把角色缩到约 CHAR_H 米高，脚底贴到 y=0。
            // 场景归一化后层高约 2m，角色取 1.6m（接近真人）与之协调；
            // 对应的碰撞半径 charRadius / 高度 charHeight 常量已同步。
            const CHAR_H = 0.4;
            let vmin = [1e9, 1e9, 1e9], vmax = [-1e9, -1e9, -1e9];
            charVisual.findComponents('render').forEach(rc => {
                rc.meshInstances.forEach(mi => {
                    const a = mi.aabb;
                    const c = a.center, hh = a.halfExtents;
                    const lo = [c.x - hh.x, c.y - hh.y, c.z - hh.z];
                    const hi = [c.x + hh.x, c.y + hh.y, c.z + hh.z];
                    for (let k = 0; k < 3; k++) {
                        vmin[k] = Math.min(vmin[k], lo[k]); vmax[k] = Math.max(vmax[k], hi[k]);
                    }
                });
            });
            const rawH = (vmax[1] - vmin[1]) || 1;
            const cs = CHAR_H / rawH;
            charScale = cs;
            charVisual.setLocalScale(cs, cs, cs);
            // 脚底对齐：把网格最低点抬到 charEntity 原点（脚在 y=0）。
            charVisual.setLocalPosition(-((vmin[0] + vmax[0]) / 2) * cs, -vmin[1] * cs, -((vmin[2] + vmax[2]) / 2) * cs);

            // anim 组件：把合并进 GLB 的 Walking/Jump 两个动画注册进状态机基础层。
            charEntity.addComponent('anim', { activate: true });
            const anims = asset.resource.animations || [];
            anims.forEach(a => {
                const track = a.resource;
                // track 名即我们离线合并时设定的 clip 名（Walking / Jump）。
                app.__tracks = app.__tracks || {};
                app.__tracks[track.name] = track;
            });
            // 建立最简状态图：Idle(空) / Walking / Jump 三态，手动 play 切换。
            setupAnimStates();

            // 初始出生点：3DGS 场景中心地面附近（buildColliders 里会据包围盒微调）。
            charEntity.setLocalPosition(0, 0, 0);
            resolve();
        });
        asset.once('error', err => reject(new Error('角色加载失败: ' + err)));
        app.assets.add(asset);
        app.assets.load(asset);
    });
}

// 用 anim 组件注册各状态动画。组件级 assignAnimation(name, track) 首次调用会自动
// 建立 Base 层（START→首个状态），后续调用往 baseLayer 追加状态；切换用 transition。
function setupAnimStates() {
    const anim = charEntity.anim;
    const tracks = app.__tracks || {};
    // 站立 Idle 作为首个默认状态（若无 Idle track 则退回 EMPTY 绑定姿态）。
    if (tracks['Idle']) anim.assignAnimation('Idle', tracks['Idle']);
    else                anim.assignAnimation('Idle', pc.AnimTrack.EMPTY);
    if (tracks['Walking']) anim.assignAnimation('Walking', tracks['Walking']);
    if (tracks['Running']) anim.assignAnimation('Running', tracks['Running']);
    if (tracks['Jump'])    anim.assignAnimation('Jump', tracks['Jump']);
    playClip('Idle');
}

// 切换动作：底层 anim 用 transition 到指定状态名。
function playClip(name) {
    curClip = name;
    if (charEntity && charEntity.anim) {
        charEntity.anim.baseLayer.transition(name, 0.2);
    }
    // 更新本页/embed 面板按钮高亮由调用方处理。
}

// ---------------------------------------------------------------------------
// 碰撞代理：本 Demo 的教学核心。3DGS 无几何，所以：
//   · container 盒：角色被约束在盒内（四壁挡人），盒底即可站立地面 groundY。
//   · solid 盒：轴对齐实心障碍（柱子/家具），角色圆柱与之做水平推出。
// 这些盒子默认不渲染；勾选「显示碰撞代理」或进入编辑模式时用半透明线框画出来。
//
// 默认由 generateContainerFromBounds 从高斯鲁棒包围盒生成「一个容纳盒」，作为默认 level；
// 编辑器可拖动六面箭头 / 滑块微调，或「从高斯重算」重新生成，也可再手动加 solid 障碍。
// ---------------------------------------------------------------------------
function buildColliders() {
    groundY = level.groundY;

    colliderRoot = new pc.Entity('colliders');
    app.root.addChild(colliderRoot);

    // 半透明地面辅助平面：编辑模式下用来肉眼对齐真实地板高度。
    groundPlane = new pc.Entity('groundPlane');
    groundPlane.addComponent('render', { type: 'plane' });
    const gm = new pc.StandardMaterial();
    gm.diffuse = new pc.Color(0.2, 0.5, 0.9);
    gm.emissive = new pc.Color(0.15, 0.35, 0.7);
    gm.opacity = 0.22;
    gm.blendType = pc.BLEND_NORMAL;
    gm.depthWrite = false;
    gm.cull = pc.CULLFACE_NONE;
    gm.update();
    groundPlane.render.material = gm;
    groundPlane.setLocalScale(18, 1, 18);
    groundPlane.enabled = false;
    colliderRoot.addChild(groundPlane);

    rebuildColliderVisuals();

    // 出生点/朝向取自 level。
    charEntity.setLocalPosition(level.spawn[0], groundY, level.spawn[1]);
    charEntity.setLocalEulerAngles(0, level.spawnYaw, 0);
}

// 依据 level.boxes 重建碰撞数据与线框（编辑器增删/改盒后调用）。
function rebuildColliderVisuals() {
    // 清掉旧的盒可视化（保留 groundPlane）与碰撞数据。
    colliders.length = 0;
    colliderRoot.children.slice().forEach(c => { if (c !== groundPlane) c.destroy(); });

    level.boxes.forEach((b, i) => {
        const min = [b.c[0] - b.h[0], b.c[1] - b.h[1], b.c[2] - b.h[2]];
        const max = [b.c[0] + b.h[0], b.c[1] + b.h[1], b.c[2] + b.h[2]];
        const kind = b.kind || 'solid';

        const vis = new pc.Entity('collider_' + i);
        vis.addComponent('render', { type: 'box' });
        const mat = new pc.StandardMaterial();
        const sel = (i === selectedBox);
        // 容纳盒用蓝青色（表示「可走区域」），实心障碍用绿色；选中一律高亮黄。
        let col;
        if (sel) col = new pc.Color(0.95, 0.85, 0.1);
        else if (kind === 'container') col = new pc.Color(0.25, 0.6, 0.95);
        else col = new pc.Color(0.1, 0.9, 0.6);
        mat.diffuse = col;
        mat.emissive = col;
        mat.opacity = sel ? 0.28 : 0.14;
        mat.blendType = pc.BLEND_NORMAL;
        mat.depthWrite = false;
        mat.cull = pc.CULLFACE_NONE;
        mat.update();
        vis.render.material = mat;
        vis.setLocalPosition(b.c[0], b.c[1], b.c[2]);
        vis.setLocalScale(b.h[0] * 2, b.h[1] * 2, b.h[2] * 2);
        vis.enabled = showCollider || editMode;
        colliderRoot.addChild(vis);

        colliders.push({ min, max, kind });
    });

    // 选中盒时重建六面拖拽箭头（仅编辑模式）。
    rebuildGizmo();

    // 容纳盒的盒底就是可站立地面：拖动其底面/整体移动时，groundY 自动跟随，
    // 保证角色始终踩在盒底而不是一个脱节的独立地面高度。
    syncGroundToContainer();
}

// 若存在 container 盒，把 groundY 对齐到其盒底（min Y）。落地的角色随之抬到新地面。
function syncGroundToContainer() {
    const con = colliders.find(c => c.kind === 'container');
    if (!con) return;
    const floor = con.min[1] + GROUND_LIFT;   // 盒底之上再抬高半个角色身高
    level.groundY = groundY = +floor.toFixed(3);
    if (groundPlane) groundPlane.setLocalPosition(0, groundY, 0);
    if (E('e-ground'))   E('e-ground').value = groundY;
    if (E('e-ground-n')) E('e-ground-n').value = groundY;
    if (charEntity && onGround) {
        const p = charEntity.getLocalPosition();
        if (p.y < groundY) charEntity.setLocalPosition(p.x, groundY, p.z);
    }
}

// ---------------------------------------------------------------------------
// 六面拖拽箭头 gizmo
// ---------------------------------------------------------------------------
// 在选中盒的 6 个面中心各放一个圆锥箭头（沿 ±X/±Y/±Z 指向盒外）。鼠标按下时把每个箭头
// 投影到屏幕，命中最近且足够近的箭头即进入拖拽：用鼠标射线与该轴直线求最近点得到该面的
// 新世界坐标，对面保持不动，反算盒的中心 c 与半尺寸 h。整套只在编辑模式 + 选中盒时存在。
// ---------------------------------------------------------------------------
const AXIS_COLOR = [
    new pc.Color(0.95, 0.25, 0.25),   // X 红
    new pc.Color(0.30, 0.85, 0.30),   // Y 绿
    new pc.Color(0.30, 0.55, 0.98)    // Z 蓝
];
function clearGizmo() {
    gizmoArrows.length = 0;
    if (gizmoRoot) { gizmoRoot.destroy(); gizmoRoot = null; }
}
function rebuildGizmo() {
    clearGizmo();
    if (!editMode || selectedBox < 0 || !level || !level.boxes[selectedBox]) return;
    const b = level.boxes[selectedBox];
    gizmoRoot = new pc.Entity('gizmo');
    app.root.addChild(gizmoRoot);
    // 箭头大小随盒尺寸自适应（但有上下限），避免大盒上看不见、小盒上过大。
    const size = Math.max(0.25, Math.min(0.9, Math.min(b.h[0], b.h[1], b.h[2]) * 0.6));
    for (let axis = 0; axis < 3; axis++) {
        for (const dir of [1, -1]) {
            const arrow = new pc.Entity('arrow_' + axis + '_' + dir);
            arrow.addComponent('render', { type: 'cone' });
            const m = new pc.StandardMaterial();
            m.diffuse = AXIS_COLOR[axis];
            m.emissive = AXIS_COLOR[axis];
            m.useLighting = false;
            m.update();
            arrow.render.material = m;
            // 圆锥默认沿 +Y 且尖朝上，先按轴旋转到目标方向。
            if (axis === 0) arrow.setLocalEulerAngles(0, 0, dir > 0 ? -90 : 90);
            else if (axis === 1) arrow.setLocalEulerAngles(0, 0, dir > 0 ? 0 : 180);
            else arrow.setLocalEulerAngles(dir > 0 ? 90 : -90, 0, 0);
            arrow.setLocalScale(size * 0.5, size, size * 0.5);
            gizmoRoot.addChild(arrow);
            gizmoArrows.push({ entity: arrow, axis, dir });
        }
    }
    positionGizmo();
}
// 把 6 个箭头摆到当前选中盒的 6 个面中心（拖拽或改盒后调用，避免重建实体）。
function positionGizmo() {
    if (!gizmoRoot || selectedBox < 0 || !level.boxes[selectedBox]) return;
    const b = level.boxes[selectedBox];
    const off = 0.4;   // 箭头基座离面一点，视觉上更清楚
    gizmoArrows.forEach(g => {
        const p = [b.c[0], b.c[1], b.c[2]];
        p[g.axis] += g.dir * (b.h[g.axis] + off);
        g.entity.setLocalPosition(p[0], p[1], p[2]);
    });
}
// 屏幕坐标 → 命中的箭头（<PICK_PX 像素）。未命中返回 null。
const PICK_PX = 28;
function pickArrow(sx, sy) {
    if (!gizmoArrows.length) return null;
    let best = null, bestD = PICK_PX;
    const tmp = new pc.Vec3();
    gizmoArrows.forEach(g => {
        const wp = g.entity.getPosition();
        cameraEntity.camera.worldToScreen(wp, tmp);
        if (tmp.z < 0) return;   // 相机背后
        const d = Math.hypot(tmp.x - sx, tmp.y - sy);
        if (d < bestD) { bestD = d; best = g; }
    });
    return best;
}
// 从屏幕点构造世界射线（origin + dir，dir 归一化）。
function screenRay(sx, sy) {
    const near = cameraEntity.camera.screenToWorld(sx, sy, cameraEntity.camera.nearClip);
    const far  = cameraEntity.camera.screenToWorld(sx, sy, cameraEntity.camera.farClip);
    const dir = new pc.Vec3().sub2(far, near).normalize();
    return { o: near, d: dir };
}
// 射线与「过盒心、沿 axis 的直线」求最近点，返回该点在 axis 上的世界坐标分量。
// 直线：L(t)=C + t*A（A 为单位轴向）。两直线最近点的经典闭式解。
function rayAxisClosest(ray, axis) {
    const b = level.boxes[selectedBox];
    const C = [b.c[0], b.c[1], b.c[2]];
    const A = [0, 0, 0]; A[axis] = 1;
    const o = [ray.o.x, ray.o.y, ray.o.z], d = [ray.d.x, ray.d.y, ray.d.z];
    // 记 r0=o-C。解 min over (s,t) |o + s d - (C + t A)|^2
    const r0 = [o[0] - C[0], o[1] - C[1], o[2] - C[2]];
    const dd = d[0] * d[0] + d[1] * d[1] + d[2] * d[2];      // =1
    const da = d[0] * A[0] + d[1] * A[1] + d[2] * A[2];      // =d[axis]
    const aa = 1;                                            // A·A
    const dr = d[0] * r0[0] + d[1] * r0[1] + d[2] * r0[2];
    const ar = r0[axis];
    const denom = dd * aa - da * da;
    if (Math.abs(denom) < 1e-6) return C[axis];              // 射线与轴近平行
    // t = (dd*ar - da*dr) / (dd*aa - da*da)  → 轴参数
    const t = (dd * ar - da * dr) / denom;
    return C[axis] + t;                                      // 世界坐标分量
}

// 应用地面高度变化：更新 groundY、辅助平面位置，并把落地的角色抬到新地面。
function applyGroundY(y) {
    level.groundY = groundY = y;
    if (groundPlane) groundPlane.setLocalPosition(0, y, 0);
    if (charEntity && onGround) {
        const p = charEntity.getLocalPosition();
        charEntity.setLocalPosition(p.x, y, p.z);
    }
    saveLevel();
}

// 角色对碰撞盒的水平约束，按盒的 kind 分两种语义：
//   · container（容纳盒）：角色被「关」在盒内——把圆心 XZ 夹到盒内壁 [min+r, max-r]。
//   · solid（实心障碍）：角色被推到盒外——圆心到 AABB 最近点若小于半径则沿法向推出。
function resolveCollision(px, pz) {
    for (const c of colliders) {
        if (c.kind === 'container') {
            // 盒太小时（内壁交叉）退化为夹到中心，避免抖动。
            const loX = c.min[0] + charRadius, hiX = c.max[0] - charRadius;
            const loZ = c.min[2] + charRadius, hiZ = c.max[2] - charRadius;
            px = loX <= hiX ? Math.max(loX, Math.min(px, hiX)) : (c.min[0] + c.max[0]) / 2;
            pz = loZ <= hiZ ? Math.max(loZ, Math.min(pz, hiZ)) : (c.min[2] + c.max[2]) / 2;
        } else {
            // 实心障碍：把角色 XZ 推到盒外最近的边。
            const cx = Math.max(c.min[0], Math.min(px, c.max[0]));
            const cz = Math.max(c.min[2], Math.min(pz, c.max[2]));
            const dx = px - cx, dz = pz - cz;
            const d2 = dx * dx + dz * dz;
            if (d2 < charRadius * charRadius) {
                const d = Math.sqrt(d2) || 1e-4;
                const push = (charRadius - d) / d;
                px += dx * push;
                pz += dz * push;
            }
        }
    }
    return [px, pz];
}

// 若存在 container 盒，返回其「顶面高度」（用于跳跃时不让角色头顶穿出盒顶），否则 null。
function containerCeiling() {
    for (const c of colliders) if (c.kind === 'container') return c.max[1];
    return null;
}

// ---------------------------------------------------------------------------
// 每帧更新：处理键盘移动 + 碰撞 + 跳跃重力 + 相机跟随 + 动作切换。
// ---------------------------------------------------------------------------
function onUpdate(dt) {
    if (!charEntity) return;

    // 编辑模式：相机自由飞行，不跟随角色，方便飞进场景对齐地面/碰撞盒。
    if (editMode) { updateFlyCamera(dt); return; }

    const pos = charEntity.getLocalPosition();
    let px = pos.x, py = pos.y, pz = pos.z;

    // 相机基于 yaw 得到「前 / 右」方向（在 XZ 平面），让 W 始终朝屏幕里走。
    const sinY = Math.sin(camYaw), cosY = Math.cos(camYaw);
    // 相机看向角色，front 指向远离相机的水平方向
    const fwd = [-sinY, -cosY];
    const right = [cosY, -sinY];

    let mx = 0, mz = 0;
    if (keys['w'] || keys['arrowup'])    { mx += fwd[0];  mz += fwd[1]; }
    if (keys['s'] || keys['arrowdown'])  { mx -= fwd[0];  mz -= fwd[1]; }
    if (keys['d'] || keys['arrowright']) { mx += right[0]; mz += right[1]; }
    if (keys['a'] || keys['arrowleft'])  { mx -= right[0]; mz -= right[1]; }

    const moving = (mx !== 0 || mz !== 0);
    // 按住 Shift 奔跑：移动速度加倍，动作切到 Running。
    const running = moving && (keys['shift'] || keys['shiftleft'] || keys['shiftright']);
    if (moving) {
        const len = Math.hypot(mx, mz);
        mx /= len; mz /= len;
        const runMul = running ? 2.2 : 1;
        const spd = 2.5 * moveSpeed * runMul * dt;
        px += mx * spd;
        pz += mz * spd;
        // 角色转向移动方向
        const yaw = Math.atan2(mx, mz) * 180 / Math.PI;
        charEntity.setLocalEulerAngles(0, yaw, 0);
    }

    // 水平碰撞推出
    [px, pz] = resolveCollision(px, pz);

    // 跳跃与重力
    if ((keys[' '] || keys['spacebar']) && onGround) {
        velY = JUMP_V; onGround = false;
        playClip('Jump');
    }
    velY += GRAVITY * dt;
    py += velY * dt;
    if (py <= groundY) { py = groundY; velY = 0; onGround = true; }
    // 容纳盒顶：跳跃时别让角色头顶穿出盒顶（留出角色高度余量）。
    const ceil = containerCeiling();
    if (ceil !== null) {
        const maxHead = ceil - charHeight;
        if (py > maxHead) { py = maxHead; if (velY > 0) velY = 0; }
    }

    charEntity.setLocalPosition(px, py, pz);

    // 动作状态机（非跳跃时）：Shift+移动->Running，移动->Walking，静止->Idle。
    if (onGround) {
        const want = running ? 'Running' : (moving ? 'Walking' : 'Idle');
        if (want !== curClip) playClip(want);
    }

    // console.log('pos', px.toFixed(2), py.toFixed(2), pz.toFixed(2), 'velY', velY.toFixed(2), 'onGround', onGround, 'clip', curClip);
    updateCamera(px, py, pz);
}

// 相机每帧跟随角色：以角色胸口为中心，按 yaw/pitch/dist 求相机位置。
function updateCamera(px, py, pz) {
    const target = [px, py + charHeight * 0.6, pz];
    const cp = Math.cos(camPitch), sp = Math.sin(camPitch);
    const ox = Math.sin(camYaw) * cp * camDist;
    const oy = sp * camDist;
    const oz = Math.cos(camYaw) * cp * camDist;
    cameraEntity.setLocalPosition(target[0] + ox, target[1] + oy, target[2] + oz);
    cameraEntity.lookAt(target[0], target[1], target[2]);
}

// 自由飞行相机（编辑模式）：WASD 沿视线水平移动，Q/E 升降，Shift 加速；
// 拖拽转 flyYaw/flyPitch。用于飞进 3DGS 场景肉眼对齐地面与碰撞盒。
function updateFlyCamera(dt) {
    const sinY = Math.sin(flyYaw), cosY = Math.cos(flyYaw);
    const fwd = [-sinY, -cosY];       // 水平前向
    const right = [cosY, -sinY];
    const fast = (keys['shift'] || keys['shiftleft'] || keys['shiftright']) ? 3 : 1;
    const spd = 6 * fast * dt;

    let dx = 0, dz = 0, dy = 0;
    if (keys['w'] || keys['arrowup'])    { dx += fwd[0];  dz += fwd[1]; }
    if (keys['s'] || keys['arrowdown'])  { dx -= fwd[0];  dz -= fwd[1]; }
    if (keys['d'] || keys['arrowright']) { dx += right[0]; dz += right[1]; }
    if (keys['a'] || keys['arrowleft'])  { dx -= right[0]; dz -= right[1]; }
    if (keys['e'] || keys[' '])          { dy += 1; }
    if (keys['q'])                       { dy -= 1; }
    flyPos[0] += dx * spd;
    flyPos[1] += dy * spd;
    flyPos[2] += dz * spd;

    // 由 yaw/pitch 求看向点
    const cp = Math.cos(flyPitch), sp = Math.sin(flyPitch);
    const lookAt = [
        flyPos[0] - sinY * cp,
        flyPos[1] + sp,
        flyPos[2] - cosY * cp
    ];
    cameraEntity.setLocalPosition(flyPos[0], flyPos[1], flyPos[2]);
    cameraEntity.lookAt(lookAt[0], lookAt[1], lookAt[2]);
}

// ---------------------------------------------------------------------------
// 输入：键盘走动（原生 keydown/keyup，避免依赖 pc.Keyboard 的键码表）；
// 鼠标拖动旋转相机 yaw/pitch，滚轮缩放 dist。
// ---------------------------------------------------------------------------
function setupInput() {
    const canvas = app.graphicsDevice.canvas;

    window.addEventListener('keydown', e => {
        const k = e.key.toLowerCase();
        keys[k] = true;
        // 方向键/空格避免滚动页面（画布有焦点时）
        if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' '].includes(k)
            && document.activeElement === canvas) e.preventDefault();
    });
    window.addEventListener('keyup', e => { keys[e.key.toLowerCase()] = false; });

    // clientX/Y → 画布像素坐标（worldToScreen/screenToWorld 用的是画布像素空间）。
    function canvasXY(e) {
        const r = canvas.getBoundingClientRect();
        return [
            (e.clientX - r.left) * (canvas.width / r.width),
            (e.clientY - r.top) * (canvas.height / r.height)
        ];
    }

    canvas.addEventListener('mousedown', e => {
        canvas.focus();
        // 编辑模式下先判断是否点中拖拽箭头：命中则进入 gizmo 拖拽，不转相机。
        if (editMode && selectedBox >= 0) {
            const [sx, sy] = canvasXY(e);
            const hit = pickArrow(sx, sy);
            if (hit) {
                const b = level.boxes[selectedBox];
                gizmoDrag = {
                    axis: hit.axis, dir: hit.dir,
                    // 固定「对面」的世界坐标，拖动只改被抓的这一面。
                    fixedFace: b.c[hit.axis] - hit.dir * b.h[hit.axis]
                };
                dragging = false;
                setStatus('拖动中：沿 ' + 'XYZ'[hit.axis] + ' 轴推拉盒面。');
                e.preventDefault();
                return;
            }
        }
        dragging = true; lastX = e.clientX; lastY = e.clientY;
    });
    window.addEventListener('mouseup', () => { dragging = false; gizmoDrag = null; });
    window.addEventListener('mousemove', e => {
        // gizmo 拖拽优先：把被抓的面拖到鼠标射线在该轴上的最近点。
        if (gizmoDrag) {
            const [sx, sy] = canvasXY(e);
            const ray = screenRay(sx, sy);
            let face = rayAxisClosest(ray, gizmoDrag.axis);
            const MINH = 0.15;                        // 最小半尺寸，防止盒被拉扁
            const fixed = gizmoDrag.fixedFace;
            // 保证被拖面在固定面的正确一侧（含最小厚度）。
            if (gizmoDrag.dir > 0) face = Math.max(face, fixed + 2 * MINH);
            else                   face = Math.min(face, fixed - 2 * MINH);
            const b = level.boxes[selectedBox];
            b.c[gizmoDrag.axis] = +((face + fixed) / 2).toFixed(3);
            b.h[gizmoDrag.axis] = +(Math.abs(face - fixed) / 2).toFixed(3);
            saveLevel();
            rebuildColliderVisuals();               // 重画盒（内部会重建/摆放 gizmo + 同步地面）
            syncBoxFields();                        // 同步滑块数字
            return;
        }
        if (!dragging) return;
        if (editMode) {
            flyYaw   -= (e.clientX - lastX) * 0.006;
            flyPitch -= (e.clientY - lastY) * 0.006;
            flyPitch = Math.max(-1.4, Math.min(1.4, flyPitch));
        } else {
            camYaw   -= (e.clientX - lastX) * 0.008;
            camPitch += (e.clientY - lastY) * 0.006;
            camPitch = Math.max(-0.2, Math.min(1.2, camPitch));
        }
        lastX = e.clientX; lastY = e.clientY;
    });
    canvas.addEventListener('wheel', e => {
        if (editMode) {
            // 编辑模式：滚轮沿相机视线方向前进/后退（拉近/拉远）。
            const cp = Math.cos(flyPitch), sp = Math.sin(flyPitch);
            const fwd = [-Math.sin(flyYaw) * cp, sp, -Math.cos(flyYaw) * cp];
            const step = -e.deltaY * 0.01;   // 向上滚（deltaY<0）前进
            flyPos[0] += fwd[0] * step;
            flyPos[1] += fwd[1] * step;
            flyPos[2] += fwd[2] * step;
        } else {
            camDist = Math.max(0.5, Math.min(6, camDist + e.deltaY * 0.002));
        }
        e.preventDefault();
    }, { passive: false });
}

// ---------------------------------------------------------------------------
// 状态设置函数（本页 UI 与 embed postMessage 共用）
// ---------------------------------------------------------------------------
function setSpeed(v)        { moveSpeed = v; }
function setShowCollider(on) {
    showCollider = !!on;
    updateColliderVisibility();
}
function setCharVisible(on) { if (charVisual) charVisual.enabled = !!on; }

// 碰撞盒线框：编辑模式或勾选「显示碰撞代理」时可见；地面平面仅编辑模式可见。
function updateColliderVisibility() {
    if (!colliderRoot) return;
    const showBoxes = showCollider || editMode;
    colliderRoot.children.forEach(c => {
        if (c === groundPlane) c.enabled = editMode;
        else c.enabled = showBoxes;
    });
}

// ---------------------------------------------------------------------------
// 编辑模式切换：进入时自由飞行相机从「当前第三人称相机的实际位姿」接管（视角不跳变），
// 显示地面平面与所有碰撞盒；退出时相机回到第三人称跟随角色。
// ---------------------------------------------------------------------------
function setEditMode(on) {
    editMode = !!on;
    if (editMode) {
        // 进入编辑：默认选中第一个盒，这样六面拖拽箭头立即可见可用。
        if (selectedBox < 0 && level && level.boxes.length) selectedBox = 0;
        // 无缝接管：沿用相机当前的位置与朝向，避免视角突然跳到别处。
        const cp = cameraEntity.getLocalPosition();
        flyPos[0] = cp.x; flyPos[1] = cp.y; flyPos[2] = cp.z;
        // 从相机 forward 向量反解 yaw/pitch（与 updateFlyCamera 的约定一致：
        // forward = (-sinYaw*cosPitch, sinPitch, -cosYaw*cosPitch)）。
        const f = cameraEntity.forward;
        flyPitch = Math.asin(Math.max(-1, Math.min(1, f.y)));
        flyYaw = Math.atan2(-f.x, -f.z);
        if (groundPlane) groundPlane.setLocalPosition(0, level.groundY, 0);
    }
    updateColliderVisibility();
    rebuildColliderVisuals();  // 刷新选中高亮
    if (typeof syncEditorPanel === 'function') syncEditorPanel();
}

// 本页控件（embed 模式下这些控件被隐藏，改由主页面经 postMessage 驱动）
function bindLocalUI() {
    const sp = document.getElementById('s-speed');
    const spv = document.getElementById('v-speed');
    if (sp) sp.addEventListener('input', function () {
        setSpeed(this.value / 100);
        spv.textContent = moveSpeed.toFixed(2);
    });
    const cc = document.getElementById('c-collider');
    if (cc) cc.addEventListener('change', function () { setShowCollider(this.checked); });
    const ch = document.getElementById('c-char');
    if (ch) ch.addEventListener('change', function () { setCharVisible(this.checked); });

    const box = document.getElementById('clip-buttons');
    if (box) box.querySelectorAll('button').forEach(btn => {
        btn.addEventListener('click', () => {
            playClip(btn.getAttribute('data-clip'));
            box.querySelectorAll('button').forEach(b => b.classList.remove('on'));
            btn.classList.add('on');
        });
    });

    bindEditorUI();
}

// ---------------------------------------------------------------------------
// 碰撞编辑器 UI 绑定：地面高度、碰撞盒增删/选择、中心与半尺寸调节、出生点、导出/重置。
// 所有改动实时写入 level 并保存到 localStorage，刷新后保持。
// ---------------------------------------------------------------------------
const E = id => document.getElementById(id);
function bindEditorUI() {
    const btn = E('btn-edit');
    if (btn) btn.addEventListener('click', () => {
        setEditMode(!editMode);
        btn.textContent = editMode ? '✓ 退出编辑模式' : '🛠 进入编辑模式';
        btn.classList.toggle('on', editMode);
        E('editor').classList.toggle('off', !editMode);
        setStatus(editMode
            ? '编辑模式：WASD 平移 / Q,E 升降 / Shift 加速 / 拖拽转视角。调好后「导出配置」。'
            : '就绪：点击画布，用 WASD/方向键移动，空格跳。');
    });

    // 地面高度（滑块与数字框互相同步）
    const applyG = v => { v = +v; E('e-ground').value = v; E('e-ground-n').value = v; applyGroundY(v); };
    if (E('e-ground'))   E('e-ground').addEventListener('input', function () { applyG(this.value); });
    if (E('e-ground-n')) E('e-ground-n').addEventListener('input', function () { applyG(this.value); });

    // 盒子选择
    if (E('e-select')) E('e-select').addEventListener('change', function () {
        selectedBox = +this.value;
        rebuildColliderVisuals();
        syncBoxFields();
    });

    // 新增 / 删除盒（手动新增默认是 solid 实心障碍：柱子/家具，人从外面被挡）。
    if (E('e-add')) E('e-add').addEventListener('click', () => {
        const p = charEntity.getLocalPosition();
        level.boxes.push({ name: '障碍' + (level.boxes.length + 1), kind: 'solid', c: [p.x, level.groundY + 1, p.z], h: [1, 1, 1] });
        selectedBox = level.boxes.length - 1;
        saveLevel(); rebuildColliderVisuals(); syncEditorPanel();
    });
    if (E('e-del')) E('e-del').addEventListener('click', () => {
        if (selectedBox < 0) return;
        level.boxes.splice(selectedBox, 1);
        selectedBox = Math.min(selectedBox, level.boxes.length - 1);
        saveLevel(); rebuildColliderVisuals(); syncEditorPanel();
    });

    // 中心/半尺寸六个轴：滑块 + 数字框
    [['cx', 'c', 0], ['cy', 'c', 1], ['cz', 'c', 2],
     ['hx', 'h', 0], ['hy', 'h', 1], ['hz', 'h', 2]].forEach(([id, key, idx]) => {
        const set = v => {
            if (selectedBox < 0) return;
            v = +v;
            level.boxes[selectedBox][key][idx] = v;
            E('e-' + id).value = v; E('e-' + id + '-n').value = v;
            saveLevel(); rebuildColliderVisuals();
        };
        if (E('e-' + id))       E('e-' + id).addEventListener('input', function () { set(this.value); });
        if (E('e-' + id + '-n')) E('e-' + id + '-n').addEventListener('input', function () { set(this.value); });
    });

    // 出生点设到相机脚下 / 相机飞到角色
    if (E('e-spawn')) E('e-spawn').addEventListener('click', () => {
        level.spawn = [+flyPos[0].toFixed(2), +flyPos[2].toFixed(2)];
        saveLevel();
        charEntity.setLocalPosition(level.spawn[0], level.groundY, level.spawn[1]);
        setStatus('出生点已设为 (' + level.spawn[0] + ', ' + level.spawn[1] + ')');
    });
    if (E('e-goto')) E('e-goto').addEventListener('click', () => {
        const p = charEntity.getLocalPosition();
        flyPos[0] = p.x; flyPos[1] = p.y + 6; flyPos[2] = p.z + 10;
        flyYaw = Math.PI; flyPitch = -0.4;
    });

    // 导出 / 重置 / 从高斯重算
    if (E('e-export')) E('e-export').addEventListener('click', () => {
        E('e-json').value = JSON.stringify(level, null, 4);
        E('e-json').select();
    });
    // 重置：回到「自动生成」的 autoLevel（无则占位），而非旧硬编码。
    if (E('e-reset')) E('e-reset').addEventListener('click', () => {
        if (!confirm('重置为默认（自动生成）配置？当前编辑将丢失。')) return;
        applyLevel(JSON.parse(JSON.stringify(autoLevel || FALLBACK_LEVEL)));
    });
    // 从高斯重算：用鲁棒包围盒重新生成容纳盒并覆盖（自动对齐后再手动拉箭头微调）。
    if (E('e-regen')) E('e-regen').addEventListener('click', () => {
        if (!sceneBounds) {
            setStatus('无高斯包围盒数据，无法重算碰撞。'); return;
        }
        if (!confirm('从高斯点云重新生成容纳盒？将覆盖当前所有盒子。')) return;
        autoLevel = generateContainerFromBounds();
        applyLevel(JSON.parse(JSON.stringify(autoLevel)));
        setStatus('已重新生成容纳盒，可拖动六面箭头微调。');
    });

    syncEditorPanel();
}

// 把一份完整 level 应用为当前关卡（重置/重算共用）。
function applyLevel(lv) {
    level = lv;
    selectedBox = level.boxes.length ? 0 : -1;
    saveLevel();
    groundY = level.groundY;
    applyGroundY(level.groundY);
    rebuildColliderVisuals();
    if (charEntity) {
        charEntity.setLocalPosition(level.spawn[0], level.groundY, level.spawn[1]);
        charEntity.setLocalEulerAngles(0, level.spawnYaw, 0);
    }
    syncEditorPanel();
}

// 重建下拉列表 + 同步所有字段到当前 level/选中盒。
function syncEditorPanel() {
    const sel = E('e-select');
    if (!sel || !level) return;         // level 在场景加载后才就绪（首次 bindUI 时可能尚空）
    sel.innerHTML = '';
    level.boxes.forEach((b, i) => {
        const o = document.createElement('option');
        o.value = i; o.textContent = (i + 1) + '. ' + (b.name || '盒');
        sel.appendChild(o);
    });
    if (selectedBox < 0 && level.boxes.length) selectedBox = 0;
    sel.value = selectedBox;
    if (E('e-ground'))   E('e-ground').value = level.groundY;
    if (E('e-ground-n')) E('e-ground-n').value = level.groundY;
    syncBoxFields();
}

// 把当前选中盒的中心/半尺寸写进六个滑块+数字框。
function syncBoxFields() {
    if (selectedBox < 0 || !level.boxes[selectedBox]) return;
    const b = level.boxes[selectedBox];
    const put = (id, v) => { if (E('e-' + id)) E('e-' + id).value = v; if (E('e-' + id + '-n')) E('e-' + id + '-n').value = v; };
    put('cx', b.c[0]); put('cy', b.c[1]); put('cz', b.c[2]);
    put('hx', b.h[0]); put('hy', b.h[1]); put('hz', b.h[2]);
}

// ---------------------------------------------------------------------------
// embed 模式：接收主页面（index.html）经 postMessage 发来的控件事件。
// 约定与 neuralRender/skel 一致：{ __embedCtrl:true, target:'hybrid', key, value }
// ---------------------------------------------------------------------------
function setupEmbed() {
    if (!isEmbed) return;
    document.body.classList.add('embed');
    window.addEventListener('message', function (e) {
        const d = e.data;
        if (!d || !d.__embedCtrl || d.target !== 'hybrid') return;
        if (d.key === 'clip')          playClip(d.value);
        else if (d.key === 'speed')    setSpeed(+d.value);
        else if (d.key === 'collider') setShowCollider(!!d.value);
        else if (d.key === 'char')     setCharVisible(!!d.value);
    });
}

function resize() {
    if (app) app.resizeCanvas();
}
window.addEventListener('resize', resize);

// ---------------------------------------------------------------------------
main().catch(e => { setStatus('初始化失败：' + e.message); console.error(e); });
