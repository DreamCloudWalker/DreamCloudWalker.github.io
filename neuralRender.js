// ============================================================================
// neuralRender.js —— WebGL2 tiny-NeRF 前向推理演示
// ----------------------------------------------------------------------------
// 神经渲染：把一个预训练的小型 MLP（tiny-NeRF）的权重存进 RGBA32F 浮点纹理，
// 在 fragment shader 里对每条相机光线采样、位置编码、跑 MLP、做体渲染积分，
// 从而"推理"出任意新视角下的图像。
//
// 关键 WebGL2 能力（WebGL1 做不到，正是本项目升级的价值所在）：
//   - RGBA32F 浮点纹理 + texelFetch：精确按整数下标读取权重
//   - GLSL ES 3.00：动态循环、整数运算
// ============================================================================

let gl = null;
let program = null;
let quadVAO = null;
let weightTex = null;
let meta = null;
let uniforms = {};

// 轨迹球（trackball）相机：用累积四元数表示朝向，拖动始终绕"当前视角的相对轴"
// 旋转（像用手抓住模型转），避免经纬度相机绕固定世界 Y 轴来回、以及俯仰死锁的问题。
let camQuat = null;     // 相机朝向（c2w 旋转），main() 里按初始视角初始化
let camRadius = 4.0;    // 相机到原点距离

let dragging = false;
let lastX = 0, lastY = 0;

// 教学控件状态
let embedL = 6;        // 生效位置编码频段数 (0..6)
let nSamples = 64;     // 生效采样点数 (1..64)
let renderMode = 0;    // 0=颜色 1=深度 2=累积密度

const INTERNAL_SIZE = 128; // 高清渲染分辨率（逐条带），CSS 放大到画布尺寸
const PREVIEW_SIZE = 48;   // 交互预览分辨率（整帧单次绘制，随光标即时旋转）
const PREVIEW_SAMPLES = 32;// 预览时的最大采样数，保证单次 draw 运算量安全
const TILE_ROWS = 8;       // 每个动画帧渲染的行数（条带高度）；越小越不容易触发 GPU 看门狗
let curRow = 0;            // 当前渐进渲染到的行
let rafId = 0;             // 进行中的 requestAnimationFrame id
let contextLost = false;
let frameStart = 0;        // 整帧起始时间（统计用）

// ---------------------------------------------------------------------------
async function main() {
    // embed 模式尽早生效：必须在任何 await（权重加载）之前给 body 加 .embed 类，
    // 否则加载期间整页导读文字会露出、把画布挤走。
    setupEmbed();

    const canvas = document.querySelector('#glcanvas');
    // preserveDrawingBuffer: 让逐条带渲染的结果跨多个动画帧累积不被清空
    gl = canvas.getContext('webgl2', { antialias: false, preserveDrawingBuffer: true });
    if (!gl) {
        showError('无法初始化 WebGL2。请使用较新的桌面浏览器（Chrome/Edge/Firefox）。');
        return;
    }
    // 浮点纹理线性/渲染支持探测
    if (!gl.getExtension('EXT_color_buffer_float')) {
        console.warn('EXT_color_buffer_float 不可用（本 demo 只读浮点纹理，通常仍可运行）');
    }

    // GPU 上下文丢失处理：若仍触发看门狗，至少给出可读提示而非静默白屏
    canvas.addEventListener('webglcontextlost', e => {
        e.preventDefault();
        contextLost = true;
        if (rafId) cancelAnimationFrame(rafId);
        showError('GPU 上下文丢失（渲染负载过高触发驱动复位）。请刷新页面重试；若反复出现，说明本机 GPU 较弱。');
    }, false);

    try {
        meta = await fetch('neural/nerf_meta.json').then(r => r.json());
        const buf = await fetch('neural/weights.bin').then(r => r.arrayBuffer());
        setupWeightTexture(new Float32Array(buf));
    } catch (e) {
        showError('加载权重失败：' + e.message + '（请用本地静态服务器打开，而非 file://）');
        return;
    }

    buildProgram();
    buildQuad();
    bindUI();

    initCameraQuat(-30, -30);   // 复刻原初始视角
    canvas.width = INTERNAL_SIZE;
    canvas.height = INTERNAL_SIZE;
    startRender();
}

