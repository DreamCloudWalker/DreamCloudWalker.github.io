var App = App || {};

// 光线追踪 demo（Ray Tracing）
// 一整块全屏四边形，片元着色器里对每个像素发射一条相机光线，和一个解析场景
// （几个球 + 一块地面）求交着色。这是经典《Ray Tracing in One Weekend》的实时着色器版。
//
// 和前面所有光栅化 demo 的根本区别：不是"把三角形投影到屏幕再算 BRDF"，而是
// "从相机对每个像素发光线去和场景求交"。于是很多在光栅化里要靠 trick 的效果，
// 在这里都是求交的自然产物：
//   · 硬阴影 = 交点朝光源发一条"阴影光线"，中途被挡就在阴影里（对比：光栅化要 FBO 深度图）
//   · 镜面反射 = 交点沿反射方向再发一条光线继续求交（多次弹射）
//
// 控制：反射弹射次数、开关阴影、开关反射、移动光源。
App.RayTracing = (function () {
    var _program = null;
    var _quadBuffer = null;

    var _bounces = 2;        // 反射弹射次数
    var _shadows = true;     // 是否投硬阴影
    var _reflect = true;     // 是否开启镜面反射
    var _lightAngle = 0.6;   // 光源绕 Y 轴角度（弧度）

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

            uniform mat4  uInvViewProj;
            uniform vec3  uCamPos;
            uniform vec3  uLightPos;
            uniform vec3  uLightColor;
            uniform int   uBounces;
            uniform bool  uShadows;
            uniform bool  uReflect;

            const int   NUM_SPHERES = 4;
            const float PLANE_Y = -1.0;   // 地面高度
            const float FAR = 1000.0;

            // 场景里的球（圆心 + 半径），颜色/反射率在 sphereMat 里给
            vec4 sphere(int i) {
                if (i == 0) return vec4( 0.0,  0.0, 0.0, 1.0);
                if (i == 1) return vec4(-2.2,  0.1, -0.5, 0.9);
                if (i == 2) return vec4( 2.1, -0.1, -0.6, 0.8);
                return vec4( 0.2, 1.4, -1.8, 0.6);
            }
            vec3 sphereColor(int i) {
                if (i == 0) return vec3(0.9, 0.25, 0.2);
                if (i == 1) return vec3(0.2, 0.5, 0.9);
                if (i == 2) return vec3(0.9, 0.8, 0.2);
                return vec3(0.8, 0.8, 0.85);
            }
            float sphereReflectivity(int i) {
                if (i == 3) return 0.85;   // 顶部小球接近镜面
                return 0.25;
            }

            // 光线与单个球求交，返回最近正交点 t（无交返回 -1）
            float hitSphere(vec3 ro, vec3 rd, vec4 s) {
                vec3 oc = ro - s.xyz;
                float b = dot(oc, rd);
                float c = dot(oc, oc) - s.w * s.w;
                float h = b * b - c;
                if (h < 0.0) return -1.0;
                h = sqrt(h);
                float t = -b - h;
                if (t > 0.001) return t;
                t = -b + h;
                return (t > 0.001) ? t : -1.0;
            }

            // 求场景最近交点。返回命中距离 t；out 出交点材质信息
            // matId: -1 未命中, -2 地面, >=0 球索引
            float traceScene(vec3 ro, vec3 rd, out vec3 hitN, out int matId) {
                float best = FAR;
                matId = -1;
                hitN = vec3(0.0);

                // 地面（y = PLANE_Y 的水平面）
                if (abs(rd.y) > 0.0001) {
                    float t = (PLANE_Y - ro.y) / rd.y;
                    if (t > 0.001 && t < best) {
                        best = t;
                        matId = -2;
                        hitN = vec3(0.0, 1.0, 0.0);
                    }
                }
                // 所有球
                for (int i = 0; i < NUM_SPHERES; i++) {
                    float t = hitSphere(ro, rd, sphere(i));
                    if (t > 0.0 && t < best) {
                        best = t;
                        matId = i;
                        vec3 p = ro + rd * t;
                        hitN = normalize(p - sphere(i).xyz);
                    }
                }
                return (matId == -1) ? -1.0 : best;
            }

            vec3 skyColor(vec3 rd) {
                float t = 0.5 * (rd.y + 1.0);
                return mix(vec3(0.9, 0.95, 1.0), vec3(0.35, 0.55, 0.9), t);
            }

            // 交点材质的反照率与反射率
            vec3 albedoOf(int matId, vec3 p) {
                if (matId == -2) {
                    // 地面棋盘格
                    float c = mod(floor(p.x) + floor(p.z), 2.0);
                    return mix(vec3(0.2), vec3(0.75), c);
                }
                if (matId == 0) return sphereColor(0);
                if (matId == 1) return sphereColor(1);
                if (matId == 2) return sphereColor(2);
                return sphereColor(3);
            }
            float reflectOf(int matId) {
                if (!uReflect) return 0.0;
                if (matId == -2) return 0.15;
                if (matId == 0) return sphereReflectivity(0);
                if (matId == 1) return sphereReflectivity(1);
                if (matId == 2) return sphereReflectivity(2);
                return sphereReflectivity(3);
            }

            // 单点的直接光照（漫反射 + 硬阴影）
            vec3 shade(vec3 p, vec3 n, vec3 albedo) {
                vec3 L = normalize(uLightPos - p);
                float diff = max(dot(n, L), 0.0);
                float vis = 1.0;
                if (uShadows && diff > 0.0) {
                    // 阴影光线：从交点朝光源，中途撞到任何物体则在阴影里
                    vec3 sn; int sm;
                    float st = traceScene(p + n * 0.002, L, sn, sm);
                    float lightDist = length(uLightPos - p);
                    if (st > 0.0 && st < lightDist) vis = 0.0;
                }
                vec3 ambient = albedo * 0.15;
                return ambient + albedo * uLightColor * diff * vis;
            }

            void main() {
                vec4 pFar = uInvViewProj * vec4(vNdc, 1.0, 1.0);
                pFar /= pFar.w;
                vec3 ro = uCamPos;
                vec3 rd = normalize(pFar.xyz - ro);

                vec3 col = vec3(0.0);
                float atten = 1.0;   // 反射衰减累乘

                // 主光线 + 若干次反射弹射（WebGL1 循环需常量上界）
                for (int bounce = 0; bounce <= 8; bounce++) {
                    if (bounce > uBounces) break;
                    vec3 n; int matId;
                    float t = traceScene(ro, rd, n, matId);
                    if (matId == -1) {
                        col += atten * skyColor(rd);
                        break;
                    }
                    vec3 p = ro + rd * t;
                    vec3 albedo = albedoOf(matId, p);
                    vec3 local = shade(p, n, albedo);
                    float refl = reflectOf(matId);

                    col += atten * local * (1.0 - refl);
                    if (refl <= 0.001) break;

                    // 沿反射方向继续弹射
                    atten *= refl;
                    ro = p + n * 0.002;
                    rd = reflect(rd, n);
                }

                // gamma 校正
                col = pow(col, vec3(1.0 / 2.2));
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
            alert('RayTracing shader init failed: ' + gl.getProgramInfoLog(shaderProgram));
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
                uLightPos:    gl.getUniformLocation(shaderProgram, 'uLightPos'),
                uLightColor:  gl.getUniformLocation(shaderProgram, 'uLightColor'),
                uBounces:     gl.getUniformLocation(shaderProgram, 'uBounces'),
                uShadows:     gl.getUniformLocation(shaderProgram, 'uShadows'),
                uReflect:     gl.getUniformLocation(shaderProgram, 'uReflect'),
            },
        };
    }

    function _draw(gl, programInfo, buffer, isGodView) {
        if (!programInfo || !buffer) return;

        var viewMatrix = isGodView ? mGodViewMatrix : mViewMatrix;
        var projMatrix = isGodView ? mGodProjectionMatrix : mProjectionMatrix;
        var viMatrix = isGodView ? mGodVIMatrix : mVIMatrix;

        var vp = mat4.create();
        mat4.multiply(vp, projMatrix, viewMatrix);
        var invVP = mat4.create();
        mat4.invert(invVP, vp);

        gl.useProgram(programInfo.program);
        gl.disable(gl.DEPTH_TEST);

        gl.bindBuffer(gl.ARRAY_BUFFER, buffer.position);
        gl.vertexAttribPointer(programInfo.attribLocations.vertexPosition, 2, gl.FLOAT, false, 0, 0);
        gl.enableVertexAttribArray(programInfo.attribLocations.vertexPosition);

        // 光源绕 Y 轴旋转，可滑动观察阴影/高光移动
        var lr = 4.0;
        var lightPos = [Math.cos(_lightAngle) * lr, 4.0, Math.sin(_lightAngle) * lr];

        gl.uniformMatrix4fv(programInfo.uniformLocations.uInvViewProj, false, invVP);
        gl.uniform3fv(programInfo.uniformLocations.uCamPos, [viMatrix[12], viMatrix[13], viMatrix[14]]);
        gl.uniform3fv(programInfo.uniformLocations.uLightPos, lightPos);
        gl.uniform3fv(programInfo.uniformLocations.uLightColor, LIGHT_COLOR);
        gl.uniform1i(programInfo.uniformLocations.uBounces, _bounces);
        gl.uniform1i(programInfo.uniformLocations.uShadows, _shadows ? 1 : 0);
        gl.uniform1i(programInfo.uniformLocations.uReflect, _reflect ? 1 : 0);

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
        setBounces:    function (v) { _bounces = v; },
        setShadows:    function (v) { _shadows = v; },
        setReflect:    function (v) { _reflect = v; },
        setLightAngle: function (v) { _lightAngle = v; },
    };
})();

// ── 全局包装函数 ──
function updateRayTracingOptions() {
    var bounces = parseInt(document.getElementById('id_rt_bounces').value);
    var shadows = document.getElementById('id_rt_shadows').checked;
    var reflect = document.getElementById('id_rt_reflect').checked;
    var lightAngle = parseFloat(document.getElementById('id_rt_light').value);

    App.RayTracing.setBounces(bounces);
    App.RayTracing.setShadows(shadows);
    App.RayTracing.setReflect(reflect);
    App.RayTracing.setLightAngle(lightAngle);

    document.getElementById('label_rt_bounces').innerHTML = bounces;
    document.getElementById('label_rt_light').innerHTML = lightAngle.toFixed(2);
    requestRender();
}
