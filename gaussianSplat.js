// ============================================================================
// gaussianSplat.js —— WebGL2 3D 高斯泼溅 (3D Gaussian Splatting) 教学演示
// ----------------------------------------------------------------------------
// 与 neuralRender.js (NeRF) 互为对照：
//   NeRF   —— 隐式神经场，每个像素逐点推理 MLP + 体渲染积分（慢，无显式几何）
//   3DGS   —— 显式高斯基元，把成千上万个 3D 椭球投影("泼")到屏幕再排序混合（快）
//
// 本 demo 的高斯点云由已训练的 NeRF 密度场采样提取（同一台 lego），
// 每个高斯含：位置、颜色、不透明度、缩放(3)、朝向四元数。
//
// 关键技术点（都做成可交互控件）：
//   ① 高斯基元与投影：实例化绘制，VS 把 3D 高斯投影成屏幕椭圆
//   ② 深度排序的必要性：可关排序，直观看到 alpha 混合穿帮
//   ③ 点数量/密度阈值：滑块截取前 N 个（按不透明度降序）高斯
//   ④ NeRF vs 3DGS 对比：文字 + 链接
// ============================================================================

let gl = null;
let program = null;
let meta = null;
let uniforms = {};
let gaussData = null;        // Float32Array，全部高斯，stride=14
let gaussCount = 0;          // 总数
let visCount = 0;            // 当前显示数量（滑块控制）

// 实例属性缓冲
let quadBuf = null;          // 单位 quad 顶点
let instBuf = null;          // 每实例数据（动态重排以支持排序）
let vao = null;

// 轨迹球相机（与 neuralRender 一致）
let camQuat = null;
let camRadius = 4.0;
let dragging = false, lastX = 0, lastY = 0;
let rafId = 0, contextLost = false;

// 教学控件状态
let sortEnabled = true;      // 深度排序开关
let splatMode = 1;           // 0=圆点 1=真实椭圆(各向异性)
let scaleFactor = 1.0;       // 高斯"胖瘦"倍率

const INTERNAL = 384;        // 3DGS 很快，可直接全分辨率单帧渲染

// 排序用的临时数组
let sortKeys = null;         // 每个高斯的视空间深度
let sortOrder = null;        // 索引
let instArray = null;        // 重排后写入 GPU 的数组

// ---------------------------------------------------------------------------
async function main() {
    const canvas = document.querySelector('#glcanvas');
    gl = canvas.getContext('webgl2', { antialias: false, alpha: false });
    if (!gl) { showError('无法初始化 WebGL2。请使用较新的桌面浏览器。'); return; }

    canvas.addEventListener('webglcontextlost', e => {
        e.preventDefault(); contextLost = true;
        if (rafId) cancelAnimationFrame(rafId);
        showError('GPU 上下文丢失，请刷新页面。');
    });

    try {
        meta = await fetch('gaussian/gauss_meta.json').then(r => r.json());
        const buf = await fetch('gaussian/gaussians.bin').then(r => r.arrayBuffer());
        gaussData = new Float32Array(buf);
        gaussCount = meta.count;
        visCount = Math.min(gaussCount, 20000);
    } catch (e) {
        showError('加载高斯数据失败：' + e.message + '（请用本地静态服务器打开）');
        return;
    }

    buildProgram();
    buildBuffers();
    bindUI();
    initCameraQuat(-30, -30);
    canvas.width = INTERNAL; canvas.height = INTERNAL;
    // 初始化滑块上限
    const sc = document.querySelector('#s-count');
    if (sc) { sc.max = gaussCount; sc.value = visCount; }
    const vc = document.querySelector('#v-count');
    if (vc) vc.textContent = visCount;
    requestRender();
}

function showError(msg) {
    const el = document.querySelector('#status');
    if (el) el.textContent = msg;
    console.error(msg);
}