// embed 模式：被主教程页面用 iframe(?embed=1) 嵌入时，给 body 加 .embed 类隐藏
// 标题/导读/控件，并监听父页面的控件消息——把值写进对应 input 后派发原生事件，
// 从而复用 bindUI 已绑定的更新逻辑，无需另写一套参数更新代码。
function setupEmbed() {
    const params = new URLSearchParams(location.search);
    if (params.get('embed') !== '1') return;
    document.body.classList.add('embed');

    window.addEventListener('message', e => {
        const d = e.data;
        if (!d || !d.__embedCtrl || d.target !== 'nerf') return;
        if (d.key === 'embed') {
            setRange('#s-embed', d.value);
        } else if (d.key === 'samples') {
            setRange('#s-samples', d.value);
        } else if (d.key === 'mode') {
            const r = document.querySelector(`input[name="mode"][value="${d.value}"]`);
            if (r) { r.checked = true; r.dispatchEvent(new Event('change', { bubbles: true })); }
        }
    });
}

// 设置滑块值并触发 input 事件（复用 bindUI 里的回调）
function setRange(sel, value) {
    const el = document.querySelector(sel);
    if (!el) return;
    el.value = value;
    el.dispatchEvent(new Event('input', { bubbles: true }));
}

function showError(msg) {
    const el = document.querySelector('#status');
    if (el) el.textContent = msg;
    console.error(msg);
}

// ---------------------------------------------------------------------------
// 把权重打包进 RGBA32F 纹理：每个 texel 存 4 个 float，线性寻址。
let weightFloats = null;   // 原始权重，供 JS 侧单光线剖析器复用
function setupWeightTexture(floats) {
    weightFloats = floats;
    const nTexels = floats.length / 4;
    // 选一个不超过上限的宽度，做成近似正方形便于寻址
    const texW = Math.min(1024, nTexels);
    const texH = Math.ceil(nTexels / texW);
    // 补齐到 texW*texH*4
    const padded = new Float32Array(texW * texH * 4);
    padded.set(floats);

    weightTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, weightTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA32F, texW, texH, 0, gl.RGBA, gl.FLOAT, padded);

    meta._texW = texW;
    meta._texH = texH;
    console.log(`[weights] ${floats.length} floats -> ${nTexels} texels, tex ${texW}x${texH}`);
}

// ---------------------------------------------------------------------------
function buildProgram() {
    const vs = `#version 300 es
    in vec2 aPos;
    out vec2 vUV;
    void main() {
        vUV = aPos * 0.5 + 0.5;   // 0..1
        gl_Position = vec4(aPos, 0.0, 1.0);
    }`;

    const fs = buildFragmentShader();

    const v = compile(gl.VERTEX_SHADER, vs);
    const f = compile(gl.FRAGMENT_SHADER, fs);
    program = gl.createProgram();
    gl.attachShader(program, v);
    gl.attachShader(program, f);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
        showError('链接着色器失败：' + gl.getProgramInfoLog(program));
        return;
    }
    gl.useProgram(program);
    uniforms = {
        weights:   gl.getUniformLocation(program, 'uWeights'),
        texW:      gl.getUniformLocation(program, 'uTexW'),
        c2w:       gl.getUniformLocation(program, 'uC2W'),
        camOrigin: gl.getUniformLocation(program, 'uCamOrigin'),
        focal:     gl.getUniformLocation(program, 'uFocal'),
        reso:      gl.getUniformLocation(program, 'uReso'),
        near:      gl.getUniformLocation(program, 'uNear'),
        far:       gl.getUniformLocation(program, 'uFar'),
        embedL:    gl.getUniformLocation(program, 'uEmbedL'),
        nSamples:  gl.getUniformLocation(program, 'uNSamples'),
        renderMode:gl.getUniformLocation(program, 'uRenderMode'),
    };
}

function compile(type, src) {
    const s = gl.createShader(type);
    gl.shaderSource(s, src);
    gl.compileShader(s);
    if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
        showError('编译着色器失败：' + gl.getShaderInfoLog(s));
        console.error(src.split('\n').map((l, i) => (i + 1) + ': ' + l).join('\n'));
        return null;
    }
    return s;
}

function buildQuad() {
    quadVAO = gl.createVertexArray();
    gl.bindVertexArray(quadVAO);
    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    // 两个三角形铺满裁剪空间
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1
    ]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(program, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
    gl.bindVertexArray(null);
}

