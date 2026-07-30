var App = App || {};

// HDR 与色调映射（Tone Mapping）demo
// ------------------------------------------------------------------
// 提供两种数据源，共用同一套「曝光 → 色调映射 → gamma」管线：
//
//   ① 程序化场景：片元着色器里直接算出一个高动态范围场景（暗背景 + 若干
//      辐射值高达上百的强光源）。好处是把「辐射值可以 >> 1」这件事讲得最纯粹。
//
//   ② 真实 HDR 图片：加载一张 Radiance .hdr（RGBE 格式）。每个像素存成
//      R,G,B 三个尾数字节 + 一个共享指数字节 E，共 4 字节。我们把它「原样」
//      当成一张普通 RGBA8 纹理上传，在 shader 里用 rgb * 2^(E-128) 还原出
//      真正的浮点辐射值（E 为归一化后的指数采样值 e/255 再乘 255）——
//      全程不依赖任何浮点纹理扩展，纯 WebGL1 即可。
//      这也顺带演示了「HDR 是怎么被塞进 8bit 存储的」。
//
// 教学核心：显示器只能输出 [0,1]（sRGB 8bit 的 0~255），而真实场景亮度跨越
// 十几个数量级。拖动曝光滑块，你会看到同一张 HDR 图「压低曝光能看清窗外的
// 云彩，提高曝光才能看清室内暗部」—— 一次只能呈现动态范围的一段，这正是
// 色调映射（如何把这段范围压进 [0,1] 又尽量不丢细节）要解决的问题。
App.Hdr = (function () {
    var _program = null;
    var _quadBuffer = null;

    var _exposure = 1.0;     // 曝光倍数
    var _operator = 1;       // 0=Clamp 1=Reinhard 2=ACES 3=Uncharted2
    var _showGamma = true;   // 是否做 sRGB gamma 编码
    var _startTime = 0;      // 用于程序化光源呼吸动画
    var _mode = 0;           // 0=程序化场景 1=真实HDR图片

    var _hdrTexture = null;  // RGBE 原始字节上传成的 RGBA8 纹理
    var _hdrAspect = 2.0;    // 图片宽高比
    var _hdrLoaded = false;
    var _hdrLoading = false;

    // 全屏四边形（NDC）
    const _quadVerts = [
        -1, -1,  1, -1,  -1, 1,
        -1,  1,  1, -1,   1, 1,
    ];

    function _initShader(gl) {
        var vsSource = `
            attribute vec2 aPosition;
            varying vec2 vUv;
            void main() {
                vUv = aPosition * 0.5 + 0.5;   // NDC[-1,1] -> [0,1]
                gl_Position = vec4(aPosition, 0.0, 1.0);
            }
        `;
        var fsSource = `
            precision highp float;
            varying vec2 vUv;
            uniform float uAspect;     // 视口宽高比
            uniform float uImgAspect;  // HDR 图片宽高比
            uniform float uExposure;   // 曝光倍数
            uniform int   uOperator;   // 色调映射算子
            uniform bool  uGamma;      // 是否 sRGB 编码
            uniform float uTime;       // 秒，用于呼吸动画
            uniform int   uMode;       // 0=程序化 1=真实HDR图片
            uniform sampler2D uHdrTex; // RGBE 原始字节纹理

            // ---- ① 程序化生成一个 HDR 场景，返回线性辐射值（可远大于 1）----
            vec3 hdrScene(vec2 uv) {
                vec3 col = mix(vec3(0.02, 0.03, 0.06),
                               vec3(0.10, 0.06, 0.12), uv.y) * 0.5;
                const int N = 4;
                vec2  pos[N];
                vec3  tint[N];
                float power[N];
                pos[0]   = vec2(0.30, 0.55);  tint[0] = vec3(1.0, 0.95, 0.85); power[0] = 180.0;
                pos[1]   = vec2(0.68, 0.42);  tint[1] = vec3(1.0, 0.55, 0.25); power[1] = 60.0;
                pos[2]   = vec2(0.50, 0.72);  tint[2] = vec3(0.35, 0.6, 1.0);  power[2] = 25.0;
                pos[3]   = vec2(0.82, 0.72);  tint[3] = vec3(0.4, 1.0, 0.5);   power[3] = 12.0;
                for (int i = 0; i < N; i++) {
                    float breath = 0.85 + 0.15 * sin(uTime * 1.3 + float(i) * 1.7);
                    vec2 d = uv - pos[i];
                    d.x *= uAspect;
                    float r = length(d);
                    float glow = power[i] * breath / (1.0 + 700.0 * r * r);
                    float core = power[i] * breath * 0.4 * exp(-r * 90.0);
                    col += tint[i] * (glow + core);
                }
                return col;
            }

            // ---- ② 从 RGBE 纹理还原真实 HDR 辐射值 ----
            // Radiance RGBE：一个像素 = 3 个尾数字节 rgb + 1 个共享指数字节 e。
            // 真实浮点值 = (mantissa/256) * 2^(e - 128)。纹理采样把字节归一到
            // [0,1]，即 rgb 已是 mantissa/255、e 已是 exp/255，故：
            //   value = rgb * 2^(e*255 - 128)     （255≈256，误差可忽略）
            vec3 sampleHdrImage(vec2 uv) {
                vec4 rgbe = texture2D(uHdrTex, uv);
                if (rgbe.a == 0.0) return vec3(0.0);
                float exponent = rgbe.a * 255.0 - 128.0;
                return rgbe.rgb * exp2(exponent);
            }

            // ---- 各种色调映射算子 ----
            vec3 tmClamp(vec3 c)    { return clamp(c, 0.0, 1.0); }
            vec3 tmReinhard(vec3 c) { return c / (1.0 + c); }
            vec3 tmACES(vec3 c) {
                float a = 2.51, b = 0.03, cc = 2.43, d = 0.59, e = 0.14;
                return clamp((c * (a * c + b)) / (c * (cc * c + d) + e), 0.0, 1.0);
            }
            vec3 _hable(vec3 x) {
                float A = 0.15, B = 0.50, C = 0.10, D = 0.20, E = 0.02, F = 0.30;
                return ((x * (A * x + C * B) + D * E) / (x * (A * x + B) + D * F)) - E / F;
            }
            vec3 tmUncharted2(vec3 c) {
                float W = 11.2;
                return _hable(c) / _hable(vec3(W));
            }

            void main() {
                vec3 hdr;
                if (uMode == 1) {
                    // 真实 HDR 图片：按图片宽高比 contain 适配，避免拉伸
                    vec2 uv = vUv;
                    float s = uAspect / uImgAspect;
                    if (s > 1.0) { uv.x = (uv.x - 0.5) * s + 0.5; }
                    else         { uv.y = (uv.y - 0.5) / s + 0.5; }
                    if (uv.x < 0.0 || uv.x > 1.0 || uv.y < 0.0 || uv.y > 1.0) {
                        gl_FragColor = vec4(0.05, 0.05, 0.06, 1.0);
                        return;
                    }
                    hdr = sampleHdrImage(vec2(uv.x, 1.0 - uv.y)); // .hdr 行序自上而下
                } else {
                    hdr = hdrScene(vUv);
                }

                hdr *= uExposure;

                vec3 ldr;
                if (uOperator == 0)      ldr = tmClamp(hdr);
                else if (uOperator == 1) ldr = tmReinhard(hdr);
                else if (uOperator == 2) ldr = tmACES(hdr);
                else                     ldr = tmUncharted2(hdr);

                if (uGamma) ldr = pow(ldr, vec3(1.0 / 2.2));
                gl_FragColor = vec4(ldr, 1.0);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('HDR shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(shaderProgram, 'aPosition'),
            },
            uniformLocations: {
                uAspect:    gl.getUniformLocation(shaderProgram, 'uAspect'),
                uImgAspect: gl.getUniformLocation(shaderProgram, 'uImgAspect'),
                uExposure:  gl.getUniformLocation(shaderProgram, 'uExposure'),
                uOperator:  gl.getUniformLocation(shaderProgram, 'uOperator'),
                uGamma:     gl.getUniformLocation(shaderProgram, 'uGamma'),
                uTime:      gl.getUniformLocation(shaderProgram, 'uTime'),
                uMode:      gl.getUniformLocation(shaderProgram, 'uMode'),
                uHdrTex:    gl.getUniformLocation(shaderProgram, 'uHdrTex'),
            },
        };
    }

    function _initBuffer(gl) {
        var buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(_quadVerts), gl.STATIC_DRAW);
        return buffer;
    }

    // ---- 解析 Radiance .hdr（RGBE）为 RGBA8 字节，供当纹理直接上传 ----
    // 返回 { width, height, bytes(Uint8Array RGBA) }，失败返回 null。
    function _parseHDR(buffer) {
        var bytes = new Uint8Array(buffer);
        var pos = 0;

        // 读一行 ASCII 头
        function readLine() {
            var line = '';
            while (pos < bytes.length) {
                var ch = bytes[pos++];
                if (ch === 0x0a) break;      // \n
                line += String.fromCharCode(ch);
            }
            return line;
        }

        // 1) 魔数：#?RADIANCE 或 #?RGBE
        var magic = readLine();
        if (magic.indexOf('#?') !== 0) {
            console.error('[HDR] 不是合法的 Radiance 文件:', magic);
            return null;
        }
        // 2) 头部键值，直到空行
        var line;
        while ((line = readLine()) !== '') {
            // FORMAT=32-bit_rle_rgbe 等，这里只需消费掉
        }
        // 3) 分辨率行，形如 "-Y 512 +X 1024"
        var resLine = readLine();
        var m = resLine.match(/-Y\s+(\d+)\s+\+X\s+(\d+)/);
        if (!m) {
            console.error('[HDR] 不支持的分辨率行:', resLine);
            return null;
        }
        var height = parseInt(m[1], 10);
        var width  = parseInt(m[2], 10);

        var rgba = new Uint8Array(width * height * 4);
        var scanline = new Uint8Array(width * 4); // 每行 R/G/B/E 四个平面

        for (var y = 0; y < height; y++) {
            // 新式 RLE 扫描线头：2, 2, width_hi, width_lo
            if (pos + 4 > bytes.length) { console.error('[HDR] 数据提前结束'); return null; }
            var b0 = bytes[pos], b1 = bytes[pos + 1], b2 = bytes[pos + 2], b3 = bytes[pos + 3];
            var isNewRLE = (b0 === 2 && b1 === 2 && ((b2 << 8) | b3) === width && width >= 8 && width < 32768);

            if (isNewRLE) {
                pos += 4;
                for (var c = 0; c < 4; c++) {          // 逐平面解码
                    var x = 0;
                    while (x < width) {
                        var count = bytes[pos++];
                        if (count > 128) {              // run：重复一个值
                            var val = bytes[pos++];
                            count -= 128;
                            for (var i = 0; i < count; i++) scanline[(x++) * 4 + c] = val;
                        } else {                        // dump：逐个拷贝
                            for (var j = 0; j < count; j++) scanline[(x++) * 4 + c] = bytes[pos++];
                        }
                    }
                }
                for (var px = 0; px < width; px++) {
                    var o = (y * width + px) * 4;
                    rgba[o]     = scanline[px * 4];
                    rgba[o + 1] = scanline[px * 4 + 1];
                    rgba[o + 2] = scanline[px * 4 + 2];
                    rgba[o + 3] = scanline[px * 4 + 3];
                }
            } else {
                // 旧式 flat：每像素直接 4 字节 RGBE
                for (var px2 = 0; px2 < width; px2++) {
                    var o2 = (y * width + px2) * 4;
                    rgba[o2]     = bytes[pos++];
                    rgba[o2 + 1] = bytes[pos++];
                    rgba[o2 + 2] = bytes[pos++];
                    rgba[o2 + 3] = bytes[pos++];
                }
            }
        }
        return { width: width, height: height, bytes: rgba };
    }

    function _loadImage(gl, url) {
        if (_hdrLoading || _hdrLoaded) return;
        _hdrLoading = true;
        var xhr = new XMLHttpRequest();
        xhr.open('GET', url, true);
        xhr.responseType = 'arraybuffer';
        xhr.onload = function () {
            _hdrLoading = false;
            if (xhr.status !== 200 && xhr.status !== 0) {
                console.error('[HDR] 图片加载失败:', xhr.status, url);
                return;
            }
            var parsed = _parseHDR(xhr.response);
            if (!parsed) return;
            _hdrAspect = parsed.width / parsed.height;
            _hdrTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, _hdrTexture);
            // 关键：RGBE 字节「原样」上传成 RGBA8，绝不能做任何插值/mipmap
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, parsed.width, parsed.height, 0,
                          gl.RGBA, gl.UNSIGNED_BYTE, parsed.bytes);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.bindTexture(gl.TEXTURE_2D, null);
            _hdrLoaded = true;
        };
        xhr.onerror = function () {
            _hdrLoading = false;
            console.error('[HDR] 图片网络错误:', url);
        };
        xhr.send();
    }

    function _draw(gl) {
        if (!_program) return;
        gl.useProgram(_program.program);
        gl.disable(gl.DEPTH_TEST);

        gl.bindBuffer(gl.ARRAY_BUFFER, _quadBuffer);
        gl.enableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.vertexAttribPointer(_program.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);

        var aspect = gl.canvas.width / gl.canvas.height;
        var t = (Date.now() - _startTime) / 1000.0;
        // 真实图片未就绪时自动回退到程序化场景，避免黑屏
        var effectiveMode = (_mode === 1 && _hdrLoaded) ? 1 : 0;

        gl.uniform1f(_program.uniformLocations.uAspect, aspect);
        gl.uniform1f(_program.uniformLocations.uImgAspect, _hdrAspect);
        gl.uniform1f(_program.uniformLocations.uExposure, _exposure);
        gl.uniform1i(_program.uniformLocations.uOperator, _operator);
        gl.uniform1i(_program.uniformLocations.uGamma, _showGamma ? 1 : 0);
        gl.uniform1f(_program.uniformLocations.uTime, t);
        gl.uniform1i(_program.uniformLocations.uMode, effectiveMode);

        if (effectiveMode === 1) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, _hdrTexture);
            gl.uniform1i(_program.uniformLocations.uHdrTex, 0);
        }

        gl.drawArrays(gl.TRIANGLES, 0, 6);
    }

    return {
        init: function (gl) {
            _program = _initShader(gl);
            _quadBuffer = _initBuffer(gl);
            _startTime = Date.now();
        },
        draw: function (gl) {
            _draw(gl);
        },
        setExposure: function (v) { _exposure = v; },
        setOperator: function (op) { _operator = op; },
        setGamma:    function (on) { _showGamma = on; },
        setMode: function (mode, gl, url) {
            _mode = mode;
            if (mode === 1 && !_hdrLoaded && !_hdrLoading && gl && url) {
                _loadImage(gl, url);
            }
        },
        isImageLoaded: function () { return _hdrLoaded; },
    };
})();

// ---- 与页面控件对接的全局函数 ----
var HDR_IMAGE_URL = 'texture/aircraft_workshop_01_1k.hdr';

function updateHdrOptions() {
    var expEl = document.getElementById('id_hdr_exposure');
    if (expEl) {
        var exp = Math.pow(2.0, parseFloat(expEl.value)); // 滑块是 EV（档），转成倍数
        App.Hdr.setExposure(exp);
        var lbl = document.getElementById('label_hdr_exposure');
        if (lbl) lbl.textContent = (parseFloat(expEl.value) >= 0 ? '+' : '') +
                                   parseFloat(expEl.value).toFixed(1) + ' EV';
    }
    var opMap = { clamp: 0, reinhard: 1, aces: 2, uncharted: 3 };
    var ops = document.getElementsByName('hdr_operator');
    for (var i = 0; i < ops.length; i++) {
        if (ops[i].checked) { App.Hdr.setOperator(opMap[ops[i].value]); break; }
    }
    var gammaEl = document.getElementById('id_hdr_gamma');
    if (gammaEl) App.Hdr.setGamma(gammaEl.checked);
}

function updateHdrMode() {
    var gl = (typeof mGLCanvas !== 'undefined' && mGLCanvas) ? mGLCanvas.getGL() : null;
    var modes = document.getElementsByName('hdr_mode');
    var mode = 0;
    for (var i = 0; i < modes.length; i++) {
        if (modes[i].checked) { mode = parseInt(modes[i].value, 10); break; }
    }
    App.Hdr.setMode(mode, gl, HDR_IMAGE_URL);
}