// ---------------------------------------------------------------------------
// 着色器：实例化绘制。每个高斯用一个 quad（4 顶点），顶点着色器把 3D 高斯的
// 3D 协方差投影为屏幕空间 2D 椭圆，撑开 quad；片元着色器算高斯衰减 * 不透明度。
function buildProgram() {
    const vs = `#version 300 es
    precision highp float;
    // 单位 quad 角点 (-1..1)
    in vec2 aCorner;
    // 每实例数据
    in vec3 iPos;
    in vec3 iColor;
    in float iOpacity;
    in vec3 iScale;
    in vec4 iQuat;      // xyzw

    uniform mat4 uView;         // world -> camera
    uniform mat4 uProj;         // camera -> clip
    uniform vec2 uViewport;     // 像素
    uniform float uScaleFactor; // 高斯胖瘦
    uniform int  uSplatMode;    // 0=各向同性圆 1=各向异性椭圆

    out vec3 vColor;
    out float vOpacity;
    out vec2 vQuad;             // 传给片元，用于高斯衰减

    // 四元数 -> 旋转矩阵
    mat3 quatToMat(vec4 q) {
        float x=q.x,y=q.y,z=q.z,w=q.w;
        return mat3(
            1.0-2.0*(y*y+z*z), 2.0*(x*y+w*z),     2.0*(x*z-w*y),
            2.0*(x*y-w*z),     1.0-2.0*(x*x+z*z), 2.0*(y*z+w*x),
            2.0*(x*z+w*y),     2.0*(y*z-w*x),     1.0-2.0*(x*x+y*y));
    }

    void main() {
        // 高斯中心到相机空间
        vec4 pcam = uView * vec4(iPos, 1.0);
        // 3D 协方差 Σ = R S S^T R^T
        vec3 s = iScale * uScaleFactor;
        if (uSplatMode == 0) s = vec3(max(max(s.x,s.y),s.z)); // 圆点：各向同性
        mat3 R = quatToMat(iQuat);
        mat3 S = mat3(s.x,0.,0., 0.,s.y,0., 0.,0.,s.z);
        mat3 M = R * S;
        mat3 Sigma = M * transpose(M);   // 3D 协方差

        // 投影到相机平面：用雅可比 J 近似（EWA splatting 简化版）
        float z = -pcam.z;
        if (z < 0.05) { gl_Position = vec4(2.0,2.0,2.0,1.0); return; } // 剔除背后
        float fx = uProj[0][0] * uViewport.x * 0.5;
        float fy = uProj[1][1] * uViewport.y * 0.5;
        mat3 J = mat3(
            fx/z, 0.0, 0.0,
            0.0, fy/z, 0.0,
            -fx*pcam.x/(z*z), -fy*pcam.y/(z*z), 0.0);
        mat3 W = mat3(uView);            // 旋转部分
        mat3 T = J * W;
        mat3 cov2d3 = T * Sigma * transpose(T);
        // 2x2 屏幕协方差
        float a = cov2d3[0][0] + 0.3;    // 加一点点低通避免过小
        float b = cov2d3[0][1];
        float c = cov2d3[1][1] + 0.3;

        // 特征分解求椭圆长短轴（像素）
        float tr = a + c, det = a*c - b*b;
        float mid = 0.5*tr;
        float disc = sqrt(max(mid*mid - det, 0.0));
        float l1 = mid + disc, l2 = max(mid - disc, 0.0);
        float r1 = sqrt(l1), r2 = sqrt(l2);
        // 长轴方向
        vec2 e1 = normalize(vec2(b, l1 - a) + vec2(1e-6, 0.0));
        vec2 e2 = vec2(-e1.y, e1.x);
        // 3 sigma 范围
        vec2 offset = (aCorner.x * e1 * r1 + aCorner.y * e2 * r2) * 3.0;

        // 中心的裁剪空间位置
        vec4 clip = uProj * pcam;
        // 像素偏移 -> NDC 偏移
        vec2 ndcOffset = offset / (uViewport * 0.5) * clip.w;
        clip.xy += ndcOffset;
        gl_Position = clip;

        vColor = iColor;
        vOpacity = iOpacity;
        vQuad = aCorner * 3.0;   // 高斯坐标（3 sigma）
    }`;

    const fs = `#version 300 es
    precision highp float;
    in vec3 vColor;
    in float vOpacity;
    in vec2 vQuad;
    out vec4 fragColor;
    void main() {
        float d2 = dot(vQuad, vQuad);
        if (d2 > 9.0) discard;              // 超出 3 sigma 丢弃
        float g = exp(-0.5 * d2);           // 高斯衰减
        float alpha = vOpacity * g;
        if (alpha < 0.004) discard;
        // 预乘 alpha，配合 ONE, ONE_MINUS_SRC_ALPHA 从后往前混合
        fragColor = vec4(vColor * alpha, alpha);
    }`;

    const v = compile(gl.VERTEX_SHADER, vs);
    const f = compile(gl.FRAGMENT_SHADER, fs);
    program = gl.createProgram();
    gl.attachShader(program, v); gl.attachShader(program, f);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        showError('链接失败：' + gl.getProgramInfoLog(program)); return;
    }
    gl.useProgram(program);
    uniforms = {
        view: gl.getUniformLocation(program, 'uView'),
        proj: gl.getUniformLocation(program, 'uProj'),
        viewport: gl.getUniformLocation(program, 'uViewport'),
        scaleFactor: gl.getUniformLocation(program, 'uScaleFactor'),
        splatMode: gl.getUniformLocation(program, 'uSplatMode'),
    };
}