// ---------------------------------------------------------------------------
// 神经渲染核心 fragment shader。结构在 JS 里按 meta 生成常量，循环展开靠
// GLSL 3.00 的动态循环即可（层数/宽度固定，用常量循环上界保证可移植）。
function buildFragmentShader() {
    const a = meta.arch;
    const L = a.L_embed;
    const W = a.width;            // 隐藏宽度 64
    const IN = a.in_ch;           // 39
    const NS = meta.render.n_samples;
    const layers = meta.layers;   // 5 个 Linear 的布局

    // 把每层的 w/b 偏移写成 GLSL 常量数组
    const wOff = layers.map(l => l.w_offset).join(', ');
    const bOff = layers.map(l => l.b_offset).join(', ');

    return `#version 300 es
    precision highp float;
    precision highp int;
    precision highp sampler2D;

    in vec2 vUV;
    out vec4 fragColor;

    uniform sampler2D uWeights;   // RGBA32F，线性存放全部权重
    uniform int   uTexW;          // 权重纹理宽度（texel 数/行）
    uniform mat3  uC2W;           // 相机->世界 旋转
    uniform vec3  uCamOrigin;     // 相机世界坐标
    uniform float uFocal;         // 归一化焦距（相对内部分辨率）
    uniform float uReso;          // 内部渲染分辨率
    uniform float uNear;
    uniform float uFar;
    uniform int   uEmbedL;        // 生效的位置编码频段数(0..L_EMBED)，高频段被置零
    uniform int   uNSamples;      // 生效采样点数(1..N_SAMPLES)
    uniform int   uRenderMode;    // 0=颜色 1=深度 2=累积密度

    const int   L_EMBED  = ${L};
    const int   IN_CH    = ${IN};
    const int   WIDTH    = ${W};
    const int   N_SAMPLES= ${NS};
    const float PI = 3.14159265359;

    // 权重按线性 float 下标读取：texel = idx/4，通道 = idx%4
    float wAt(int idx) {
        int texel = idx >> 2;          // /4
        int comp  = idx & 3;           // %4
        int x = texel % uTexW;
        int y = texel / uTexW;
        vec4 t = texelFetch(uWeights, ivec2(x, y), 0);
        if (comp == 0) return t.r;
        if (comp == 1) return t.g;
        if (comp == 2) return t.b;
        return t.a;
    }

    // 各层权重/偏置在 bin 中的起始 float 偏移
    const int W_OFF[5] = int[5](${wOff});
    const int B_OFF[5] = int[5](${bOff});

    // 位置编码：3 -> IN_CH
    // 顺序必须与训练脚本一致：每频段先 3 个 sin(x,y,z) 再 3 个 cos(x,y,z)
    //   [x,y,z,  sinx,siny,sinz, cosx,cosy,cosz,  (下一频段)...]
    // uEmbedL 之上的高频段被置零：演示"位置编码频段越多，细节越丰富"。
    void encode(vec3 p, out float enc[IN_CH]) {
        enc[0] = p.x; enc[1] = p.y; enc[2] = p.z;
        int k = 3;
        for (int i = 0; i < L_EMBED; i++) {
            float f = pow(2.0, float(i)) * PI;
            float gate = (i < uEmbedL) ? 1.0 : 0.0;   // 屏蔽高频段
            vec3 s = sin(p * f) * gate;
            vec3 c = cos(p * f) * gate;
            enc[k++] = s.x; enc[k++] = s.y; enc[k++] = s.z;
            enc[k++] = c.x; enc[k++] = c.y; enc[k++] = c.z;
        }
    }

    // 全连接 + ReLU：in_buf(inN) * W(out,in) + b -> out_buf(outN)
    // W 行主序：w[o*inN + i]
    // 输入层：inN=IN_CH。隐藏层 inN=WIDTH。
    // 为可移植用固定上界 WIDTH，超出部分不参与。
    void mlp(vec3 pos, out vec3 rgb, out float sigma) {
        float enc[IN_CH];
        encode(pos, enc);

        float h0[WIDTH];
        float h1[WIDTH];

        // ---- layer 0: IN_CH -> WIDTH ----
        for (int o = 0; o < WIDTH; o++) {
            float acc = wAt(B_OFF[0] + o);
            int base = W_OFF[0] + o * IN_CH;
            for (int i = 0; i < IN_CH; i++) acc += wAt(base + i) * enc[i];
            h0[o] = max(acc, 0.0);
        }
        // ---- layer 1: WIDTH -> WIDTH ----
        for (int o = 0; o < WIDTH; o++) {
            float acc = wAt(B_OFF[1] + o);
            int base = W_OFF[1] + o * WIDTH;
            for (int i = 0; i < WIDTH; i++) acc += wAt(base + i) * h0[i];
            h1[o] = max(acc, 0.0);
        }
        // ---- layer 2: WIDTH -> WIDTH ----
        for (int o = 0; o < WIDTH; o++) {
            float acc = wAt(B_OFF[2] + o);
            int base = W_OFF[2] + o * WIDTH;
            for (int i = 0; i < WIDTH; i++) acc += wAt(base + i) * h1[i];
            h0[o] = max(acc, 0.0);
        }
        // ---- layer 3: WIDTH -> WIDTH ----
        for (int o = 0; o < WIDTH; o++) {
            float acc = wAt(B_OFF[3] + o);
            int base = W_OFF[3] + o * WIDTH;
            for (int i = 0; i < WIDTH; i++) acc += wAt(base + i) * h0[i];
            h1[o] = max(acc, 0.0);
        }
        // ---- head: WIDTH -> 4 (rgb + sigma) ----
        float out4[4];
        for (int o = 0; o < 4; o++) {
            float acc = wAt(B_OFF[4] + o);
            int base = W_OFF[4] + o * WIDTH;
            for (int i = 0; i < WIDTH; i++) acc += wAt(base + i) * h1[i];
            out4[o] = acc;
        }
        rgb   = 1.0 / (1.0 + exp(-vec3(out4[0], out4[1], out4[2]))); // sigmoid
        sigma = max(out4[3], 0.0);                                    // relu
    }

    void main() {
        // 像素 -> 相机空间光线方向（与训练 get_rays 一致）
        vec2 px = vUV * uReso;
        vec3 dirCam = vec3((px.x - uReso * 0.5) / uFocal,
                          -(px.y - uReso * 0.5) / uFocal,
                          -1.0);
        vec3 rd = normalize(uC2W * dirCam);
        vec3 ro = uCamOrigin;

        // 沿光线均匀采样 + 体渲染积分
        vec3 col = vec3(0.0);
        float T = 1.0;                       // 透射率
        float depth = 0.0;                   // 期望深度（按权重加权的 z）
        float acc = 0.0;                     // 累积不透明度 sum(weights)
        float dt = (uFar - uNear) / float(uNSamples);
        for (int s = 0; s < N_SAMPLES; s++) {
            if (s >= uNSamples) break;       // 采样数可调
            float z = uNear + (float(s) + 0.5) * dt;
            vec3 p = ro + rd * z;
            vec3 rgb; float sigma;
            mlp(p, rgb, sigma);
            float alpha = 1.0 - exp(-sigma * dt);
            float w = T * alpha;             // 该采样点对最终颜色的权重
            col   += w * rgb;
            depth += w * z;
            acc   += w;
            T *= (1.0 - alpha);
            if (T < 0.001) break;            // 提前终止
        }

        if (uRenderMode == 1) {
            // 深度图：把期望深度归一化到 [near,far] -> [1,0]（近亮远暗），背景黑
            float d = (acc > 0.001) ? (depth / acc) : uFar;
            float g = 1.0 - clamp((d - uNear) / (uFar - uNear), 0.0, 1.0);
            fragColor = vec4(vec3(g) * step(0.001, acc), 1.0);
        } else if (uRenderMode == 2) {
            // 累积密度（不透明度）：越白表示光线越"实心"
            fragColor = vec4(vec3(acc), 1.0);
        } else {
            // 颜色：黑背景训练，未命中密度自然保持黑
            fragColor = vec4(col, 1.0);
        }
    }`;
}

