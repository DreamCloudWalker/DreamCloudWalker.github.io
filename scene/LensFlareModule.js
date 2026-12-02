var App = App || {};

// 镜头光晕：移植自 SeasideEnv/src/post/LensFlare.cpp 的程序化实现。
// 不再使用贴图精灵，而是在一个全屏 pass 里按真实镜头光学现象程序化生成：
//   · 沿“太阳 → 画面中心”连线排列的 7 边形光圈鬼影（aperture ghosts）
//   · 画面中心的色散光环（dispersive halo）
//   · 太阳周围的衍射星芒（starburst spikes）与雾状眩光（veiling glare）
// 太阳可见度用 24 个黄金角螺旋采样点对飞机包围盒做遮挡测试（对应 SeasideEnv
// 在 GPU 深度图上取样的做法），再做时间缓动，避免飞机经过太阳时亮度跳变。
App.LensFlare = (function () {
    var _program = null;
    var _vbo = null;
    var _visibility = 0.0;   // 缓动后的太阳可见度 0..1

    const BLADES = 7;                     // 光圈叶片数
    const APERTURE_ROT = 0.3;             // 光圈旋转角（弧度）
    const VIS_TAPS = 24;                  // 太阳圆盘遮挡采样数
    const SUN_ANGULAR_RADIUS = 0.004625;  // 太阳角半径（弧度，约 0.265°）
    const FLARE_GAIN = 0.5;               // LDR 增益（SeasideEnv 在 HDR 空间用 0.02）

    // 光圈鬼影：a = 沿“太阳→中心”轴的位置系数，r = 半径（屏幕高度为单位），
    // tint = 镜片镀膜颜色，k = 强度。数值与 SeasideEnv 完全一致。
    const GHOSTS = [
        { a: 0.72,  r: 0.018, tint: [1.0, 0.85, 0.6], k: 0.55 },
        { a: 0.44,  r: 0.045, tint: [0.55, 0.9, 1.0], k: 0.35 },
        { a: 0.16,  r: 0.022, tint: [0.8, 1.0, 0.7], k: 0.45 },
        { a: -0.18, r: 0.07,  tint: [0.6, 0.75, 1.0], k: 0.22 },
        { a: -0.42, r: 0.03,  tint: [1.0, 0.7, 0.9], k: 0.4 },
        { a: -0.75, r: 0.11,  tint: [0.7, 1.0, 0.85], k: 0.14 },
        { a: -1.15, r: 0.05,  tint: [1.0, 0.8, 0.55], k: 0.28 },
    ];

    // J-15 模型的局部包围盒（由 model/J-15.obj 顶点范围算出），比包围球精确得多：
    // 只有太阳真的被机身/机翼挡住时才压暗光晕。
    const J15_MIN = [-0.7131, -0.1995, -1.0160];
    const J15_MAX = [0.7191, 0.3438, 1.0512];

    // 生成浮点字面量，避免 JS 输出科学计数法（GLSL ES 1.00 不支持 1e-4 写法）
    function _f(v) {
        var s = Number(v).toFixed(8);
        s = s.replace(/0+$/, '');
        if (s.charAt(s.length - 1) === '.') s += '0';
        return s;
    }

    function _ghostCode() {
        var out = '';
        for (var i = 0; i < GHOSTS.length; i++) {
            var g = GHOSTS[i];
            var r = g.r;
            out +=
                '            {\n' +
                '                float pd = flarePolyDist(p - s * ' + _f(g.a) + ');\n' +
                '                vec3 body = vec3(\n' +
                '                    1.0 - smoothstep(' + _f(r * 0.9) + ', ' + _f(r * 0.975) + ', pd),\n' +
                '                    1.0 - smoothstep(' + _f(r * 0.9) + ', ' + _f(r) + ', pd),\n' +
                '                    1.0 - smoothstep(' + _f(r * 1.025 * 0.9) + ', ' + _f(r * 1.025) + ', pd));\n' +
                '                float rim = smoothstep(' + _f(r * 0.55) + ', ' + _f(r) + ', pd) * 0.7 + 0.3;\n' +
                '                // 越小的鬼影把同样的反射能量聚得更亮\n' +
                '                ghosts += body * rim * vec3(' +
                _f(g.tint[0]) + ', ' + _f(g.tint[1]) + ', ' + _f(g.tint[2]) + ') * ' +
                _f(g.k * 0.0028 / (r * r)) + ';\n' +
                '            }\n';
        }
        return out;
    }

    function _buildFragmentShader() {
        return `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec2 uSunUV;
uniform vec3 uSunColor;
uniform float uVisibility;
uniform float uStrength;
uniform float uAspect;
uniform vec2 uResolution;

const float FLARE_SEG = ${_f(2.0 * Math.PI / BLADES)};
const float APERTURE_ROT = ${_f(APERTURE_ROT)};

// 光圈多边形距离：把到中心的距离按叶片方向缩放，使多边形边落在给定半径上
float flarePolyDist(vec2 d) {
    float a = atan(d.y, d.x) + APERTURE_ROT;
    return length(d) * cos(floor(a / FLARE_SEG + 0.5) * FLARE_SEG - a);
}

void main() {
    if (uVisibility <= 0.001) {
        gl_FragColor = vec4(0.0);
        return;
    }

    vec2 uv = gl_FragCoord.xy / uResolution;
    vec2 asp = vec2(uAspect, 1.0);
    vec2 p = (uv - 0.5) * asp;               // 当前像素（屏幕高度归一化）
    vec2 s = (uSunUV - 0.5) * asp;           // 太阳位置
    float vis = uVisibility;
    // 从太阳圆盘进入镜头的光（夜间/低角度会自然变暗）
    vec3 light = uSunColor * vis * uStrength * ${_f(FLARE_GAIN)};

    vec3 ghosts = vec3(0.0);
${_ghostCode()}
    // 太阳越接近画面中心，鬼影越向中心收缩、消失
    float offAxis = smoothstep(0.02, 0.2, length(s));

    // 色散光环：围绕画面中心的三层窄环（蓝/绿/红错开）
    float rc = length(p);
    vec3 halo = vec3(
        1.0 - smoothstep(0.0, 0.03, abs(rc - 0.43)),
        1.0 - smoothstep(0.0, 0.03, abs(rc - 0.445)),
        1.0 - smoothstep(0.0, 0.03, abs(rc - 0.46))) *
        smoothstep(0.25, 0.8, length(s)) * 0.12;

    // 星芒与雾状眩光（距离以屏幕高度为单位）
    vec2 q = p - s;
    float rq = max(length(q), 0.0001);
    float aq = atan(q.y, q.x) + APERTURE_ROT;
    float px = 1.0 / max(uResolution.y, 1.0);
    float seg = ${_f(Math.PI / BLADES)};
    float k = floor(aq / seg + 0.5);
    // 当前像素到最近一条星芒中心线的垂直距离
    float perp = abs(sin(aq - k * seg)) * rq;
    // atan2 接缝两侧的同一根星芒要拿到同一个随机数
    float ki = k - ${_f(2.0 * BLADES)} * floor(k / ${_f(2.0 * BLADES)});
    float h1 = fract(sin(ki * 12.9898 + 4.1) * 43758.5453);
    float h2 = fract(sin(ki * 78.233 + 1.7) * 43758.5453);
    // 细在盘面附近、向外略变宽（同一条线能量守恒，变宽即变暗）
    float width = px * 0.8 + rq * 0.003;
    float line = exp(-(perp * perp) / (width * width)) * (px * 0.8 / width);
    float len = 0.05 + 0.08 * h1;
    vec3 lenC = vec3(len * 1.12, len, len * 0.88);
    vec3 taper = exp(-rq / lenC - (rq * rq) / (lenC * lenC * 4.0));
    vec3 spikes = line * taper * (0.45 + 0.55 * h2) * 1.4;

    // 盘面周围的细碎短丝：平滑的角向噪声
    float t = (aq * ${_f(1.0 / (2.0 * Math.PI))} + 0.5) * 48.0;
    float ti = floor(t);
    float hA = fract(sin((ti - 48.0 * floor(ti / 48.0)) * 91.345) * 43758.5453);
    float hB = fract(sin((ti + 1.0 - 48.0 * floor((ti + 1.0) / 48.0)) * 91.345) * 43758.5453);
    float n = mix(hA, hB, smoothstep(0.0, 1.0, t - ti));
    float fine = pow(n, 5.0) * exp(-rq / 0.03) * 0.3;
    float glow = exp(rq * -5.0) * 0.05 + exp(rq * -40.0) * 0.4;
    vec3 burst = spikes + vec3(fine + glow);

    // 太阳本体由天空盒 posY.png 里的烘焙太阳提供，这里只叠加镜头内部的眩光，
    // 避免在天空里出现第二个“假太阳”。
    vec3 col = light * (ghosts * offAxis + halo + burst);
    gl_FragColor = vec4(col, 1.0);
}
`;
    }

    function _initShader(gl) {
        const vsSource = `
            attribute vec2 aPosition;
            void main() {
                gl_Position = vec4(aPosition, 0.0, 1.0);
            }
        `;
        const vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        const fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, _buildFragmentShader());
        if (!vertexShader || !fragmentShader) return null;

        const shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('Unable to initialize the lens flare shader program: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocation: gl.getAttribLocation(shaderProgram, 'aPosition'),
            uniforms: {
                sunUV: gl.getUniformLocation(shaderProgram, 'uSunUV'),
                sunColor: gl.getUniformLocation(shaderProgram, 'uSunColor'),
                visibility: gl.getUniformLocation(shaderProgram, 'uVisibility'),
                strength: gl.getUniformLocation(shaderProgram, 'uStrength'),
                aspect: gl.getUniformLocation(shaderProgram, 'uAspect'),
                resolution: gl.getUniformLocation(shaderProgram, 'uResolution'),
            },
        };
    }

    function _initBuffers(gl) {
        // 全屏四边形（TRIANGLE_STRIP），直接输出裁剪空间坐标
        const quadVerts = new Float32Array([
            -1.0, -1.0,
             1.0, -1.0,
            -1.0,  1.0,
             1.0,  1.0
        ]);
        const buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, quadVerts, gl.STATIC_DRAW);
        return buffer;
    }

    // ── 遮挡可见度 ────────────────────────────────────────────────
    // 与 SeasideEnv 的可见度 kernel 同构：在太阳圆盘上取 24 个黄金角螺旋采样点，
    // 统计没被物体挡住的样本比例。这里物体是 J-15 的局部包围盒。
    function _rayHitsBox(origin, dir, min, max) {
        var tmin = 0.0;
        var tmax = 1e30;
        for (var i = 0; i < 3; i++) {
            var o = origin[i];
            var d = dir[i];
            if (Math.abs(d) < 1e-9) {
                if (o < min[i] || o > max[i]) return false;
            } else {
                var inv = 1.0 / d;
                var t1 = (min[i] - o) * inv;
                var t2 = (max[i] - o) * inv;
                if (t1 > t2) { var tmp = t1; t1 = t2; t2 = tmp; }
                if (t1 > tmin) tmin = t1;
                if (t2 < tmax) tmax = t2;
                if (tmin > tmax) return false;
            }
        }
        return true;
    }

    function _sunVisibility(sunDir, right, up) {
        if (mObjectBuffer.length === 0 || !mModelMatrix) return 1.0;
        var invModel = mat4.invert(mat4.create(), mModelMatrix);
        if (!invModel) return 1.0;

        // 相机位置与远端太阳点变换到模型空间
        var camWorld = vec3.fromValues(mEye[0], mEye[1], mEye[2]);
        var farWorld = vec3.fromValues(
            mEye[0] + sunDir[0] * 1.0e4,
            mEye[1] + sunDir[1] * 1.0e4,
            mEye[2] + sunDir[2] * 1.0e4);
        var camLocal = vec3.transformMat4(vec3.create(), camWorld, invModel);
        var farLocal = vec3.transformMat4(vec3.create(), farWorld, invModel);
        var baseDir = vec3.normalize(vec3.create(), vec3.subtract(vec3.create(), farLocal, camLocal));

        // 采样基向量也要变到模型空间（物体可能被旋转/缩放）
        var rot = mat3.fromMat4(mat3.create(), invModel);
        var rightL = vec3.normalize(vec3.create(), vec3.transformMat3(vec3.create(), right, rot));
        var upL = vec3.normalize(vec3.create(), vec3.transformMat3(vec3.create(), up, rot));

        var visible = 0;
        for (var i = 0; i < VIS_TAPS; i++) {
            var r = Math.sqrt((i + 0.5) / VIS_TAPS);
            var t = i * 2.39996323;
            var ox = Math.cos(t) * r * SUN_ANGULAR_RADIUS;
            var oy = Math.sin(t) * r * SUN_ANGULAR_RADIUS;
            var dx = baseDir[0] + rightL[0] * ox + upL[0] * oy;
            var dy = baseDir[1] + rightL[1] * ox + upL[1] * oy;
            var dz = baseDir[2] + rightL[2] * ox + upL[2] * oy;
            var dir = vec3.normalize(vec3.create(), vec3.fromValues(dx, dy, dz));
            if (!_rayHitsBox(camLocal, dir, J15_MIN, J15_MAX)) visible++;
        }
        return visible / VIS_TAPS;
    }

    function _draw(gl, deltaTime) {
        if (!_program || !_vbo) return;

        // 太阳是方向光：用相机位置 + 方向构造远点，再投影到裁剪空间
        var sunDir = vec3.normalize(vec3.create(), vec3.clone(LENS_FLARE_LIGHT_DIR));
        var sunWorld = vec3.fromValues(
            mEye[0] + sunDir[0] * 1000.0,
            mEye[1] + sunDir[1] * 1000.0,
            mEye[2] + sunDir[2] * 1000.0);

        var clip = vec4.fromValues(sunWorld[0], sunWorld[1], sunWorld[2], 1.0);
        vec4.transformMat4(clip, clip, mViewMatrix);
        vec4.transformMat4(clip, clip, mProjectionMatrix);

        var inView = 0.0;
        var sunUV = [0.5, 0.5];
        if (clip[3] > 0.0) {
            var ndcX = clip[0] / clip[3];
            var ndcY = clip[1] / clip[3];
            // 太阳离开画面边缘的最后 10% 内平滑淡出，避免“啪”地消失
            var edge = Math.max(Math.abs(ndcX), Math.abs(ndcY));
            inView = Math.max(0.0, Math.min(1.0, (1.0 - edge) / 0.1));
            sunUV = [ndcX * 0.5 + 0.5, ndcY * 0.5 + 0.5];
        }

        // 相机右/上基向量（视图矩阵的前两行，列主序）
        var right = vec3.normalize(vec3.create(), vec3.fromValues(mViewMatrix[0], mViewMatrix[4], mViewMatrix[8]));
        var up = vec3.normalize(vec3.create(), vec3.fromValues(mViewMatrix[1], mViewMatrix[5], mViewMatrix[9]));

        // 云挡太阳时光晕同步变暗（Atmosphere 不可用时回退 1.0）
        var cloudVis = (typeof App !== 'undefined' && App.Atmosphere && App.Atmosphere.getSunCloudOcclusion)
            ? App.Atmosphere.getSunCloudOcclusion() : 1.0;
        var target = inView * _sunVisibility(sunDir, right, up) * cloudVis;
        // 地平线以下看不到太阳
        target *= Math.max(0.0, Math.min(1.0, (sunDir[1] + 0.02) / 0.06));

        // 时间缓动（与 SeasideEnv 的 1 - exp(-dt*14) 一致）
        var dt = (deltaTime > 0.0 && deltaTime < 0.1) ? deltaTime : (1.0 / 60.0);
        _visibility += (target - _visibility) * (1.0 - Math.exp(-dt * 14.0));
        if (Math.abs(target - _visibility) < 0.002) _visibility = target;   // 收敛后吸附，停止空转

        if (Math.abs(target - _visibility) > 0.002 && typeof requestRender === 'function') {
            requestRender();   // 可见度还在缓动，继续渲染到收敛
        }
        if (_visibility <= 0.002 || inView <= 0.0) return;

        gl.enable(gl.BLEND);
        // 加色混合：光晕是“光”，应叠加到场景上而非覆盖
        gl.blendFunc(gl.ONE, gl.ONE);
        // 光晕永远画在场景最上层
        gl.disable(gl.DEPTH_TEST);
        gl.depthMask(false);

        gl.useProgram(_program.program);

        gl.bindBuffer(gl.ARRAY_BUFFER, _vbo);
        gl.vertexAttribPointer(_program.attribLocation, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocation);

        gl.uniform2fv(_program.uniforms.sunUV, sunUV);
        gl.uniform3fv(_program.uniforms.sunColor, [1.0, 0.96, 0.9]);
        gl.uniform1f(_program.uniforms.visibility, _visibility);
        gl.uniform1f(_program.uniforms.strength, 1.0);
        gl.uniform1f(_program.uniforms.aspect, mViewportWidth / mViewportHeight);
        gl.uniform2fv(_program.uniforms.resolution, [mViewportWidth, mViewportHeight]);

        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

        gl.disableVertexAttribArray(_program.attribLocation);
        // 恢复默认渲染状态，避免污染后续绘制
        gl.disable(gl.BLEND);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(true);
    }

    return {
        init: function (gl, onLoad) {
            _program = _initShader(gl);
            _vbo = _initBuffers(gl);
            if (typeof onLoad === 'function') onLoad();
        },
        draw: function (gl, deltaTime) {
            _draw(gl, deltaTime);
        },
    };
})();
