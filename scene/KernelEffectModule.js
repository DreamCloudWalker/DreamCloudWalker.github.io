var App = App || {};

// ═══════════════════════════════════════════════════════════════════════════
// 核效果（Convolution Kernel / 卷积矩阵）Demo
//
// 用一个 3×3 的卷积核（也叫卷积矩阵）对纹理做逐像素运算，实现最常见的三种
// 图像处理效果：模糊(Blur)、锐化(Sharpen)、边缘检测(Edge Detection)。
//
// 演示物体：一个六个面都贴 bricks.jpg 的正方体，可拖拽旋转从各角度观察。
//
// ── 卷积核是什么？──
//   把当前像素和它周围 8 个邻居像素，各自乘以核里对应的权重，再求和，
//   得到输出像素。3×3 核就是 9 个权重排成的矩阵：
//
//        | k0 k1 k2 |          out = Σ  kernel[i] * texel[i]
//        | k3 k4 k5 |               i=0..8
//        | k6 k7 k8 |
//
//   不同的权重组合 → 不同效果：
//     • 单位核（中心=1，其余=0）        → 原图
//     • 全部 1/9（均值）               → 模糊
//     • 中心为正、周围为负、总和=1     → 锐化
//     • 中心为正、周围为负、总和=0     → 边缘检测（平坦区域相消变黑，边缘处凸显）
//
// ── 实现方式：纹理空间卷积 ──
//   在正方体的片元着色器里，用 texelSize(=1/纹理分辨率) 计算 8 个邻居的 UV
//   偏移，采样后按核权重加权求和。不需要 FBO，卷积直接跟随每个砖面。
// ═══════════════════════════════════════════════════════════════════════════
App.KernelEffect = (function () {
    var _program = null;
    var _cubeBuffer = null;
    var _texture = null;

    // bricks.jpg 为 512×512
    var TEX_SIZE = 512.0;

    // 当前效果：'original' | 'blur' | 'sharpen' | 'edge'
    var _effect = 'edge';

    // ── 预置卷积核（3×3，行主序，与着色器 offset 顺序对应）──
    //   offset 顺序（左上→右→左下）：
    //     0:(-1,+1) 1:(0,+1) 2:(+1,+1)
    //     3:(-1, 0) 4:(0, 0) 5:(+1, 0)
    //     6:(-1,-1) 7:(0,-1) 8:(+1,-1)
    var KERNELS = {
        original: [
            0, 0, 0,
            0, 1, 0,
            0, 0, 0,
        ],
        // 均值模糊：9 个 1/9，等价于 3×3 box blur
        blur: [
            1 / 9, 1 / 9, 1 / 9,
            1 / 9, 1 / 9, 1 / 9,
            1 / 9, 1 / 9, 1 / 9,
        ],
        // 锐化：中心 5，上下左右 -1，权重和=1（保留原亮度、增强对比）
        sharpen: [
            0, -1, 0,
            -1, 5, -1,
            0, -1, 0,
        ],
        // 边缘检测（拉普拉斯）：中心 8，周围 -1，权重和=0
        edge: [
            -1, -1, -1,
            -1, 8, -1,
            -1, -1, -1,
        ],
    };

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
        // 3×3 卷积：采样中心 + 8 邻居，按 uKernel 权重加权求和。
        var fsSource = `
            precision mediump float;
            uniform sampler2D uTexSampler;
            uniform vec2 uTexelSize;   // 1/纹理分辨率，一个纹素在 UV 里的跨度
            uniform float uKernel[9];  // 3×3 卷积核（行主序）
            varying vec2 vTexCoord;

            void main() {
                // 8 邻居 + 中心的 UV 偏移（单位：纹素）
                vec2 offsets[9];
                offsets[0] = vec2(-1.0,  1.0);
                offsets[1] = vec2( 0.0,  1.0);
                offsets[2] = vec2( 1.0,  1.0);
                offsets[3] = vec2(-1.0,  0.0);
                offsets[4] = vec2( 0.0,  0.0);
                offsets[5] = vec2( 1.0,  0.0);
                offsets[6] = vec2(-1.0, -1.0);
                offsets[7] = vec2( 0.0, -1.0);
                offsets[8] = vec2( 1.0, -1.0);

                vec3 sum = vec3(0.0);
                for (int i = 0; i < 9; i++) {
                    vec3 c = texture2D(uTexSampler, vTexCoord + offsets[i] * uTexelSize).rgb;
                    sum += c * uKernel[i];
                }
                gl_FragColor = vec4(sum, 1.0);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('KernelEffect shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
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
                uTexelSize: gl.getUniformLocation(shaderProgram, 'uTexelSize'),
                uKernel: gl.getUniformLocation(shaderProgram, 'uKernel'),
            },
        };
    }

    // 六个面都贴满整张 bricks.jpg（每面 UV 都取 0..1）的正方体。
    // 每个面用两个三角形（6 顶点），共 36 个顶点，非索引绘制。
    function _initBuffer(gl) {
        var h = 1.0;
        // 每个面：4 角坐标 + 对应 UV，展开成两个三角形
        // 面顺序：+Z 前, -Z 后, +X 右, -X 左, +Y 上, -Y 下
        var faces = [
            // +Z 前
            [-h, -h,  h,  h, -h,  h,  h,  h,  h, -h,  h,  h],
            // -Z 后
            [ h, -h, -h, -h, -h, -h, -h,  h, -h,  h,  h, -h],
            // +X 右
            [ h, -h,  h,  h, -h, -h,  h,  h, -h,  h,  h,  h],
            // -X 左
            [-h, -h, -h, -h, -h,  h, -h,  h,  h, -h,  h, -h],
            // +Y 上
            [-h,  h,  h,  h,  h,  h,  h,  h, -h, -h,  h, -h],
            // -Y 下
            [-h, -h, -h,  h, -h, -h,  h, -h,  h, -h, -h,  h],
        ];
        // 每个面 4 角对应的 UV（左下, 右下, 右上, 左上）
        var faceUV = [0, 0, 1, 0, 1, 1, 0, 1];

        var positions = [];
        var uvs = [];
        for (var f = 0; f < faces.length; f++) {
            var q = faces[f];
            // 四角 → 两个三角形 (0,1,2) (0,2,3)
            var idx = [0, 1, 2, 0, 2, 3];
            for (var k = 0; k < idx.length; k++) {
                var v = idx[k];
                positions.push(q[v * 3], q[v * 3 + 1], q[v * 3 + 2]);
                uvs.push(faceUV[v * 2], faceUV[v * 2 + 1]);
            }
        }

        var positionBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, positionBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(positions), gl.STATIC_DRAW);

        var uvBuffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, uvBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(uvs), gl.STATIC_DRAW);

        return {
            position: positionBuffer,
            uv: uvBuffer,
            vertexCount: positions.length / 3,
        };
    }

    function _draw(gl, programInfo, buffer, isGodView) {
        if (!programInfo || !buffer) return;

        var viewMatrix = isGodView ? mGodViewMatrix : mViewMatrix;
        var projMatrix = isGodView ? mGodProjectionMatrix : mProjectionMatrix;

        gl.useProgram(programInfo.program);
        gl.enable(gl.DEPTH_TEST);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.position);
        gl.vertexAttribPointer(programInfo.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.vertexPosition);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.uv);
        gl.vertexAttribPointer(programInfo.attribLocations.textureCoord, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.textureCoord);

        // 模型矩阵：应用拖拽旋转，可从不同角度观察正方体
        var model = mat4.create();
        mat4.rotate(model, model, mRolling, [0, 0, 1]);
        mat4.rotate(model, model, mYawing, [0, 1, 0]);
        mat4.rotate(model, model, mPitching, [1, 0, 0]);
        var mvp = mat4.create();
        mat4.multiply(mvp, projMatrix, viewMatrix);
        mat4.multiply(mvp, mvp, model);
        gl.uniformMatrix4fv(programInfo.uniformLocations.uMVPMatrix, false, mvp);

        gl.uniform2f(programInfo.uniformLocations.uTexelSize, 1.0 / TEX_SIZE, 1.0 / TEX_SIZE);
        gl.uniform1fv(programInfo.uniformLocations.uKernel, KERNELS[_effect] || KERNELS.original);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, _texture);
        gl.uniform1i(programInfo.uniformLocations.uTexSampler, 0);

        gl.drawArrays(gl.TRIANGLES, 0, buffer.vertexCount);

        gl.disableVertexAttribArray(programInfo.attribLocations.vertexPosition);
        gl.disableVertexAttribArray(programInfo.attribLocations.textureCoord);
    }

    return {
        init: function (gl, requestRenderCb) {
            _program = _initShader(gl);
            _cubeBuffer = _initBuffer(gl);
            _texture = loadTexture(gl, './texture/bricks.jpg', function () {
                if (requestRenderCb) requestRenderCb();
            });
        },
        draw: function (gl, isGodView) {
            _draw(gl, _program, _cubeBuffer, isGodView);
        },
        setEffect: function (name) { _effect = name; },
        getEffect: function () { return _effect; },
    };
})();

// ── 全局包装函数，供 HTML 控件调用 ──
function updateKernelEffectOptions() {
    var radios = document.getElementsByName('kernel_effect');
    for (var i = 0; i < radios.length; i++) {
        if (radios[i].checked) {
            App.KernelEffect.setEffect(radios[i].value);
            break;
        }
    }
    requestRender();
}