// ---------------------------------------------------------------------------
// 相机朝向 -> c2w 矩阵。
// c2w 的旋转部分直接来自 camQuat；相机位置 = R · [0,0,radius]（与原
// poseSpherical 的坐标约定一致：相机在 +z 方向、看向原点）。
function computeC2W() {
    const R = mat3.create();
    mat3.fromQuat(R, camQuat);           // 列主序 3x3
    // 相机世界坐标 = R @ [0,0,radius]
    const ox = R[6] * camRadius, oy = R[7] * camRadius, oz = R[8] * camRadius;
    // 组装列主序 mat4（旋转 3x3 + 平移）
    return mat4.fromValues(
        R[0], R[1], R[2], 0,
        R[3], R[4], R[5], 0,
        R[6], R[7], R[8], 0,
        ox,   oy,   oz,   1);
}

// 用初始经纬度角构造起始朝向四元数，复刻原 poseSpherical(-30,-30) 的初始视角，
// 保证与之前数值验证过的坐标约定完全一致。
function initCameraQuat(thetaDeg, phiDeg) {
    const th = thetaDeg * Math.PI / 180;
    const ph = phiDeg * Math.PI / 180;
    const ct = Math.cos(th), st = Math.sin(th);
    const cp = Math.cos(ph), sp = Math.sin(ph);
    // 与原 poseSpherical 相同的旋转矩阵：R = axis @ rot_theta @ rot_phi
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

// 轨迹球拖动：把屏幕上的水平/垂直位移换成绕"相机自身右轴/上轴"的旋转，
// 左乘到当前朝向上（世界系增量），实现"抓住模型转"的直觉。
function trackballRotate(dxPix, dyPix) {
    const k = 0.5 * Math.PI / 180;       // 像素 -> 弧度（与原来 0.5°/px 手感一致）
    // 相机当前的右轴(世界)=R 第0列，上轴(世界)=R 第1列
    const R = mat3.create();
    mat3.fromQuat(R, camQuat);
    const right = [R[0], R[1], R[2]];
    const up    = [R[3], R[4], R[5]];
    // 水平拖动绕世界"上轴"、垂直拖动绕世界"右轴"旋转（取相机当前的轴）
    const qYaw = quat.create();
    quat.setAxisAngle(qYaw, up, -dxPix * k);
    const qPitch = quat.create();
    quat.setAxisAngle(qPitch, right, -dyPix * k);
    const dq = quat.create();
    quat.multiply(dq, qYaw, qPitch);
    // 左乘：在世界系施加增量旋转
    quat.multiply(camQuat, dq, camQuat);
    quat.normalize(camQuat, camQuat);
}

// ---------------------------------------------------------------------------
// 渐进条带渲染
// ----------------------------------------------------------------------------
// 单次 draw call 若覆盖整幅图，会在每像素沿光线跑 64×5 层 MLP、上百万次
// texelFetch，几十毫秒~数秒——极易触发操作系统 GPU 看门狗(TDR) 导致上下文丢失。
// 解法：用 scissor 把每次 draw 限制在若干行组成的水平条带内（范围外片元在
// 光栅化阶段即被裁掉，不进片元着色器），每个动画帧只画一条，逐帧累积成整图。
// 相机变化时调用 startRender() 从第 0 行重新扫描。

function setCommonUniforms(reso) {
    gl.useProgram(program);
    gl.bindVertexArray(quadVAO);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, weightTex);
    gl.uniform1i(uniforms.weights, 0);
    gl.uniform1i(uniforms.texW, meta._texW);

    const c2w = computeC2W();
    const rot = mat3.fromValues(
        c2w[0], c2w[1], c2w[2],
        c2w[4], c2w[5], c2w[6],
        c2w[8], c2w[9], c2w[10]);
    gl.uniformMatrix3fv(uniforms.c2w, false, rot);
    gl.uniform3fv(uniforms.camOrigin, [c2w[12], c2w[13], c2w[14]]);
    gl.uniform1f(uniforms.focal, meta.render.focal * reso / meta.render.img_w);
    gl.uniform1f(uniforms.reso, reso);
    gl.uniform1f(uniforms.near, meta.render.near);
    gl.uniform1f(uniforms.far, meta.render.far);
    gl.uniform1i(uniforms.embedL, embedL);
    gl.uniform1i(uniforms.renderMode, renderMode);
}