function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src); gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        showError('编译着色器失败：' + gl.getShaderInfoLog(s));
        console.error(src.split('\n').map((l, i) => (i + 1) + ': ' + l).join('\n'));
        return null;
    }
    return s;
}

// ---------------------------------------------------------------------------
const STRIDE = 14;                 // float / 高斯
const STRIDE_BYTES = STRIDE * 4;

function buildBuffers() {
    vao = gl.createVertexArray();
    gl.bindVertexArray(vao);

    // 单位 quad（两个三角形，4 角点用 TRIANGLE_STRIP）
    quadBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1, 1, 1
    ]), gl.STATIC_DRAW);
    const locCorner = gl.getAttribLocation(program, 'aCorner');
    gl.enableVertexAttribArray(locCorner);
    gl.vertexAttribPointer(locCorner, 2, gl.FLOAT, false, 0, 0);

    // 实例缓冲：动态（排序后重写）。预分配全部容量。
    instArray = new Float32Array(gaussData.length);
    instArray.set(gaussData);
    instBuf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferData(gl.ARRAY_BUFFER, instArray, gl.DYNAMIC_DRAW);

    setupInstanceAttribs();

    // 排序临时数组
    sortKeys = new Float32Array(gaussCount);
    sortOrder = new Uint32Array(gaussCount);

    gl.bindVertexArray(null);
}

function setupInstanceAttribs() {
    const defs = [
        ['iPos', 3, 0], ['iColor', 3, 3], ['iOpacity', 1, 6],
        ['iScale', 3, 7], ['iQuat', 4, 10],
    ];
    for (const [name, size, off] of defs) {
        const loc = gl.getAttribLocation(program, name);
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, gl.FLOAT, false, STRIDE_BYTES, off * 4);
        gl.vertexAttribDivisor(loc, 1);   // 每实例前进
    }
}

// ---------------------------------------------------------------------------
// 轨迹球相机（与 neuralRender 一致）
function computeView() {
    // camQuat 是 c2w 旋转；view = 逆 = 转置(旋转) 后配平移
    const R = mat3.create();
    mat3.fromQuat(R, camQuat);
    const ox = R[6] * camRadius, oy = R[7] * camRadius, oz = R[8] * camRadius;
    // world->camera：先平移 -origin 再乘 R^T
    const Rt = mat3.create();
    mat3.transpose(Rt, R);
    // view = [ R^T | -R^T t ]
    const tx = -(Rt[0]*ox + Rt[3]*oy + Rt[6]*oz);
    const ty = -(Rt[1]*ox + Rt[4]*oy + Rt[7]*oz);
    const tz = -(Rt[2]*ox + Rt[5]*oy + Rt[8]*oz);
    return mat4.fromValues(
        Rt[0], Rt[1], Rt[2], 0,
        Rt[3], Rt[4], Rt[5], 0,
        Rt[6], Rt[7], Rt[8], 0,
        tx, ty, tz, 1);
}

function initCameraQuat(thetaDeg, phiDeg) {
    const th = thetaDeg * Math.PI / 180, ph = phiDeg * Math.PI / 180;
    const ct = Math.cos(th), st = Math.sin(th), cp = Math.cos(ph), sp = Math.sin(ph);
    const rphi = mat4.fromValues(1,0,0,0, 0,cp,sp,0, 0,-sp,cp,0, 0,0,0,1);
    const rth  = mat4.fromValues(ct,0,st,0, 0,1,0,0, -st,0,ct,0, 0,0,0,1);
    const axis = mat4.fromValues(-1,0,0,0, 0,0,1,0, 0,1,0,0, 0,0,0,1);
    const m = mat4.create();
    mat4.multiply(m, rth, rphi);
    mat4.multiply(m, axis, m);
    const R = mat3.create();
    mat3.fromMat4(R, m);
    camQuat = quat.create();
    quat.fromMat3(camQuat, R);
    quat.normalize(camQuat, camQuat);
}

function trackballRotate(dxPix, dyPix) {
    const k = 0.5 * Math.PI / 180;
    const R = mat3.create();
    mat3.fromQuat(R, camQuat);
    const right = [R[0], R[1], R[2]], up = [R[3], R[4], R[5]];
    const qYaw = quat.create(); quat.setAxisAngle(qYaw, up, -dxPix * k);
    const qPitch = quat.create(); quat.setAxisAngle(qPitch, right, -dyPix * k);
    const dq = quat.create(); quat.multiply(dq, qYaw, qPitch);
    quat.multiply(camQuat, dq, camQuat);
    quat.normalize(camQuat, camQuat);
}

