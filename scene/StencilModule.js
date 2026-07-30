var App = App || {};

// ═══════════════════════════════════════════════════════════════════════════
// 模板测试（Stencil Test）Demo
//
// 场景：一架 J-15 飞机 + 一堵长方形的墙，墙挡住飞机的一部分。
//
// 演示目标——对比「有没有模板测试」：
//   • 开关【关】：只用普通深度测试。墙把飞机挡住，描边也被墙一起挡掉 → 看不到被遮部分的轮廓。
//   • 开关【开】：启用模板测试。先在绘制墙时把墙覆盖的像素在模板缓冲里打上标记(=1)，
//                再画描边时用 glStencilFunc 只允许「标记为墙」的像素通过 → 于是描边
//                只出现在「被墙遮住的飞机部分」，像 X 光一样透出飞机轮廓。
//
// 关键 GL 状态（本模块 draw 时临时开启，画完复位，避免污染其它 demo）：
//   gl.enable(gl.STENCIL_TEST)
//   gl.stencilFunc(func, ref, mask)   —— 模板比较函数
//   gl.stencilOp(sfail, dpfail, dppass) —— 模板/深度测试结果对应的写入操作
//   gl.stencilMask(mask)              —— 写入模板缓冲时的位掩码
//
// 飞机顶点缓冲复用主程序的 mObjectBuffer(J-15)，描边用「放大法线外扩」的单色着色器。
// ═══════════════════════════════════════════════════════════════════════════
App.Stencil = (function () {
    // 是否启用模板测试（由 UI 复选框驱动；关=普通深度测试对比组）
    var _enableStencil = true;

    // 墙的着色器 & 顶点缓冲
    var _wallProgram = null;
    var _wallBuffer = null;

    // 描边着色器（沿法线外扩 + 单色）
    var _outlineProgram = null;

    // 墙的位置：夹在相机(z=5)与飞机(z=0)之间，挡住飞机下半部分。
    var _wallCenter = [0.0, -1.2, 1.6];
    var _wallHalfSize = [1.6, 1.1, 0.02];   // 半宽/半高/半厚
    var _outlineColor = [0.1, 1.0, 0.4, 1.0];   // 描边亮绿色
    var _outlineScale = 0.045;                  // 沿法线外扩距离（模型局部空间）

    // ── 墙：一块带纹理坐标的长方形（两个三角形），用简单纹理着色器画 ──
    function _initWallShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;
            uniform mat4 uModelMatrix;
            uniform mat4 uViewMatrix;
            uniform mat4 uProjectionMatrix;
            void main() {
                gl_Position = uProjectionMatrix * uViewMatrix * uModelMatrix * aPosition;
            }
        `;
        var fsSource = `
            precision mediump float;
            uniform vec4 uColor;
            void main() {
                gl_FragColor = uColor;
            }
        `;
        var vs = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fs = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            alert('Stencil wall shader link failed: ' + gl.getProgramInfoLog(prog));
            return null;
        }
        _wallProgram = {
            program: prog,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(prog, 'aPosition'),
            },
            uniformLocations: {
                uModelMatrix: gl.getUniformLocation(prog, 'uModelMatrix'),
                uViewMatrix: gl.getUniformLocation(prog, 'uViewMatrix'),
                uProjectionMatrix: gl.getUniformLocation(prog, 'uProjectionMatrix'),
                uColor: gl.getUniformLocation(prog, 'uColor'),
            },
        };
        return _wallProgram;
    }

    // ── 描边：沿法线把飞机顶点向外挤出一点，再用单色填充 ──
    // 配合模板测试，只有通过模板比较的片元才会真正写进颜色缓冲。
    function _initOutlineShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;
            attribute vec3 aNormal;
            uniform mat4 uModelMatrix;
            uniform mat4 uViewMatrix;
            uniform mat4 uProjectionMatrix;
            uniform float uOutlineScale;
            void main() {
                vec3 inflated = aPosition.xyz + normalize(aNormal) * uOutlineScale;
                gl_Position = uProjectionMatrix * uViewMatrix * uModelMatrix * vec4(inflated, 1.0);
            }
        `;
        var fsSource = `
            precision mediump float;
            uniform vec4 uColor;
            void main() {
                gl_FragColor = uColor;
            }
        `;
        var vs = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fs = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var prog = gl.createProgram();
        gl.attachShader(prog, vs);
        gl.attachShader(prog, fs);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            alert('Stencil outline shader link failed: ' + gl.getProgramInfoLog(prog));
            return null;
        }
        _outlineProgram = {
            program: prog,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(prog, 'aPosition'),
                normalPosition: gl.getAttribLocation(prog, 'aNormal'),
            },
            uniformLocations: {
                uModelMatrix: gl.getUniformLocation(prog, 'uModelMatrix'),
                uViewMatrix: gl.getUniformLocation(prog, 'uViewMatrix'),
                uProjectionMatrix: gl.getUniformLocation(prog, 'uProjectionMatrix'),
                uOutlineScale: gl.getUniformLocation(prog, 'uOutlineScale'),
                uColor: gl.getUniformLocation(prog, 'uColor'),
            },
        };
        return _outlineProgram;
    }

    function _initWallBuffer(gl) {
        var cx = _wallCenter[0], cy = _wallCenter[1], cz = _wallCenter[2];
        var hx = _wallHalfSize[0], hy = _wallHalfSize[1];
        // 正对相机的矩形（法线朝 +z），两个三角形
        var verts = new Float32Array([
            cx - hx, cy - hy, cz,
            cx + hx, cy - hy, cz,
            cx + hx, cy + hy, cz,
            cx - hx, cy - hy, cz,
            cx + hx, cy + hy, cz,
            cx - hx, cy + hy, cz,
        ]);
        var buf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, buf);
        gl.bufferData(gl.ARRAY_BUFFER, verts, gl.STATIC_DRAW);
        _wallBuffer = { position: buf, drawCnt: 6 };
        return _wallBuffer;
    }

    // 用当前视图/投影矩阵画墙。identity 模型矩阵——墙顶点已是世界坐标。
    function _drawWall(gl, isGodView) {
        var identity = mat4.create();
        gl.useProgram(_wallProgram.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, _wallBuffer.position);
        gl.vertexAttribPointer(_wallProgram.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_wallProgram.attribLocations.vertexPosition);
        gl.uniformMatrix4fv(_wallProgram.uniformLocations.uModelMatrix, false, identity);
        if (isGodView) {
            gl.uniformMatrix4fv(_wallProgram.uniformLocations.uViewMatrix, false, mGodViewMatrix);
            gl.uniformMatrix4fv(_wallProgram.uniformLocations.uProjectionMatrix, false, mGodProjectionMatrix);
        } else {
            gl.uniformMatrix4fv(_wallProgram.uniformLocations.uViewMatrix, false, mViewMatrix);
            gl.uniformMatrix4fv(_wallProgram.uniformLocations.uProjectionMatrix, false, mProjectionMatrix);
        }
        gl.uniform4fv(_wallProgram.uniformLocations.uColor, [0.30, 0.42, 0.55, 0.55]);
        gl.drawArrays(gl.TRIANGLES, 0, _wallBuffer.drawCnt);
    }

    // 用描边着色器画飞机（沿法线外扩的单色壳）。mModelMatrix 由主程序上一次
    // drawFighterModel 按当前姿态构建好，这里直接复用，保证描边与飞机实体对齐。
    function _drawOutline(gl, buffers, isGodView) {
        gl.useProgram(_outlineProgram.program);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.position);
        gl.vertexAttribPointer(_outlineProgram.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_outlineProgram.attribLocations.vertexPosition);
        gl.bindBuffer(gl.ARRAY_BUFFER, buffers.normal);
        gl.vertexAttribPointer(_outlineProgram.attribLocations.normalPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_outlineProgram.attribLocations.normalPosition);
        gl.uniformMatrix4fv(_outlineProgram.uniformLocations.uModelMatrix, false, mModelMatrix);
        if (isGodView) {
            gl.uniformMatrix4fv(_outlineProgram.uniformLocations.uViewMatrix, false, mGodViewMatrix);
            gl.uniformMatrix4fv(_outlineProgram.uniformLocations.uProjectionMatrix, false, mGodProjectionMatrix);
        } else {
            gl.uniformMatrix4fv(_outlineProgram.uniformLocations.uViewMatrix, false, mViewMatrix);
            gl.uniformMatrix4fv(_outlineProgram.uniformLocations.uProjectionMatrix, false, mProjectionMatrix);
        }
        gl.uniform1f(_outlineProgram.uniformLocations.uOutlineScale, _outlineScale);
        gl.uniform4fv(_outlineProgram.uniformLocations.uColor, _outlineColor);
        gl.drawArrays(gl.TRIANGLES, 0, buffers.drawCnt);
    }

    return {
        init: function (gl) {
            _initWallShader(gl);
            _initOutlineShader(gl);
            _initWallBuffer(gl);
        },

        setEnableStencil: function (v) { _enableStencil = v; },
        isStencilEnabled: function () { return _enableStencil; },

        // 画墙——在主程序画完飞机实体之后调用。
        // 关键：启用模板测试时，画墙的同时把墙覆盖的像素在模板缓冲里写成 1，
        // 供随后 drawOutline 做遮罩。
        drawWall: function (gl, isGodView) {
            if (!_wallProgram || !_wallBuffer) return;
            // 墙半透明，开混合
            gl.enable(gl.BLEND);
            gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);

            if (_enableStencil) {
                gl.enable(gl.STENCIL_TEST);
                gl.clear(gl.STENCIL_BUFFER_BIT);        // 每帧先清零模板缓冲
                gl.stencilFunc(gl.ALWAYS, 1, 0xFF);     // 墙的每个片元都通过模板测试
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.REPLACE); // 深度+模板都通过 → 把模板值写成 ref(=1)
                gl.stencilMask(0xFF);                   // 允许写入模板缓冲
            } else {
                gl.disable(gl.STENCIL_TEST);
            }

            _drawWall(gl, isGodView);

            gl.disable(gl.BLEND);
        },

        // 画描边——在 drawWall 之后调用。
        //   开启模板测试：只在「墙覆盖(模板=1)」的像素画描边 → 仅被墙遮住的飞机部分透出轮廓；
        //                 并关闭深度测试，让描边不被墙的深度挡掉。
        //   关闭模板测试：描边照常受深度测试影响 → 被墙挡住的部分描边一起被截断（对比组）。
        drawOutline: function (gl, isGodView) {
            if (!_outlineProgram || mObjectBuffer.length === 0) return;

            if (_enableStencil) {
                gl.enable(gl.STENCIL_TEST);
                gl.stencilMask(0x00);                   // 描边阶段不再修改模板缓冲
                gl.stencilFunc(gl.EQUAL, 1, 0xFF);      // 只有模板值==1(被墙覆盖)的像素才画
                gl.stencilOp(gl.KEEP, gl.KEEP, gl.KEEP);
                gl.disable(gl.DEPTH_TEST);              // 忽略深度，让描边覆盖在墙之上透出来
            } else {
                gl.disable(gl.STENCIL_TEST);
                gl.enable(gl.DEPTH_TEST);               // 普通深度测试：被墙挡住处描边被丢弃
            }

            for (var i = 0; i < mObjectBuffer.length; i++) {
                _drawOutline(gl, mObjectBuffer[i], isGodView);
            }

            // 复位状态，避免污染其它 demo / 上帝视口
            gl.disable(gl.STENCIL_TEST);
            gl.stencilMask(0xFF);
            gl.enable(gl.DEPTH_TEST);
        },
    };
})();

// 全局包装：供 HTML 复选框 onchange 调用
function updateStencilSwitch() {
    var cb = document.getElementById('id_stencil_enable');
    if (cb) App.Stencil.setEnableStencil(cb.checked);
    requestRender();
}

