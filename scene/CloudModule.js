var App = App || {};

// ═══════════════════════════════════════════════════════════════════════
// 云朵场（空战 demo 用）
// 参考经典 three.js 云朵 demo：用一张 cloud.png（256×256 带 alpha 的软云）铺几百个
// 半透明四边形。这里在自定义 WebGL 框架里实现，每朵云是一个【正对相机的 billboard】，
// 散布在飞机上方一定高度的云层里；随飞机飞行【环绕平铺】(wrap)，形成无限云海；
// 远处按距离淡出融入渐变天空，避免在 wrap 边界处突然出现/消失。
//
// 渲染要点：
//   1. billboard —— 用相机右/上轴张成四边形，云片始终面向相机；
//   2. alpha 混合 + 关闭深度写入 —— 多朵云叠加半透明，不互相遮挡深度；
//   3. 按到相机距离从远到近排序后再画 —— 保证半透明叠加顺序正确；
//   4. 距离雾 —— 远处云 alpha 渐隐到 0，隐入天空。
// ═══════════════════════════════════════════════════════════════════════
App.Cloud = (function () {
    var _program = null;
    var _buffer = null;
    var _texture = null;
    var _enabled = false;

    // ── 云层参数 ──
    var CLOUD_COUNT = 400;       // 云朵数量
    var HALF = 900.0;            // 水平环绕半径（wrap 盒半宽），略大于雾 far，云铺到天边
    var ALT_MIN = 40.0;          // 云层高度下沿（未缩放世界 Y）——远高于巡航高度(12)，需爬升才进云
    var ALT_MAX = 110.0;         // 云层高度上沿
    var SIZE_MIN = 45.0;         // 云片半尺寸下限
    var SIZE_MAX = 120.0;        // 云片半尺寸上限
    var FOG_NEAR = 300.0;        // 此距离内云不淡出
    var FOG_FAR = 850.0;         // 此距离外云全隐入天空（与地形雾 far 对齐）
    // 按飞机高度的整体淡入：低飞看不到云，爬升接近云层才逐渐显现（云在高空的物理直觉）。
    var FADE_LOW = 25.0;         // 此高度及以下：云完全不可见
    var FADE_HIGH = 45.0;        // 此高度及以上：云完全显现

    var _clouds = [];            // { hx,hy,hz, size, opacity, phase, bob }
    var _center = [0, 0, 0];     // 云层跟随中心（飞机位置）
    var _altFade = 0.0;          // 当前高度对应的整体不透明度系数 0..1
    var _time = 0.0;

    // 简单可复现伪随机（避免每次 init 云海不同；用固定种子）
    function _mkRng(seed) {
        var s = seed >>> 0;
        return function () {
            s = (s * 1664525 + 1013904223) >>> 0;
            return s / 4294967296;
        };
    }

    function _initClouds() {
        var rng = _mkRng(20240703);
        _clouds = [];
        for (var i = 0; i < CLOUD_COUNT; i++) {
            _clouds.push({
                hx: (rng() * 2 - 1) * HALF,               // wrap 盒内的“家”坐标
                hy: ALT_MIN + rng() * (ALT_MAX - ALT_MIN),
                hz: (rng() * 2 - 1) * HALF,
                size: SIZE_MIN + rng() * (SIZE_MAX - SIZE_MIN),
                opacity: 0.55 + rng() * 0.45,             // 单朵基础不透明度
                phase: rng() * Math.PI * 2,               // 上下轻微浮动相位
                bob: 2.0 + rng() * 4.0,                   // 浮动幅度
            });
        }
    }

    function _initShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;
            attribute vec2 aTexCoord;
            uniform mat4 uMVPMatrix;
            varying vec2 vTexCoord;
            void main() {
                gl_Position = uMVPMatrix * aPosition;
                vTexCoord = aTexCoord;
            }
        `;
        var fsSource = `
            precision mediump float;
            uniform sampler2D uTexSampler;
            uniform float uAlpha;     // 本朵云的整体不透明度（含距离雾淡出）
            uniform vec3 uTint;       // 云色微调（略偏亮，贴合天空）
            varying vec2 vTexCoord;
            void main() {
                vec4 tex = texture2D(uTexSampler, vTexCoord);
                gl_FragColor = vec4(tex.rgb * uTint, tex.a * uAlpha);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('Unable to initialize the cloud shader program: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(shaderProgram, 'aPosition'),
                textureCoord: gl.getAttribLocation(shaderProgram, 'aTexCoord'),
            },
            uniformLocations: {
                uMVPMatrix: gl.getUniformLocation(shaderProgram, 'uMVPMatrix'),
                uTexSampler: gl.getUniformLocation(shaderProgram, 'uTexSampler'),
                uAlpha: gl.getUniformLocation(shaderProgram, 'uAlpha'),
                uTint: gl.getUniformLocation(shaderProgram, 'uTint'),
            },
        };
    }

    // 单位四边形（-1..1），billboard 时由相机右/上轴放大摆放
    function _initBuffer(gl) {
        var positions = [
            -1, -1, 0,
             1, -1, 0,
            -1,  1, 0,
             1,  1, 0,
        ];
        var uvs = [
            0, 1,
            1, 1,
            0, 0,
            1, 0,
        ];
        var indices = [0, 1, 2, 2, 1, 3];

        var positionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);

        var uvBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);

        var indexBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);

        return {
            position: positionBuffer,
            uv: uvBuffer,
            index: indexBuffer,
            indexCount: indices.length,
        };
    }

    // cloud.png 加载：不翻转 Y（uv 已按顶部为 v=0 摆好），CLAMP 防边缘渗色。
    function _loadTexture(gl, url, callback) {
        var tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE,
            new Uint8Array([255, 255, 255, 0]));
        var image = new Image();
        image.onload = function () {
            gl.bindTexture(gl.TEXTURE_2D, tex);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, image);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            // 还原全局 pixelStorei 默认，避免污染其它异步纹理上传
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
            gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
            if (callback) callback();
        };
        image.src = url;
        return tex;
    }

    // 把一朵云的“家”坐标 wrap 到以 _center 为中心的 [-HALF,HALF] 盒里，得到世界坐标。
    // 效果：云在世界里近似静止，只有距飞机 HALF 外的才 wrap 到另一侧（发生在雾中，看不见）。
    function _wrapCoord(home, center) {
        var d = home - center;
        var span = 2 * HALF;
        d = d - Math.floor((d + HALF) / span) * span;   // 归一化到 [-HALF, HALF)
        return center + d;
    }

    // 计算每朵云本帧的世界坐标（含轻微上下浮动）并缓存到 cloud._wx/_wy/_wz
    function _updateCloudWorld() {
        for (var i = 0; i < _clouds.length; i++) {
            var c = _clouds[i];
            c._wx = _wrapCoord(c.hx, _center[0]);
            c._wz = _wrapCoord(c.hz, _center[2]);
            c._wy = c.hy + Math.sin(_time * 0.3 + c.phase) * c.bob;
        }
    }

    function _draw(gl, isGodView) {
        if (!_enabled || !_program || !_buffer || !_texture) return;
        if (_altFade <= 0.01) return;   // 飞机太低：云不可见，整层跳过

        var viewMatrix = isGodView ? mGodViewMatrix : mViewMatrix;
        var projMatrix = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var viMatrix = isGodView ? mGodVIMatrix : mVIMatrix;

        // 相机世界位置（视图逆矩阵平移列）
        var eye = [viMatrix[12], viMatrix[13], viMatrix[14]];
        // 相机右/上轴（billboard 用）
        var rx = viMatrix[0], ry = viMatrix[1], rz = viMatrix[2];
        var ux = viMatrix[4], uy = viMatrix[5], uz = viMatrix[6];

        var vp = mat4.create();
        mat4.multiply(vp, projMatrix, viewMatrix);

        // 按到相机距离从远到近排序（半透明正确叠加）
        var order = [];
        for (var i = 0; i < _clouds.length; i++) {
            var c = _clouds[i];
            var dx = c._wx - eye[0], dy = c._wy - eye[1], dz = c._wz - eye[2];
            order.push({ i: i, d2: dx * dx + dy * dy + dz * dz });
        }
        order.sort(function (a, b) { return b.d2 - a.d2; });

        gl.useProgram(_program.program);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);   // 云不写深度：彼此半透明叠加，但仍被已写深度的地形/飞机遮挡

        gl.bindBuffer(gl.ARRAY_BUFFER, _buffer.position);
        gl.vertexAttribPointer(_program.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.bindBuffer(gl.ARRAY_BUFFER, _buffer.uv);
        gl.vertexAttribPointer(_program.attribLocations.textureCoord, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.textureCoord);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, _buffer.index);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, _texture);
        gl.uniform1i(_program.uniformLocations.uTexSampler, 0);
        gl.uniform3f(_program.uniformLocations.uTint, 1.02, 1.02, 1.05);

        var model = mat4.create();
        var mvp = mat4.create();
        for (var k = 0; k < order.length; k++) {
            var c = _clouds[order[k].i];
            var s = c.size;
            // billboard 模型矩阵：列 = 右*size, 上*size, 任意前向, 平移
            model[0] = rx * s; model[1] = ry * s; model[2] = rz * s; model[3] = 0;
            model[4] = ux * s; model[5] = uy * s; model[6] = uz * s; model[7] = 0;
            model[8] = 0; model[9] = 0; model[10] = 1; model[11] = 0;
            model[12] = c._wx; model[13] = c._wy; model[14] = c._wz; model[15] = 1;
            mat4.multiply(mvp, vp, model);
            gl.uniformMatrix4fv(_program.uniformLocations.uMVPMatrix, false, mvp);

            // 距离雾：远处云 alpha 渐隐到 0（隐入天空）
            var dist = Math.sqrt(order[k].d2);
            var fog = (dist - FOG_NEAR) / (FOG_FAR - FOG_NEAR);
            fog = fog < 0 ? 0 : (fog > 1 ? 1 : fog);
            var alpha = c.opacity * (1.0 - fog) * _altFade;
            if (alpha <= 0.01) continue;
            gl.uniform1f(_program.uniformLocations.uAlpha, alpha);

            gl.drawElements(gl.TRIANGLES, _buffer.indexCount, gl.UNSIGNED_SHORT, 0);
        }

        gl.disableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.disableVertexAttribArray(_program.attribLocations.textureCoord);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
    }

    return {
        init: function (gl, onLoad) {
            _program = _initShader(gl);
            _buffer = _initBuffer(gl);
            _texture = _loadTexture(gl, './texture/cloud.png', onLoad);
            _initClouds();
        },
        // 开关云层（仅空战 demo 开启）
        setEnabled: function (v) { _enabled = !!v; },
        isEnabled: function () { return _enabled; },
        // 每帧推进：更新跟随中心（飞机位置）+ 时间 + 各云世界坐标 + 高度淡入系数
        update: function (centerPos, dt) {
            if (!_enabled) return;
            if (centerPos) { _center[0] = centerPos[0]; _center[1] = centerPos[1]; _center[2] = centerPos[2]; }
            // 按飞机高度算整体淡入：低于 FADE_LOW 全隐，高于 FADE_HIGH 全显，中间平滑过渡
            var t = (_center[1] - FADE_LOW) / (FADE_HIGH - FADE_LOW);
            t = t < 0 ? 0 : (t > 1 ? 1 : t);
            _altFade = t * t * (3.0 - 2.0 * t);   // smoothstep
            _time += (dt || 0.016);
            _updateCloudWorld();
        },
        // 主视口 / 上帝视角各画一次
        draw: function (gl, isGodView) { _draw(gl, isGodView); },
    };
})();
