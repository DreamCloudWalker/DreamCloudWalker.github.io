var App = App || {};

// 程序化动态天空：替代静态天空盒作为多数 Demo 的背景。
// 单个全屏 pass 内完成（WebGL1 / GLSL ES 1.00，无贴图、无 3D 纹理、无 textureLod）：
//   · 大气渐变：地平线暖灰蓝 → 天顶蓝，太阳方向叠加 Mie 前向散射光晕
//   · 太阳圆盘（角半径约 0.01 rad）+ 柔和外晕
//   · 两层哈希 value-noise FBM 云：水平云层投影 dir.xz / dir.y，风随时间平移，
//     朝太阳方向再采一次密度做受光/背光与银边，云密度同时遮挡太阳圆盘
//   · dir.y < 0（上帝视角向下看）平滑回落到地平线雾色，不出现"倒挂云"
// 太阳方向与天空盒 posY.png 里烘焙的太阳一致（SUN_LIGHT_DIR），
// 所以天空太阳、镜头光晕、各 Demo 的直射光/阴影方向统一。
App.Atmosphere = (function () {
    var _program = null;
    var _vbo = null;
    var _time = 0.0;            // 累积动画时间（秒）
    var _cloudsEnabled = true;  // 空战 demo 关闭 2D 云层（已有 App.Cloud 三维云）
    var _renderTimer = null;    // 30fps 连续重绘定时器（去重）

    // 与天空盒烘焙太阳同向，见 learnOpenGLES.js 的 SUN_LIGHT_DIR
    var _sunDir = [0.464069, 0.811643, -0.354788];
    var _sunColor = [1.0, 0.96, 0.90];
    // 与 SkyBoxModule 渐变天空 / 空战地形雾色保持一致
    var _horizonColor = [0.62, 0.72, 0.82];
    var _zenithColor = [0.20, 0.42, 0.82];

    const CLOUD_SCALE = 1.1;
    const CLOUD_COVER_LOW = 0.40;
    const CLOUD_COVER_HIGH = 0.66;

    function _f(v) {
        var s = Number(v).toFixed(6);
        s = s.replace(/0+$/, '');
        if (s.charAt(s.length - 1) === '.') s += '0';
        return s;
    }

    function _buildFragmentShader() {
        return `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

varying vec2 vClip;

uniform mat4 uInvViewProj;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform vec3 uHorizon;
uniform vec3 uZenith;
uniform float uTime;
uniform float uClouds;

const float CLOUD_SCALE = ${_f(CLOUD_SCALE)};
const float CLOUD_LOW = ${_f(CLOUD_COVER_LOW)};
const float CLOUD_HIGH = ${_f(CLOUD_COVER_HIGH)};

// 无 sin 的哈希（Dave Hoskins），大坐标下精度稳定
float hash21(vec2 p) {
    p = fract(p * vec2(123.34, 456.21));
    p += dot(p, p + 45.32);
    return fract(p.x * p.y);
}

float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float fbm3(vec2 p) {
    float v = 0.0;
    float a = 0.5;
    for (int i = 0; i < 3; i++) {
        v += a * vnoise(p);
        p = p * 2.03 + vec2(17.1, 9.7);
        a *= 0.5;
    }
    return v;
}

// 云密度场：低层大块积云 + 高层细薄云，风随时间平移
float cloudField(vec2 uv) {
    vec2 p = uv * CLOUD_SCALE + vec2(uTime * 0.020, uTime * 0.008);
    vec2 q = uv * CLOUD_SCALE * 2.7 + vec2(uTime * 0.045, uTime * 0.012);
    float low = fbm3(p);
    float high = fbm3(q);
    return low * 0.72 + high * 0.28;
}

void main() {
    // 反算每像素世界视线方向（视图矩阵已去掉平移，只保留旋转）
    vec4 t = uInvViewProj * vec4(vClip, 1.0, 1.0);
    vec3 dir = normalize(t.xyz / t.w);

    float cosSun = clamp(dot(dir, uSunDir), 0.0, 1.0);
    float up = max(dir.y, 0.0);

    // 地平线附近的暖化：靠近太阳一侧略偏暖
    vec3 horizon = mix(uHorizon, uSunColor * 1.02, pow(cosSun, 3.0) * 0.20);
    vec3 sky = mix(horizon, uZenith, pow(smoothstep(0.0, 0.55, up), 0.7));
    // 地平线薄雾带
    sky += vec3(0.045, 0.05, 0.055) * exp(-up * 9.0);

    // 太阳外晕：参考工程里太阳附近是一大片柔和亮区（没有星芒），
    // 这里用两个尺度的指数衰减叠加，亮区范围比之前更大。
    float ang = acos(clamp(cosSun, -1.0, 1.0));
    float cloudSunAlpha = 0.0;
    vec2 sunUV = uSunDir.xz / (uSunDir.y + 0.30);
    if (uClouds > 0.5) {
        float sunField = cloudField(sunUV);
        cloudSunAlpha = smoothstep(CLOUD_LOW, CLOUD_HIGH, sunField);
    }
    float sunClear = 1.0 - cloudSunAlpha * 0.97;
    vec3 glow = uSunColor * (exp(-ang * 7.0) * 0.30 + exp(-ang * 28.0) * 0.45) * sunClear;

    // 太阳圆盘：角半径约 0.01 rad，中心略亮（临边昏暗）
    float disk = 1.0 - smoothstep(${_f(0.0090)}, ${_f(0.0110)}, ang);
    float limb = 1.0 - 0.35 * smoothstep(0.0, ${_f(0.0105)}, ang);
    vec3 sun = uSunColor * disk * limb * sunClear * 1.15;

    vec3 col = sky + glow + sun;

    // 云层：只在上半天空计算，地平线附近淡出
    if (uClouds > 0.5 && dir.y > 0.005) {
        // 云层是水平面：dir.y + 0.30 作分母避免地平线处的 1/dir.y 奇点，
        // 云一直铺到地平线附近而不会出现竖直拉伸条纹
        vec2 uv = dir.xz / (dir.y + 0.30);
        float field = cloudField(uv);
        float alpha = smoothstep(CLOUD_LOW, CLOUD_HIGH, field);
        alpha *= smoothstep(0.0, 0.10, dir.y);

        // 朝太阳方向偏移再采一次密度：密度差决定受光/背光，形成立体感
        vec2 sunShift = normalize(uSunDir.xz + vec2(0.0001, 0.0)) * 0.06;
        float fieldSun = cloudField(uv + sunShift);
        float lit = clamp(0.45 + (field - fieldSun) * 3.2, 0.0, 1.0);

        vec3 shadowCol = vec3(0.50, 0.56, 0.66);
        vec3 lightCol = vec3(1.0, 0.97, 0.93);
        vec3 cloudCol = mix(shadowCol, lightCol, lit);
        // 太阳侧银边：薄云/边缘更亮
        cloudCol += uSunColor * pow(cosSun, 8.0) * (1.0 - field) * 0.45;

        col = mix(col, cloudCol, alpha);
    }

    // 地平线以下过渡到雾色，避免上帝视角出现上下颠倒的云
    float below = smoothstep(-0.12, 0.01, dir.y);
    col = mix(uHorizon * 0.92, col, below);

    gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}
`;
    }

    function _initShader(gl) {
        const vsSource = `
            attribute vec2 aPosition;
            varying vec2 vClip;
            void main() {
                vClip = aPosition;
                gl_Position = vec4(aPosition, 1.0, 1.0);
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
            alert('Unable to initialize the atmosphere shader program: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocation: gl.getAttribLocation(shaderProgram, 'aPosition'),
            uniforms: {
                invViewProj: gl.getUniformLocation(shaderProgram, 'uInvViewProj'),
                sunDir: gl.getUniformLocation(shaderProgram, 'uSunDir'),
                sunColor: gl.getUniformLocation(shaderProgram, 'uSunColor'),
                horizon: gl.getUniformLocation(shaderProgram, 'uHorizon'),
                zenith: gl.getUniformLocation(shaderProgram, 'uZenith'),
                time: gl.getUniformLocation(shaderProgram, 'uTime'),
                clouds: gl.getUniformLocation(shaderProgram, 'uClouds'),
            },
        };
    }

    function _initBuffers(gl) {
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

    // 云持续飘动：以 30fps 的 setTimeout 链驱动重绘（rAF 由 requestRender 内部负责）。
    // 只保留一条链，避免交互触发的额外重绘叠加出多条定时器。
    function _scheduleNextFrame() {
        if (_renderTimer !== null) return;
        _renderTimer = setTimeout(function () {
            _renderTimer = null;
            if (typeof requestRender === 'function') requestRender();
        }, 33);
    }

    // ── CPU 版云密度（与 GLSL 完全同构），供镜头光晕做太阳遮挡 ──────────
    function _hash21(x, y) {
        var px = x * 123.34, py = y * 456.21;
        px = px - Math.floor(px);
        py = py - Math.floor(py);
        var d = px * px + py * py + (px + py) * 45.32;
        px += d; py += d;
        var v = px * py;
        return v - Math.floor(v);
    }
    function _vnoise(x, y) {
        var ix = Math.floor(x), iy = Math.floor(y);
        var fx = x - ix, fy = y - iy;
        var ux = fx * fx * (3.0 - 2.0 * fx);
        var uy = fy * fy * (3.0 - 2.0 * fy);
        var a = _hash21(ix, iy);
        var b = _hash21(ix + 1.0, iy);
        var c = _hash21(ix, iy + 1.0);
        var d = _hash21(ix + 1.0, iy + 1.0);
        return (a + (b - a) * ux) + ((c + (d - c) * ux) - (a + (b - a) * ux)) * uy;
    }
    function _fbm3(x, y) {
        var v = 0.0, amp = 0.5;
        for (var i = 0; i < 3; i++) {
            v += amp * _vnoise(x, y);
            x = x * 2.03 + 17.1;
            y = y * 2.03 + 9.7;
            amp *= 0.5;
        }
        return v;
    }
    function _smoothstep(e0, e1, x) {
        var t = (x - e0) / (e1 - e0);
        t = Math.max(0.0, Math.min(1.0, t));
        return t * t * (3.0 - 2.0 * t);
    }
    function _cloudField(ux, uy) {
        var px = ux * CLOUD_SCALE + _time * 0.020;
        var py = uy * CLOUD_SCALE + _time * 0.008;
        var qx = ux * CLOUD_SCALE * 2.7 + _time * 0.045;
        var qy = uy * CLOUD_SCALE * 2.7 + _time * 0.012;
        return _fbm3(px, py) * 0.72 + _fbm3(qx, qy) * 0.28;
    }

    function _draw(gl, deltaTime, isGodView) {
        if (!_program || !_vbo) return;

        var dt = (deltaTime > 0.0 && deltaTime < 0.1) ? deltaTime : (1.0 / 60.0);
        // 每帧左右视口各调一次 draw，只在主视口推进时间，避免云速翻倍
        if (!isGodView) {
            _time += dt;
            if (_time > 3600.0) _time -= 3600.0;
        }

        // 与 SkyBoxModule 一致：只保留视图旋转，构造 inverse(proj * rotView)
        var view = isGodView ? mGodViewMatrix : mViewMatrix;
        var proj = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var rotView = mat4.clone(view);
        rotView[12] = 0;
        rotView[13] = 0;
        rotView[14] = 0;
        var vp = mat4.create();
        mat4.multiply(vp, proj, rotView);
        var inv = mat4.create();
        if (!mat4.invert(inv, vp)) return;

        gl.disable(gl.BLEND);
        gl.useProgram(_program.program);

        gl.bindBuffer(gl.ARRAY_BUFFER, _vbo);
        gl.vertexAttribPointer(_program.attribLocation, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocation);

        gl.uniformMatrix4fv(_program.uniforms.invViewProj, false, inv);
        gl.uniform3fv(_program.uniforms.sunDir, _sunDir);
        gl.uniform3fv(_program.uniforms.sunColor, _sunColor);
        gl.uniform3fv(_program.uniforms.horizon, _horizonColor);
        gl.uniform3fv(_program.uniforms.zenith, _zenithColor);
        gl.uniform1f(_program.uniforms.time, _time);
        gl.uniform1f(_program.uniforms.clouds, _cloudsEnabled ? 1.0 : 0.0);

        gl.depthMask(false);
        gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
        gl.depthMask(true);

        gl.disableVertexAttribArray(_program.attribLocation);

        // 云在飘：持续请求下一帧（30fps），仅主视口驱动，避免双份定时器
        if (!isGodView) _scheduleNextFrame();
    }

    return {
        init: function (gl, onLoad) {
            _program = _initShader(gl);
            _vbo = _initBuffers(gl);
            if (typeof onLoad === 'function') onLoad();
        },
        draw: function (gl, deltaTime, isGodView) {
            _draw(gl, deltaTime, isGodView);
        },
        // 天空太阳被云遮挡的比例 → 给镜头光晕乘的可见度（1 = 完全可见）
        getSunCloudOcclusion: function () {
            if (!_cloudsEnabled) return 1.0;
            var y = _sunDir[1] + 0.30;
            var ux = _sunDir[0] / y;
            var uy = _sunDir[2] / y;
            var field = _cloudField(ux, uy);
            var alpha = _smoothstep(CLOUD_COVER_LOW, CLOUD_COVER_HIGH, field);
            return Math.max(0.05, 1.0 - alpha * 0.9);
        },
        getSunDir: function () { return _sunDir.slice(); },
        getSunColor: function () { return _sunColor.slice(); },
        setCloudsEnabled: function (on) { _cloudsEnabled = !!on; },
    };
})();
