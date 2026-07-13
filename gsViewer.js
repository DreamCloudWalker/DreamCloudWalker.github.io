// ============================================================================
// gsViewer.js —— WebGPU 3D 高斯泼溅查看器（加载真实 SOGS 模型）
// ----------------------------------------------------------------------------
// 与 gaussianSplat.js (WebGL2) 的区别 —— 这是本站首个 WebGPU demo：
//   · 加载真实训练的 3DGS 模型（SuperSplat 导出的 SOGS/WebP 格式，47 万高斯）
//   · GPU compute shader 做深度排序（bitonic sort），支撑百万级高斯
//   · 完整球谐 (SH degree 3)：颜色随视角变化（金属高光）
//
// SOGS 解码规格（splat-transform v2.7.1），已在 Python 中逐项验证：
//   means : (u*256+l)/65535 -> mins+t*(maxs-mins) [log域] -> sign*expm1
//   scales: RGB 各为 256 码本索引 -> exp(codebook[idx])
//   quats : a通道-252=最大分量索引, rgb=分量*sqrt2/255-1/sqrt2, 补回最大分量
//   sh0   : RGB 各为 256 码本索引 -> codebook[idx]; 颜色=0.5+0.2820948*sh0
//   opacity: sh0.webp 的 alpha 通道 / 255
//   shN   : labels(R+G*256)=聚类索引 -> centroids 纹理对应行的 15 像素(方向)
//           每像素 RGB 又是 256 码本索引 -> shN_codebook[idx]
// ============================================================================

const MODEL_DIR = 'gaussian/Lockheed Martin F-16 AM/0_0';
const SH_C0 = 0.28209479177387814;

let device = null, context = null, canvasFormat = null;
let gsCount = 0;
let contextLost = false;

// GPU 资源
let gpu = {};            // buffers / pipelines / bind groups
let camQuat = null, camRadius = 12.0, camTarget = [0, 0, 0];
let dragging = false, lastX = 0, lastY = 0, rafId = 0;
let lastFrameT = 0, fpsEMA = 0;   // FPS 统计
let continuous = false;           // 拖动时连续渲染以反映真实帧率
let sortDirty = true;             // 相机变化才需重排序；滑块等不触发重排
let lastSortT = 0;                // 上次重排时间（拖动中限流用）

// 控件状态
let shDegree = 3;        // 0..3 生效球谐阶数
let sortEnabled = true;
let scaleFactor = 1.0;
let lowpass = 0.3;       // 抗锯齿低通(锐度)：越小越锐，PlayCanvas 默认 0.3
let opacityK = 1.0;      // 不透明度增益：>1 让表面更实

// ---------------------------------------------------------------------------
async function main() {
    const statusEl = document.querySelector('#status');
    if (!navigator.gpu) {
        showError('此浏览器不支持 WebGPU。请用较新的 Chrome/Edge（chrome://flags 里确认 WebGPU 已启用）或 Safari 17+。');
        return;
    }
    const adapter = await navigator.gpu.requestAdapter();
    if (!adapter) { showError('无法获取 WebGPU adapter（可能是无独显或驱动限制）。'); return; }
    device = await adapter.requestDevice();
    device.lost.then(info => {
        contextLost = true;
        showError('WebGPU 设备丢失：' + info.message);
    });

    const canvas = document.querySelector('#gpucanvas');
    context = canvas.getContext('webgpu');
    canvasFormat = navigator.gpu.getPreferredCanvasFormat();
    context.configure({ device, format: canvasFormat, alphaMode: 'opaque' });
    // 按物理像素渲染，避免 HiDPI 屏上被拉伸模糊。上限 2 以控制 GPU 负载。
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssSize = 512;
    canvas.width = Math.round(cssSize * dpr);
    canvas.height = Math.round(cssSize * dpr);

    let framing = null;
    try {
        showStatus('[v3-pc-tuned] 加载并解码 SOGS 模型…');
        const data = await loadSOGS();
        gsCount = data.count;
        framing = { bbMin: data.bbMin, bbMax: data.bbMax };
        showStatus(`解码完成，${gsCount.toLocaleString()} 个高斯，正在建立 GPU 资源…`);
        buildGPU(data);
    } catch (e) {
        showError('加载/解码失败：' + e.message + '（请用本地静态服务器打开，且确认模型目录存在）');
        console.error(e);
        return;
    }

    initCamera(framing);
    bindUI();
    setupEmbed();
    requestRender();
}

function showError(msg) { const el = document.querySelector('#status'); if (el) el.textContent = '⚠ ' + msg; console.error(msg); }
function showStatus(msg) { const el = document.querySelector('#status'); if (el) el.textContent = msg; }
function gl_canvasW() { const c = document.querySelector('#gpucanvas'); return c ? `${c.width}×${c.height}` : '?'; }

