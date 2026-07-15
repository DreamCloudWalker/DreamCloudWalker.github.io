var App = App || {};

// ═══════════════════════════════════════════════════════════════════════
// 战机尾焰（空战 demo 用）
// 从飞机尾部喷口喷出的加色发光粒子流，模拟喷气发动机/加力燃烧室的火焰。
//   · 每帧在喷口(飞机后方)发射若干发光粒子，粒子沿【飞行反方向】喷出并带轻微扩散；
//   · 粒子随寿命由内焰(蓝白高温)→黄橙→暗红逐渐冷却、放大并淡出，形成拖尾；
//   · 双喷口(左右对称)更像真实战机；按住 Shift 加力时火焰更长更亮更偏蓝白。
//
// 渲染要点(参考 CloudModule 的 billboard 范式)：
//   1. billboard —— 用相机右/上轴张成正对相机的四边形；
//   2. 加色混合(SRC_ALPHA, ONE) + 关闭深度写入 —— 叠加处更亮，形成炽热核心；
//   3. 无贴图 —— 片元用 uv 到中心的距离算径向柔和光晕(radial glow)，省一张纹理；
//   4. 仅在飞机存活时发射；坠毁后停止发射，已有粒子自然淡出。
// ═══════════════════════════════════════════════════════════════════════
App.Exhaust = (function () {
    var _program = null;
    var _buffer = null;
    var _enabled = false;

    // ── 粒子池 ──
    var MAX = 400;               // 粒子上限
    var _p = [];                 // { x,y,z, vx,vy,vz, age, life, size0, size1 }
    var _emitAcc = 0.0;          // 发射累加器（按发射率累计到 1 就发一颗）

    // ── 发射/外观参数（未缩放世界坐标，与飞机同一尺度）──
    var NOZZLE_BACK = 2.2;       // 喷口在飞机质心后方的距离（收近机身，更贴发动机尾喷口）
    var NOZZLE_DOWN = 0.1;       // 喷口略低于质心（收一点）
    var NOZZLE_SEP  = 0.35;      // 双喷口沿右翼轴的半间距（收窄，靠拢机身中线）
    var EMIT_RATE   = 220.0;     // 每秒发射粒子数（普通）
    var EMIT_BOOST  = 420.0;     // 加力时每秒发射数
    var LIFE        = 0.40;      // 粒子寿命（秒，普通）
    var LIFE_BOOST  = 0.55;      // 加力时寿命更长 → 拖尾更长
    var EJECT       = 16.0;      // 沿飞行反方向的喷出速度（< 机速，粒子自然拖后）
    var EJECT_BOOST = 26.0;      // 加力喷出更快
    var SPREAD_POS  = 0.28;      // 喷口处初始位置随机半径
    var SPREAD_VEL  = 3.0;       // 侧向速度扰动
    var SIZE_START  = 0.55;      // 出膛尺寸（紧凑炽热核心）
    var SIZE_END    = 2.0;       // 冷却膨胀后的尺寸

    // 可复现伪随机
    function _mkRng(seed) {
        var s = seed >>> 0;
        return function () {
            s = (s * 1664525 + 1013904223) >>> 0;
            return s / 4294967296;
        };
    }
    var _rng = _mkRng(19470101);

    function _initShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;   // xy in [-1,1] 既是位置也是径向坐标
            uniform mat4 uMVPMatrix;
            varying vec2 vUV;
            void main() {
                gl_Position = uMVPMatrix * aPosition;
                vUV = aPosition.xy;
            }
        `;
        var fsSource = `
            precision mediump float;
            uniform vec3 uColor;    // 本粒子的火焰颜色（按寿命冷却）
            uniform float uAlpha;   // 整体强度（含淡入/淡出）
            varying vec2 vUV;
            void main() {
                float r = length(vUV);
                float glow = smoothstep(1.0, 0.0, r);   // 中心=1 边缘=0
                glow = pow(glow, 1.7);                  // 收紧核心
                gl_FragColor = vec4(uColor, glow * uAlpha);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var prog = gl.createProgram();
        gl.attachShader(prog, vertexShader);
        gl.attachShader(prog, fragmentShader);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            alert('Unable to initialize the exhaust shader program: ' + gl.getProgramInfoLog(prog));
            return null;
        }
        return {
            program: prog,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(prog, 'aPosition'),
            },
            uniformLocations: {
                uMVPMatrix: gl.getUniformLocation(prog, 'uMVPMatrix'),
                uColor: gl.getUniformLocation(prog, 'uColor'),
                uAlpha: gl.getUniformLocation(prog, 'uAlpha'),
            },
        };
    }

    // 单位四边形（-1..1），billboard 时由相机右/上轴放大摆放；xy 兼作径向 uv
    function _initBuffer(gl) {
        var positions = [
            -1, -1, 0,
             1, -1, 0,
            -1,  1, 0,
             1,  1, 0,
        ];
        var indices = [0, 1, 2, 2, 1, 3];
        var positionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);
        var indexBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indexBuffer);
        gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, new Uint16Array(indices), gl.STATIC_DRAW);
        return { position: positionBuffer, index: indexBuffer, indexCount: indices.length };
    }

    // 火焰颜色按归一寿命 t∈[0,1] 冷却：内焰蓝白 → 黄橙 → 暗红。boost 时整体更亮偏蓝白。
    function _flameColor(t, boost, out) {
        // 关键色（HDR，允许 >1，加色叠加处更炽白）
        var core = boost ? [1.7, 1.9, 2.4] : [1.8, 1.7, 1.5];   // 喷口高温核心
        var mid  = [1.9, 1.0, 0.30];                             // 黄橙
        var tail = [1.1, 0.28, 0.08];                            // 暗红尾
        var a, b, k;
        if (t < 0.35) { a = core; b = mid; k = t / 0.35; }
        else          { a = mid;  b = tail; k = (t - 0.35) / 0.65; }
        out[0] = a[0] + (b[0] - a[0]) * k;
        out[1] = a[1] + (b[1] - a[1]) * k;
        out[2] = a[2] + (b[2] - a[2]) * k;
        return out;
    }

    function _spawn(nozzle, fwd, right, up, boost) {
        var i = _p.length < MAX ? _p.length : _findDead();
        if (i < 0) return;
        // 侧向随机偏移（在喷口平面内）
        var a = _rng() * Math.PI * 2;
        var rr = _rng() * SPREAD_POS;
        var ox = (right[0] * Math.cos(a) + up[0] * Math.sin(a)) * rr;
        var oy = (right[1] * Math.cos(a) + up[1] * Math.sin(a)) * rr;
        var oz = (right[2] * Math.cos(a) + up[2] * Math.sin(a)) * rr;
        var eject = boost ? EJECT_BOOST : EJECT;
        // 速度：沿飞行反方向喷出 + 少量侧向扰动
        var sv = SPREAD_VEL;
        var jx = (right[0] * (_rng() * 2 - 1) + up[0] * (_rng() * 2 - 1)) * sv;
        var jy = (right[1] * (_rng() * 2 - 1) + up[1] * (_rng() * 2 - 1)) * sv;
        var jz = (right[2] * (_rng() * 2 - 1) + up[2] * (_rng() * 2 - 1)) * sv;
        var part = {
            x: nozzle[0] + ox, y: nozzle[1] + oy, z: nozzle[2] + oz,
            vx: -fwd[0] * eject + jx, vy: -fwd[1] * eject + jy, vz: -fwd[2] * eject + jz,
            age: 0, life: boost ? LIFE_BOOST : LIFE,
            size0: SIZE_START * (0.8 + _rng() * 0.4),
            size1: SIZE_END * (0.8 + _rng() * 0.5),
            boost: boost,
        };
        if (_p.length < MAX) _p.push(part); else _p[i] = part;
    }

    function _findDead() {
        for (var i = 0; i < _p.length; i++) if (_p[i].age >= _p[i].life) return i;
        return -1;
    }

    // 每帧推进：更新已有粒子 + 在喷口发射新粒子
    // state = { pos, fwd, up, right, boost, alive }
    function _update(dt, state) {
        if (!_enabled) return;
        dt = Math.min(dt || 0.016, 0.05);

        // 推进已有粒子
        for (var i = 0; i < _p.length; i++) {
            var c = _p[i];
            if (c.age >= c.life) continue;
            c.age += dt;
            c.x += c.vx * dt; c.y += c.vy * dt; c.z += c.vz * dt;
        }
        if (!state || !state.alive) return;   // 坠毁：停止发射，余焰自然淡出

        // 双喷口发射
        var boost = !!state.boost;
        var rate = boost ? EMIT_BOOST : EMIT_RATE;
        _emitAcc += rate * dt;
        var n = Math.floor(_emitAcc);
        _emitAcc -= n;
        var fwd = state.fwd, up = state.up, right = state.right, pos = state.pos;
        for (var s = 0; s < n; s++) {
            // 交替左右喷口
            var side = (s & 1) ? NOZZLE_SEP : -NOZZLE_SEP;
            var nozzle = [
                pos[0] - fwd[0] * NOZZLE_BACK + right[0] * side - up[0] * NOZZLE_DOWN,
                pos[1] - fwd[1] * NOZZLE_BACK + right[1] * side - up[1] * NOZZLE_DOWN,
                pos[2] - fwd[2] * NOZZLE_BACK + right[2] * side - up[2] * NOZZLE_DOWN,
            ];
            _spawn(nozzle, fwd, right, up, boost);
        }
    }

    function _draw(gl, isGodView) {
        if (!_enabled || !_program || !_buffer || _p.length === 0) return;

        var viewMatrix = isGodView ? mGodViewMatrix : mViewMatrix;
        var projMatrix = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var viMatrix = isGodView ? mGodVIMatrix : mVIMatrix;

        var eye = [viMatrix[12], viMatrix[13], viMatrix[14]];
        var rx = viMatrix[0], ry = viMatrix[1], rz = viMatrix[2];
        var ux = viMatrix[4], uy = viMatrix[5], uz = viMatrix[6];

        var vp = mat4.create();
        mat4.multiply(vp, projMatrix, viewMatrix);

        // 从远到近排序（加色混合其实与顺序无关，但排序让核心更稳定，也便于后续扩展）
        var order = [];
        for (var i = 0; i < _p.length; i++) {
            var c = _p[i];
            if (c.age >= c.life) continue;
            var dx = c.x - eye[0], dy = c.y - eye[1], dz = c.z - eye[2];
            order.push({ i: i, d2: dx * dx + dy * dy + dz * dz });
        }
        if (order.length === 0) return;
        order.sort(function (a, b) { return b.d2 - a.d2; });

        gl.useProgram(_program.program);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE);    // 加色：叠加处更亮，炽热感
        gl.enable(gl.DEPTH_TEST);
        gl.depthMask(false);                   // 不写深度：粒子彼此叠加，仍被地形/飞机遮挡

        gl.bindBuffer(gl.ARRAY_BUFFER, _buffer.position);
        gl.vertexAttribPointer(_program.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, _buffer.index);

        var model = mat4.create();
        var mvp = mat4.create();
        var col = [0, 0, 0];
        for (var k = 0; k < order.length; k++) {
            var c = _p[order[k].i];
            var t = c.age / c.life;                       // 归一寿命
            var s = c.size0 + (c.size1 - c.size0) * t;    // 随寿命膨胀
            // 淡入(出膛瞬间)+ 淡出(冷却末端)
            var fade = Math.min(t / 0.12, 1.0) * (1.0 - t) * (1.0 - t);
            if (fade <= 0.01) continue;
            _flameColor(t, c.boost, col);

            model[0] = rx * s; model[1] = ry * s; model[2] = rz * s; model[3] = 0;
            model[4] = ux * s; model[5] = uy * s; model[6] = uz * s; model[7] = 0;
            model[8] = 0; model[9] = 0; model[10] = 1; model[11] = 0;
            model[12] = c.x; model[13] = c.y; model[14] = c.z; model[15] = 1;
            mat4.multiply(mvp, vp, model);
            gl.uniformMatrix4fv(_program.uniformLocations.uMVPMatrix, false, mvp);
            gl.uniform3f(_program.uniformLocations.uColor, col[0], col[1], col[2]);
            gl.uniform1f(_program.uniformLocations.uAlpha, fade);
            gl.drawElements(gl.TRIANGLES, _buffer.indexCount, gl.UNSIGNED_SHORT, 0);
        }

        gl.disableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.depthMask(true);
        gl.disable(gl.BLEND);
    }

    return {
        init: function (gl) {
            _program = _initShader(gl);
            _buffer = _initBuffer(gl);
        },
        setEnabled: function (v) {
            _enabled = !!v;
            if (!v) { _p = []; _emitAcc = 0.0; }   // 关闭时清空余焰
        },
        isEnabled: function () { return _enabled; },
        // 每帧推进（由 AirCombat.update 调用）：state={pos,fwd,up,right,boost,alive}
        update: function (dt, state) { _update(dt, state); },
        // 在任意世界点沿指定方向喷发火焰(弹射座椅底部火箭)。dir=喷口朝向(火焰沿 -dir 喷出)。
        // rate=本帧发射的粒子数近似(按 dt 折算)。
        emitAt: function (dt, pos, dir, rate) {
            if (!_enabled) return;
            var fwd = vec3.fromValues(dir[0], dir[1], dir[2]);   // 火焰沿 -fwd 喷出，故 fwd=上升方向
            // 构造与 fwd 正交的 right/up 用于侧向扰动
            var ref = Math.abs(fwd[1]) > 0.9 ? [1, 0, 0] : [0, 1, 0];
            var right = vec3.create(); vec3.cross(right, fwd, ref); vec3.normalize(right, right);
            var up = vec3.create(); vec3.cross(up, right, fwd); vec3.normalize(up, up);
            _emitAcc += (rate || 60) * dt;
            var n = Math.floor(_emitAcc);
            _emitAcc -= n;
            for (var s = 0; s < n; s++) {
                _spawn(pos, fwd, right, up, true);
            }
        },
        // 主视口 / 上帝视角各画一次
        draw: function (gl, isGodView) { _draw(gl, isGodView); },
    };
})();