// ---------------------------------------------------------------------------
// 深度排序：按视空间 z 从远到近，重排实例缓冲（从后往前混合）
function sortAndUpload(view) {
    const n = visCount;
    // 计算每个高斯的视空间深度（只需 z 分量）
    // z_view = view[2]*x + view[6]*y + view[10]*z + view[14]
    const m2 = view[2], m6 = view[6], m10 = view[10], m14 = view[14];
    for (let i = 0; i < n; i++) {
        const b = i * STRIDE;
        sortKeys[i] = m2 * gaussData[b] + m6 * gaussData[b+1] + m10 * gaussData[b+2] + m14;
        sortOrder[i] = i;
    }
    if (sortEnabled) {
        // 视空间相机看向 -z，z 越小(越负)越远 -> 先画最远的（升序）
        // 用 typed array 原生 sort（接受比较器），对前 n 个索引排序
        const ord = sortOrder.subarray(0, n);
        ord.sort((x, y) => sortKeys[x] - sortKeys[y]);
    }
    // 按顺序写入 instArray
    for (let i = 0; i < n; i++) {
        const src = sortOrder[i] * STRIDE;
        instArray.set(gaussData.subarray(src, src + STRIDE), i * STRIDE);
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, instBuf);
    gl.bufferSubData(gl.ARRAY_BUFFER, 0, instArray.subarray(0, n * STRIDE));
}

// ---------------------------------------------------------------------------
function requestRender() {
    if (contextLost) return;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(render);
}

function render() {
    rafId = 0;
    if (contextLost || !gl) return;
    const t0 = performance.now();

    const view = computeView();
    const proj = mat4.create();
    mat4.perspective(proj, 45 * Math.PI / 180, 1.0, 0.1, 100.0);

    sortAndUpload(view);

    gl.viewport(0, 0, INTERNAL, INTERNAL);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    // 从后往前混合：预乘 alpha
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.disable(gl.DEPTH_TEST);

    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.uniformMatrix4fv(uniforms.view, false, view);
    gl.uniformMatrix4fv(uniforms.proj, false, proj);
    gl.uniform2f(uniforms.viewport, INTERNAL, INTERNAL);
    gl.uniform1f(uniforms.scaleFactor, scaleFactor);
    gl.uniform1i(uniforms.splatMode, splatMode);

    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, visCount);
    gl.bindVertexArray(null);

    const ms = performance.now() - t0;
    const el = document.querySelector('#status');
    if (el) el.textContent = `${visCount.toLocaleString()} 个高斯  |  ${sortEnabled ? '已排序' : '未排序⚠'}  |  ${ms.toFixed(1)} ms  |  距离 r=${camRadius.toFixed(1)}`;
}

// ---------------------------------------------------------------------------
function bindUI() {
    const canvas = document.querySelector('#glcanvas');
    canvas.addEventListener('mousedown', e => { dragging = true; lastX = e.clientX; lastY = e.clientY; });
    window.addEventListener('mouseup', () => dragging = false);
    window.addEventListener('mousemove', e => {
        if (!dragging) return;
        trackballRotate(e.clientX - lastX, e.clientY - lastY);
        lastX = e.clientX; lastY = e.clientY;
        requestRender();
    });
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        camRadius += e.deltaY * 0.002;
        camRadius = Math.max(2.5, Math.min(6.0, camRadius));
        requestRender();
    }, { passive: false });

    // ① 高斯胖瘦
    bindSlider('#s-scale', '#v-scale', v => { scaleFactor = v / 100; requestRender(); },
        v => (v / 100).toFixed(2));
    // 圆点 / 椭圆
    document.querySelectorAll('input[name="splat"]').forEach(r => {
        r.addEventListener('change', e => { splatMode = +e.target.value; requestRender(); });
    });
    // ② 深度排序开关
    const cb = document.querySelector('#c-sort');
    if (cb) cb.addEventListener('change', e => { sortEnabled = e.target.checked; requestRender(); });
    // ③ 点数量
    bindSlider('#s-count', '#v-count', v => {
        visCount = Math.max(1, Math.min(gaussCount, v)); requestRender();
    }, v => (+v).toLocaleString());
}

function bindSlider(sel, valSel, cb, fmt) {
    const s = document.querySelector(sel), v = document.querySelector(valSel);
    if (!s) return;
    s.addEventListener('input', () => {
        if (v) v.textContent = fmt ? fmt(s.value) : s.value;
        cb(+s.value);
    });
}

window.addEventListener('load', main);