// ---------------------------------------------------------------------------
// 读取一张 WebP 的像素（RGBA8）
async function loadPixels(name) {
    const url = MODEL_DIR + '/' + encodeURIComponent(name);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error('找不到 ' + name);
    const blob = await resp.blob();
    const bmp = await createImageBitmap(blob);
    const cv = new OffscreenCanvas(bmp.width, bmp.height);
    const ctx = cv.getContext('2d');
    ctx.drawImage(bmp, 0, 0);
    const px = ctx.getImageData(0, 0, bmp.width, bmp.height).data; // Uint8ClampedArray RGBA
    return { px, w: bmp.width, h: bmp.height };
}

// 完整解码 SOGS -> 各属性 typed array（与 Python 验证逻辑一致）
async function loadSOGS() {
    const meta = await fetch(MODEL_DIR + '/meta.json').then(r => r.json());
    const N = meta.count;

    const [ml, mu, sc, qa, s0, lab] = await Promise.all([
        loadPixels('means_l.webp'), loadPixels('means_u.webp'),
        loadPixels('scales.webp'), loadPixels('quats.webp'),
        loadPixels('sh0.webp'), loadPixels('shN_labels.webp'),
    ]);
    const cent = await loadPixels('shN_centroids.webp');

    const mins = meta.means.mins, maxs = meta.means.maxs;
    const scCb = meta.scales.codebook;
    const s0Cb = meta.sh0.codebook;
    const shNcb = meta.shN.codebook;
    const shBands = meta.shN.bands;                 // 3
    const shDirs = (shBands + 1) * (shBands + 1) - 1; // 15

    // 输出：位置(3) + scale(3) + quat(4) + colorDC(3) + opacity(1) = 14 / 高斯
    const base = new Float32Array(N * 14);
    // 高阶球谐：每高斯 shDirs*3 个系数，单独一块（较大，用 Float32）
    const shHi = new Float32Array(N * shDirs * 3);
    // 位置包围盒（翻转后坐标），用于相机自动取景
    const bbMin = [Infinity, Infinity, Infinity];
    const bbMax = [-Infinity, -Infinity, -Infinity];

    for (let i = 0; i < N; i++) {
        const p4 = i * 4;
        // means
        for (let c = 0; c < 3; c++) {
            const t = (mu.px[p4 + c] * 256 + ml.px[p4 + c]) / 65535;
            const lv = mins[c] + t * (maxs[c] - mins[c]);
            base[i * 14 + c] = Math.sign(lv) * (Math.exp(Math.abs(lv)) - 1);
        }
        // SOG 坐标系为 Y 向下：绕 Z 轴转 180°使机身正立（对齐 pcViewer 的
        // setLocalEulerAngles(0,0,180)）。位置 (x,y,z)->(-x,-y,z)，把旋转焊进
        // 数据里，排序与朝向即可保持一致，无需在每帧变换。
        base[i * 14]     = -base[i * 14];
        base[i * 14 + 1] = -base[i * 14 + 1];
        for (let c = 0; c < 3; c++) {
            const v = base[i * 14 + c];
            if (v < bbMin[c]) bbMin[c] = v;
            if (v > bbMax[c]) bbMax[c] = v;
        }
        // scales
        for (let c = 0; c < 3; c++) base[i * 14 + 3 + c] = Math.exp(scCb[sc.px[p4 + c]]);
        // quats（smallest-three 编码）：a通道-252=最大分量所在模式。
        // ⚠必须严格照抄 PlayCanvas 的 switch 布局——之前用 splice 插入位置
        // 与之不等价，导致约 3/4 高斯朝向错乱 = 满身毛刺（四轮 bug 的真凶）。
        const a = qa.px[p4]     / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const b = qa.px[p4 + 1] / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const c = qa.px[p4 + 2] / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const d = Math.sqrt(Math.max(0, 1 - (a * a + b * b + c * c)));
        const mode = qa.px[p4 + 3] - 252;
        let qx0, qy0, qz0, qw0;
        switch (mode) {
            case 0:  qx0 = a; qy0 = b; qz0 = c; qw0 = d; break;
            case 1:  qx0 = d; qy0 = b; qz0 = c; qw0 = a; break;
            case 2:  qx0 = b; qy0 = d; qz0 = c; qw0 = a; break;
            default: qx0 = b; qy0 = c; qz0 = d; qw0 = a; break; // case 3
        }
        // Z-180 旋转 qZ⊗q（qZ=(0,0,1,0)）：(x,y,z,w) -> (-y, x, w, -z)
        base[i * 14 + 6] = -qy0; base[i * 14 + 7] = qx0;
        base[i * 14 + 8] = qw0;  base[i * 14 + 9] = -qz0;
        // sh0 -> DC 颜色
        base[i * 14 + 10] = 0.5 + SH_C0 * s0Cb[s0.px[p4]];
        base[i * 14 + 11] = 0.5 + SH_C0 * s0Cb[s0.px[p4 + 1]];
        base[i * 14 + 12] = 0.5 + SH_C0 * s0Cb[s0.px[p4 + 2]];
        // opacity（sh0 alpha）
        base[i * 14 + 13] = s0.px[p4 + 3] / 255;
        // shN：labels -> 聚类索引 -> centroids 的 15 个方向系数
        // 布局：65536 聚类 × shDirs 方向 = 系数格，按行主序平铺在 centroids 图
        //   聚类 c 方向 d 的线性格号 = c*shDirs + d, x=idx%cw, y=idx//cw
        const cluster = lab.px[p4] + lab.px[p4 + 1] * 256;
        const cw = cent.w;
        for (let dI = 0; dI < shDirs; dI++) {
            const idx = cluster * shDirs + dI;
            const cp = ((idx % cw) + Math.floor(idx / cw) * cw) * 4; // = idx*4
            const o = (i * shDirs + dI) * 3;
            shHi[o]     = shNcb[cent.px[cp]];
            shHi[o + 1] = shNcb[cent.px[cp + 1]];
            shHi[o + 2] = shNcb[cent.px[cp + 2]];
        }
    }

    return { count: N, base, shHi, shDirs, bbMin, bbMax };
}

