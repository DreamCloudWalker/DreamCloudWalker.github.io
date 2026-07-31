var App = App || {};

// ═══════════════════════════════════════════════════════════════════════════
// Gamma校正 Demo
//
// 用一个全屏四边形展示 Gamma 校正的效果。画面分成三栏：
//   左 1/3：原图（sRGB，不做处理）
//   中 1/3：Gamma编码（pow(color, 1/γ)，画面变亮）
//   右 1/3：Gamma解码（pow(color, 2.2)，画面变暗）
//
// 通过滑动条可以实时调节 Gamma 值，直观感受不同 γ 对画面明暗的影响。
// ═══════════════════════════════════════════════════════════════════════════
App.GammaCorrection = (function () {
    var _program = null;
    var _quadBuffer = null;
    var _texture = null;
    var _gamma = 2.2;
    var _requestRender = null;

    function _initShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;
            attribute vec2 aTexCoord;
            varying vec2 vTexCoord;
            void main() {
                gl_Position = aPosition;
                vTexCoord = aTexCoord;
            }
        `;
        // 三栏对比：左=原图，中=Gamma编码(变亮)，右=Gamma解码(变暗)
        var fsSource = `
            precision mediump float;
            uniform sampler2D uTexSampler;
            uniform float uGamma;
            varying vec2 vTexCoord;

            void main() {
                vec4 color = texture2D(uTexSampler, vTexCoord);
                vec3 result;

                if (vTexCoord.x < 0.333) {
                    // 左栏：原图
                    result = color.rgb;
                } else if (vTexCoord.x < 0.666) {
                    // 中栏：Gamma编码 (linear -> sRGB, 变亮)
                    result = pow(color.rgb, vec3(1.0 / uGamma));
                } else {
                    // 右栏：Gamma解码 (sRGB -> linear, 变暗)
                    result = pow(color.rgb, vec3(uGamma));
                }

                // 绘制分栏分割线
                float lineWidth = 0.002;
                if (abs(vTexCoord.x - 0.333) < lineWidth || abs(vTexCoord.x - 0.666) < lineWidth) {
                    result = vec3(1.0, 1.0, 0.0); // 黄色分割线
                }

                gl_FragColor = vec4(result, color.a);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('GammaCorrection shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(shaderProgram, 'aPosition'),
                textureCoord: gl.getAttribLocation(shaderProgram, 'aTexCoord'),
            },
            uniformLocations: {
                uTexSampler: gl.getUniformLocation(shaderProgram, 'uTexSampler'),
                uGamma: gl.getUniformLocation(shaderProgram, 'uGamma'),
            },
        };
    }

    // 全屏四边形（NDC坐标 -1..+1）
    function _initBuffer(gl) {
        // 位置：覆盖整个裁剪空间
        var positions = [
            -1.0, -1.0,
             1.0, -1.0,
             1.0,  1.0,
            -1.0,  1.0,
        ];
        // UV：左下角(0,0) -> 右上角(1,1)
        var uvs = [
            0.0, 1.0,
            1.0, 1.0,
            1.0, 0.0,
            0.0, 0.0,
        ];
        var indices = [0, 1, 2, 0, 2, 3];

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

    function _draw(gl, programInfo, buffer) {
        if (!programInfo || !buffer || !_texture) return;

        gl.useProgram(programInfo.program);
        gl.disable(gl.DEPTH_TEST);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.position);
        gl.vertexAttribPointer(programInfo.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.vertexPosition);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.uv);
        gl.vertexAttribPointer(programInfo.attribLocations.textureCoord, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.textureCoord);

        gl.uniform1f(programInfo.uniformLocations.uGamma, _gamma);

        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, _texture);
        gl.uniform1i(programInfo.uniformLocations.uTexSampler, 0);

        gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, buffer.index);
        gl.drawElements(gl.TRIANGLES, buffer.indexCount, gl.UNSIGNED_SHORT, 0);

        gl.disableVertexAttribArray(programInfo.attribLocations.vertexPosition);
        gl.disableVertexAttribArray(programInfo.attribLocations.textureCoord);
    }

    return {
        init: function (gl, requestRenderCb) {
            _requestRender = requestRenderCb;
            _program = _initShader(gl);
            _quadBuffer = _initBuffer(gl);
            _texture = loadTexture(gl, './texture/bricks.jpg', function () {
                if (requestRenderCb) requestRenderCb();
            });
        },
        draw: function (gl) {
            _draw(gl, _program, _quadBuffer);
        },
        setGamma: function (val) {
            _gamma = val;
        },
        getGamma: function () {
            return _gamma;
        },
    };
})();

// ── 全局包装函数，供 HTML 控件调用 ──
function updateGammaValue(val) {
    var gamma = parseFloat(val);
    App.GammaCorrection.setGamma(gamma);
    document.getElementById('gamma_value_display').textContent = gamma.toFixed(2);
    requestRender();
}
