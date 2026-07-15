var App = App || {};

// ═══════════════════════════════════════════════════════════════════════
// 降落伞（空战 demo 弹射逃生用）
// 程序化生成：一个半球伞盖(带径向分瓣色带) + 若干伞绳(从伞盖边缘汇聚到飞行员上方吊点)。
// 弹射座椅升到最高点、飞行员与座椅分离后展开，罩在飞行员上方随之缓降。
//
// 渲染要点：
//   1. 世界空间绘制 —— 用传入的 VP 矩阵 × 本模块算出的 model 矩阵(伞盖跟随飞行员位置)；
//   2. 伞盖用 TRIANGLES，简单半兰伯特着色(法线·光向)让穹顶有明暗层次；
//   3. 伞绳用 LINES；
//   4. 展开动画 —— 开伞瞬间伞盖从很扁快速鼓起到半球(缩放插值)。
// 自包含 IIFE 模块，范式参考 CloudModule / ExhaustModule。
// ═══════════════════════════════════════════════════════════════════════
App.Parachute = (function () {
    var _program = null;
    var _canopyBuf = null;     // 伞盖三角网 { position, normal, color, drawCnt }
    var _lineBuf = null;       // 伞绳 { position, drawCnt }
    var _openT = 0;            // 开伞后经过的时间(秒)，驱动鼓起动画
    var _enabled = false;

    var CANOPY_RADIUS = 5.5;   // 伞盖半径(未缩放世界单位，与飞机 3× 尺度同一空间)
    var CANOPY_HEIGHT = 3.4;   // 伞盖穹顶高度
    var LINE_LEN = 7.0;        // 伞绳长度(伞盖边缘到吊点的竖直落差)
    var OPEN_TIME = 0.6;       // 鼓起动画时长(秒)
    var SEG_H = 16;            // 经向分段(圆周)
    var SEG_V = 6;             // 纬向分段(顶到边)

    function _initShader(gl) {
        var vsSource = `
            attribute vec4 aPosition;
            attribute vec3 aNormal;
            attribute vec3 aColor;
            uniform mat4 uMVPMatrix;
            uniform mat4 uModelMatrix;
            varying vec3 vNormal;
            varying vec3 vColor;
            void main() {
                gl_Position = uMVPMatrix * aPosition;
                vNormal = mat3(uModelMatrix) * aNormal;
                vColor = aColor;
            }
        `;
        var fsSource = `
            precision mediump float;
            uniform vec3 uLightDir;
            uniform float uAlpha;
            varying vec3 vNormal;
            varying vec3 vColor;
            void main() {
                vec3 n = normalize(vNormal);
                float ndl = max(dot(n, normalize(uLightDir)), 0.0);
                float shade = 0.45 + 0.55 * ndl;   // 半兰伯特，避免背光死黑
                gl_FragColor = vec4(vColor * shade, uAlpha);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var prog = gl.createProgram();
        gl.attachShader(prog, vertexShader);
        gl.attachShader(prog, fragmentShader);
        gl.linkProgram(prog);
        if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
            alert('Unable to initialize parachute shader: ' + gl.getProgramInfoLog(prog));
            return null;
        }
        return {
            program: prog,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(prog, 'aPosition'),
                normal: gl.getAttribLocation(prog, 'aNormal'),
                color: gl.getAttribLocation(prog, 'aColor'),
            },
            uniformLocations: {
                uMVPMatrix: gl.getUniformLocation(prog, 'uMVPMatrix'),
                uModelMatrix: gl.getUniformLocation(prog, 'uModelMatrix'),
                uLightDir: gl.getUniformLocation(prog, 'uLightDir'),
                uAlpha: gl.getUniformLocation(prog, 'uAlpha'),
            },
        };
    }

    // 生成半球伞盖(顶点/法线/分瓣颜色) + 伞绳。伞盖顶点局部坐标：吊点在原点，
    // 伞盖罩在上方(+Y)，边缘半径 CANOPY_RADIUS、高度 CANOPY_HEIGHT，绳长 LINE_LEN。
    function _initGeometry(gl) {
        var pos = [], nrm = [], col = [];
        // 分瓣色带：红白交替(经典降落伞)
        var colA = [0.85, 0.18, 0.15];   // 红
        var colB = [0.92, 0.92, 0.92];   // 白

        // 伞盖顶点高度函数：v=0 边缘(y=LINE_LEN 处) … v=1 穹顶
        function domePoint(iH, iV) {
            var aH = iH / SEG_H * Math.PI * 2.0;
            var v = iV / SEG_V;                       // 0..1 边→顶
            var r = CANOPY_RADIUS * Math.cos(v * Math.PI * 0.5);  // 半径随高度收拢
            var y = LINE_LEN + CANOPY_HEIGHT * Math.sin(v * Math.PI * 0.5);
            return [r * Math.cos(aH), y, r * Math.sin(aH)];
        }
        // 近似法线：从穹顶中心(0, LINE_LEN+CANOPY_HEIGHT, 0)指向顶点(半球外法线)
        var cy = LINE_LEN + CANOPY_HEIGHT;
        function pushV(p, panelCol) {
            pos.push(p[0], p[1], p[2]);
            var nx = p[0], ny = p[1] - (cy - CANOPY_HEIGHT), nz = p[2];
            var l = Math.hypot(nx, ny, nz) || 1;
            nrm.push(nx / l, ny / l, nz / l);
            col.push(panelCol[0], panelCol[1], panelCol[2]);
        }
        for (var iH = 0; iH < SEG_H; iH++) {
            var panelCol = (iH % 2 === 0) ? colA : colB;
            for (var iV = 0; iV < SEG_V; iV++) {
                var p00 = domePoint(iH, iV);
                var p10 = domePoint(iH + 1, iV);
                var p01 = domePoint(iH, iV + 1);
                var p11 = domePoint(iH + 1, iV + 1);
                // 两个三角形
                pushV(p00, panelCol); pushV(p10, panelCol); pushV(p11, panelCol);
                pushV(p00, panelCol); pushV(p11, panelCol); pushV(p01, panelCol);
            }
        }

        _canopyBuf = {
            position: _mkBuf(gl, pos),
            normal: _mkBuf(gl, nrm),
            color: _mkBuf(gl, col),
            drawCnt: pos.length / 3,
        };

        // 伞绳：从吊点(原点)拉到伞盖边缘若干点
        var lpos = [];
        var LINES = 8;
        for (var i = 0; i < LINES; i++) {
            var a = i / LINES * Math.PI * 2.0;
            lpos.push(0, 0, 0);
            lpos.push(CANOPY_RADIUS * Math.cos(a), LINE_LEN, CANOPY_RADIUS * Math.sin(a));
        }
        _lineBuf = { position: _mkBuf(gl, lpos), drawCnt: lpos.length / 3 };
    }

    function _mkBuf(gl, arr) {
        var b = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, b);
        gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(arr), gl.STATIC_DRAW);
        return b;
    }

    // 绘制：pilotPos=飞行员世界位置(吊点在其上方约 1.5)。vp=视图投影矩阵。
    function _draw(gl, vp, pilotPos) {
        if (!_enabled || !_program || !_canopyBuf) return;

        // 开伞鼓起动画：竖直缩放从 0.15 → 1.0，水平 0.5 → 1.0
        var t = Math.min(_openT / OPEN_TIME, 1.0);
        var sy = 0.15 + 0.85 * t;
        var sxz = 0.5 + 0.5 * t;

        var model = mat4.create();
        // 吊点略高于飞行员头顶
        mat4.translate(model, model, [pilotPos[0], pilotPos[1] + 1.5, pilotPos[2]]);
        mat4.scale(model, model, [sxz, sy, sxz]);
        var mvp = mat4.create();
        mat4.multiply(mvp, vp, model);

        gl.useProgram(_program.program);
        gl.enable(gl.DEPTH_TEST);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
        gl.uniformMatrix4fv(_program.uniformLocations.uMVPMatrix, false, mvp);
        gl.uniformMatrix4fv(_program.uniformLocations.uModelMatrix, false, model);
        gl.uniform3fv(_program.uniformLocations.uLightDir, (typeof LIGHT_POSITION !== 'undefined') ? LIGHT_POSITION : new Float32Array([0.5, 1.0, 0.3]));
        gl.uniform1f(_program.uniformLocations.uAlpha, 1.0);

        // 伞盖(双面：伞是薄壳，关闭剔除以免内壁不可见)
        gl.disable(gl.CULL_FACE);
        gl.bindBuffer(gl.ARRAY_BUFFER, _canopyBuf.position);
        gl.vertexAttribPointer(_program.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.vertexPosition);
        gl.bindBuffer(gl.ARRAY_BUFFER, _canopyBuf.normal);
        gl.vertexAttribPointer(_program.attribLocations.normal, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.normal);
        gl.bindBuffer(gl.ARRAY_BUFFER, _canopyBuf.color);
        gl.vertexAttribPointer(_program.attribLocations.color, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.color);
        gl.drawArrays(gl.TRIANGLES, 0, _canopyBuf.drawCnt);

        // 伞绳(灰白色，单色，用 color 属性给常量需另设——这里复用同 shader，绳顶点无独立色则给暗灰)
        gl.bindBuffer(gl.ARRAY_BUFFER, _lineBuf.position);
        gl.vertexAttribPointer(_program.attribLocations.vertexPosition, 3, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(_program.attribLocations.vertexPosition);
        // 绳无 normal/color 缓冲：禁用这两个属性数组，用常量值(法线朝上、色暗灰)
        gl.disableVertexAttribArray(_program.attribLocations.normal);
        gl.disableVertexAttribArray(_program.attribLocations.color);
        gl.vertexAttrib3f(_program.attribLocations.normal, 0, 1, 0);
        gl.vertexAttrib3f(_program.attribLocations.color, 0.15, 0.15, 0.15);
        gl.drawArrays(gl.LINES, 0, _lineBuf.drawCnt);

        gl.enable(gl.CULL_FACE);
        gl.disable(gl.BLEND);
    }

    return {
        init: function (gl) {
            _program = _initShader(gl);
            _initGeometry(gl);
        },
        setEnabled: function (v) {
            _enabled = !!v;
            if (!v) _openT = 0;
        },
        isEnabled: function () { return _enabled; },
        // 每帧推进鼓起动画
        update: function (dt) { if (_enabled) _openT += (dt || 0.016); },
        // 主视口 / 上帝视角各画一次；pilotPos=飞行员世界位置
        draw: function (gl, vp, pilotPos) { _draw(gl, vp, pilotPos); },
    };
})();