// ---------------------------------------------------------------------------
// WGSL：渲染着色器（顶点=高斯投影为屏幕椭圆，片元=高斯衰减+球谐颜色）
function renderWGSL(shDirs) {
    return `
struct Gaussian {
    // 14 float：pos(3) scale(3) quat(4) colorDC(3) opacity(1)
    px:f32, py:f32, pz:f32,
    sx:f32, sy:f32, sz:f32,
    qx:f32, qy:f32, qz:f32, qw:f32,
    cr:f32, cg:f32, cb:f32, op:f32,
};
struct Uni {
    view: mat4x4<f32>,
    proj: mat4x4<f32>,
    camPos: vec3<f32>,
    viewport: vec2<f32>,
    scaleFactor: f32,
    shDegree: i32,
    lowpass: f32,      // 抗锯齿低通(dilation)值，越小越锐；PlayCanvas 默认 0.3
    opacityK: f32,     // 不透明度增益，>1 让表面更实
};
@group(0) @binding(0) var<storage, read> gauss: array<Gaussian>;
@group(0) @binding(1) var<storage, read> shHi: array<f32>;   // N*shDirs*3
@group(0) @binding(2) var<storage, read> order: array<u32>;  // 排序后的高斯索引
@group(0) @binding(3) var<uniform> U: Uni;

struct VSOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) color: vec3<f32>,
    @location(1) uv: vec2<f32>,           // quad 局部坐标(-1..1)，即椭圆归一化坐标
    @location(2) opacity: f32,
};

fn quatToMat(q: vec4<f32>) -> mat3x3<f32> {
    let x=q.x; let y=q.y; let z=q.z; let w=q.w;
    return mat3x3<f32>(
        1.0-2.0*(y*y+z*z), 2.0*(x*y+w*z),     2.0*(x*z-w*y),
        2.0*(x*y-w*z),     1.0-2.0*(x*x+z*z), 2.0*(y*z+w*x),
        2.0*(x*z+w*y),     2.0*(y*z-w*x),     1.0-2.0*(x*x+y*y));
}

const SH_C0 = 0.28209479177387814;
// SH degree 1..3 系数
const SH_C1 = 0.4886025119029199;
const SH_C2 = array<f32,5>(1.0925484305920792, -1.0925484305920792, 0.31539156525252005, -1.0925484305920792, 0.5462742152960396);
const SH_C3 = array<f32,7>(-0.5900435899266435, 2.890611442640554, -0.4570457994644658, 0.3731763325901154, -0.4570457994644658, 1.445305721320277, -0.5900435899266435);

fn evalSH(gi: u32, dir: vec3<f32>, dc: vec3<f32>) -> vec3<f32> {
    var c = dc;   // 已含 0.5 + C0*sh0
    if (U.shDegree < 1) { return c; }
    let base = gi * ${shDirs}u * 3u;
    let x = dir.x; let y = dir.y; let z = dir.z;
    // 取第 k 个方向系数(rgb)
    // degree1: dirs 0..2
    var sh: array<vec3<f32>, ${shDirs}>;
    for (var k=0u; k<${shDirs}u; k++) {
        let o = base + k*3u;
        sh[k] = vec3<f32>(shHi[o], shHi[o+1u], shHi[o+2u]);
    }
    c = c + SH_C1 * (-y) * sh[0];
    c = c + SH_C1 * ( z) * sh[1];
    c = c + SH_C1 * (-x) * sh[2];
    if (U.shDegree >= 2) {
        let xx=x*x; let yy=y*y; let zz=z*z; let xy=x*y; let yz=y*z; let xz=x*z;
        c = c + SH_C2[0]*xy*sh[3];
        c = c + SH_C2[1]*yz*sh[4];
        c = c + SH_C2[2]*(2.0*zz-xx-yy)*sh[5];
        c = c + SH_C2[3]*xz*sh[6];
        c = c + SH_C2[4]*(xx-yy)*sh[7];
    }
    if (U.shDegree >= 3) {
        let xx=x*x; let yy=y*y; let zz=z*z;
        c = c + SH_C3[0]*y*(3.0*xx-yy)*sh[8];
        c = c + SH_C3[1]*x*y*z*sh[9];
        c = c + SH_C3[2]*y*(4.0*zz-xx-yy)*sh[10];
        c = c + SH_C3[3]*z*(2.0*zz-3.0*xx-3.0*yy)*sh[11];
        c = c + SH_C3[4]*x*(4.0*zz-xx-yy)*sh[12];
        c = c + SH_C3[5]*z*(xx-yy)*sh[13];
        c = c + SH_C3[6]*x*(xx-3.0*yy)*sh[14];
    }
    return c;
}

@vertex
fn vs(@builtin(vertex_index) vi: u32, @builtin(instance_index) inst: u32) -> VSOut {
    let gi = order[inst];
    let g = gauss[gi];
    // quad 角点
    var corners = array<vec2<f32>,4>(vec2(-1.,-1.), vec2(1.,-1.), vec2(-1.,1.), vec2(1.,1.));
    let corner = corners[vi];

    let center = vec3<f32>(g.px, g.py, g.pz);
    let pcam = (U.view * vec4<f32>(center, 1.0)).xyz;
    var out: VSOut;
    let z = -pcam.z;
    if (z < 0.05) { out.pos = vec4<f32>(2.,2.,2.,1.); return out; }

    // 3D 协方差（不再对各向异性做钳制：PlayCanvas 靠下面的长轴像素钳制来
    // 防止病态高斯拖出毛刺，而不是改动 3D 形状本身）
    let s = vec3<f32>(g.sx, g.sy, g.sz) * U.scaleFactor;
    let R = quatToMat(vec4<f32>(g.qx,g.qy,g.qz,g.qw));
    let M = mat3x3<f32>(s.x*R[0], s.y*R[1], s.z*R[2]);  // 每列 = scale·旋转基
    let Sigma = M * transpose(M);

    // 投影雅可比（EWA）—— 逐字照搬 PlayCanvas：focal = viewport.x · proj00，
    // 注意【不乘 0.5】（PlayCanvas gsplatCommonVS:88268 就是这样），用 pcam.z
    // 本身（负值）保证 J1/J2 符号自洽。
    let focal = U.proj[0][0] * U.viewport.x;
    let J1 = focal / pcam.z;
    let J2 = -J1 / pcam.z * pcam.xy;
    let J = mat3x3<f32>(
        J1, 0., 0.,
        0., J1, 0.,
        J2.x, J2.y, 0.);
    let W = mat3x3<f32>(U.view[0].xyz, U.view[1].xyz, U.view[2].xyz);
    let T = J * W;
    var cov = T * Sigma * transpose(T);

    // 抗锯齿低通（可调，越小越锐）+ 不透明度补偿
    let lp = U.lowpass;
    let det0 = max(cov[0][0]*cov[1][1] - cov[0][1]*cov[1][0], 0.0);
    let d1 = cov[0][0] + lp;
    let offDiag = cov[0][1];
    let d2c = cov[1][1] + lp;
    let detBlur = max(d1*d2c - offDiag*offDiag, 1e-9);
    let opaComp = sqrt(max(det0 / detBlur, 0.0));   // ≤1

    // === PlayCanvas initCornerCov：2D 协方差特征值分解求椭圆长短轴 ===
    let mid = 0.5 * (d1 + d2c);
    let radius = length(vec2<f32>((d1 - d2c) * 0.5, offDiag));
    let lambda1 = mid + radius;
    let lambda2 = max(mid - radius, 0.1);
    // 长轴用 vmin(屏幕尺寸)钳制，杜绝近处/病态高斯拖出细长毛刺
    let vmin = min(1024.0, min(U.viewport.x, U.viewport.y));
    let l1 = 2.0 * min(sqrt(2.0 * lambda1), vmin);   // 主轴像素半长(×2 覆盖到边)
    let l2 = 2.0 * min(sqrt(2.0 * lambda2), vmin);
    let diagVec = normalize(vec2<f32>(offDiag, lambda1 - d1));
    let v1 = l1 * diagVec;                            // 长轴向量(像素)
    let v2 = l2 * vec2<f32>(diagVec.y, -diagVec.x);   // 短轴向量(像素)
    // quad 角点在椭圆主/次轴方向上展开
    let offsetPix = corner.x * v1 + corner.y * v2;

    // PlayCanvas: gl_Position = clip + (offsetPix · clip.w / viewport)。
    // 注意是 1/viewport 而非 2/viewport —— l1/l2 里的 ×2 已含进像素半轴，
    // 之前误用 viewport*0.5(=×2/viewport)把椭圆撑大一倍，正是"半透明拉丝"的根因。
    var clip = U.proj * vec4<f32>(pcam, 1.0);
    clip = vec4<f32>(clip.xy + offsetPix / U.viewport * clip.w, clip.z, clip.w);
    out.pos = clip;

    let dir = normalize(center - U.camPos);
    out.color = evalSH(gi, dir, vec3<f32>(g.cr, g.cg, g.cb));
    out.opacity = min(g.op * opaComp * U.opacityK, 1.0);
    out.uv = corner;                     // quad 归一化坐标(-1..1)传给片元
    return out;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
    // PlayCanvas gsplat_default：各向同性高斯衰减 normExp。
    // A = |uv|²（uv 已沿椭圆长短轴归一化），A>1 丢弃 => 椭圆边界。
    let A = dot(in.uv, in.uv);
    if (A > 1.0) { discard; }
    // normExp：把 [0,1] 的 A 映射成归一化的 exp(-4A)，边界平滑到 0
    let EXP4 = exp(-4.0);
    let alpha = ( (exp(A * -4.0) - EXP4) / (1.0 - EXP4) ) * min(in.opacity, 1.0);
    if (alpha < 0.004) { discard; }
    return vec4<f32>(max(in.color, vec3<f32>(0.0)) * alpha, alpha);
}`;
}