// 交互中（拖动/滚轮）的低分辨率实时预览：整帧单次绘制，成本足够小不触发看门狗，
// 保证物体随光标即时旋转。松手后由 startRender() 做高清逐条带精修。
function renderPreview() {
    if (contextLost || !gl) return;
    if (rafId) { cancelAnimationFrame(rafId); rafId = 0; }
    const canvas = gl.canvas;
    if (canvas.width !== PREVIEW_SIZE) { canvas.width = PREVIEW_SIZE; canvas.height = PREVIEW_SIZE; }
    setCommonUniforms(PREVIEW_SIZE);
    // 预览限制采样数，确保单次 draw 运算量安全（PREVIEW_SIZE² × 采样 × 权重）
    gl.uniform1i(uniforms.nSamples, Math.min(nSamples, PREVIEW_SAMPLES));
    gl.viewport(0, 0, PREVIEW_SIZE, PREVIEW_SIZE);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    const el = document.querySelector('#status');
    if (el) el.textContent = `预览中…  距离 r=${camRadius.toFixed(1)}（松开鼠标后精修）`;
}

// 重新开始一帧完整高清渲染（相机/参数变化、交互结束后调用）
function startRender() {
    if (contextLost) return;
    if (rafId) cancelAnimationFrame(rafId);
    const canvas = gl.canvas;
    if (canvas.width !== INTERNAL_SIZE) { canvas.width = INTERNAL_SIZE; canvas.height = INTERNAL_SIZE; }
    curRow = 0;
    frameStart = performance.now();
    setCommonUniforms(INTERNAL_SIZE);
    gl.uniform1i(uniforms.nSamples, nSamples);
    rafId = requestAnimationFrame(renderTiles);
}

