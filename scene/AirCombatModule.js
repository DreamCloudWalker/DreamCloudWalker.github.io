var App = App || {};

// ═══════════════════════════════════════════════════════════════════════
// 《空战模拟》Demo（作品）
// 飞机始终向前飞行；键盘控制姿态：
//   A/D = 向左/向右桶滚(roll)   W/S = 俯仰(pitch)   Q/E = 偏航(yaw，转速较慢)
// 相机第三人称跟在飞机背后；右窗口(上帝视角)也用第三人称相机，飞机始终在画面中央。
// 撞到地形 → 播放精灵图集爆炸动画 + 提示坠毁，1 秒后重生。
//
// 姿态用四元数维护(避免欧拉角万向节锁)，每帧绕机体轴施加角速度。飞机的最终朝向通过
// 把"四元数 → 轴角"写入全局 mRotAxis/mRotAngle 经既有 drawObject 路径渲染(无需改 drawObject)。
// 相机/投影矩阵每帧被本模块覆盖，切走 demo 时由 learnOpenGLES 的 resumeMVPMatrix 复位。
// ═══════════════════════════════════════════════════════════════════════
App.AirCombat = (function () {
    // ── 飞行状态 ──
    var _pos = vec3.create();        // 飞机世界位置（未缩放地形坐标系，与相机平移同一空间）
    var _orient = quat.create();     // 飞机朝向四元数
    var _speed = 30.0;               // 前进速度（单位/秒）
    var _boost = false;              // 按住 Shift 加速
    var BOOST_MULT = 2.5;            // 加速倍率
    var _alive = true;
    var _crashT = 0;                 // 坠毁后计时（秒）
    var RESPAWN_DELAY = 1.0;         // 坠毁后重生延迟
    var _started = false;

    // 角速度（弧度/秒）
    var ROLL_RATE  = 1.8;
    var PITCH_RATE = 1.2;
    var YAW_RATE   = 0.5;            // 偏航较慢

    // 相机第三人称参数（机体坐标系：飞机前方 -Z，上方 +Y）
    var CAM_BACK = 9.0;              // 相机在飞机后方距离
    var CAM_UP   = 2.5;              // 相机在飞机上方高度
    var GOD_BACK = 26.0;             // 上帝视角更远
    var GOD_UP   = 12.0;

    // 地形相对平缓（200 宽的 chunk、起伏仅 ±3.7），飞机(机长约2)放大到 3 倍更醒目，
    // 起飞高度压低到 ~12，让平缓丘陵也能构成"撞地"威胁，俯冲一会就能撞上。
    var PLANE_SCALE = 3.0;           // 飞机模型缩放
    var START_Y = 12.0;              // 初始飞行高度（未缩放地形坐标）

    // 机体局部轴（模型空间）：约定模型机头朝 -Z、上方 +Y、右翼 +X
    var FWD_LOCAL   = vec3.fromValues(0, 0, -1);
    var UP_LOCAL    = vec3.fromValues(0, 1, 0);
    var RIGHT_LOCAL = vec3.fromValues(1, 0, 0);

    var _keys = {};   // 当前按住的控制键

    // ── 舵面偏角（弧度）──
    // 由操纵输入平滑驱动、松键回中，供 learnOpenGLES 的 Su-27 分部件铰链使用：
    //   elevator 升降舵(平尾)随俯仰；aileron 副翼随桶滚(左右差动)；rudder 方向舵随偏航。
    var _surf = { elevator: 0, aileron: 0, rudder: 0 };
    var SURF_MAX_ELEV = 0.45;    // 升降舵最大偏角(约26°)
    var SURF_MAX_AIL  = 0.50;    // 副翼最大偏角
    var SURF_MAX_RUD  = 0.40;    // 方向舵最大偏角
    var SURF_RATE     = 6.0;     // 偏转/回中速度(1/秒)，越大越跟手

    // 把某舵面朝目标值平滑逼近（target=0 即回中）
    function _approach(cur, target, dt) {
        var d = target - cur;
        var step = SURF_RATE * dt;
        if (Math.abs(d) <= step) return target;
        return cur + (d > 0 ? step : -step);
    }

    // 每帧更新舵面偏角：按住控制键→偏到最大，松开→回中。
    // 舵面偏向遵循真实操纵：拉杆(S,爬升)→升降舵后缘上偏(这里取正角)；
    // 具体正负只影响视觉方向，与相机无关，取与机动一致的直觉方向即可。
    function _updateSurfaces(dt) {
        var elevTarget = 0, ailTarget = 0, rudTarget = 0;
        if (_keys['w']) elevTarget = -SURF_MAX_ELEV;   // 俯冲：升降舵下偏
        if (_keys['s']) elevTarget =  SURF_MAX_ELEV;   // 爬升：升降舵上偏
        if (_keys['a']) ailTarget = -SURF_MAX_AIL;     // 左滚
        if (_keys['d']) ailTarget =  SURF_MAX_AIL;     // 右滚
        if (_keys['q']) rudTarget =  SURF_MAX_RUD;     // 左偏航
        if (_keys['e']) rudTarget = -SURF_MAX_RUD;     // 右偏航
        _surf.elevator = _approach(_surf.elevator, elevTarget, dt);
        _surf.aileron  = _approach(_surf.aileron,  ailTarget,  dt);
        _surf.rudder   = _approach(_surf.rudder,   rudTarget,  dt);
    }

    // 把局部向量按当前朝向旋转到世界
    function _rotByOrient(out, local) {
        vec3.transformQuat(out, local, _orient);
        return out;
    }

    // 绕机体某个【世界】轴增量旋转飞机：dq = quat(axis, angle)，左乘到 _orient
    function _applyBodyRotation(worldAxis, angle) {
        var dq = quat.create();
        quat.setAxisAngle(dq, worldAxis, angle);
        quat.multiply(_orient, dq, _orient);
        quat.normalize(_orient, _orient);
    }

    function _reset() {
        vec3.set(_pos, 0, START_Y, 0);
        quat.identity(_orient);
        _alive = true;
        _crashT = 0;
        _boost = false;
        _surf.elevator = 0; _surf.aileron = 0; _surf.rudder = 0;
    }

    // 每帧推进飞行（dt 秒）。返回当前飞机世界位置供相机/地形流式用。
    function _update(gl, dt) {
        dt = Math.min(dt || 0.016, 0.05);

        if (!_alive) {
            // 坠毁：累计时间，到点重生
            _crashT += dt;
            _updateSurfaces(dt);   // 舵面回中
            // 余焰继续推进淡出（不再发射）
            if (App.Exhaust && App.Exhaust.isEnabled()) {
                App.Exhaust.update(dt, { alive: false });
            }
            if (_crashT >= RESPAWN_DELAY) {
                _reset();
                _hideCrashTip();
            }
            return;
        }

        // ── 姿态控制：绕机体当前世界轴施加角速度 ──
        var fwd = _rotByOrient(vec3.create(), FWD_LOCAL);
        var up = _rotByOrient(vec3.create(), UP_LOCAL);
        var right = _rotByOrient(vec3.create(), RIGHT_LOCAL);

        // A/D 桶滚（绕机头前向轴）。A=左滚、D=右滚
        if (_keys['a']) _applyBodyRotation(fwd, -ROLL_RATE * dt);
        if (_keys['d']) _applyBodyRotation(fwd,  ROLL_RATE * dt);
        // W/S 俯仰（绕右翼轴）。W=机头下压(俯冲)、S=机头上拉(爬升)
        if (_keys['w']) _applyBodyRotation(right, -PITCH_RATE * dt);
        if (_keys['s']) _applyBodyRotation(right,  PITCH_RATE * dt);
        // Q/E 偏航（绕机体上轴，较慢）
        if (_keys['q']) _applyBodyRotation(up,  YAW_RATE * dt);
        if (_keys['e']) _applyBodyRotation(up, -YAW_RATE * dt);

        // 舵面偏角平滑跟随操纵输入（Su-27 分部件铰链渲染时读取）
        _updateSurfaces(dt);

        // ── 始终向前飞（按住 Shift 加速）──
        var spd = _boost ? _speed * BOOST_MULT : _speed;
        vec3.scaleAndAdd(_pos, _pos, fwd, spd * dt);

        // ── 尾焰：从喷口喷发发光粒子（存活时发射，喷口姿态跟随机体轴）──
        if (App.Exhaust && App.Exhaust.isEnabled()) {
            App.Exhaust.update(dt, {
                pos: _pos, fwd: fwd, up: up, right: right,
                boost: _boost, alive: true,
            });
        }

        // ── 撞地检测：飞机世界高度 vs 地形高度（都用未缩放坐标）──
        // 地形渲染时整体乘了 worldScale，这里把渲染高度换算回未缩放空间比较。
        var ws = App.InfiniteTerrain.getWorldScale() || 1.0;
        var groundRender = App.InfiniteTerrain.getHeight(_pos[0], _pos[2]); // 已是渲染空间高度
        var groundWorld = groundRender / ws;
        if (_pos[1] <= groundWorld + 1.5) {
            _crash();
        }

        // 流式地形跟随飞机
        App.InfiniteTerrain.updateLOD(gl, _pos[0], _pos[2]);
    }

    function _crash() {
        if (!_alive) return;
        _alive = false;
        _crashT = 0;
        // 播放爆炸：让精灵图集从第 0 帧开始播
        if (App.SpriteSheet) {
            App.SpriteSheet.setFps(30);
            App.SpriteSheet.setPlaying(true);
            App.SpriteSheet.setFrame(0);
        }
        _showCrashTip();
    }

    function _showCrashTip() {
        var el = document.getElementById('id_aircombat_tip');
        if (el) { el.innerHTML = '飞机已坠毁！1 秒后重新开始…'; el.style.display = 'block'; }
    }
    function _hideCrashTip() {
        var el = document.getElementById('id_aircombat_tip');
        if (el) el.style.display = 'none';
    }

    // 把飞机朝向写进全局 mRotAxis/mRotAngle（drawObject 用 mat4.rotate(model, mRotAngle, mRotAxis)），
    // 位置写进 mTranslateX/Y/Z。其余欧拉旋转项清零，避免叠加干扰。
    function _syncPlaneToGlobals() {
        // 四元数 → 轴角
        var axis = vec3.create();
        var angle = _quatToAxisAngle(_orient, axis);
        mRotAxis = axis;
        mRotAngle = angle;
        mRolling = 0; mYawing = 0; mPitching = 0;
        // 渲染空间位置 = 未缩放飞行坐标（飞机不随地形 worldScale 缩放，这里 1:1）
        mTranslateX = _pos[0];
        mTranslateY = _pos[1];
        mTranslateZ = _pos[2];
        mScaleX = PLANE_SCALE; mScaleY = PLANE_SCALE; mScaleZ = PLANE_SCALE;
    }

    function _quatToAxisAngle(q, axisOut) {
        // 归一化保证 w∈[-1,1]
        var nq = quat.create(); quat.normalize(nq, q);
        var w = Math.max(-1, Math.min(1, nq[3]));
        var angle = 2 * Math.acos(w);
        var s = Math.sqrt(1 - w * w);
        if (s < 1e-5) { vec3.set(axisOut, 1, 0, 0); return 0; }
        vec3.set(axisOut, nq[0] / s, nq[1] / s, nq[2] / s);
        return angle;
    }

    // 第三人称相机：机位 = 飞机后上方，看向飞机前方一点。写入全局视图/投影矩阵。
    function _updateCameras() {
        var fwd = _rotByOrient(vec3.create(), FWD_LOCAL);
        var up = _rotByOrient(vec3.create(), UP_LOCAL);

        // 主视口相机
        var eye = vec3.create();
        vec3.scaleAndAdd(eye, _pos, fwd, -CAM_BACK);   // 后方
        vec3.scaleAndAdd(eye, eye, up, CAM_UP);        // 上方
        var center = vec3.create();
        vec3.scaleAndAdd(center, _pos, fwd, 10.0);     // 看向飞机前方一点
        mat4.lookAt(mViewMatrix, eye, center, up);
        mat4.copy(mVIMatrix, mViewMatrix);
        mat4.invert(mVIMatrix, mVIMatrix);

        // 上帝视角相机：固定【侧视角】跟拍（像教学视频那样）。相机站在飞机侧面，
        // 飞机在画面里朝【右】飞，机身侧面朝向我们；主相机视锥体拖在飞机身后（画面左侧）。
        // 做法：飞行方向水平投影为 fwdFlat，若把相机放在垂直于飞行方向的 sideDir 上，
        // 则飞行方向恰好映射到屏幕 +X(右)。sideDir = (-dz,0,dx) 是 fwdFlat 逆时针转 90°。
        var fwdFlat = vec3.fromValues(fwd[0], 0, fwd[2]);
        if (vec3.length(fwdFlat) < 1e-4) vec3.set(fwdFlat, 0, 0, -1); // 垂直飞行时兜底
        vec3.normalize(fwdFlat, fwdFlat);
        var worldUp = vec3.fromValues(0, 1, 0);
        var sideDir = vec3.fromValues(-fwdFlat[2], 0, fwdFlat[0]); // 垂直于飞行方向的侧向
        var godEye = vec3.create();
        vec3.scaleAndAdd(godEye, _pos, sideDir, GOD_BACK);   // 飞机侧面
        godEye[1] += GOD_UP;                                 // 略微抬高，俯视一点
        mat4.lookAt(mGodViewMatrix, godEye, _pos, worldUp);
        mat4.copy(mGodVIMatrix, mGodViewMatrix);
        mat4.invert(mGodVIMatrix, mGodVIMatrix);

        // ── 同步右窗口的教学叠加图标到本帧追尾相机体系 ──
        // 右窗口的飞机/地形已用上帝相机(mGodView/mGodProjection)绘制，但世界坐标轴、光源
        // 图标(用 mGodViewProjectMatrix)、主相机视锥体(用 mViewFrustumMvpMatrix)默认仍绑在
        // 矩阵教学用的旧上帝相机上，两套相机不一致 → 飞机相对坐标框/视锥看着方向错乱。
        // 这里把它们重算到当前追尾相机，图标就落在正确世界框里，视锥体从飞机机舱沿飞行方向张开。
        var godVP = mat4.create();
        mat4.multiply(godVP, mGodProjectionMatrix, mGodViewMatrix);
        // 世界坐标轴 + 光源图标：直接用追尾上帝相机的 VP
        mat4.copy(mGodViewProjectMatrix, godVP);
        // 主相机(机舱追尾视角)视锥体：视锥/相机UP 顶点构建于"默认主相机世界位姿"
        //（apex 在 (0,0,5) 看向原点、+Y 朝上），故其 model = inv(主相机视图) · V0，
        // 即把构建空间的默认相机搬到当前主相机位姿，再用上帝相机 VP 观察。
        var V0 = mat4.create();
        mat4.lookAt(V0, vec3.fromValues(0, 0, 5), vec3.fromValues(0, 0, 0), vec3.fromValues(0, 1, 0));
        var frustumModel = mat4.create();
        mat4.invert(frustumModel, mViewMatrix);
        mat4.multiply(frustumModel, frustumModel, V0);
        mat4.multiply(mViewFrustumMvpMatrix, godVP, frustumModel);
    }

    // 爆炸 billboard 在飞机坠毁位置绘制，由 learnOpenGLES 主循环通过 SpriteSheet.drawAt 完成。

    return {
        // 进入 demo：复位飞行状态、初始化地形流式（投影远裁剪面由 learnOpenGLES 设置）
        enter: function (gl) {
            _reset();
            _started = true;
            _keys = {};
            _hideCrashTip();
            App.InfiniteTerrain.setWorldScale(1.0);   // 飞机与地形 1:1 同一世界尺度
            App.InfiniteTerrain.setGroundY(0.0);
            // 空战要自然实体地形，不要 LOD demo 的线框/分级染色，也不要散布的球柱锥
            if (App.InfiniteTerrain.setLODWireframe) App.InfiniteTerrain.setLODWireframe(false);
            if (App.InfiniteTerrain.setLODColorByLevel) App.InfiniteTerrain.setLODColorByLevel(false);
            if (App.InfiniteTerrain.setLODShowShapes) App.InfiniteTerrain.setLODShowShapes(false);
            // 加大加载半径，让地形一直铺到远裁剪面(1000)处的地平线，远处不至于"空"
            if (App.InfiniteTerrain.setLODRadius) App.InfiniteTerrain.setLODRadius(6);
            // 天空改用渐变纯色（不带云）：带云 cubemap 在俯冲/大俯仰时会露出贴在下半球的云，
            // 渐变天空按视线仰角取色，低头永远是干净天空/地平线色。其它 demo 不受影响。
            var horizon = [0.62, 0.72, 0.82];
            if (App.SkyBox && App.SkyBox.setGradientMode) {
                App.SkyBox.setGradientMode(true, [0.20, 0.42, 0.82], horizon);
                horizon = App.SkyBox.getHorizonColor();
            }
            // 开启距离雾：远处地形随距离淡入【天空地平线色】，天地无缝衔接（俯仰时不再"脱离"）。
            // far(850) < 远裁剪面(1000)，地形在被裁掉前先融入天空。
            if (App.InfiniteTerrain.setFog) {
                App.InfiniteTerrain.setFogColor(horizon);
                App.InfiniteTerrain.setFogRange(250.0, 850.0);
                App.InfiniteTerrain.setFog(true, _pos);
            }
            App.InfiniteTerrain.initLOD(gl);
            App.InfiniteTerrain.updateLOD(gl, _pos[0], _pos[2]);
            // 开启云层：几百个 cloud.png billboard 铺在飞机上方的云层里，随飞行环绕平铺
            if (App.Cloud && App.Cloud.setEnabled) {
                App.Cloud.setEnabled(true);
                App.Cloud.update(_pos, 0);
            }
            // 开启尾焰：飞机尾部喷口的加力火焰拖尾
            if (App.Exhaust && App.Exhaust.setEnabled) App.Exhaust.setEnabled(true);
        },
        // 每帧：推进飞行 + 写全局飞机变换 + 覆盖相机矩阵
        update: function (gl, dt) {
            if (!_started) return;
            _update(gl, dt);
            _syncPlaneToGlobals();
            _updateCameras();
            // 雾以飞机(≈主相机)位置为中心，随飞行移动，远处地形持续融入天空
            if (App.InfiniteTerrain.setFog) App.InfiniteTerrain.setFog(true, _pos);
            // 云层跟随飞机 + 推进浮动动画
            if (App.Cloud && App.Cloud.update) App.Cloud.update(_pos, dt);
        },
        // 键盘：返回 true 表示本键被空战 demo 消费（拦截全局 WASD 平移）
        onKey: function (k, down) {
            if (k === 'shift') { _boost = down; return true; }
            if (k === 'w' || k === 'a' || k === 's' || k === 'd' || k === 'q' || k === 'e') {
                if (down) _keys[k] = true; else delete _keys[k];
                return true;
            }
            return false;
        },
        isStarted: function () { return _started; },
        isPlaneVisible: function () { return _alive; },   // 坠毁时藏飞机露爆炸
        isAlive: function () { return _alive; },
        getCrashPos: function () { return _pos; },        // 爆炸 billboard 世界中心
        // 当前舵面偏角(弧度)，供 Su-27 分部件铰链渲染：{elevator, aileron, rudder}
        getSurfaceDeflections: function () { return _surf; },
        leave: function () {
            _started = false; _keys = {}; _boost = false; _hideCrashTip();
            // 关闭距离雾、渐变天空和云层，恢复其它 demo 的带云 cubemap 天空盒
            if (App.InfiniteTerrain.setFog) App.InfiniteTerrain.setFog(false, null);
            if (App.SkyBox && App.SkyBox.setGradientMode) App.SkyBox.setGradientMode(false);
            if (App.Cloud && App.Cloud.setEnabled) App.Cloud.setEnabled(false);
            if (App.Exhaust && App.Exhaust.setEnabled) App.Exhaust.setEnabled(false);
        },
    };
})();