// ---------------------------------------------------------------------------
// WGSL：计算每个高斯的视空间深度 key（用于排序）
function depthWGSL() {
    return `
struct Gaussian { px:f32,py:f32,pz:f32, sx:f32,sy:f32,sz:f32,
    qx:f32,qy:f32,qz:f32,qw:f32, cr:f32,cg:f32,cb:f32, op:f32 };
@group(0) @binding(0) var<storage, read> gauss: array<Gaussian>;
@group(0) @binding(1) var<storage, read_write> keys: array<f32>;
@group(0) @binding(2) var<storage, read_write> order: array<u32>;
@group(0) @binding(3) var<uniform> viewRow2: vec4<f32>; // view 第3行(z) = (m2,m6,m10,m14)
@group(0) @binding(4) var<uniform> nUni: vec4<u32>;      // x=count

@compute @workgroup_size(256)
fn cs(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    if (i >= nUni.y) { return; }     // nUni.y = paddedN
    order[i] = i;
    if (i >= nUni.x) {               // padding：key 设极大，排到最后
        keys[i] = 1e30;
        return;
    }
    let g = gauss[i];
    let zv = viewRow2.x*g.px + viewRow2.y*g.py + viewRow2.z*g.pz + viewRow2.w;
    // 相机看 -z：zv 越小越远。从远到近 = zv 升序。
    keys[i] = zv;
}`;
}