// 滚轮无"松手"事件：停止滚动 250ms 后触发高清精修
let refineTimer = 0;
function scheduleRefine() {
    if (refineTimer) clearTimeout(refineTimer);
    refineTimer = setTimeout(() => { refineTimer = 0; startRender(); }, 250);
}

// 每个动画帧渲染一个条带，直到整图完成
function renderTiles() {
    if (contextLost) return;
    const reso = INTERNAL_SIZE;
    gl.viewport(0, 0, reso, reso);
    // 用 scissor 限制本次 draw 只影响 [curRow, curRow+TILE_ROWS) 行
    gl.enable(gl.SCISSOR_TEST);
    const h = Math.min(TILE_ROWS, reso - curRow);
    gl.scissor(0, curRow, reso, h);
    gl.drawArrays(gl.TRIANGLES, 0, 6);
    gl.disable(gl.SCISSOR_TEST);

    curRow += TILE_ROWS;
    const el = document.querySelector('#status');
    if (curRow < reso) {
        const pct = Math.floor(curRow / reso * 100);
        if (el) el.textContent = `渲染中… ${pct}%  距离 r=${camRadius.toFixed(1)}`;
        rafId = requestAnimationFrame(renderTiles);
    } else {
        const ms = performance.now() - frameStart;
        if (el) el.textContent = `距离 r=${camRadius.toFixed(1)}  |  整帧 ${ms.toFixed(0)} ms  |  ${reso}×${reso}（拖动旋转 / 滚轮缩放 / Shift+单击剖析）`;
        rafId = 0;
    }
}

// ============================================================================
// 单光线剖析器（JS 复现 MLP 前向，不走 GPU）
// ----------------------------------------------------------------------------
// 点击画面某像素 -> 取出该像素对应光线上 N 个采样点 -> 逐点跑 MLP -> 画出
// 密度 σ(t)、权重 w(t)=T·α 曲线，把体渲染积分公式变成看得见的曲线。
// 权重打包/索引/位置编码顺序与 shader 完全一致（已数值验证）。

function wAtJS(idx) { return weightFloats[idx]; }

// 位置编码（与 shader encode 一致；embedL 之上频段置零）
function encodeJS(p) {
    const IN = meta.arch.in_ch, L = meta.arch.L_embed;
    const enc = new Float32Array(IN);
    enc[0] = p[0]; enc[1] = p[1]; enc[2] = p[2];
    let k = 3;
    for (let i = 0; i < L; i++) {
        const f = Math.pow(2, i) * Math.PI;
        const g = (i < embedL) ? 1 : 0;
        enc[k++] = Math.sin(p[0] * f) * g;
        enc[k++] = Math.sin(p[1] * f) * g;
        enc[k++] = Math.sin(p[2] * f) * g;
        enc[k++] = Math.cos(p[0] * f) * g;
        enc[k++] = Math.cos(p[1] * f) * g;
        enc[k++] = Math.cos(p[2] * f) * g;
    }
    return enc;
}

