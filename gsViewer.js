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

    try {
        showStatus('加载并解码 SOGS 模型…');
        const data = await loadSOGS();
        gsCount = data.count;
        showStatus(`解码完成，${gsCount.toLocaleString()} 个高斯，正在建立 GPU 资源…`);
        buildGPU(data);
    } catch (e) {
        showError('加载/解码失败：' + e.message + '（请用本地静态服务器打开，且确认模型目录存在）');
        console.error(e);
        return;
    }

    initCamera();
    bindUI();
    requestRender();
}

function showError(msg) { const el = document.querySelector('#status'); if (el) el.textContent = '⚠ ' + msg; console.error(msg); }
function showStatus(msg) { const el = document.querySelector('#status'); if (el) el.textContent = msg; }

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

    for (let i = 0; i < N; i++) {
        const p4 = i * 4;
        // means
        for (let c = 0; c < 3; c++) {
            const t = (mu.px[p4 + c] * 256 + ml.px[p4 + c]) / 65535;
            const lv = mins[c] + t * (maxs[c] - mins[c]);
            base[i * 14 + c] = Math.sign(lv) * (Math.exp(Math.abs(lv)) - 1);
        }
        // scales
        for (let c = 0; c < 3; c++) base[i * 14 + 3 + c] = Math.exp(scCb[sc.px[p4 + c]]);
        // quats（最大分量法）
        const li = qa.px[p4 + 3] - 252;
        const r0 = qa.px[p4] / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const r1 = qa.px[p4 + 1] / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const r2 = qa.px[p4 + 2] / 255 * Math.SQRT2 - 1 / Math.SQRT2;
        const big = Math.sqrt(Math.max(0, 1 - (r0 * r0 + r1 * r1 + r2 * r2)));
        const qv = [r0, r1, r2];
        qv.splice(li, 0, big);                     // 插回最大分量 -> xyzw
        base[i * 14 + 6] = qv[0]; base[i * 14 + 7] = qv[1];
        base[i * 14 + 8] = qv[2]; base[i * 14 + 9] = qv[3];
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

    return { count: N, base, shHi, shDirs };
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
};
@group(0) @binding(0) var<storage, read> gauss: array<Gaussian>;
@group(0) @binding(1) var<storage, read> shHi: array<f32>;   // N*shDirs*3
@group(0) @binding(2) var<storage, read> order: array<u32>;  // 排序后的高斯索引
@group(0) @binding(3) var<uniform> U: Uni;

struct VSOut {
    @builtin(position) pos: vec4<f32>,
    @location(0) color: vec3<f32>,
    @location(1) quad: vec2<f32>,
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

    // 3D 协方差
    let s = vec3<f32>(g.sx, g.sy, g.sz) * U.scaleFactor;
    let R = quatToMat(vec4<f32>(g.qx,g.qy,g.qz,g.qw));
    let S = mat3x3<f32>(s.x,0.,0., 0.,s.y,0., 0.,0.,s.z);
    let M = R * S;
    let Sigma = M * transpose(M);

    // 投影雅可比
    let fx = U.proj[0][0] * U.viewport.x * 0.5;
    let fy = U.proj[1][1] * U.viewport.y * 0.5;
    let J = mat3x3<f32>(
        fx/z, 0., 0.,
        0., fy/z, 0.,
        -fx*pcam.x/(z*z), -fy*pcam.y/(z*z), 0.);
    let W = mat3x3<f32>(U.view[0].xyz, U.view[1].xyz, U.view[2].xyz);
    let T = J * W;
    var cov = T * Sigma * transpose(T);
    // 抗锯齿低通 + 不透明度补偿（mip-splatting）：加低通会让高斯变大、
    // 若不补偿会发虚。按加低通前后行列式之比缩放不透明度，抵消变虚。
    let det0 = max(cov[0][0]*cov[1][1] - cov[0][1]*cov[1][0], 1e-9);
    let a = cov[0][0] + 0.3;
    let b = cov[0][1];
    let cc = cov[1][1] + 0.3;
    let det1 = max(a*cc - b*b, 1e-9);
    let opaComp = sqrt(det0 / det1);       // ≤1，抵消低通带来的发虚

    let tr = a + cc; let det = det1;
    let mid = 0.5*tr; let disc = sqrt(max(mid*mid-det, 0.0));
    let l1 = mid+disc; let l2 = max(mid-disc, 0.0);
    // 限制屏幕空间半径，抑制极端各向异性高斯退化成"针状毛刺"
    let r1 = min(sqrt(l1), 512.0);
    let r2 = min(sqrt(l2), 512.0);
    let e1 = normalize(vec2<f32>(b, l1-a) + vec2<f32>(1e-6,0.0));
    let e2 = vec2<f32>(-e1.y, e1.x);
    let offset = (corner.x*e1*r1 + corner.y*e2*r2) * 3.0;

    var clip = U.proj * vec4<f32>(pcam, 1.0);
    clip = vec4<f32>(clip.xy + offset/(U.viewport*0.5)*clip.w, clip.z, clip.w);
    out.pos = clip;

    let dir = normalize(center - U.camPos);
    out.color = evalSH(gi, dir, vec3<f32>(g.cr, g.cg, g.cb));
    out.opacity = g.op * opaComp;
    out.quad = corner * 3.0;
    return out;
}

@fragment
fn fs(in: VSOut) -> @location(0) vec4<f32> {
    let d2 = dot(in.quad, in.quad);
    if (d2 > 9.0) { discard; }
    let alpha = in.opacity * exp(-0.5*d2);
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
    gpu.uniBuf = device.createBuffer({ size: 160, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }); // mat4*2+vec3+vec2+f32+i32 对齐到160
    gpu.viewRow2Buf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    gpu.nBuf = device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(gpu.nBuf, 0, new Uint32Array([N, paddedN, 0, 0]));

    // ---- 渲染 pipeline ----
    const rmod = device.createShaderModule({ code: renderWGSL(data.shDirs) });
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
function initCamera() {
    camQuat = quat.create();
    // 初始朝向：绕 X 轻微俯视
    quat.fromEuler(camQuat, -15, 30, 0);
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

    // uniform：mat4 view(64) + mat4 proj(64) + camPos vec3(12,pad4) + viewport vec2(8) + scaleFactor(4) + shDegree i32(4)
    const ub = new ArrayBuffer(160);
    const f = new Float32Array(ub); const iv = new Int32Array(ub);
    f.set(view, 0); f.set(proj, 16);
    f[32] = eye[0]; f[33] = eye[1]; f[34] = eye[2];   // camPos，35 pad
    f[36] = W; f[37] = H;                              // viewport
    f[38] = scaleFactor;
    iv[39] = shDegree;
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
        if (el) el.textContent = `${gpu.N.toLocaleString()} 高斯 · ${sortEnabled ? 'GPU排序' : '未排序⚠'} · SH${shDegree} · GPU ${ms.toFixed(1)}ms · ${fpsEMA.toFixed(0)} FPS · r=${camRadius.toFixed(1)}`;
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
}
function bindSlider(sel, valSel, cb, fmt) {
    const s = document.querySelector(sel), v = document.querySelector(valSel);
    if (!s) return;
    s.addEventListener('input', () => { if (v) v.textContent = fmt ? fmt(s.value) : s.value; cb(+s.value); });
}

window.addEventListener('load', main);