// WGSL：bitonic sort 单步（按 keys 升序重排 order）。CPU 循环 k/j 多次 dispatch。
function bitonicWGSL() {
    return `
@group(0) @binding(0) var<storage, read> keys: array<f32>;
@group(0) @binding(1) var<storage, read_write> order: array<u32>;
@group(0) @binding(2) var<uniform> params: vec4<u32>; // x=k, y=j, z=paddedN

@compute @workgroup_size(256)
fn cs(@builtin(global_invocation_id) gid: vec3<u32>) {
    let i = gid.x;
    let n = params.z;
    if (i >= n) { return; }
    let j = params.y;
    let ixj = i ^ j;
    if (ixj <= i) { return; }            // 每对只处理一次
    let k = params.x;
    let ascending = (i & k) == 0u;
    let a = order[i]; let b = order[ixj];
    // padding 元素的 key 用极大值(排到最后)，读越界用大值
    let ka = keys[a]; let kb = keys[b];
    let swap = select((ka < kb), (ka > kb), ascending);
    if (swap) { order[i] = b; order[ixj] = a; }
}`;
}

// ---------------------------------------------------------------------------
function buildGPU(data) {
    const N = data.count;
    const paddedN = nextPow2(N);
    gpu.N = N; gpu.paddedN = paddedN;
    gpu.shDirs = data.shDirs;

    // 高斯基础数据
    gpu.gaussBuf = device.createBuffer({ size: data.base.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(gpu.gaussBuf, 0, data.base);
    // 高阶球谐
    gpu.shBuf = device.createBuffer({ size: data.shHi.byteLength, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(gpu.shBuf, 0, data.shHi);
    // 排序缓冲
    gpu.keysBuf = device.createBuffer({ size: paddedN * 4, usage: GPUBufferUsage.STORAGE });
    gpu.orderBuf = device.createBuffer({ size: paddedN * 4, usage: GPUBufferUsage.STORAGE });
    // uniform
    gpu.uniBuf = device.createBuffer({ size: 176, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); // 见 render() 布局说明
    gpu.viewRow2Buf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    gpu.nBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(gpu.nBuf, 0, new Uint32Array([N, paddedN, 0, 0]));

    // ---- 渲染 pipeline ----
    const rmod = device.createShaderModule({ code: renderWGSL(data.shDirs) });
    // 主动拉取 WGSL 编译信息：以前编译错误被静默吞掉，画面"看似没变化"其实是
    // 着色器根本没更新/没编译成功。这里把 error 打到控制台并抛出到状态栏。
    if (rmod.getCompilationInfo) {
        rmod.getCompilationInfo().then(info => {
            const errs = info.messages.filter(m => m.type === 'error');
            if (errs.length) {
                const txt = errs.map(m => `L${m.lineNum}:${m.linePos} ${m.message}`).join(' | ');
                console.error('[gsViewer] WGSL 渲染着色器编译错误:', txt);
                showError('WGSL 编译错误(渲染): ' + txt);
            } else {
                console.log('[gsViewer] WGSL 渲染着色器编译 OK');
            }
        });
    }
    gpu.renderPipe = device.createRenderPipeline({
        layout: 'auto',
        vertex: { module: rmod, entryPoint: 'vs' },
        fragment: {
            module: rmod, entryPoint: 'fs',
            targets: [{
                format: canvasFormat,
                blend: {
                    // 预乘 alpha，从后往前
                    color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
                },
            }],
        },
        primitive: { topology: 'triangle-strip' },
    });
    gpu.renderBG = device.createBindGroup({
        layout: gpu.renderPipe.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: gpu.gaussBuf } },
            { binding: 1, resource: { buffer: gpu.shBuf } },
            { binding: 2, resource: { buffer: gpu.orderBuf } },
            { binding: 3, resource: { buffer: gpu.uniBuf } },
        ],
    });

    // ---- depth key pipeline ----
    const dmod = device.createShaderModule({ code: depthWGSL() });
    gpu.depthPipe = device.createComputePipeline({ layout: 'auto', compute: { module: dmod, entryPoint: 'cs' } });
    gpu.depthBG = device.createBindGroup({
        layout: gpu.depthPipe.getBindGroupLayout(0),
        entries: [
            { binding: 0, resource: { buffer: gpu.gaussBuf } },
            { binding: 1, resource: { buffer: gpu.keysBuf } },
            { binding: 2, resource: { buffer: gpu.orderBuf } },
            { binding: 3, resource: { buffer: gpu.viewRow2Buf } },
            { binding: 4, resource: { buffer: gpu.nBuf } },
        ],
    });

    // ---- bitonic pipeline ----
    // 关键：每个排序步骤需要独立的参数。用一个大 uniform buffer + 动态 offset，
    // 每步占 256 字节（WebGPU 最小 uniform 动态对齐），一次性写入全部步骤参数，
    // 避免"多次 writeBuffer 同一 buffer 只剩最后一次值"导致排序失效的 bug。
    const stepCount = bitonicStepCount(gpu.paddedN);
    gpu.bitonicStride = 256;
    gpu.bitonicParams = device.createBuffer({
        size: stepCount * gpu.bitonicStride,
        usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
    });
    // 步骤参数(k,j,n)是固定的，一次性写入所有动态 offset 槽位
    gpu.steps = [];
    for (let k = 2; k <= gpu.paddedN; k <<= 1)
        for (let j = k >> 1; j > 0; j >>= 1) gpu.steps.push([k, j]);
    {
        const words = gpu.bitonicStride / 4;
        const buf = new Uint32Array(gpu.steps.length * words);
        for (let s = 0; s < gpu.steps.length; s++) {
            const o = s * words;
            buf[o] = gpu.steps[s][0]; buf[o + 1] = gpu.steps[s][1]; buf[o + 2] = gpu.paddedN;
        }
        device.queue.writeBuffer(gpu.bitonicParams, 0, buf);
    }
    const bmod = device.createShaderModule({ code: bitonicWGSL() });
    gpu.bitonicBGL = device.createBindGroupLayout({
        entries: [
            { binding: 0, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'read-only-storage' } },
            { binding: 1, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'storage' } },
            { binding: 2, visibility: GPUShaderStage.COMPUTE, buffer: { type: 'uniform', hasDynamicOffset: true } },
        ],
    });
    gpu.bitonicPipe = device.createComputePipeline({
        layout: device.createPipelineLayout({ bindGroupLayouts: [gpu.bitonicBGL] }),
        compute: { module: bmod, entryPoint: 'cs' },
    });
    gpu.bitonicBG = device.createBindGroup({
        layout: gpu.bitonicBGL,
        entries: [
            { binding: 0, resource: { buffer: gpu.keysBuf } },
            { binding: 1, resource: { buffer: gpu.orderBuf } },
            { binding: 2, resource: { buffer: gpu.bitonicParams, size: 16 } },
        ],
    });
}