// 一层全连接（+可选 ReLU），W 行主序 w[o*inN+i]
function linearJS(x, layer, inN, outN, relu) {
    const out = new Float32Array(outN);
    for (let o = 0; o < outN; o++) {
        let acc = wAtJS(layer.b_offset + o);
        const base = layer.w_offset + o * inN;
        for (let i = 0; i < inN; i++) acc += wAtJS(base + i) * x[i];
        out[o] = relu ? Math.max(acc, 0) : acc;
    }
    return out;
}

// 完整 MLP：pos -> {rgb, sigma}
function mlpJS(pos) {
    const L = meta.layers, W = meta.arch.width, IN = meta.arch.in_ch;
    let h = encodeJS(pos);
    h = linearJS(h, L[0], IN, W, true);
    h = linearJS(h, L[1], W, W, true);
    h = linearJS(h, L[2], W, W, true);
    h = linearJS(h, L[3], W, W, true);
    const o = linearJS(h, L[4], W, 4, false);
    const sig = x => 1 / (1 + Math.exp(-x));
    return { rgb: [sig(o[0]), sig(o[1]), sig(o[2])], sigma: Math.max(o[3], 0) };
}

// 剖析给定像素 (px,py in [0,reso))：返回每个采样点的 z/sigma/alpha/weight/rgb
function probeRay(px, py) {
    const reso = INTERNAL_SIZE;
    const near = meta.render.near, far = meta.render.far;
    const focal = meta.render.focal * reso / meta.render.img_w;
    const c2w = computeC2W();
    const R = [c2w[0], c2w[1], c2w[2], c2w[4], c2w[5], c2w[6], c2w[8], c2w[9], c2w[10]];
    const ro = [c2w[12], c2w[13], c2w[14]];
    // 相机空间方向（与 shader 一致）
    const dc = [(px - reso * 0.5) / focal, -(py - reso * 0.5) / focal, -1];
    // rd = R @ dc（R 为列主序 mat3：R[col*3+row]）
    let rd = [
        R[0] * dc[0] + R[3] * dc[1] + R[6] * dc[2],
        R[1] * dc[0] + R[4] * dc[1] + R[7] * dc[2],
        R[2] * dc[0] + R[5] * dc[1] + R[8] * dc[2],
    ];
    const len = Math.hypot(rd[0], rd[1], rd[2]);
    rd = [rd[0] / len, rd[1] / len, rd[2] / len];

    const dt = (far - near) / nSamples;
    let T = 1, accCol = [0, 0, 0], acc = 0;
    const pts = [];
    for (let s = 0; s < nSamples; s++) {
        const z = near + (s + 0.5) * dt;
        const p = [ro[0] + rd[0] * z, ro[1] + rd[1] * z, ro[2] + rd[2] * z];
        const { rgb, sigma } = mlpJS(p);
        const alpha = 1 - Math.exp(-sigma * dt);
        const w = T * alpha;
        accCol = [accCol[0] + w * rgb[0], accCol[1] + w * rgb[1], accCol[2] + w * rgb[2]];
        acc += w;
        pts.push({ z, sigma, alpha, T, w, rgb });
        T *= (1 - alpha);
    }
    return { pts, color: accCol, acc };
}

