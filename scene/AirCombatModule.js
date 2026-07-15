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

    // ══ 弹射逃生动画状态 ══════════════════════════════════════════════════
    // 触发：预测飞机按当前姿态/速度 ~3 秒内会撞地(下降 + 低空) → 进入 'ejecting'，
    // 飞机失控自动执行序列；序列内部时间线(全部压在 EJECT_RISE_T=3 秒内)：
    //   t=0        锁操纵、相机开始转向对准座舱；座舱盖玻璃向上后掀飞。
    //   t≈0.25     座椅+飞行员底部喷火、沿世界上方弹射(初速大、受重力减速)。
    //   t=3.0      座椅+飞行员到最高点；飞机同时坠地 → 触发爆炸精灵。
    //   t>3.0      飞行员与座椅分离：飞行员开伞缓降，座椅继续坠落淡出。
    var _phase = 'fly';              // 'fly' | 'ejecting' | 'chute'
    var _ejT = 0;                    // 弹射序列计时(秒)
    var EJECT_PREDICT_T = 3.0;       // 预测撞地时间阈值(秒)
    // 两段式时间线(顺序执行)：
    //   [0, CANOPY_PHASE_T]           座舱盖弹飞段：相机怼近座舱，只掀座舱盖，飞机仍平飞。
    //   [CANOPY_PHASE_T, +EJECT_RISE_T] 弹射段：座椅+飞行员点火弹射升到最高点(3秒)，
    //                                  飞机在这 3 秒内俯冲下坠，段末坠地爆炸、开伞。
    var CANOPY_PHASE_T = 1.5;        // 座舱盖弹飞段时长(秒)
    var EJECT_RISE_T = 3.0;          // 弹射段：座椅升到最高点的时长(=飞机坠地时长)
    var GRAVITY = 9.8;               // 重力加速度(世界单位/秒²)

    // 弹射瞬间快照(世界空间)：机身位姿 + 各弹射件的世界初始位置/朝向
    var _ejPlanePos = vec3.create();     // 弹射瞬间飞机世界位置
    var _ejPlaneQuat = quat.create();    // 弹射瞬间飞机朝向
    var _ejUp = vec3.create();           // 弹射瞬间机体上方(世界) → 座椅初速方向
    var _ejFwd = vec3.create();          // 弹射瞬间机体前方(世界)
    // 运行期世界状态：座舱盖 / 座椅 / 飞行员各自的位置、速度、朝向
    var _canopy = { pos: vec3.create(), vel: vec3.create(), spin: 0 };
    var _seat   = { pos: vec3.create(), vel: vec3.create(), spin: 0 };
    var _pilot  = { pos: vec3.create(), vel: vec3.create() };
    var _planeCrashed = false;       // 飞机是否已坠地(触发爆炸)
    var _chuteOpen = false;          // 降落伞是否展开
    var _seatFalling = false;        // 座椅是否已与飞行员分离进入坠落
    var _camDist = CAM_BACK;         // 弹射后相机拉远的当前距离(平滑增长)
    var _ejRespawnT = 0;             // 开伞后重生计时
    var _ejCamCenter = vec3.create();// 弹射相机注视点(平滑)
    var _ejCamInited = false;        // 弹射相机注视点是否已初始化
    var EJECT_CAM_CLOSE_DIST = 9.0;  // 座舱盖弹飞段的相机近景距离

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
        _phase = 'fly';
        _ejT = 0;
        _planeCrashed = false;
        _chuteOpen = false;
        _seatFalling = false;
        _camDist = CAM_BACK;
        _ejCamInited = false;
        if (App.Parachute && App.Parachute.setEnabled) App.Parachute.setEnabled(false);
    }

    // 每帧推进飞行（dt 秒）。返回当前飞机世界位置供相机/地形流式用。
    function _update(gl, dt) {
        dt = Math.min(dt || 0.016, 0.05);

        // 弹射逃生序列：飞机失控，运行独立的世界空间动画
        if (_phase === 'ejecting' || _phase === 'chute') {
            _updateEject(gl, dt);
            return;
        }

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

        // 弹射预测：飞机正在下降(fwd.y<0)且按当前速度约 EJECT_PREDICT_T 秒内触地 →
        // 触发弹射逃生。离地余量 = 当前高度 - 地面；下降率 = -fwd.y * 速度。
        var clearance = _pos[1] - groundWorld;
        var descentRate = -fwd[1] * spd;          // >0 表示正在下降
        if (descentRate > 0.5 && clearance / descentRate <= EJECT_PREDICT_T && clearance > 1.5) {
            _startEject(fwd, up);
            return _pos;
        }

        // 已经贴地(极端情况：水平撞山)也直接弹射
        if (_pos[1] <= groundWorld + 1.5) {
            _startEject(fwd, up);
            return _pos;
        }

        // 流式地形跟随飞机
        App.InfiniteTerrain.updateLOD(gl, _pos[0], _pos[2]);
    }

    // 把弹射件的模型局部中心换算到世界坐标：world = planePos + q·(localCenter·scale)
    function _partWorldFromLocal(localCenter, planePos, planeQuat, out) {
        var v = vec3.fromValues(
            localCenter[0] * PLANE_SCALE,
            localCenter[1] * PLANE_SCALE,
            localCenter[2] * PLANE_SCALE);
        vec3.transformQuat(v, v, planeQuat);
        vec3.add(out, planePos, v);
        return out;
    }

    // 进入弹射逃生序列：快照飞机位姿，初始化座舱盖/座椅/飞行员的世界初始位置与速度。
    function _startEject(fwd, up) {
        if (_phase !== 'fly') return;
        _phase = 'ejecting';
        _ejT = 0;
        _planeCrashed = false;
        _chuteOpen = false;
        _seatFalling = false;
        _camDist = EJECT_CAM_CLOSE_DIST;   // 开局怼近座舱
        _ejCamInited = false;              // 相机注视点待初始化到座舱
        _alive = true;           // 飞机此刻还在(未坠地)，正常绘制机身

        vec3.copy(_ejPlanePos, _pos);
        quat.copy(_ejPlaneQuat, _orient);
        vec3.copy(_ejUp, up);
        vec3.copy(_ejFwd, fwd);

        // 各弹射件世界初始位置 = 它们此刻在机身上的位置
        var cC = su27EjectPartCenter && su27EjectPartCenter('canopy');
        var cS = su27EjectPartCenter && su27EjectPartCenter('seat');
        var cP = su27EjectPartCenter && su27EjectPartCenter('pilot');
        // 找不到部件时用座舱大致位置兜底(模型局部 z≈-0.7 上方)
        var fallback = [0, 0.06, -0.68];
        _partWorldFromLocal(cC || fallback, _ejPlanePos, _ejPlaneQuat, _canopy.pos);
        _partWorldFromLocal(cS || fallback, _ejPlanePos, _ejPlaneQuat, _seat.pos);
        _partWorldFromLocal(cP || fallback, _ejPlanePos, _ejPlaneQuat, _pilot.pos);
        vec3.set(_canopy.vel, 0, 0, 0);
        vec3.set(_seat.vel, 0, 0, 0);
        vec3.set(_pilot.vel, 0, 0, 0);
        _canopy.spin = 0; _seat.spin = 0;

        _showEjectTip('弹射逃生！');
        if (App.SpriteSheet) { App.SpriteSheet.setFps(30); App.SpriteSheet.setPlaying(true); App.SpriteSheet.setFrame(0); }
    }

    // 弹射序列每帧推进(世界空间物理)。两段式：先座舱盖弹飞(CANOPY_PHASE_T)，再座椅弹射(EJECT_RISE_T)。
    function _updateEject(gl, dt) {
        _ejT += dt;
        var inCanopyPhase = _ejT < CANOPY_PHASE_T;    // 第1段：只掀座舱盖
        var ejT2 = _ejT - CANOPY_PHASE_T;             // 第2段(弹射)内的局部计时

        // ── 飞机运动 ──
        // 第1段：保持弹射瞬间姿态平飞(不下坠)，让镜头安心看座舱盖弹出。
        // 第2段：开始俯冲下坠，历时 EJECT_RISE_T 触地爆炸(与座椅升顶同步)。
        if (!_planeCrashed) {
            vec3.scaleAndAdd(_pos, _pos, _ejFwd, _speed * dt);
            if (!inCanopyPhase) {
                _pos[1] -= 0.5 * GRAVITY * dt * ejT2;   // 第2段逐渐加速下沉
                var ws = App.InfiniteTerrain.getWorldScale() || 1.0;
                var groundWorld = App.InfiniteTerrain.getHeight(_pos[0], _pos[2]) / ws;
                if (ejT2 >= EJECT_RISE_T || _pos[1] <= groundWorld + 1.0) {
                    _pos[1] = groundWorld + 1.0;
                    _planeCrashed = true;
                    _alive = false;      // 机身隐藏，露出爆炸精灵
                    if (App.SpriteSheet) { App.SpriteSheet.setPlaying(true); App.SpriteSheet.setFrame(0); }
                }
            }
        }

        // ── 座舱盖：第1段一开始就掀飞。关键：继承飞机前进速度(_ejFwd*_speed)，
        // 再叠加彈射相对速度(上方 + 相对机身略微后掠)，于是座舱盖跟着飞机往前走、
        // 只是浮在座舱上方偏后一点，不会被还在前飞的飞机瞬间甩开(符合物理)。
        var cv = _canopy.vel;
        if (vec3.length(cv) < 1e-4 && _ejT < dt * 2) {
            vec3.scaleAndAdd(cv, cv, _ejFwd, _speed);   // 继承载机前速
            vec3.scaleAndAdd(cv, cv, _ejUp, 12.0);      // 向上弹出
            vec3.scaleAndAdd(cv, cv, _ejFwd, -5.0);     // 相对机身略微后掠(落到座舱后上方)
        }
        cv[1] -= GRAVITY * dt;
        vec3.scaleAndAdd(_canopy.pos, _canopy.pos, cv, dt);
        _canopy.spin += 5.0 * dt;

        // ── 座椅+飞行员：第2段(座舱盖弹飞后)才点火弹射，沿世界正上方为主 ──
        if (inCanopyPhase) {
            // 第1段：座椅/飞行员仍在座舱里，跟随飞机移动(它们此时作为机身部件绘制)，
            // 保持世界位置与当前机身座舱一致，便于第2段从正确位置弹出。
            var cS = su27EjectPartCenter && su27EjectPartCenter('seat');
            var cP = su27EjectPartCenter && su27EjectPartCenter('pilot');
            var fb = [0, 0.06, -0.68];
            _partWorldFromLocal(cS || fb, _pos, _orient, _seat.pos);
            _partWorldFromLocal(cP || fb, _pos, _orient, _pilot.pos);
        } else if (!_seatFalling) {
            if (vec3.length(_seat.vel) < 1e-4) {
                // 竖直分量设计成 EJECT_RISE_T 时恰好到最高点：v0 = g * riseTime
                var v0 = GRAVITY * EJECT_RISE_T;
                var dir = vec3.fromValues(0, 1, 0);
                vec3.scaleAndAdd(dir, dir, _ejUp, 0.3);
                vec3.scaleAndAdd(dir, dir, _ejFwd, -0.15);
                vec3.normalize(dir, dir);
                vec3.scale(_seat.vel, dir, v0);
                // 继承载机前进速度，座椅/飞行员随飞机一起向前(不被甩到后面)
                vec3.scaleAndAdd(_seat.vel, _seat.vel, _ejFwd, _speed);
                vec3.copy(_pilot.vel, _seat.vel);
            }
            // 座椅与飞行员同步上升(受重力)
            _seat.vel[1] -= GRAVITY * dt;
            vec3.scaleAndAdd(_seat.pos, _seat.pos, _seat.vel, dt);
            _pilot.vel[1] -= GRAVITY * dt;
            vec3.scaleAndAdd(_pilot.pos, _pilot.pos, _pilot.vel, dt);
            _seat.spin += 3.0 * dt;

            // 座椅喷火：底部沿速度反方向喷(参考尾焰)，弹射上升前 60% 时段喷火
            if (App.Exhaust && App.Exhaust.emitAt && ejT2 < EJECT_RISE_T * 0.6) {
                var vdir = vec3.create();
                vec3.normalize(vdir, _seat.vel);
                App.Exhaust.emitAt(dt, _seat.pos, vdir, 80);
            }

            // 到达最高点(速度转负) → 飞行员与座椅分离，开伞
            if (_seat.vel[1] <= 0 && ejT2 >= EJECT_RISE_T * 0.9) {
                _seatFalling = true;
                _chuteOpen = true;
                _phase = 'chute';
                _pilot.vel[1] = -2.0;
                _pilot.vel[0] *= 0.3; _pilot.vel[2] *= 0.3;
                _showEjectTip('降落伞展开');
                if (App.Parachute && App.Parachute.setEnabled) App.Parachute.setEnabled(true);
            }
        }

        // ── 开伞后：飞行员缓降(伞提供阻力，末速很小)，座椅自由坠落 ──
        if (_phase === 'chute') {
            // 飞行员：目标缓降速度 ~ -2.5，指数逼近(伞的阻力)
            var target = -2.5;
            _pilot.vel[1] += (target - _pilot.vel[1]) * Math.min(1, 3.0 * dt);
            _pilot.vel[0] *= (1 - Math.min(1, 1.5 * dt));
            _pilot.vel[2] *= (1 - Math.min(1, 1.5 * dt));
            vec3.scaleAndAdd(_pilot.pos, _pilot.pos, _pilot.vel, dt);
            // 落地夹紧
            var wsP = App.InfiniteTerrain.getWorldScale() || 1.0;
            var gP = App.InfiniteTerrain.getHeight(_pilot.pos[0], _pilot.pos[2]) / wsP;
            if (_pilot.pos[1] < gP + 1.2) _pilot.pos[1] = gP + 1.2;

            // 座椅：继续自由落体
            _seat.vel[1] -= GRAVITY * dt;
            vec3.scaleAndAdd(_seat.pos, _seat.pos, _seat.vel, dt);
            _seat.spin += 4.0 * dt;
            var gS = App.InfiniteTerrain.getHeight(_seat.pos[0], _seat.pos[2]) / wsP;
            if (_seat.pos[1] < gS + 0.5) _seat.pos[1] = gS + 0.5;

            // 降落伞鼓起动画推进
            if (App.Parachute && App.Parachute.update) App.Parachute.update(dt);
        }

        // 座舱盖落地夹紧
        var wsC = App.InfiniteTerrain.getWorldScale() || 1.0;
        var gC = App.InfiniteTerrain.getHeight(_canopy.pos[0], _canopy.pos[2]) / wsC;
        if (_canopy.pos[1] < gC + 0.3) _canopy.pos[1] = gC + 0.3;

        // 尾焰推进(飞机已停发，仅余焰淡出)
        if (App.Exhaust && App.Exhaust.isEnabled()) App.Exhaust.update(dt, { alive: false });

        // 地形跟随(用飞行员位置，保证镜头处地形已加载)
        App.InfiniteTerrain.updateLOD(gl, _pilot.pos[0], _pilot.pos[2]);

        // 重生：开伞缓降足够久(飞行员接近落地)后，复位重新开始
        if (_phase === 'chute') {
            var wsR = App.InfiniteTerrain.getWorldScale() || 1.0;
            var gR = App.InfiniteTerrain.getHeight(_pilot.pos[0], _pilot.pos[2]) / wsR;
            _ejRespawnT = (_ejRespawnT || 0) + dt;
            // 飞行员落地 或 开伞后超过 8 秒 → 复位
            if ((_pilot.pos[1] <= gR + 1.3 && _ejRespawnT > 1.5) || _ejRespawnT > 8.0) {
                _ejRespawnT = 0;
                _reset();
                _hideCrashTip();
            }
        }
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

    function _showEjectTip(msg) {
        var el = document.getElementById('id_aircombat_tip');
        if (el) { el.innerHTML = msg; el.style.display = 'block'; }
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
    function _updateCameras(dt) {
        // 弹射期专用相机：先怼近座舱看座舱盖弹出，再拉远框住飞行员/座椅/坠机点
        if (_phase === 'ejecting' || _phase === 'chute') {
            _updateEjectCamera(dt);
            return;
        }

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

    // 弹射相机：分两段(与动画两段对齐)。
    //   第1段(t<CANOPY_PHASE_T)：怼近座舱盖，看它弹出；注视点=座舱盖，距离=近景。
    //   第2段：注视点平滑过渡到"飞行员/座椅/坠机点包围盒中心"，相机拉远到能框住整体的距离。
    function _updateEjectCamera(dt) {
        dt = dt || 0.016;
        // 关注点集合(第2段用)
        var pts = [_pilot.pos, _seat.pos, _pos];
        var mn = vec3.fromValues(Infinity, Infinity, Infinity);
        var mx = vec3.fromValues(-Infinity, -Infinity, -Infinity);
        for (var i = 0; i < pts.length; i++) {
            for (var a = 0; a < 3; a++) {
                if (pts[i][a] < mn[a]) mn[a] = pts[i][a];
                if (pts[i][a] > mx[a]) mx[a] = pts[i][a];
            }
        }
        var boxCenter = vec3.create();
        vec3.add(boxCenter, mn, mx); vec3.scale(boxCenter, boxCenter, 0.5);
        var radius = vec3.distance(mn, mx) * 0.5 + 6.0;

        // 目标注视点 & 目标距离，按阶段选择
        var targetCenter = vec3.create();
        var targetDist;
        var halfFov = mHalfFov || (Math.PI / 6);
        var inClose = _ejT < CANOPY_PHASE_T;
        if (inClose) {
            // 第1段：跟着飞机座舱附近，同时把弹出的座舱盖收进画面。
            // 注视点取【座舱(座椅位置，随飞机前移) 与 座舱盖】的中点，两者都在框内。
            vec3.add(targetCenter, _seat.pos, _canopy.pos);
            vec3.scale(targetCenter, targetCenter, 0.5);
            targetDist = EJECT_CAM_CLOSE_DIST;
        } else {
            // 第2段：框住整体
            vec3.copy(targetCenter, boxCenter);
            targetDist = radius / Math.max(0.1, Math.sin(halfFov)) + 8.0;
        }

        // 注视点平滑跟随(第1段瞬间对准座舱，之后缓动)
        if (!_ejCamInited) { vec3.copy(_ejCamCenter, targetCenter); _ejCamInited = true; }
        var cLerp = inClose ? 0.25 : 0.06;
        vec3.lerp(_ejCamCenter, _ejCamCenter, targetCenter, cLerp);

        // 距离平滑逼近目标(第2段慢速拉远，营造缓缓推远)
        var dLerp = inClose ? 0.2 : 0.05;
        _camDist += (targetDist - _camDist) * dLerp;
        var center = _ejCamCenter;

        // 相机方向：弹射瞬间前向的水平【侧后上方】，稳定观察，看向注视点
        var fwdFlat = vec3.fromValues(_ejFwd[0], 0, _ejFwd[2]);
        if (vec3.length(fwdFlat) < 1e-4) vec3.set(fwdFlat, 0, 0, -1);
        vec3.normalize(fwdFlat, fwdFlat);
        var side = vec3.fromValues(-fwdFlat[2], 0, fwdFlat[0]);
        var viewDir = vec3.create();
        vec3.scaleAndAdd(viewDir, viewDir, fwdFlat, -0.5);   // 后方
        vec3.scaleAndAdd(viewDir, viewDir, side, 0.7);       // 侧方
        viewDir[1] = 0.5;                                    // 抬高
        vec3.normalize(viewDir, viewDir);

        var worldUp = vec3.fromValues(0, 1, 0);
        var eye = vec3.create();
        vec3.scaleAndAdd(eye, center, viewDir, _camDist);

        // 主视口相机
        mat4.lookAt(mViewMatrix, eye, center, worldUp);
        mat4.copy(mVIMatrix, mViewMatrix);
        mat4.invert(mVIMatrix, mVIMatrix);

        // 上帝视角(右窗口)：从更高更远的斜上方俯视同一中心
        var godEye = vec3.create();
        vec3.scaleAndAdd(godEye, center, viewDir, _camDist * 1.6);
        godEye[1] += _camDist * 0.5;
        mat4.lookAt(mGodViewMatrix, godEye, center, worldUp);
        mat4.copy(mGodVIMatrix, mGodViewMatrix);
        mat4.invert(mGodVIMatrix, mGodVIMatrix);

        // 同步右窗口教学叠加(与正常追尾一致处理)
        var godVP = mat4.create();
        mat4.multiply(godVP, mGodProjectionMatrix, mGodViewMatrix);
        mat4.copy(mGodViewProjectMatrix, godVP);
        var V0 = mat4.create();
        mat4.lookAt(V0, vec3.fromValues(0, 0, 5), vec3.fromValues(0, 0, 0), vec3.fromValues(0, 1, 0));
        var frustumModel = mat4.create();
        mat4.invert(frustumModel, mViewMatrix);
        mat4.multiply(frustumModel, frustumModel, V0);
        mat4.multiply(mViewFrustumMvpMatrix, godVP, frustumModel);
    }

    // 计算某弹射件的世界模型矩阵：world = T(worldPos) · R(spin,axis) · Rq(弹射瞬间机体朝向)
    //   · S(scale) · T(-localCenter)。使部件绕自身中心自转并保持相对机体的姿态。
    function _ejectPartMatrix(worldPos, spin, spinAxis, localCenter) {
        var m = mat4.create();
        mat4.translate(m, m, worldPos);
        if (spin) mat4.rotate(m, m, spin, spinAxis || [1, 0, 0]);
        // 弹射瞬间机体朝向
        var rq = mat4.create();
        mat4.fromQuat(rq, _ejPlaneQuat);
        mat4.multiply(m, m, rq);
        mat4.scale(m, m, [PLANE_SCALE, PLANE_SCALE, PLANE_SCALE]);
        mat4.translate(m, m, [-localCenter[0], -localCenter[1], -localCenter[2]]);
        return m;
    }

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
            _updateCameras(dt);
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

        // ── 弹射逃生：供 learnOpenGLES 渲染分部件用 ──
        isEjecting: function () { return _phase === 'ejecting' || _phase === 'chute'; },
        // 某弹射件(canopy/seat/pilot)当前的世界模型矩阵；未弹射或该件仍随机身时返回 null。
        // localCenter 由渲染侧从该部件包围盒中心传入(模型局部坐标)。
        getEjectPartMatrix: function (ejectType, localCenter) {
            if (_phase !== 'ejecting' && _phase !== 'chute') return null;
            if (ejectType === 'canopy') {
                // 座舱盖从第1段就脱离
                return _ejectPartMatrix(_canopy.pos, _canopy.spin, [1, 0.3, 0], localCenter);
            }
            // 座椅/飞行员在座舱盖弹飞段仍在机舱里(随机身画)，返回 null 让其走机身路径
            if (_ejT < CANOPY_PHASE_T) return null;
            if (ejectType === 'seat') {
                return _ejectPartMatrix(_seat.pos, _seat.spin, [1, 0, 0.2], localCenter);
            }
            if (ejectType === 'pilot') {
                // 飞行员开伞后不自转，保持直立
                return _ejectPartMatrix(_pilot.pos, 0, [1, 0, 0], localCenter);
            }
            return null;
        },
        // 机身固定件在弹射期是否还要画(飞机坠地爆炸后隐藏)
        isPlaneBodyVisible: function () {
            if (_phase === 'fly') return _alive;
            return !_planeCrashed;   // 弹射中、未坠地前机身继续显示
        },
        // 降落伞是否展开 + 飞行员世界位置(供伞模块定位)
        isChuteOpen: function () { return _chuteOpen; },
        getPilotPos: function () { return _pilot.pos; },
        getEjectPhase: function () { return _phase; },

        leave: function () {
            _started = false; _keys = {}; _boost = false; _hideCrashTip();
            // 关闭距离雾、渐变天空和云层，恢复其它 demo 的带云 cubemap 天空盒
            if (App.InfiniteTerrain.setFog) App.InfiniteTerrain.setFog(false, null);
            if (App.SkyBox && App.SkyBox.setGradientMode) App.SkyBox.setGradientMode(false);
            if (App.Cloud && App.Cloud.setEnabled) App.Cloud.setEnabled(false);
            if (App.Exhaust && App.Exhaust.setEnabled) App.Exhaust.setEnabled(false);
            if (App.Parachute && App.Parachute.setEnabled) App.Parachute.setEnabled(false);
        },
    };
})();