// bitonic sort 的总步骤数：sum over k of log2(k)
function bitonicStepCount(n) {
    let steps = 0;
    for (let k = 2; k <= n; k <<= 1) for (let j = k >> 1; j > 0; j >>= 1) steps++;
    return steps;
}

function nextPow2(n) { let p = 1; while (p < n) p <<= 1; return p; }

// ---------------------------------------------------------------------------
// 轨迹球相机（四元数）
function initCamera(framing) {
    camQuat = quat.create();
    // 初始朝向：绕 X 轻微俯视
    quat.fromEuler(camQuat, -15, 30, 0);
    // 依据点云包围盒自动取景（对齐 pcViewer：target=中心，dist≈半径×2.2）
    if (framing && isFinite(framing.bbMin[0])) {
        const c = [0, 0, 0], he = [0, 0, 0];
        for (let i = 0; i < 3; i++) {
            c[i] = (framing.bbMin[i] + framing.bbMax[i]) * 0.5;
            he[i] = (framing.bbMax[i] - framing.bbMin[i]) * 0.5;
        }
        camTarget = c;
        const radius = Math.hypot(he[0], he[1], he[2]);
        camRadius = Math.max(radius * 2.2, 3);
    }
}
function trackball(dx, dy) {
    const k = 0.4 * Math.PI / 180;
    const R = mat3.create(); mat3.fromQuat(R, camQuat);
    const right = [R[0], R[1], R[2]], up = [R[3], R[4], R[5]];
    const qy = quat.create(); quat.setAxisAngle(qy, up, -dx * k);
    const qp = quat.create(); quat.setAxisAngle(qp, right, -dy * k);
    const dq = quat.create(); quat.multiply(dq, qy, qp);
    quat.multiply(camQuat, dq, camQuat); quat.normalize(camQuat, camQuat);
}
function computeView() {
    const R = mat3.create(); mat3.fromQuat(R, camQuat);
    // 相机位置 = target + R·[0,0,radius]
    const ex = camTarget[0] + R[6] * camRadius;
    const ey = camTarget[1] + R[7] * camRadius;
    const ez = camTarget[2] + R[8] * camRadius;
    const Rt = mat3.create(); mat3.transpose(Rt, R);
    const tx = -(Rt[0] * ex + Rt[3] * ey + Rt[6] * ez);
    const ty = -(Rt[1] * ex + Rt[4] * ey + Rt[7] * ez);
    const tz = -(Rt[2] * ex + Rt[5] * ey + Rt[8] * ez);
    const view = mat4.fromValues(
        Rt[0], Rt[1], Rt[2], 0, Rt[3], Rt[4], Rt[5], 0,
        Rt[6], Rt[7], Rt[8], 0, tx, ty, tz, 1);
    return { view, eye: [ex, ey, ez] };
}

