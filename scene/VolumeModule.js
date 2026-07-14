var App = App || {};

// 体渲染 demo（Volume Rendering / Ray Marching）
// 一整块全屏四边形，片元着色器里对每个像素发射一条相机光线，让它步进（march）穿过
// 原点处一团程序化噪声密度场（fbm 噪声做的云/烟），用"发射-吸收"模型做体积积分。
//
// 体渲染积分（离散化）：沿光线取 N 个采样点，累积
//     color += T * σ * c * dt;      // 该点发出的光，被之前的介质透过率 T 削弱
//     T    *= exp(-σ * dt);         // 透过率随穿过的密度指数衰减（Beer-Lambert）
//   σ = 该点密度（吸收/散射系数） c = 传递函数给的颜色  dt = 步长
// 这和《神经辐射场(NeRF)》是同一套积分 —— 区别只在 σ 来自解析噪声还是神经网络。
//
// 可选单次散射自阴影：每个采样点朝光源再发一条短光线累积密度，得到到达该点的光量，
// 让云体呈现明暗立体感（否则是一团均匀的糊）。
//
// 控制：步数（欠采样会分层）、密度倍数、吸收系数、是否开启光照自阴影。
App.Volume = (function () {
    var _program = null;
    var _quadBuffer = null;

    // 默认参数
    var _steps = 48;          // 主光线步进采样数（原 64，降点数提速；分层明显时可调高）
    var _density = 1.6;       // 密度倍数（传递函数增益）
    var _absorption = 1.2;    // 吸收系数（Beer-Lambert 指数里的比例）
    var _lighting = true;     // 是否做朝光源的自阴影单次散射

    // 全屏四边形（NDC，直接覆盖整个裁剪空间）
    const _quadVerts = [
        -1, -1,  1, -1,  -1, 1,
        -1,  1,  1, -1,   1, 1,
    ];

    function _initShader(gl) {
        var vsSource = `
            attribute vec2 aPosition;
            varying vec2 vNdc;
            void main() {
                vNdc = aPosition;
                gl_Position = vec4(aPosition, 0.0, 1.0);
            }
        `;
        var fsSource = `
            precision highp float;
            varying vec2 vNdc;

            uniform mat4  uInvViewProj;  // 逆(投影*视图)：把 NDC 点变回世界坐标以重建光线
            uniform vec3  uCamPos;       // 相机世界坐标
            uniform vec3  uLightDir;     // 指向光源的方向（世界空间，已归一化）
            uniform vec3  uLightColor;
            uniform int   uSteps;        // 主光线采样数
            uniform float uDensity;      // 密度倍数
            uniform float uAbsorption;   // 吸收系数
            uniform bool  uLighting;     // 是否开启自阴影

            const float BOUND_R = 1.5;   // 密度场包围球半径

            // ── 值噪声 + fbm（分形布朗运动），生成云状密度 ──
            float hash(vec3 p) {
                p = fract(p * 0.3183099 + vec3(0.1, 0.2, 0.3));
                p *= 17.0;
                return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
            }
            float valueNoise(vec3 x) {
                vec3 i = floor(x);
                vec3 f = fract(x);
                f = f * f * (3.0 - 2.0 * f);   // smoothstep 插值
                float n000 = hash(i + vec3(0.0, 0.0, 0.0));
                float n100 = hash(i + vec3(1.0, 0.0, 0.0));
                float n010 = hash(i + vec3(0.0, 1.0, 0.0));
                float n110 = hash(i + vec3(1.0, 1.0, 0.0));
                float n001 = hash(i + vec3(0.0, 0.0, 1.0));
                float n101 = hash(i + vec3(1.0, 0.0, 1.0));
                float n011 = hash(i + vec3(0.0, 1.0, 1.0));
                float n111 = hash(i + vec3(1.0, 1.0, 1.0));
                float nx00 = mix(n000, n100, f.x);
                float nx10 = mix(n010, n110, f.x);
                float nx01 = mix(n001, n101, f.x);
                float nx11 = mix(n011, n111, f.x);
                float nxy0 = mix(nx00, nx10, f.y);
                float nxy1 = mix(nx01, nx11, f.y);
                return mix(nxy0, nxy1, f.z);
            }
            float fbm(vec3 p) {
                // 4 个八度（原 5 个）。每减一个八度就省掉一整层 valueNoise(8 次 hash)，
                // 而最高频那层对云的整体形态贡献很小，肉眼几乎无差别，却是逐像素×逐步的热点。
                float sum = 0.0, amp = 0.5, freq = 1.0;
                for (int i = 0; i < 4; i++) {
                    sum += amp * valueNoise(p * freq);
                    freq *= 2.0;
                    amp *= 0.5;
                }
                return sum;
            }
            // 廉价版密度：只用 2 个八度，专给"朝光源的自阴影"用。
            // 阴影只需要粗略的遮挡量，没必要跑完整 4 八度 fbm，这里是每步再×4 的双重热点。
            float fbmCheap(vec3 p) {
                float sum = 0.0, amp = 0.5, freq = 1.0;
                for (int i = 0; i < 2; i++) {
                    sum += amp * valueNoise(p * freq);
                    freq *= 2.0;
                    amp *= 0.5;
                }
                return sum;
            }

            // 密度场：包围球内 fbm 噪声，球边缘平滑衰减到 0，避免硬边
            float densityAt(vec3 p) {
                float r = length(p);
                if (r > BOUND_R) return 0.0;
                float edge = smoothstep(BOUND_R, BOUND_R * 0.4, r);   // 中心浓、边缘淡
                float d = fbm(p * 1.6 + vec3(0.0, 0.15, 0.0));
                d = max(d - 0.35, 0.0);                               // 抬高阈值，抠出团块
                return d * edge * uDensity;
            }

            // 廉价密度：给自阴影用（2 八度）。形态与 densityAt 一致，只是少几层高频。
            float densityCheap(vec3 p) {
                float r = length(p);
                if (r > BOUND_R) return 0.0;
                float edge = smoothstep(BOUND_R, BOUND_R * 0.4, r);
                float d = fbmCheap(p * 1.6 + vec3(0.0, 0.15, 0.0));
                d = max(d - 0.35, 0.0);
                return d * edge * uDensity;
            }

            // 光线与原点处包围球求交，返回 [t近, t远]（无交返回 x>y）
            vec2 intersectSphere(vec3 ro, vec3 rd) {
                float b = dot(ro, rd);
                float c = dot(ro, ro) - BOUND_R * BOUND_R;
                float h = b * b - c;
                if (h < 0.0) return vec2(1.0, -1.0);
                h = sqrt(h);
                return vec2(-b - h, -b + h);
            }

            void main() {
                // 由 NDC 反投影重建这条像素光线
                vec4 pFar = uInvViewProj * vec4(vNdc, 1.0, 1.0);
                pFar /= pFar.w;
                vec3 ro = uCamPos;
                vec3 rd = normalize(pFar.xyz - ro);

                vec2 tt = intersectSphere(ro, rd);
                vec3 bg = vec3(0.02, 0.03, 0.05);   // 深色背景，凸显发光云体
                if (tt.x > tt.y) {                  // 没打到包围球
                    gl_FragColor = vec4(bg, 1.0);
                    return;
                }
                float tNear = max(tt.x, 0.0);
                float tFar = tt.y;
                float dt = (tFar - tNear) / float(uSteps);

                float T = 1.0;                       // 透过率（初始全透）
                vec3 acc = vec3(0.0);                // 累积颜色
                float t = tNear + dt * 0.5;          // 采样点取步中点

                for (int i = 0; i < 256; i++) {
                    if (i >= uSteps || T < 0.01) break;
                    vec3 pos = ro + rd * t;
                    float sigma = densityAt(pos);
                    if (sigma > 0.001) {
                        // 传递函数：密度低→暖白，密度高→更亮，模拟被照亮的云
                        vec3 albedo = mix(vec3(0.55, 0.6, 0.75), vec3(1.0, 0.98, 0.92), sigma);
                        float light = 1.0;
                        if (uLighting) {
                            // 朝光源发短光线，累积遮挡密度 → 到达此点的光量（自阴影）
                            // 用廉价 2 八度密度 + 3 步（原 4 步完整密度），这是每步再×N 的双重热点。
                            float shadow = 0.0;
                            float ls = BOUND_R * 0.5 / 3.0;
                            for (int j = 1; j <= 3; j++) {
                                vec3 sp = pos + uLightDir * ls * float(j);
                                shadow += densityCheap(sp);
                            }
                            light = exp(-shadow * uAbsorption * ls);
                        }
                        vec3 c = albedo * uLightColor * light;
                        // 前向合成：本段吸收后剩余透过率
                        float a = 1.0 - exp(-sigma * uAbsorption * dt);
                        acc += T * a * c;
                        T *= (1.0 - a);
                    }
                    t += dt;
                }
                vec3 col = acc + bg * T;             // 剩余透过率露出背景
                gl_FragColor = vec4(col, 1.0);
            }
        `;
        var vertexShader = loadShader(gl, gl.VERTEX_SHADER, vsSource);
        var fragmentShader = loadShader(gl, gl.FRAGMENT_SHADER, fsSource);
        var shaderProgram = gl.createProgram();
        gl.attachShader(shaderProgram, vertexShader);
        gl.attachShader(shaderProgram, fragmentShader);
        gl.linkProgram(shaderProgram);
        if (!gl.getProgramParameter(shaderProgram, gl.LINK_STATUS)) {
            alert('Volume shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
            return null;
        }
        return {
            program: shaderProgram,
            attribLocations: {
                vertexPosition: gl.getAttribLocation(shaderProgram, 'aPosition'),
            },
            uniformLocations: {
                uInvViewProj: gl.getUniformLocation(shaderProgram, 'uInvViewProj'),
                uCamPos:      gl.getUniformLocation(shaderProgram, 'uCamPos'),
                uLightDir:    gl.getUniformLocation(shaderProgram, 'uLightDir'),
                uLightColor:  gl.getUniformLocation(shaderProgram, 'uLightColor'),
                uSteps:       gl.getUniformLocation(shaderProgram, 'uSteps'),
                uDensity:     gl.getUniformLocation(shaderProgram, 'uDensity'),
                uAbsorption:  gl.getUniformLocation(shaderProgram, 'uAbsorption'),
                uLighting:    gl.getUniformLocation(shaderProgram, 'uLighting'),
            },
        };
    }

    function _draw(gl, programInfo, buffer, isGodView) {
        if (!programInfo || !buffer) return;

        var viewMatrix = isGodView ? mGodViewMatrix : mViewMatrix;
        var projMatrix = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var viMatrix = isGodView ? mGodVIMatrix : mVIMatrix;

        // invViewProj = inverse(proj * view)，用于片元里由 NDC 反算世界光线
        var vp = mat4.create();
        mat4.multiply(vp, projMatrix, viewMatrix);
        var invVP = mat4.create();
        mat4.invert(invVP, vp);

        gl.useProgram(programInfo.program);
        gl.disable(gl.DEPTH_TEST);   // 全屏 quad 覆盖整屏，不参与深度

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.position);
        gl.vertexAttribPointer(programInfo.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.vertexPosition);

        var lightDir = vec3.normalize(vec3.create(), LIGHT_POSITION);

        gl.uniformMatrix4fv(programInfo.uniformLocations.uInvViewProj, false, invVP);
        gl.uniform3fv(programInfo.uniformLocations.uCamPos, [viMatrix[12], viMatrix[13], viMatrix[14]]);
        gl.uniform3fv(programInfo.uniformLocations.uLightDir, lightDir);
        gl.uniform3fv(programInfo.uniformLocations.uLightColor, LIGHT_COLOR);
        gl.uniform1i(programInfo.uniformLocations.uSteps, _steps);
        gl.uniform1f(programInfo.uniformLocations.uDensity, _density);
        gl.uniform1f(programInfo.uniformLocations.uAbsorption, _absorption);
        gl.uniform1i(programInfo.uniformLocations.uLighting, _lighting ? 1 : 0);

        gl.drawArrays(gl.TRIANGLES, 0, 6);

        gl.disableVertexAttribArray(programInfo.attribLocations.vertexPosition);
        gl.enable(gl.DEPTH_TEST);
    }

    return {
        init: function (gl) {
            if (_program) return;
            _quadBuffer = { position: gl.createBuffer() };
            gl.bindBuffer(gl.ARRAY_BUFFER, _quadBuffer.position);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array(_quadVerts), gl.STATIC_DRAW);
            _program = _initShader(gl);
        },
        draw: function (gl, isGodView) {
            _draw(gl, _program, _quadBuffer, isGodView);
        },
        setSteps:      function (v) { _steps = v; },
        setDensity:    function (v) { _density = v; },
        setAbsorption: function (v) { _absorption = v; },
        setLighting:   function (v) { _lighting = v; },
    };
})();

// ── 全局包装函数 ──
function updateVolumeOptions() {
    var steps = parseInt(document.getElementById('id_volume_steps').value);
    var density = parseFloat(document.getElementById('id_volume_density').value);
    var absorption = parseFloat(document.getElementById('id_volume_absorption').value);
    var lighting = document.getElementById('id_volume_lighting').checked;

    App.Volume.setSteps(steps);
    App.Volume.setDensity(density);
    App.Volume.setAbsorption(absorption);
    App.Volume.setLighting(lighting);

    document.getElementById('label_volume_steps').innerHTML = steps;
    document.getElementById('label_volume_density').innerHTML = density.toFixed(2);
    document.getElementById('label_volume_absorption').innerHTML = absorption.toFixed(2);
    requestRender();
}
