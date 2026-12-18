var App = App || {};

// 软件光栅化 demo（Software Rasterizer）
// 参考 ssloy/tinyrenderer 的教学路线：完全不用 GPU 光栅化，而是在 CPU 上用 JS
// 手写一套迷你渲染管线，把每帧算出的像素缓冲当作一张贴图，再用 WebGL 全屏四边形
// 贴到左右两个视口上。
//
// 管线（全在 JS 里）：
//   1. 顶点变换：Model → View → Projection，得到裁剪空间坐标并透视除法到屏幕
//   2. 背面剔除：用屏幕空间三角形有向面积判断正反面
//   3. 三角形光栅化：包围盒 + 边函数/重心坐标，逐像素判断是否落在三角形内
//   4. 深度缓冲 Z-Buffer：NDC z 线性插值，小者更近
//   5. 透视校正插值：屏幕重心权重按 1/w 校正后再插值 UV / 法线 / 世界坐标
//   6. 片元着色：纹理采样、Phong 光照（环境+漫反射+高光）、切线空间法线贴图
//   7. 阴影贴图：先从光源方向渲染一张深度图，再在主 pass 里投影比较（2×2 PCF）
//
// 和 GPU 光栅化 Demo 的区别：所有数学都摊开在可读的 JS 代码里，可以任意关掉
// Z-Buffer / 背面剔除 / 阴影贴图，直接看到它们在管线里各自负责什么。
//
// 控制：渲染阶段（线框/纹理/Phong/法线贴图）、背面剔除、Z-Buffer、阴影贴图。
App.SoftwareRasterizer = (function () {
    var SHADOW_SIZE = 512;      // 阴影深度图分辨率
    var MODEL_SCALE = 1.4;      // 模型缩放（让 Su-27 在视野里大小合适）
    var BASE_YAW = 2.4;         // 默认朝向：3/4 侧前视角
    var BASE_PITCH = 0.22;      // 默认略微俯视，能看到机背

    // 地面：一块平铺的棋盘格，用来接收飞机投下的阴影
    var GROUND_Y = -1.15;
    var GROUND_GRID_N = 20;     // 20×20 个格子
    var GROUND_CELL = 1.5;      // 每格边长
    var GROUND_HALF = GROUND_GRID_N * GROUND_CELL * 0.5;

    var _gl = null;
    var _programInfo = null;
    var _quadBuffer = null;
    var _glTexture = null;

    var _loadState = 'none';    // none / loading / ready / error
    var _geo = null;            // { triCount, cornerCount, pos, uv, nrm, tan, bit }
    var _diffTex = null;        // { w, h, mask, data }
    var _normTex = null;

    // 每帧顶点变换后的逐角属性（三角形按 3 个角展开，共 cornerCount 个）
    var _sx = null, _sy = null, _sz = null, _iw = null;   // 屏幕 x,y、深度、1/w
    var _wx = null, _wy = null, _wz = null;               // 世界坐标
    var _wnx = null, _wny = null, _wnz = null;            // 世界法线
    var _wtx = null, _wty = null, _wtz = null;            // 切线
    var _wbx = null, _wby = null, _wbz = null;            // 副切线

    // 屏幕缓冲
    var _bufW = 0, _bufH = 0;
    var _pixels = null;   // Uint8Array RGBA，行 0 在顶部
    var _pix32 = null;    // 同一块内存的 Uint32Array 视图，便于快速写像素
    var _zbuf = null;     // Float32Array 深度缓冲，初始 1.0

    // 阴影贴图
    var _shadow = new Float32Array(SHADOW_SIZE * SHADOW_SIZE);
    var _lightVP = mat4.create();
    var _lastShadowKey = '';
    var _shadowEpoch = 0;

    // 地面网格（世界空间静态三角形）与逐帧投影后的屏幕坐标
    var _groundPos = null;
    var _groundCornerCount = 0;
    var _groundTriCount = 0;
    var _gsx = null, _gsy = null, _gsz = null, _giw = null;

    // 光照：平行光（太阳），方向来自前上方，让机身和地面都能受光
    var _lightDir = vec3.normalize(vec3.create(), vec3.fromValues(-0.15, 0.95, 0.9));
    var _lightPos = vec3.scale(vec3.create(), _lightDir, 4.0);

    // 教学步骤：0=第一步彩色三角形 1=第二步 Su-27 飞机
    var _step = 0;

    // 第一步：一个彩色三角形的 3 个顶点与 3 个顶点颜色
    var _triVerts = new Float32Array([
         0.00,  1.05, 0.0,
        -1.15, -0.85, 0.0,
         1.15, -0.85, 0.0,
    ]);
    var _triColors = new Float32Array([
        0.95, 0.22, 0.22,   // 顶部：红
        0.22, 0.85, 0.35,   // 左下：绿
        0.22, 0.45, 0.95,   // 右下：蓝
    ]);

    // 选项
    var _mode = 3;          // 0=线框 1=纹理 2=Phong 3=Phong+法线贴图
    var _cull = true;       // 背面剔除
    var _useZ = true;       // 深度缓冲
    var _useShadow = true;  // 阴影贴图

    var _sr = 0, _sg = 0, _sb = 0;       // 纹理采样输出（0..1）
    var _snx = 0, _sny = 0, _snz = 1;    // 法线贴图采样输出（-1..1）

    var _quadVerts = [
        -1, -1,  1, -1,  -1, 1,
        -1,  1,  1, -1,   1, 1,
    ];

    function _initShader(gl) {
        var vsSource = `
            attribute vec2 aPosition;
            varying vec2 vUv;
            void main() {
                // 屏幕像素缓冲第 0 行在顶部，所以纹理 v=0 对应画面顶部
                vUv = vec2(aPosition.x * 0.5 + 0.5, 0.5 - aPosition.y * 0.5);
                gl_Position = vec4(aPosition, 0.0, 1.0);
            }
        `;
        var fsSource = `
            precision mediump float;
            varying vec2 vUv;
            uniform sampler2D uImage;
            void main() {
                gl_FragColor = vec4(texture2D(uImage, vUv).rgb, 1.0);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('SoftwareRasterizer shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(shaderProgram, 'aPosition'),
            },
            uniformLocations: {
                uImage: gl.getUniformLocation(shaderProgram, 'uImage'),
            },
        };
    }

    function _setStatus(text) {
        var el = document.getElementById('id_sr_status');
        if (el) el.textContent = text || '';
    }

    // ── 资源加载：OBJ 模型 + 漫反射贴图 + 法线贴图 ──
    function _setTextureFromImage(img) {
        var w = img.naturalWidth || img.width;
        var h = img.naturalHeight || img.height;
        var canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        var ctx = canvas.getContext('2d');
        ctx.drawImage(img, 0, 0);
        var data = ctx.getImageData(0, 0, w, h).data;
        // 2 的幂尺寸才能用 & (w-1) 快速取模；Su-27 贴图均为 1024×1024
        var pow2 = (w & (w - 1)) === 0 && (h & (h - 1)) === 0;
        return {
            w: w, h: h,
            maskX: pow2 ? w - 1 : -1,
            maskY: pow2 ? h - 1 : -1,
            data: data,
        };
    }

    function _parseOBJ(text) {
        var positions = [];
        var uvs = [];
        var normals = [];
        var corners = [];   // 扁平存 pi, ti, ni

        var lines = text.split('\n');
        for (var li = 0; li < lines.length; li++) {
            var line = lines[li].trim();
            if (!line) continue;
            var p = line.split(/\s+/);
            if (p[0] === 'v') {
                positions.push(parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3]));
            } else if (p[0] === 'vt') {
                uvs.push(parseFloat(p[1]), parseFloat(p[2]));
            } else if (p[0] === 'vn') {
                normals.push(parseFloat(p[1]), parseFloat(p[2]), parseFloat(p[3]));
            } else if (p[0] === 'f') {
                // 支持四边形/多边形：以第 0 个顶点做扇形三角化
                var n = p.length - 1;
                if (n < 3) continue;
                var fan = [];
                for (var k = 1; k <= n; k++) {
                    var tok = p[k].split('/');
                    fan.push(
                        (parseInt(tok[0], 10) - 1),
                        tok[1] ? (parseInt(tok[1], 10) - 1) : -1,
                        tok[2] ? (parseInt(tok[2], 10) - 1) : -1
                    );
                }
                for (var t = 1; t < n - 1; t++) {
                    corners.push(fan[0], fan[1], fan[2]);
                    corners.push(fan[(t * 3)], fan[(t * 3) + 1], fan[(t * 3) + 2]);
                    corners.push(fan[((t + 1) * 3)], fan[((t + 1) * 3) + 1], fan[((t + 1) * 3) + 2]);
                }
            }
        }

        var cornerCount = corners.length / 3;
        var triCount = cornerCount / 3;

        // 把模型包围盒中心移到原点，方便绕中心旋转
        var minX = Infinity, minY = Infinity, minZ = Infinity;
        var maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
        for (var vi = 0; vi < positions.length; vi += 3) {
            var vx = positions[vi], vy = positions[vi + 1], vz = positions[vi + 2];
            if (vx < minX) minX = vx; if (vx > maxX) maxX = vx;
            if (vy < minY) minY = vy; if (vy > maxY) maxY = vy;
            if (vz < minZ) minZ = vz; if (vz > maxZ) maxZ = vz;
        }
        var cx = (minX + maxX) * 0.5;
        var cy = (minY + maxY) * 0.5;
        var cz = (minZ + maxZ) * 0.5;

        var pos = new Float32Array(cornerCount * 3);
        var uv = new Float32Array(cornerCount * 2);
        var nrm = new Float32Array(cornerCount * 3);
        var tan = new Float32Array(cornerCount * 3);
        var bit = new Float32Array(cornerCount * 3);

        // 第一遍：写入位置 / UV / 法线；缺法线的面用面法线兜底
        for (var ti = 0; ti < triCount; ti++) {
            var c = ti * 3;
            var p0i = corners[c * 3] * 3;
            var p1i = corners[(c + 1) * 3] * 3;
            var p2i = corners[(c + 2) * 3] * 3;

            var ax = positions[p0i] - cx, ay = positions[p0i + 1] - cy, az = positions[p0i + 2] - cz;
            var bx = positions[p1i] - cx, by = positions[p1i + 1] - cy, bz = positions[p1i + 2] - cz;
            var dx = positions[p2i] - cx, dy = positions[p2i + 1] - cy, dz = positions[p2i + 2] - cz;

            // 面法线（逆时针绕序： (p1-p0) × (p2-p0) ）
            var e1x = bx - ax, e1y = by - ay, e1z = bz - az;
            var e2x = dx - ax, e2y = dy - ay, e2z = dz - az;
            var fnx = e1y * e2z - e1z * e2y;
            var fny = e1z * e2x - e1x * e2z;
            var fnz = e1x * e2y - e1y * e2x;
            var fl = Math.sqrt(fnx * fnx + fny * fny + fnz * fnz);
            if (fl > 1e-12) { fnx /= fl; fny /= fl; fnz /= fl; }
            else { fnx = 0; fny = 1; fnz = 0; }

            for (var k = 0; k < 3; k++) {
                var idx = c + k;
                var base = idx * 3;
                var ci = idx * 3;
                var pi = corners[ci] * 3;
                var tti = corners[ci + 1];
                var ni = corners[ci + 2];

                pos[base] = positions[pi] - cx;
                pos[base + 1] = positions[pi + 1] - cy;
                pos[base + 2] = positions[pi + 2] - cz;

                if (tti >= 0) {
                    uv[idx * 2] = uvs[tti * 2];
                    uv[idx * 2 + 1] = uvs[tti * 2 + 1];
                }

                var nnx = fnx, nny = fny, nnz = fnz;
                if (ni >= 0) {
                    nnx = normals[ni * 3];
                    nny = normals[ni * 3 + 1];
                    nnz = normals[ni * 3 + 2];
                    var nl = Math.sqrt(nnx * nnx + nny * nny + nnz * nnz);
                    if (nl > 1e-12) { nnx /= nl; nny /= nl; nnz /= nl; }
                    else { nnx = fnx; nny = fny; nnz = fnz; }
                }
                nrm[base] = nnx;
                nrm[base + 1] = nny;
                nrm[base + 2] = nnz;
            }

            // 切线/副切线：由三角形 UV 梯度求解，同一个三角形三个角共用
            var u0 = uv[c * 2], v0 = uv[c * 2 + 1];
            var u1 = uv[(c + 1) * 2], v1 = uv[(c + 1) * 2 + 1];
            var u2 = uv[(c + 2) * 2], v2 = uv[(c + 2) * 2 + 1];
            var du1 = u1 - u0, dv1 = v1 - v0;
            var du2 = u2 - u0, dv2 = v2 - v0;
            var det = du1 * dv2 - du2 * dv1;

            var tx, ty, tz, bx2, by2, bz2;
            if (Math.abs(det) > 1e-12) {
                var invDet = 1.0 / det;
                tx = (e1x * dv2 - e2x * dv1) * invDet;
                ty = (e1y * dv2 - e2y * dv1) * invDet;
                tz = (e1z * dv2 - e2z * dv1) * invDet;
                bx2 = (e2x * du1 - e1x * du2) * invDet;
                by2 = (e2y * du1 - e1y * du2) * invDet;
                bz2 = (e2z * du1 - e1z * du2) * invDet;
            } else {
                // UV 退化：构造任意与法线垂直的切线
                var n0x = nrm[c * 3], n0y = nrm[c * 3 + 1], n0z = nrm[c * 3 + 2];
                if (Math.abs(n0x) < 0.9) {
                    tx = 0; ty = n0z; tz = -n0y;
                } else {
                    tx = -n0z; ty = 0; tz = n0x;
                }
                bx2 = n0y * tz - n0z * ty;
                by2 = n0z * tx - n0x * tz;
                bz2 = n0x * ty - n0y * tx;
            }
            var tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
            if (tl > 1e-12) { tx /= tl; ty /= tl; tz /= tl; }
            else { tx = 1; ty = 0; tz = 0; }
            var bl = Math.sqrt(bx2 * bx2 + by2 * by2 + bz2 * bz2);
            if (bl > 1e-12) { bx2 /= bl; by2 /= bl; bz2 /= bl; }
            else { bx2 = 0; by2 = 1; bz2 = 0; }

            for (var kk = 0; kk < 3; kk++) {
                var idx2 = c + kk;
                tan[idx2 * 3] = tx;
                tan[idx2 * 3 + 1] = ty;
                tan[idx2 * 3 + 2] = tz;
                bit[idx2 * 3] = bx2;
                bit[idx2 * 3 + 1] = by2;
                bit[idx2 * 3 + 2] = bz2;
            }
        }

        return {
            triCount: triCount,
            cornerCount: cornerCount,
            pos: pos,
            uv: uv,
            nrm: nrm,
            tan: tan,
            bit: bit,
        };
    }

    function _initGroundGeometry() {
        var cells = GROUND_GRID_N * GROUND_GRID_N;
        _groundTriCount = cells * 2;
        _groundCornerCount = _groundTriCount * 3;
        _groundPos = new Float32Array(_groundCornerCount * 3);
        var p = 0;
        for (var iz = 0; iz < GROUND_GRID_N; iz++) {
            var z0 = -GROUND_HALF + iz * GROUND_CELL;
            var z1 = z0 + GROUND_CELL;
            for (var ix = 0; ix < GROUND_GRID_N; ix++) {
                var x0 = -GROUND_HALF + ix * GROUND_CELL;
                var x1 = x0 + GROUND_CELL;
                // 三角形 1
                _groundPos[p++] = x0; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z0;
                _groundPos[p++] = x0; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z1;
                _groundPos[p++] = x1; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z1;
                // 三角形 2
                _groundPos[p++] = x0; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z0;
                _groundPos[p++] = x1; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z1;
                _groundPos[p++] = x1; _groundPos[p++] = GROUND_Y; _groundPos[p++] = z0;
            }
        }
        _gsx = new Float32Array(_groundCornerCount);
        _gsy = new Float32Array(_groundCornerCount);
        _gsz = new Float32Array(_groundCornerCount);
        _giw = new Float32Array(_groundCornerCount);
    }

    function _allocCornerArrays(count) {
        _sx = new Float32Array(count); _sy = new Float32Array(count);
        _sz = new Float32Array(count); _iw = new Float32Array(count);
        _wx = new Float32Array(count); _wy = new Float32Array(count); _wz = new Float32Array(count);
        _wnx = new Float32Array(count); _wny = new Float32Array(count); _wnz = new Float32Array(count);
        _wtx = new Float32Array(count); _wty = new Float32Array(count); _wtz = new Float32Array(count);
        _wbx = new Float32Array(count); _wby = new Float32Array(count); _wbz = new Float32Array(count);
    }

    function load() {
        if (_loadState === 'loading' || _loadState === 'ready') return;
        _loadState = 'loading';
        _setStatus(document.body.classList.contains('en')
            ? 'Loading Su-27 model and textures (first time only)...'
            : '首次加载 Su-27 模型与贴图…');

        var pending = 3;
        var failed = false;

        function finishOne() {
            if (failed) return;
            pending--;
            if (pending > 0) return;
            _geo = _geoData;
            _allocCornerArrays(_geo.cornerCount);
            _loadState = 'ready';
            _setStatus('');
            _shadowEpoch++;
            _lastShadowKey = '';
            if (typeof requestRender === 'function') requestRender();
        }

        function fail(msg) {
            if (failed) return;
            failed = true;
            _loadState = 'error';
            _setStatus('加载失败：' + msg);
            console.error('[SoftwareRasterizer] load failed:', msg);
        }

        // OBJ
        var xhr = new XMLHttpRequest();
        xhr.open('GET', './model/Su-27.obj', true);
        xhr.onreadystatechange = function () {
            if (xhr.readyState !== 4) return;
            if (xhr.status >= 200 && xhr.status < 300 || xhr.status === 0 && xhr.responseText) {
                try {
                    _geoData = _parseOBJ(xhr.responseText);
                } catch (e) {
                    fail('OBJ 解析错误 ' + e);
                    return;
                }
                finishOne();
            } else {
                fail('无法读取 model/Su-27.obj');
            }
        };
        xhr.onerror = function () { fail('网络错误 model/Su-27.obj'); };
        var _geoData = null;
        xhr.send();

        // 漫反射贴图
        var imgDiff = new Image();
        imgDiff.onload = function () {
            _diffTex = _setTextureFromImage(imgDiff);
            finishOne();
        };
        imgDiff.onerror = function () { fail('无法读取 texture/Su-27_diffuse.png'); };
        imgDiff.src = './texture/Su-27_diffuse.png';

        // 法线贴图
        var imgNorm = new Image();
        imgNorm.onload = function () {
            _normTex = _setTextureFromImage(imgNorm);
            finishOne();
        };
        imgNorm.onerror = function () { fail('无法读取 texture/Su-27_normal.png'); };
        imgNorm.src = './texture/Su-27_normal.png';
    }

    function _ensureBuffers(w, h) {
        if (_bufW === w && _bufH === h && _pixels) return;
        _bufW = w;
        _bufH = h;
        _pixels = new Uint8Array(w * h * 4);
        _pix32 = new Uint32Array(_pixels.buffer);
        _zbuf = new Float32Array(w * h);
    }

    function _buildModelMatrix() {
        var m = mat4.create();
        mat4.rotateY(m, m, BASE_YAW + mYawing);
        mat4.rotateX(m, m, BASE_PITCH + mPitching);
        mat4.rotateZ(m, m, mRolling);
        mat4.scale(m, m, [MODEL_SCALE, MODEL_SCALE, MODEL_SCALE]);
        return m;
    }

    // 顶点阶段：把模型空间顶点变换到屏幕空间，并准备好世界空间属性
    function _prepareVertices(model, vp) {
        var m = model, q = vp;
        var m0 = m[0], m1 = m[1], m2 = m[2], m4 = m[4], m5 = m[5], m6 = m[6];
        var m8 = m[8], m9 = m[9], m10 = m[10], m12 = m[12], m13 = m[13], m14 = m[14];
        var q0 = q[0], q1 = q[1], q2 = q[2], q3 = q[3];
        var q4 = q[4], q5 = q[5], q6 = q[6], q7 = q[7];
        var q8 = q[8], q9 = q[9], q10 = q[10], q11 = q[11];
        var q12 = q[12], q13 = q[13], q14 = q[14], q15 = q[15];

        var pos = _geo.pos, nrm = _geo.nrm, tan = _geo.tan, bit = _geo.bit;
        var n = _geo.cornerCount;
        var w = _bufW, h = _bufH;

        for (var i = 0; i < n; i++) {
            var i3 = i * 3;
            var x = pos[i3], y = pos[i3 + 1], z = pos[i3 + 2];

            var wx = m0 * x + m4 * y + m8 * z + m12;
            var wy = m1 * x + m5 * y + m9 * z + m13;
            var wz = m2 * x + m6 * y + m10 * z + m14;
            _wx[i] = wx; _wy[i] = wy; _wz[i] = wz;

            var cw = q3 * wx + q7 * wy + q11 * wz + q15;
            if (cw <= 0.001) {
                _iw[i] = 0;
                _sx[i] = 0; _sy[i] = 0; _sz[i] = 1;
            } else {
                var inv = 1.0 / cw;
                _iw[i] = inv;
                var ndcx = (q0 * wx + q4 * wy + q8 * wz + q12) * inv;
                var ndcy = (q1 * wx + q5 * wy + q9 * wz + q13) * inv;
                var ndcz = (q2 * wx + q6 * wy + q10 * wz + q14) * inv;
                _sx[i] = (ndcx * 0.5 + 0.5) * w;
                _sy[i] = (1.0 - (ndcy * 0.5 + 0.5)) * h;
                _sz[i] = ndcz * 0.5 + 0.5;
            }

            // 法线 / 切线 / 副切线：模型矩阵只有均匀缩放和旋转，直接变换后归一化
            var nx = nrm[i3], ny = nrm[i3 + 1], nz = nrm[i3 + 2];
            var tnx = m0 * nx + m4 * ny + m8 * nz;
            var tny = m1 * nx + m5 * ny + m9 * nz;
            var tnz = m2 * nx + m6 * ny + m10 * nz;
            var nl = Math.sqrt(tnx * tnx + tny * tny + tnz * tnz);
            if (nl > 1e-12) { tnx /= nl; tny /= nl; tnz /= nl; }
            _wnx[i] = tnx; _wny[i] = tny; _wnz[i] = tnz;

            var tx = tan[i3], ty = tan[i3 + 1], tz = tan[i3 + 2];
            var ttx = m0 * tx + m4 * ty + m8 * tz;
            var tty = m1 * tx + m5 * ty + m9 * tz;
            var ttz = m2 * tx + m6 * ty + m10 * tz;
            var tl = Math.sqrt(ttx * ttx + tty * tty + ttz * ttz);
            if (tl > 1e-12) { ttx /= tl; tty /= tl; ttz /= tl; }
            _wtx[i] = ttx; _wty[i] = tty; _wtz[i] = ttz;

            var bx = bit[i3], by = bit[i3 + 1], bz = bit[i3 + 2];
            var tbx = m0 * bx + m4 * by + m8 * bz;
            var tby = m1 * bx + m5 * by + m9 * bz;
            var tbz = m2 * bx + m6 * by + m10 * bz;
            var bl = Math.sqrt(tbx * tbx + tby * tby + tbz * tbz);
            if (bl > 1e-12) { tbx /= bl; tby /= bl; tbz /= bl; }
            _wbx[i] = tbx; _wby[i] = tby; _wbz[i] = tbz;
        }
    }

    // 纹理双线性采样：v=0 对应图片底部（OBJ UV 约定），所以图片行号要翻转
    function _sampleDiffuse(u, v) {
        var tex = _diffTex;
        var tw = tex.w, th = tex.h, data = tex.data;
        var fu = u - Math.floor(u);
        var fv = v - Math.floor(v);
        var fx = fu * tw - 0.5;
        var fy = (1.0 - fv) * th - 0.5;
        var ix = Math.floor(fx), iy = Math.floor(fy);
        var ax = fx - ix, ay = fy - iy;

        var ix0, ix1, iy0, iy1;
        if (tex.maskX >= 0) {
            ix0 = ix & tex.maskX;
            ix1 = (ix + 1) & tex.maskX;
            iy0 = iy & tex.maskY;
            iy1 = (iy + 1) & tex.maskY;
        } else {
            ix0 = ((ix % tw) + tw) % tw;
            ix1 = ((ix + 1) % tw + tw) % tw;
            iy0 = ((iy % th) + th) % th;
            iy1 = ((iy + 1) % th + th) % th;
        }
        var i00 = (iy0 * tw + ix0) * 4;
        var i10 = (iy0 * tw + ix1) * 4;
        var i01 = (iy1 * tw + ix0) * 4;
        var i11 = (iy1 * tw + ix1) * 4;
        var w00 = (1 - ax) * (1 - ay);
        var w10 = ax * (1 - ay);
        var w01 = (1 - ax) * ay;
        var w11 = ax * ay;
        _sr = (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11) / 255.0;
        _sg = (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11) / 255.0;
        _sb = (data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11) / 255.0;
    }

    function _sampleNormalMap(u, v) {
        var tex = _normTex;
        var tw = tex.w, th = tex.h, data = tex.data;
        var fu = u - Math.floor(u);
        var fv = v - Math.floor(v);
        var fx = fu * tw - 0.5;
        var fy = (1.0 - fv) * th - 0.5;
        var ix = Math.floor(fx), iy = Math.floor(fy);
        var ax = fx - ix, ay = fy - iy;

        var ix0, ix1, iy0, iy1;
        if (tex.maskX >= 0) {
            ix0 = ix & tex.maskX;
            ix1 = (ix + 1) & tex.maskX;
            iy0 = iy & tex.maskY;
            iy1 = (iy + 1) & tex.maskY;
        } else {
            ix0 = ((ix % tw) + tw) % tw;
            ix1 = ((ix + 1) % tw + tw) % tw;
            iy0 = ((iy % th) + th) % th;
            iy1 = ((iy + 1) % th + th) % th;
        }
        var i00 = (iy0 * tw + ix0) * 4;
        var i10 = (iy0 * tw + ix1) * 4;
        var i01 = (iy1 * tw + ix0) * 4;
        var i11 = (iy1 * tw + ix1) * 4;
        var w00 = (1 - ax) * (1 - ay);
        var w10 = ax * (1 - ay);
        var w01 = (1 - ax) * ay;
        var w11 = ax * ay;
        var r = (data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11) / 127.5 - 1.0;
        var g = (data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11) / 127.5 - 1.0;
        var b = (data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11) / 127.5 - 1.0;
        var l = Math.sqrt(r * r + g * g + b * b);
        if (l > 1e-12) { r /= l; g /= l; b /= l; } else { r = 0; g = 0; b = 1; }
        _snx = r; _sny = g; _snz = b;
    }

    // 从光源视角生成深度图（只算深度，不做着色）
    function _buildShadowMap() {
        var viewL = mat4.create();
        mat4.lookAt(viewL, _lightPos, vec3.fromValues(0, 0, 0), vec3.fromValues(0, 1, 0));
        var projL = mat4.create();
        // 模型缩放后半长约为 1.8，正交范围取 ±3 足够覆盖整个飞机
        mat4.ortho(projL, -3.0, 3.0, -3.0, 3.0, 0.1, 12.0);
        mat4.multiply(_lightVP, projL, viewL);

        _shadow.fill(1.0);

        var lvp = _lightVP;
        var q0 = lvp[0], q1 = lvp[1], q2 = lvp[2];
        var q4 = lvp[4], q5 = lvp[5], q6 = lvp[6];
        var q8 = lvp[8], q9 = lvp[9], q10 = lvp[10];
        var q12 = lvp[12], q13 = lvp[13], q14 = lvp[14];

        var size = SHADOW_SIZE;
        var triCount = _geo.triCount;
        var wxA = _wx, wyA = _wy, wzA = _wz;
        var shadow = _shadow;

        for (var t = 0; t < triCount; t++) {
            var c = t * 3;
            var x0, y0, z0, x1, y1, z1, x2, y2, z2;

            var i = c;
            var lx = q0 * wxA[i] + q4 * wyA[i] + q8 * wzA[i] + q12;
            var ly = q1 * wxA[i] + q5 * wyA[i] + q9 * wzA[i] + q13;
            var lz = q2 * wxA[i] + q6 * wyA[i] + q10 * wzA[i] + q14;
            x0 = (lx * 0.5 + 0.5) * size;
            y0 = (1.0 - (ly * 0.5 + 0.5)) * size;
            z0 = lz * 0.5 + 0.5;

            i = c + 1;
            lx = q0 * wxA[i] + q4 * wyA[i] + q8 * wzA[i] + q12;
            ly = q1 * wxA[i] + q5 * wyA[i] + q9 * wzA[i] + q13;
            lz = q2 * wxA[i] + q6 * wyA[i] + q10 * wzA[i] + q14;
            x1 = (lx * 0.5 + 0.5) * size;
            y1 = (1.0 - (ly * 0.5 + 0.5)) * size;
            z1 = lz * 0.5 + 0.5;

            i = c + 2;
            lx = q0 * wxA[i] + q4 * wyA[i] + q8 * wzA[i] + q12;
            ly = q1 * wxA[i] + q5 * wyA[i] + q9 * wzA[i] + q13;
            lz = q2 * wxA[i] + q6 * wyA[i] + q10 * wzA[i] + q14;
            x2 = (lx * 0.5 + 0.5) * size;
            y2 = (1.0 - (ly * 0.5 + 0.5)) * size;
            z2 = lz * 0.5 + 0.5;

            var area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
            if (area === 0) continue;

            var minX = Math.floor(Math.min(x0, x1, x2));
            var maxX = Math.ceil(Math.max(x0, x1, x2));
            var minY = Math.floor(Math.min(y0, y1, y2));
            var maxY = Math.ceil(Math.max(y0, y1, y2));
            if (maxX < 0 || minX >= size || maxY < 0 || minY >= size) continue;
            if (minX < 0) minX = 0; if (maxX >= size) maxX = size - 1;
            if (minY < 0) minY = 0; if (maxY >= size) maxY = size - 1;

            var sgn = area < 0 ? -1.0 : 1.0;
            var invA = 1.0 / (area * sgn);

            // 边函数 e_i = A_i * px + B_i * py + C_i，全部乘上 sgn 后内部为 >=0
            var A0 = -(y2 - y1) * sgn, B0 = (x2 - x1) * sgn, C0 = ((y2 - y1) * x1 - (x2 - x1) * y1) * sgn;
            var A1 = -(y0 - y2) * sgn, B1 = (x0 - x2) * sgn, C1 = ((y0 - y2) * x2 - (x0 - x2) * y2) * sgn;
            var A2 = -(y1 - y0) * sgn, B2 = (x1 - x0) * sgn, C2 = ((y1 - y0) * x0 - (x1 - x0) * y0) * sgn;

            var row0 = A0 * (minX + 0.5) + B0 * (minY + 0.5) + C0;
            var row1 = A1 * (minX + 0.5) + B1 * (minY + 0.5) + C1;
            var row2 = A2 * (minX + 0.5) + B2 * (minY + 0.5) + C2;

            for (var py = minY; py <= maxY; py++) {
                var w0 = row0, w1 = row1, w2 = row2;
                var base = py * size;
                for (var px = minX; px <= maxX; px++) {
                    if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
                        var b0 = w0 * invA, b1 = w1 * invA, b2 = w2 * invA;
                        var z = b0 * z0 + b1 * z1 + b2 * z2;
                        var p = base + px;
                        if (z < shadow[p]) shadow[p] = z;
                    }
                    w0 += A0; w1 += A1; w2 += A2;
                }
                row0 += B0; row1 += B1; row2 += B2;
            }
        }
    }

    function _drawWireTriangle(x0, y0, x1, y1, x2, y2, w, h, color) {
        _drawLine(x0, y0, x1, y1, w, h, color);
        _drawLine(x1, y1, x2, y2, w, h, color);
        _drawLine(x2, y2, x0, y0, w, h, color);
    }

    function _drawLine(x0, y0, x1, y1, w, h, color) {
        var dx = x1 - x0, dy = y1 - y0;
        var steps = Math.ceil(Math.max(Math.abs(dx), Math.abs(dy)));
        if (steps < 1) steps = 1;
        var sx = dx / steps, sy = dy / steps;
        var x = x0, y = y0;
        var pix32 = _pix32;
        for (var i = 0; i <= steps; i++) {
            var px = Math.floor(x), py = Math.floor(y);
            if (px >= 0 && px < w && py >= 0 && py < h) {
                pix32[py * w + px] = color;
            }
            x += sx; y += sy;
        }
    }

    // 地面：静态棋盘格网格，接收飞机投下的阴影（不参与阴影图投射）
    function _renderGround(vp, w, h, shadowOn, isGodView) {
        var pos = _groundPos;
        if (!pos) return;
        var n = _groundCornerCount;
        var q0 = vp[0], q1 = vp[1], q2 = vp[2], q3 = vp[3];
        var q4 = vp[4], q5 = vp[5], q6 = vp[6], q7 = vp[7];
        var q8 = vp[8], q9 = vp[9], q10 = vp[10], q11 = vp[11];
        var q12 = vp[12], q13 = vp[13], q14 = vp[14], q15 = vp[15];

        var sxA = _gsx, syA = _gsy, szA = _gsz, iwA = _giw;
        for (var i = 0; i < n; i++) {
            var i3 = i * 3;
            var x = pos[i3], y = pos[i3 + 1], z = pos[i3 + 2];
            var cw = q3 * x + q7 * y + q11 * z + q15;
            if (cw <= 0.001) {
                iwA[i] = 0; sxA[i] = 0; syA[i] = 0; szA[i] = 1;
            } else {
                var inv = 1.0 / cw;
                iwA[i] = inv;
                var ndcx = (q0 * x + q4 * y + q8 * z + q12) * inv;
                var ndcy = (q1 * x + q5 * y + q9 * z + q13) * inv;
                var ndcz = (q2 * x + q6 * y + q10 * z + q14) * inv;
                sxA[i] = (ndcx * 0.5 + 0.5) * w;
                syA[i] = (1.0 - (ndcy * 0.5 + 0.5)) * h;
                szA[i] = ndcz * 0.5 + 0.5;
            }
        }

        var mode = _mode;
        var useZ = _useZ;
        var zbuf = _zbuf;
        var pix32 = _pix32;
        var ndlGround = _lightDir[1] > 0 ? _lightDir[1] : 0;
        var lvp = _lightVP;
        var lv0 = lvp[0], lv1 = lvp[1], lv2 = lvp[2];
        var lv4 = lvp[4], lv5 = lvp[5], lv6 = lvp[6];
        var lv8 = lvp[8], lv9 = lvp[9], lv10 = lvp[10];
        var lv12 = lvp[12], lv13 = lvp[13], lv14 = lvp[14];
        var shSize = SHADOW_SIZE;
        var shMap = _shadow;
        var oy = GROUND_Y + 0.03;
        var fogOn = !isGodView;   // 主视口：远处地面渐渐融进天空，消除远裁剪硬边

        var triCount = _groundTriCount;
        for (var t = 0; t < triCount; t++) {
            var c = t * 3;
            var i0 = c, i1 = c + 1, i2 = c + 2;
            if (iwA[i0] === 0 || iwA[i1] === 0 || iwA[i2] === 0) continue;

            var x0 = sxA[i0], y0 = syA[i0], z0 = szA[i0];
            var x1 = sxA[i1], y1 = syA[i1], z1 = szA[i1];
            var x2 = sxA[i2], y2 = syA[i2], z2 = szA[i2];
            var area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
            if (area === 0) continue;

            var minX = Math.floor(Math.min(x0, x1, x2));
            var maxX = Math.ceil(Math.max(x0, x1, x2));
            var minY = Math.floor(Math.min(y0, y1, y2));
            var maxY = Math.ceil(Math.max(y0, y1, y2));
            if (maxX < 0 || minX >= w || maxY < 0 || minY >= h) continue;
            if (minX < 0) minX = 0; if (maxX >= w) maxX = w - 1;
            if (minY < 0) minY = 0; if (maxY >= h) maxY = h - 1;

            var sgn = area < 0 ? -1.0 : 1.0;
            var invA = 1.0 / (area * sgn);
            var A0 = -(y2 - y1) * sgn, B0 = (x2 - x1) * sgn, C0 = ((y2 - y1) * x1 - (x2 - x1) * y1) * sgn;
            var A1 = -(y0 - y2) * sgn, B1 = (x0 - x2) * sgn, C1 = ((y0 - y2) * x2 - (x0 - x2) * y2) * sgn;
            var A2 = -(y1 - y0) * sgn, B2 = (x1 - x0) * sgn, C2 = ((y1 - y0) * x0 - (x1 - x0) * y0) * sgn;
            var row0 = A0 * (minX + 0.5) + B0 * (minY + 0.5) + C0;
            var row1 = A1 * (minX + 0.5) + B1 * (minY + 0.5) + C1;
            var row2 = A2 * (minX + 0.5) + B2 * (minY + 0.5) + C2;

            var iw0 = iwA[i0], iw1 = iwA[i1], iw2 = iwA[i2];
            var wx0 = pos[i0 * 3], wz0 = pos[i0 * 3 + 2];
            var wx1 = pos[i1 * 3], wz1 = pos[i1 * 3 + 2];
            var wx2 = pos[i2 * 3], wz2 = pos[i2 * 3 + 2];

            for (var py = minY; py <= maxY; py++) {
                var w0 = row0, w1 = row1, w2 = row2;
                var rowBase = py * w;
                for (var px = minX; px <= maxX; px++) {
                    if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
                        var b0 = w0 * invA, b1 = w1 * invA, b2 = w2 * invA;
                        var z = b0 * z0 + b1 * z1 + b2 * z2;
                        var p = rowBase + px;
                        if (!useZ || z < zbuf[p]) {
                            var iw = b0 * iw0 + b1 * iw1 + b2 * iw2;
                            var invIw = 1.0 / iw;
                            var qq0 = b0 * iw0 * invIw;
                            var qq1 = b1 * iw1 * invIw;
                            var qq2 = b2 * iw2 * invIw;
                            var wxp = qq0 * wx0 + qq1 * wx1 + qq2 * wx2;
                            var wzp = qq0 * wz0 + qq1 * wz1 + qq2 * wz2;

                            var odd = (Math.floor(wxp) + Math.floor(wzp)) & 1;
                            var br, bg, bb;
                            if (odd) { br = 0.86; bg = 0.88; bb = 0.90; }
                            else { br = 0.72; bg = 0.76; bb = 0.80; }

                            var cr, cg, cb;
                            if (mode === 1) {
                                cr = br * 255.0; cg = bg * 255.0; cb = bb * 255.0;
                            } else {
                                var vis = 1.0;
                                if (shadowOn) {
                                    var lcx = lv0 * wxp + lv4 * oy + lv8 * wzp + lv12;
                                    var lcy = lv1 * wxp + lv5 * oy + lv9 * wzp + lv13;
                                    var lcz = lv2 * wxp + lv6 * oy + lv10 * wzp + lv14;
                                    var su = (lcx * 0.5 + 0.5) * shSize;
                                    var sv = (1.0 - (lcy * 0.5 + 0.5)) * shSize;
                                    var ld = lcz * 0.5 + 0.5 - 0.002;
                                    if (su >= 0 && su < shSize && sv >= 0 && sv < shSize) {
                                        var pfx = su - 0.5, pfy = sv - 0.5;
                                        var ix = Math.floor(pfx), iy = Math.floor(pfy);
                                        var fx = pfx - ix, fy = pfy - iy;
                                        var ix1 = ix + 1, iy1 = iy + 1;
                                        var c00 = 1.0, c10 = 1.0, c01 = 1.0, c11 = 1.0;
                                        if (ix >= 0 && ix < shSize && iy >= 0 && iy < shSize) {
                                            c00 = shMap[iy * shSize + ix] < ld ? 0.0 : 1.0;
                                        }
                                        if (ix1 >= 0 && ix1 < shSize && iy >= 0 && iy < shSize) {
                                            c10 = shMap[iy * shSize + ix1] < ld ? 0.0 : 1.0;
                                        }
                                        if (ix >= 0 && ix < shSize && iy1 >= 0 && iy1 < shSize) {
                                            c01 = shMap[iy1 * shSize + ix] < ld ? 0.0 : 1.0;
                                        }
                                        if (ix1 >= 0 && ix1 < shSize && iy1 >= 0 && iy1 < shSize) {
                                            c11 = shMap[iy1 * shSize + ix1] < ld ? 0.0 : 1.0;
                                        }
                                        vis = (c00 * (1 - fx) + c10 * fx) * (1 - fy) +
                                              (c01 * (1 - fx) + c11 * fx) * fy;
                                    }
                                }
                                var lit = 0.28 + 0.95 * ndlGround * vis;
                                cr = br * lit * 255.0;
                                cg = bg * lit * 255.0;
                                cb = bb * lit * 255.0;
                            }

                            // 远处按视深渐隐到当前行的天空背景色
                            if (fogOn) {
                                var viewDist = 1.0 / iw;
                                var fog = (viewDist - 6.5) / 7.5;
                                if (fog > 0) {
                                    if (fog > 1) fog = 1;
                                    var ttRow = h > 1 ? py / (h - 1) : 0;
                                    var fr = 156 + (240 - 156) * ttRow;
                                    var fg = 190 + (245 - 190) * ttRow;
                                    var fb = 230 + (252 - 230) * ttRow;
                                    cr += (fr - cr) * fog;
                                    cg += (fg - cg) * fog;
                                    cb += (fb - cb) * fog;
                                }
                            }

                            var ir = (cr > 255 ? 255 : cr) | 0;
                            var ig = (cg > 255 ? 255 : cg) | 0;
                            var ib = (cb > 255 ? 255 : cb) | 0;
                            pix32[p] = 0xff000000 | (ib << 16) | (ig << 8) | ir;
                            if (useZ) zbuf[p] = z;
                        }
                    }
                    w0 += A0; w1 += A1; w2 += A2;
                }
                row0 += B0; row1 += B1; row2 += B2;
            }
        }
    }

    // 第一步：把一个彩色三角形光栅化到像素缓冲里
    // 核心只有三步：顶点变换到屏幕 -> 包围盒 + 边函数判断像素是否在三角形内 ->
    // 用重心坐标 (b0,b1,b2) 混合三个顶点的颜色并写入像素。
    function _renderColorTriangle(vp, w, h) {
        var m = mat4.create();
        mat4.rotateY(m, m, mYawing);
        mat4.rotateX(m, m, mPitching);
        mat4.rotateZ(m, m, mRolling);
        mat4.scale(m, m, [1.45, 1.45, 1.45]);

        var verts = _triVerts;
        var colors = _triColors;
        var xs = [0, 0, 0], ys = [0, 0, 0];
        for (var i = 0; i < 3; i++) {
            var x = verts[i * 3], y = verts[i * 3 + 1], z = verts[i * 3 + 2];
            var wx = m[0] * x + m[4] * y + m[8] * z + m[12];
            var wy = m[1] * x + m[5] * y + m[9] * z + m[13];
            var wz = m[2] * x + m[6] * y + m[10] * z + m[14];
            var cw = vp[3] * wx + vp[7] * wy + vp[11] * wz + vp[15];
            if (cw <= 0.001) return;   // 三角形转到相机后面时直接跳过
            var inv = 1.0 / cw;
            var ndcx = (vp[0] * wx + vp[4] * wy + vp[8] * wz + vp[12]) * inv;
            var ndcy = (vp[1] * wx + vp[5] * wy + vp[9] * wz + vp[13]) * inv;
            xs[i] = (ndcx * 0.5 + 0.5) * w;
            ys[i] = (1.0 - (ndcy * 0.5 + 0.5)) * h;
        }

        var x0 = xs[0], y0 = ys[0], x1 = xs[1], y1 = ys[1], x2 = xs[2], y2 = ys[2];
        var area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
        if (area === 0) return;

        var minX = Math.floor(Math.min(x0, x1, x2));
        var maxX = Math.ceil(Math.max(x0, x1, x2));
        var minY = Math.floor(Math.min(y0, y1, y2));
        var maxY = Math.ceil(Math.max(y0, y1, y2));
        if (maxX < 0 || minX >= w || maxY < 0 || minY >= h) return;
        if (minX < 0) minX = 0; if (maxX >= w) maxX = w - 1;
        if (minY < 0) minY = 0; if (maxY >= h) maxY = h - 1;

        var sgn = area < 0 ? -1.0 : 1.0;
        var invA = 1.0 / (area * sgn);
        var A0 = -(y2 - y1) * sgn, B0 = (x2 - x1) * sgn, C0 = ((y2 - y1) * x1 - (x2 - x1) * y1) * sgn;
        var A1 = -(y0 - y2) * sgn, B1 = (x0 - x2) * sgn, C1 = ((y0 - y2) * x2 - (x0 - x2) * y2) * sgn;
        var A2 = -(y1 - y0) * sgn, B2 = (x1 - x0) * sgn, C2 = ((y1 - y0) * x0 - (x1 - x0) * y0) * sgn;
        var row0 = A0 * (minX + 0.5) + B0 * (minY + 0.5) + C0;
        var row1 = A1 * (minX + 0.5) + B1 * (minY + 0.5) + C1;
        var row2 = A2 * (minX + 0.5) + B2 * (minY + 0.5) + C2;

        var c0r = colors[0], c0g = colors[1], c0b = colors[2];
        var c1r = colors[3], c1g = colors[4], c1b = colors[5];
        var c2r = colors[6], c2g = colors[7], c2b = colors[8];
        var pix32 = _pix32;

        for (var py = minY; py <= maxY; py++) {
            var w0 = row0, w1 = row1, w2 = row2;
            var rowBase = py * w;
            for (var px = minX; px <= maxX; px++) {
                if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
                    var b0 = w0 * invA, b1 = w1 * invA, b2 = w2 * invA;
                    // 重心坐标插值顶点颜色
                    var r = (b0 * c0r + b1 * c1r + b2 * c2r) * 255.0;
                    var g = (b0 * c0g + b1 * c1g + b2 * c2g) * 255.0;
                    var b = (b0 * c0b + b1 * c1b + b2 * c2b) * 255.0;
                    var ir = (r > 255 ? 255 : r) | 0;
                    var ig = (g > 255 ? 255 : g) | 0;
                    var ib = (b > 255 ? 255 : b) | 0;
                    pix32[rowBase + px] = 0xff000000 | (ib << 16) | (ig << 8) | ir;
                }
                w0 += A0; w1 += A1; w2 += A2;
            }
            row0 += B0; row1 += B1; row2 += B2;
        }
    }

    function _renderView(w, h, view, proj, camX, camY, camZ, isGodView) {
        _ensureBuffers(w, h);

        // 1) 背景渐变
        var pix32 = _pix32;
        for (var by = 0; by < h; by++) {
            var tt = h > 1 ? by / (h - 1) : 0;
            var br = (156 + (240 - 156) * tt) | 0;
            var bg = (190 + (245 - 190) * tt) | 0;
            var bb = (230 + (252 - 230) * tt) | 0;
            var bgColor = 0xff000000 | (bb << 16) | (bg << 8) | br;
            pix32.fill(bgColor, by * w, (by + 1) * w);
        }

        var vp = mat4.create();
        mat4.multiply(vp, proj, view);

        // 第一步：只画一个彩色三角形
        if (_step === 0) {
            _renderColorTriangle(vp, w, h);
            return;
        }

        if (_useZ) _zbuf.fill(1.0);

        // 2) 模型矩阵与顶点变换
        var model = _buildModelMatrix();
        _prepareVertices(model, vp);

        // 3) 需要时生成阴影深度图（左右视口共用同一张，模型没变就复用）
        var needShadow = _useShadow && _mode >= 2;
        if (needShadow) {
            var key = _shadowEpoch + '|' + mYawing + '|' + mPitching + '|' + mRolling;
            if (key !== _lastShadowKey) {
                _buildShadowMap();
                _lastShadowKey = key;
            }
        }

        // 3.5) 先画地面（除线框模式外），飞机随后画在上面
        if (_mode >= 1) {
            _renderGround(vp, w, h, needShadow, isGodView);
        }

        // 4) 逐三角形光栅化
        var sxA = _sx, syA = _sy, szA = _sz, iwA = _iw;
        var wxA = _wx, wyA = _wy, wzA = _wz;
        var nxA = _wnx, nyA = _wny, nzA = _wnz;
        var txA = _wtx, tyA = _wty, tzA = _wtz;
        var bxA = _wbx, byA = _wby, bzA = _wbz;
        var uvA = _geo.uv;
        var triCount = _geo.triCount;
        var zbuf = _zbuf;
        var mode = _mode;
        var useZ = _useZ;
        var cull = _cull;
        var wireColor = 0xff784623;   // 小端 ABGR：深蓝色线框
        var shadowOn = needShadow;
        var lvp = _lightVP;
        var lv0 = lvp[0], lv1 = lvp[1], lv2 = lvp[2];
        var lv4 = lvp[4], lv5 = lvp[5], lv6 = lvp[6];
        var lv8 = lvp[8], lv9 = lvp[9], lv10 = lvp[10];
        var lv12 = lvp[12], lv13 = lvp[13], lv14 = lvp[14];
        var shSize = SHADOW_SIZE;
        var shMap = _shadow;
        var ldx = _lightDir[0], ldy = _lightDir[1], ldz = _lightDir[2];

        for (var t = 0; t < triCount; t++) {
            var c = t * 3;
            var i0 = c, i1 = c + 1, i2 = c + 2;
            if (iwA[i0] === 0 || iwA[i1] === 0 || iwA[i2] === 0) continue;

            var x0 = sxA[i0], y0 = syA[i0];
            var x1 = sxA[i1], y1 = syA[i1];
            var x2 = sxA[i2], y2 = syA[i2];
            var z0 = szA[i0], z1 = szA[i1], z2 = szA[i2];

            var area = (x1 - x0) * (y2 - y0) - (x2 - x0) * (y1 - y0);
            if (area === 0) continue;

            // 屏幕 y 向下翻转后，朝向相机的正面三角形有向面积为负
            if (cull && area > 0) continue;

            if (mode === 0) {
                _drawWireTriangle(x0, y0, x1, y1, x2, y2, w, h, wireColor);
                continue;
            }

            var minX = Math.floor(Math.min(x0, x1, x2));
            var maxX = Math.ceil(Math.max(x0, x1, x2));
            var minY = Math.floor(Math.min(y0, y1, y2));
            var maxY = Math.ceil(Math.max(y0, y1, y2));
            if (maxX < 0 || minX >= w || maxY < 0 || minY >= h) continue;
            if (minX < 0) minX = 0; if (maxX >= w) maxX = w - 1;
            if (minY < 0) minY = 0; if (maxY >= h) maxY = h - 1;

            var sgn = area < 0 ? -1.0 : 1.0;
            var invA = 1.0 / (area * sgn);

            var A0 = -(y2 - y1) * sgn, B0 = (x2 - x1) * sgn, C0 = ((y2 - y1) * x1 - (x2 - x1) * y1) * sgn;
            var A1 = -(y0 - y2) * sgn, B1 = (x0 - x2) * sgn, C1 = ((y0 - y2) * x2 - (x0 - x2) * y2) * sgn;
            var A2 = -(y1 - y0) * sgn, B2 = (x1 - x0) * sgn, C2 = ((y1 - y0) * x0 - (x1 - x0) * y0) * sgn;

            var row0 = A0 * (minX + 0.5) + B0 * (minY + 0.5) + C0;
            var row1 = A1 * (minX + 0.5) + B1 * (minY + 0.5) + C1;
            var row2 = A2 * (minX + 0.5) + B2 * (minY + 0.5) + C2;

            // 每三角形顶点属性（屏幕空间重心权重 -> 透视校正）
            var iw0 = iwA[i0], iw1 = iwA[i1], iw2 = iwA[i2];
            var uv0u = uvA[i0 * 2], uv0v = uvA[i0 * 2 + 1];
            var uv1u = uvA[i1 * 2], uv1v = uvA[i1 * 2 + 1];
            var uv2u = uvA[i2 * 2], uv2v = uvA[i2 * 2 + 1];

            if (mode === 1) {
                // ── 模式 1：只做纹理采样 ──
                for (var py = minY; py <= maxY; py++) {
                    var w0 = row0, w1 = row1, w2 = row2;
                    var rowBase = py * w;
                    for (var px = minX; px <= maxX; px++) {
                        if (w0 >= 0 && w1 >= 0 && w2 >= 0) {
                            var b0 = w0 * invA, b1 = w1 * invA, b2 = w2 * invA;
                            var z = b0 * z0 + b1 * z1 + b2 * z2;
                            var p = rowBase + px;
                            if (!useZ || z < zbuf[p]) {
                                var iw = b0 * iw0 + b1 * iw1 + b2 * iw2;
                                var invIw = 1.0 / iw;
                                var q0 = b0 * iw0 * invIw;
                                var q1 = b1 * iw1 * invIw;
                                var q2 = b2 * iw2 * invIw;
                                var u = q0 * uv0u + q1 * uv1u + q2 * uv2u;
                                var v = q0 * uv0v + q1 * uv1v + q2 * uv2v;
                                _sampleDiffuse(u, v);
                                var r = (_sr * 255.0) | 0;
                                var g = (_sg * 255.0) | 0;
                                var b = (_sb * 255.0) | 0;
                                if (r > 255) r = 255; if (g > 255) g = 255; if (b > 255) b = 255;
                                pix32[p] = 0xff000000 | (b << 16) | (g << 8) | r;
                                if (useZ) zbuf[p] = z;
                            }
                        }
                        w0 += A0; w1 += A1; w2 += A2;
                    }
                    row0 += B0; row1 += B1; row2 += B2;
                }
                continue;
            }

            // ── 模式 2/3：Phong 光照（+ 法线贴图）──
            var wx0 = wxA[i0], wy0 = wyA[i0], wz0 = wzA[i0];
            var wx1 = wxA[i1], wy1 = wyA[i1], wz1 = wzA[i1];
            var wx2 = wxA[i2], wy2 = wyA[i2], wz2 = wzA[i2];
            var nx0 = nxA[i0], ny0 = nyA[i0], nz0 = nzA[i0];
            var nx1 = nxA[i1], ny1 = nyA[i1], nz1 = nzA[i1];
            var nx2 = nxA[i2], ny2 = nyA[i2], nz2 = nzA[i2];
            var tx0 = txA[i0], ty0 = tyA[i0], tz0 = tzA[i0];
            var tx1 = txA[i1], ty1 = tyA[i1], tz1 = tzA[i1];
            var tx2 = txA[i2], ty2 = tyA[i2], tz2 = tzA[i2];
            var bx0 = bxA[i0], by0 = byA[i0], bz0 = bzA[i0];
            var bx1 = bxA[i1], by1 = byA[i1], bz1 = bzA[i1];
            var bx2 = bxA[i2], by2 = byA[i2], bz2 = bzA[i2];

            for (var py2 = minY; py2 <= maxY; py2++) {
                var sw0 = row0, sw1 = row1, sw2 = row2;
                var rowBase2 = py2 * w;
                for (var px2 = minX; px2 <= maxX; px2++) {
                    if (sw0 >= 0 && sw1 >= 0 && sw2 >= 0) {
                        var sb0 = sw0 * invA, sb1 = sw1 * invA, sb2 = sw2 * invA;
                        var sz = sb0 * z0 + sb1 * z1 + sb2 * z2;
                        var p2 = rowBase2 + px2;
                        if (!useZ || sz < zbuf[p2]) {
                            var siw = sb0 * iw0 + sb1 * iw1 + sb2 * iw2;
                            var sinv = 1.0 / siw;
                            var qq0 = sb0 * iw0 * sinv;
                            var qq1 = sb1 * iw1 * sinv;
                            var qq2 = sb2 * iw2 * sinv;

                            var su = qq0 * uv0u + qq1 * uv1u + qq2 * uv2u;
                            var sv = qq0 * uv0v + qq1 * uv1v + qq2 * uv2v;
                            _sampleDiffuse(su, sv);
                            var ar = _sr, ag = _sg, ab = _sb;

                            var wxp = qq0 * wx0 + qq1 * wx1 + qq2 * wx2;
                            var wyp = qq0 * wy0 + qq1 * wy1 + qq2 * wy2;
                            var wzp = qq0 * wz0 + qq1 * wz1 + qq2 * wz2;

                            var Nx = qq0 * nx0 + qq1 * nx1 + qq2 * nx2;
                            var Ny = qq0 * ny0 + qq1 * ny1 + qq2 * ny2;
                            var Nz = qq0 * nz0 + qq1 * nz1 + qq2 * nz2;
                            var nlen = Math.sqrt(Nx * Nx + Ny * Ny + Nz * Nz);
                            if (nlen > 1e-12) { Nx /= nlen; Ny /= nlen; Nz /= nlen; }

                            if (mode === 3) {
                                // 切线空间法线贴图：采样 -> 用 TBN 变换到世界空间
                                _sampleNormalMap(su, sv);
                                // 适度增强法线贴图强度，方便教学观察蒙皮接缝的凹凸
                                var mnx = _snx * 3.0, mny = _sny * 3.0, mnz = _snz;

                                var Ttx = qq0 * tx0 + qq1 * tx1 + qq2 * tx2;
                                var Tty = qq0 * ty0 + qq1 * ty1 + qq2 * ty2;
                                var Ttz = qq0 * tz0 + qq1 * tz1 + qq2 * tz2;
                                var ndt = Nx * Ttx + Ny * Tty + Nz * Ttz;
                                Ttx -= Nx * ndt; Tty -= Ny * ndt; Ttz -= Nz * ndt;
                                var tlen = Math.sqrt(Ttx * Ttx + Tty * Tty + Ttz * Ttz);
                                if (tlen > 1e-12) { Ttx /= tlen; Tty /= tlen; Ttz /= tlen; }

                                var Btx = qq0 * bx0 + qq1 * bx1 + qq2 * bx2;
                                var Bty = qq0 * by0 + qq1 * by1 + qq2 * by2;
                                var Btz = qq0 * bz0 + qq1 * bz1 + qq2 * bz2;
                                var ndb = Nx * Btx + Ny * Bty + Nz * Btz;
                                Btx -= Nx * ndb; Bty -= Ny * ndb; Btz -= Nz * ndb;
                                var tdb = Ttx * Btx + Tty * Bty + Ttz * Btz;
                                Btx -= Ttx * tdb; Bty -= Tty * tdb; Btz -= Ttz * tdb;
                                var blen = Math.sqrt(Btx * Btx + Bty * Bty + Btz * Btz);
                                if (blen > 1e-12) { Btx /= blen; Bty /= blen; Btz /= blen; }

                                var nnx = Ttx * mnx + Btx * mny + Nx * mnz;
                                var nny = Tty * mnx + Bty * mny + Ny * mnz;
                                var nnz = Ttz * mnx + Btz * mny + Nz * mnz;
                                var nl2 = Math.sqrt(nnx * nnx + nny * nny + nnz * nnz);
                                if (nl2 > 1e-12) { Nx = nnx / nl2; Ny = nny / nl2; Nz = nnz / nl2; }
                            }

                            // 平行光：光源方向就是 _lightDir，无需逐像素求差
                            var Lx = ldx, Ly = ldy, Lz = ldz;
                            var ndl = Nx * Lx + Ny * Ly + Nz * Lz;
                            if (ndl < 0) ndl = 0;

                            var Vx = camX - wxp, Vy = camY - wyp, Vz = camZ - wzp;
                            var Vl = Math.sqrt(Vx * Vx + Vy * Vy + Vz * Vz);
                            if (Vl > 1e-12) { Vx /= Vl; Vy /= Vl; Vz /= Vl; }
                            var Hx = Lx + Vx, Hy = Ly + Vy, Hz = Lz + Vz;
                            var Hl = Math.sqrt(Hx * Hx + Hy * Hy + Hz * Hz);
                            if (Hl > 1e-12) { Hx /= Hl; Hy /= Hl; Hz /= Hl; }
                            var ndh = Nx * Hx + Ny * Hy + Nz * Hz;
                            var spec = 0.0;
                            if (ndh > 0) {
                                spec = ndh * ndh; spec *= spec; spec *= spec; // ndh^8
                                spec = spec * spec;                            // ndh^16
                                spec = spec * spec;                            // ndh^32
                            }

                            // 阴影贴图采样（2×2 PCF）
                            var vis = 1.0;
                            if (shadowOn && ndl > 0) {
                                // 沿法线偏移一点，并按入射角加大深度偏移，避免阴影痤疮
                                var ox = wxp + Nx * 0.03;
                                var oy = wyp + Ny * 0.03;
                                var oz = wzp + Nz * 0.03;
                                var lcx = lv0 * ox + lv4 * oy + lv8 * oz + lv12;
                                var lcy = lv1 * ox + lv5 * oy + lv9 * oz + lv13;
                                var lcz = lv2 * ox + lv6 * oy + lv10 * oz + lv14;
                                var su2 = (lcx * 0.5 + 0.5) * shSize;
                                var sv2 = (1.0 - (lcy * 0.5 + 0.5)) * shSize;
                                var ld = lcz * 0.5 + 0.5 - (0.0015 + 0.0025 * (1.0 - ndl));
                                if (su2 >= 0 && su2 < shSize && sv2 >= 0 && sv2 < shSize) {
                                    var pfx = su2 - 0.5, pfy = sv2 - 0.5;
                                    var ix = Math.floor(pfx), iy = Math.floor(pfy);
                                    var fx2 = pfx - ix, fy2 = pfy - iy;
                                    var ix1s = ix + 1, iy1s = iy + 1;
                                    var c00 = 1.0, c10 = 1.0, c01 = 1.0, c11 = 1.0;
                                    if (ix >= 0 && ix < shSize && iy >= 0 && iy < shSize) {
                                        c00 = shMap[iy * shSize + ix] < ld ? 0.0 : 1.0;
                                    }
                                    if (ix1s >= 0 && ix1s < shSize && iy >= 0 && iy < shSize) {
                                        c10 = shMap[iy * shSize + ix1s] < ld ? 0.0 : 1.0;
                                    }
                                    if (ix >= 0 && ix < shSize && iy1s >= 0 && iy1s < shSize) {
                                        c01 = shMap[iy1s * shSize + ix] < ld ? 0.0 : 1.0;
                                    }
                                    if (ix1s >= 0 && ix1s < shSize && iy1s >= 0 && iy1s < shSize) {
                                        c11 = shMap[iy1s * shSize + ix1s] < ld ? 0.0 : 1.0;
                                    }
                                    vis = (c00 * (1 - fx2) + c10 * fx2) * (1 - fy2) +
                                          (c01 * (1 - fx2) + c11 * fx2) * fy2;
                                }
                            }

                            // 环境光 + 漫反射 + 高光（Blinn-Phong）
                            var ambient = 0.38;
                            var diffuse = 1.05 * ndl * vis;
                            var specular = 0.50 * spec * vis;
                            var cr = ar * (ambient + diffuse) + specular;
                            var cg = ag * (ambient + diffuse) + specular;
                            var cb = ab * (ambient + diffuse) + specular;
                            // Su-27 贴图本身偏暗，做一点 gamma 提亮，便于观察明暗与贴图细节
                            if (cr < 0) cr = 0; if (cg < 0) cg = 0; if (cb < 0) cb = 0;
                            cr = Math.pow(cr, 0.72);
                            cg = Math.pow(cg, 0.72);
                            cb = Math.pow(cb, 0.72);
                            var ir = (cr * 255.0) | 0;
                            var ig = (cg * 255.0) | 0;
                            var ib = (cb * 255.0) | 0;
                            if (ir < 0) ir = 0; if (ir > 255) ir = 255;
                            if (ig < 0) ig = 0; if (ig > 255) ig = 255;
                            if (ib < 0) ib = 0; if (ib > 255) ib = 255;
                            pix32[p2] = 0xff000000 | (ib << 16) | (ig << 8) | ir;
                            if (useZ) zbuf[p2] = sz;
                        }
                    }
                    sw0 += A0; sw1 += A1; sw2 += A2;
                }
                row0 += B0; row1 += B1; row2 += B2;
            }
        }
    }

    function _draw(gl, isGodView) {
        if (!_programInfo) return;
        if (_step === 1 && _loadState !== 'ready') return;

        var view = isGodView ? mGodViewMatrix : mViewMatrix;
        var proj = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var vi = isGodView ? mGodVIMatrix : mVIMatrix;

        var vw = Math.max(1, Math.floor(mViewportWidth));
        var vh = Math.max(1, Math.floor(mViewportHeight));

        _renderView(vw, vh, view, proj, vi[12], vi[13], vi[14], isGodView);

        gl.useProgram(_programInfo.program);
        gl.disable(gl.DEPTH_TEST);
        gl.disable(gl.CULL_FACE);
        gl.disable(gl.BLEND);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, _glTexture);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, vw, vh, 0, gl.RGBA, gl.UNSIGNED_BYTE, _pixels);
        gl.uniform1i(_programInfo.uniformLocations.uImage, 0);

        gl.bindBuffer(gl.ARRAY_BUFFER, _quadBuffer);
        gl.vertexAttribPointer(_programInfo.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_programInfo.attribLocations.vertexPosition);

        gl.drawArrays(gl.TRIANGLES, 0, 6);

        gl.disableVertexAttribArray(_programInfo.attribLocations.vertexPosition);
        gl.enable(gl.DEPTH_TEST);
    }

    return {
        init: function (gl) {
            if (_programInfo) return;
            _gl = gl;
            _initGroundGeometry();
            _quadBuffer = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, _quadBuffer);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(_quadVerts), gl.STATIC_DRAW);
            _programInfo = _initShader(gl);

            _glTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, _glTexture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        },
        load: load,
        draw: function (gl, isGodView) {
            _draw(gl, isGodView);
        },
        setStep: function (v) { _step = v; },
        setMode: function (v) { _mode = v; },
        setCull: function (v) { _cull = v; },
        setZBuffer: function (v) { _useZ = v; },
        setShadow: function (v) { _useShadow = v; },
    };
})();

// ── 全局包装函数 ──
function updateSoftwareRasterizerOptions() {
    var stepEl = document.getElementById('id_sr_step');
    var step = stepEl ? parseInt(stepEl.value, 10) : 0;
    var modeEl = document.getElementById('id_sr_mode');
    var mode = modeEl ? parseInt(modeEl.value, 10) : 3;
    var cullEl = document.getElementById('id_sr_cull');
    var cull = cullEl ? cullEl.checked : true;
    var zEl = document.getElementById('id_sr_zbuffer');
    var zbuf = zEl ? zEl.checked : true;
    var shadowEl = document.getElementById('id_sr_shadow');
    var shadow = shadowEl ? shadowEl.checked : true;

    App.SoftwareRasterizer.setStep(step);
    App.SoftwareRasterizer.setMode(mode);
    App.SoftwareRasterizer.setCull(cull);
    App.SoftwareRasterizer.setZBuffer(zbuf);
    App.SoftwareRasterizer.setShadow(shadow);

    // 第一步只显示三角形；第二步才显示飞机相关的渲染阶段和开关
    var planePanel = document.getElementById('id_sr_plane_panel');
    if (planePanel) planePanel.style.display = (step === 1) ? 'block' : 'none';
    var hintTri = document.getElementById('id_sr_hint_triangle');
    if (hintTri) hintTri.style.display = (step === 0) ? 'inline' : 'none';
    var hintPlane = document.getElementById('id_sr_hint_plane');
    if (hintPlane) hintPlane.style.display = (step === 1) ? 'inline' : 'none';

    if (step === 1) App.SoftwareRasterizer.load();

    requestRender();
}