// ---------------------------------------------------------------------------
function requestRender() {
    if (contextLost) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(render);
}

function render() {
    rafId = 0;
    if (contextLost || !device) return;
    const t0 = performance.now();
    const cv = document.querySelector('#gpucanvas');
    const W = cv.width, H = cv.height;

    const { view, eye } = computeView();
    const proj = mat4.create();
    mat4.perspective(proj, 50 * Math.PI / 180, W / H, 0.1, 200.0);

    // uniform：view(64)+proj(64)+camPos(12,pad4)+viewport(8)+scaleFactor(4)
    //   +shDegree(4)+lowpass(4)+opacityK(4) => 168，对齐到 176
    const ub = new ArrayBuffer(176);
    const f = new Float32Array(ub); const iv = new Int32Array(ub);
    f.set(view, 0); f.set(proj, 16);
    f[32] = eye[0]; f[33] = eye[1]; f[34] = eye[2];   // camPos，35 pad
    f[36] = W; f[37] = H;                              // viewport
    f[38] = scaleFactor;
    iv[39] = shDegree;
    f[40] = lowpass;                                   // 低通(锐度)
    f[41] = opacityK;                                  // 不透明度增益
    device.queue.writeBuffer(gpu.uniBuf, 0, ub);

    // 深度 key：view 第3行 (m2,m6,m10,m14) 列主序索引 2,6,10,14
    device.queue.writeBuffer(gpu.viewRow2Buf, 0, new Float32Array([view[2], view[6], view[10], view[14]]));

    const n = gpu.paddedN;
    const stride = gpu.bitonicStride;
    // 排序（190 个 pass）是主要开销。策略：
    //  - 静止/滑块/SH 切换：不重排，复用上一帧 order
    //  - 拖动中：限流到约每 90ms 排一次，其余帧用稍旧的 order（运动中轻微
    //    次序误差肉眼几乎无感，停下后立即精确重排）
    const nowT = performance.now();
    let doSort = sortDirty;
    if (dragging && sortDirty && (nowT - lastSortT) < 90) doSort = false;
    if (doSort) { sortDirty = false; lastSortT = nowT; }

    const enc = device.createCommandEncoder();
    // 1) 计算深度 key + 初始化 order（仅相机变化时）
    if (doSort) {
        const p = enc.beginComputePass();
        p.setPipeline(gpu.depthPipe); p.setBindGroup(0, gpu.depthBG);
        p.dispatchWorkgroups(Math.ceil(gpu.paddedN / 256));
        p.end();
    }
    // 2) bitonic sort（启用且相机变化时）
    if (sortEnabled && doSort) {
        const wg = Math.ceil(n / 256);
        for (let s = 0; s < gpu.steps.length; s++) {
            const p = enc.beginComputePass();
            p.setPipeline(gpu.bitonicPipe);
            p.setBindGroup(0, gpu.bitonicBG, [s * stride]);
            p.dispatchWorkgroups(wg);
            p.end();
        }
    }
    // 3) 渲染
    {
        const pass = enc.beginRenderPass({
            colorAttachments: [{
                view: context.getCurrentTexture().createView(),
                clearValue: { r: 0.02, g: 0.02, b: 0.03, a: 1 },
                loadOp: 'clear', storeOp: 'store',
            }],
        });
        pass.setPipeline(gpu.renderPipe);
        pass.setBindGroup(0, gpu.renderBG);
        pass.draw(4, gpu.N, 0, 0);
        pass.end();
    }
    device.queue.submit([enc.finish()]);

    device.queue.onSubmittedWorkDone().then(() => {
        const ms = performance.now() - t0;
        // FPS：用相邻两帧的间隔时间做指数滑动平均
        const now = performance.now();
        if (lastFrameT > 0) {
            const dt = now - lastFrameT;
            fpsEMA = fpsEMA > 0 ? fpsEMA * 0.85 + (1000 / dt) * 0.15 : 1000 / dt;
        }
        lastFrameT = now;
        const el = document.querySelector('#status');
        if (el) el.textContent = `[v4] ${gpu.N.toLocaleString()} 高斯 · ${gl_canvasW()}px · ${sortEnabled ? 'GPU排序' : '未排序⚠'} · GPU ${ms.toFixed(1)}ms · ${fpsEMA.toFixed(0)} FPS · r=${camRadius.toFixed(1)}`;
    });

    // 拖动中持续渲染下一帧，使 FPS 反映真实交互帧率
    if (continuous) rafId = requestAnimationFrame(render);
}