// 在剖析画布上绘制 sigma / weight 曲线
function drawProbe(px, py) {
    const cv = document.querySelector('#probe');
    if (!cv || !weightFloats) return;
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);

    const { pts, color, acc } = probeRay(px, py);
    const n = pts.length;
    const maxSig = Math.max(0.01, ...pts.map(p => p.sigma));
    const maxW = Math.max(0.001, ...pts.map(p => p.w));
    const pad = 28, gw = W - pad * 2, gh = H - pad * 2;
    const X = i => pad + gw * i / (n - 1);

    // 坐标轴
    ctx.strokeStyle = '#ccc'; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(pad, pad); ctx.lineTo(pad, H - pad); ctx.lineTo(W - pad, H - pad); ctx.stroke();
    ctx.fillStyle = '#888'; ctx.font = '11px sans-serif';
    ctx.fillText('沿光线采样点 →  (near→far)', pad, H - 8);
    ctx.save(); ctx.translate(10, H - pad); ctx.rotate(-Math.PI / 2);
    ctx.fillText('密度σ / 权重w', 0, 0); ctx.restore();

    // 密度 σ(t)（红）
    ctx.strokeStyle = '#e74c3c'; ctx.lineWidth = 1.5; ctx.beginPath();
    pts.forEach((p, i) => { const y = H - pad - gh * p.sigma / maxSig; i ? ctx.lineTo(X(i), y) : ctx.moveTo(X(i), y); });
    ctx.stroke();
    // 权重 w(t)=T·α（蓝，填充）—— 决定该点对像素颜色的贡献
    ctx.strokeStyle = '#2980b9'; ctx.fillStyle = 'rgba(41,128,185,0.15)'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.moveTo(X(0), H - pad);
    pts.forEach((p, i) => ctx.lineTo(X(i), H - pad - gh * p.w / maxW));
    ctx.lineTo(X(n - 1), H - pad); ctx.closePath(); ctx.fill();
    ctx.beginPath();
    pts.forEach((p, i) => { const y = H - pad - gh * p.w / maxW; i ? ctx.lineTo(X(i), y) : ctx.moveTo(X(i), y); });
    ctx.stroke();

    // 图例 + 合成颜色
    ctx.fillStyle = '#e74c3c'; ctx.fillText('■ 密度 σ(t)', pad + 4, pad + 4);
    ctx.fillStyle = '#2980b9'; ctx.fillText('■ 权重 w=T·α', pad + 90, pad + 4);
    const c255 = color.map(v => Math.round(Math.min(1, v) * 255));
    ctx.fillStyle = `rgb(${c255[0]},${c255[1]},${c255[2]})`;
    ctx.fillRect(W - pad - 40, pad - 2, 18, 14);
    ctx.strokeStyle = '#999'; ctx.strokeRect(W - pad - 40, pad - 2, 18, 14);
    ctx.fillStyle = '#555';
    ctx.fillText('合成', W - pad - 68, pad + 9);
    ctx.fillText(`累积不透明度 acc = ${acc.toFixed(2)}`, pad + 4, pad + 20);
}

// ---------------------------------------------------------------------------
function bindUI() {
    const canvas = document.querySelector('#glcanvas');
    canvas.addEventListener('mousedown', e => {
        if (e.shiftKey) return;              // Shift 用于剖析，不进入拖动
        dragging = true; lastX = e.clientX; lastY = e.clientY;
    });
    window.addEventListener('mouseup', () => {
        if (dragging) { dragging = false; startRender(); }  // 松手后高清精修
    });
    window.addEventListener('mousemove', e => {
        if (!dragging) return;
        trackballRotate(e.clientX - lastX, e.clientY - lastY);   // 绕当前视角相对轴旋转
        lastX = e.clientX; lastY = e.clientY;
        renderPreview();                     // 拖动中：低分辨率即时预览
    });
    // 滚轮缩放：预览一帧，并防抖触发高清精修
    canvas.addEventListener('wheel', e => {
        e.preventDefault();
        camRadius += e.deltaY * 0.002;
        camRadius = Math.max(2.5, Math.min(6.0, camRadius));
        renderPreview();
        scheduleRefine();
    }, { passive: false });

    // 右键 / Shift+单击：剖析该像素对应的光线（避免和拖动冲突）
    canvas.addEventListener('contextmenu', e => e.preventDefault());
    canvas.addEventListener('click', e => {
        if (!e.shiftKey) return;
        const rect = canvas.getBoundingClientRect();
        const px = Math.floor((e.clientX - rect.left) / rect.width * INTERNAL_SIZE);
        // 画面 clientY 向下，而 shader 的 vUV.y 向上，需翻转以对应 shader 的 py
        const pyClick = Math.floor((e.clientY - rect.top) / rect.height * INTERNAL_SIZE);
        const py = INTERNAL_SIZE - 1 - pyClick;
        drawProbe(px, py);
        const el = document.querySelector('#probe-hint');
        if (el) el.textContent = `已剖析像素 (${px}, ${pyClick})`;
    });

    // 位置编码频段滑块
    bindSlider('#s-embed', '#v-embed', v => { embedL = v; startRender(); });
    // 采样点数滑块
    bindSlider('#s-samples', '#v-samples', v => { nSamples = v; startRender(); });
    // 渲染模式
    document.querySelectorAll('input[name="mode"]').forEach(r => {
        r.addEventListener('change', e => { renderMode = +e.target.value; startRender(); });
    });
}

function bindSlider(sel, valSel, cb) {
    const s = document.querySelector(sel), v = document.querySelector(valSel);
    if (!s) return;
    const upd = () => { if (v) v.textContent = s.value; cb(+s.value); };
    s.addEventListener('input', upd);
}

window.addEventListener('load', main);