// ---------------------------------------------------------------------------
function bindUI() {
    const canvas = document.querySelector('#gpucanvas');
    canvas.addEventListener('mousedown', e => { dragging = true; continuous = true; lastX = e.clientX; lastY = e.clientY; requestRender(); });
    window.addEventListener('mouseup', () => { dragging = false; continuous = false; sortDirty = true; requestRender(); });
    window.addEventListener('mousemove', e => {
        if (!dragging) return;
        trackball(e.clientX - lastX, e.clientY - lastY);
        lastX = e.clientX; lastY = e.clientY;
        sortDirty = true;                    // 相机转动，需重排序
        // continuous 循环已在渲染，无需再 requestRender
    });
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        camRadius *= (1 + e.deltaY * 0.001);
        camRadius = Math.max(3, Math.min(40, camRadius));
        sortDirty = true;                    // 距离变化影响深度，需重排序
        requestRender();
    }, { passive: false });

    const cbSort = document.querySelector('#c-sort');
    // 切换排序开关：需要重新排序或恢复顺序
    if (cbSort) cbSort.addEventListener('change', e => { sortEnabled = e.target.checked; sortDirty = true; requestRender(); });
    // 滑块只改渲染参数，不影响排序 -> 不置 sortDirty，复用缓存的 order
    bindSlider('#s-sh', '#v-sh', v => { shDegree = v; requestRender(); });
    bindSlider('#s-scale', '#v-scale', v => { scaleFactor = v / 100; requestRender(); }, v => (v / 100).toFixed(2));
    bindSlider('#s-lowpass', '#v-lowpass', v => { lowpass = v / 100; requestRender(); }, v => (v / 100).toFixed(2));
    bindSlider('#s-opak', '#v-opak', v => { opacityK = v / 100; requestRender(); }, v => (v / 100).toFixed(2));
}
function bindSlider(sel, valSel, cb, fmt) {
    const s = document.querySelector(sel), v = document.querySelector(valSel);
    if (!s) return;
    s.addEventListener('input', () => { if (v) v.textContent = fmt ? fmt(s.value) : s.value; cb(+s.value); });
}

// embed 模式：被主教程页面用 iframe(?embed=1) 嵌入时，给 body 加 .embed 类隐藏
// 标题/导读/控件，并监听父页面的控件消息——把值写进对应 input 后派发原生事件，
// 从而复用 bindUI 已绑定的更新逻辑。
function setupEmbed() {
    const params = new URLSearchParams(location.search);
    if (params.get('embed') !== '1') return;
    document.body.classList.add('embed');

    window.addEventListener('message', e => {
        const d = e.data;
        if (!d || !d.__embedCtrl || d.target !== 'gs') return;
        if (d.key === 'sort') {
            const c = document.querySelector('#c-sort');
            if (c) { c.checked = !!d.value; c.dispatchEvent(new Event('change', { bubbles: true })); }
        } else {
            const map = { sh: '#s-sh', scale: '#s-scale', lowpass: '#s-lowpass', opak: '#s-opak' };
            const sel = map[d.key];
            if (sel) {
                const el = document.querySelector(sel);
                if (el) { el.value = d.value; el.dispatchEvent(new Event('input', { bubbles: true })); }
            }
        }
    });
}

window.addEventListener('load', main);




