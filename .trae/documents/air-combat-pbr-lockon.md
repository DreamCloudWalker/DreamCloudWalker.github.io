# 空战模拟：飞机 PBR 外观 + 皇牌空战式锁定/弹幕

## Context

`airCombatWebGPU.html`（代码在 `airCombat/lib/air/`）目前的问题：

1. **飞机外观**：所有非玻璃部件共用一个 `standard()` 材质，只采一张漫反射图集（`texture/Su-27_diffuse.png`），无 normal map、无清漆、无金属度变化；`texture/Su-27_normal.png` 存在但没用上。更要紧的是 **飞行员 `Pilot01` 与弹射座椅 `Eject_Seat01` 的 UV 是 0..1 全幅（为各自的贴图 `Su-27_pilot.png` / `Su-27_ejectseat.png` 制作），现在却套着机身图集** —— 这是"UV 没对齐"的一个实锤。引擎本身已有真 IBL（`airCombat/lib/sky/Environment.js` 装 `hookEnvSpecular/hookEnvDiffuse`，预过滤 env cube + SH9）和 `perturbNormalByMap`（`engine/render/wgsl/common.js`），只是飞机材质没去用。
2. **战斗观感**：没有锁定反馈；导弹只按"锥内最近"挑目标（`_pickTarget`，dot>0.45 ≈ 63° 半角）；地面高机瞄准用的是**当前真实速度**算提前量 + 极小散布，命中率偏高；曳光偏细偏暗，追尾相机几乎顺着弹道看，机炮子弹被透视压成几个像素。

用户确认：敌人**只有**岛上 12 辆地面防空车（不加敌方战机）；**操作键位不变**（W/S 俯仰、A/D 滚转、Q/E 偏航、Shift 加力）；武器规则**机炮与导弹都放宽**。

目标：飞机有真实 PBR 质感；机头前方扇形锥内的敌人出现红框并可锁定，导弹必定追踪锁定目标；敌方高机打不准但弹幕密集好看；己方机炮曳光清晰可见。

## 1. 飞机 PBR（`airCombat/lib/air/Flight.js` + `AirApp.js`）

- `AirApp.js`：在 `MODEL_URL/TEX_URL` 旁按 `new URL('../../../texture/…', import.meta.url)` 再加 `Su-27_normal.png`（`{ srgb:false }`）、`Su-27_pilot.png`、`Su-27_ejectseat.png`，以对象传给 `flight.load(objURL, { diffuse, normal, pilot, seat })`（沿用现有"按模块位置解析 URL"的约定，不写裸相对串）。
- `Flight.load()`：材质按 `part.material`（OBJ 的 `usemtl`，比 `part.object` 可靠）分派 —— `/pilot$/i` → pilot 材质、`/seat$/i` → seat 材质、`/glass/i` → glass、其余 → body。铰链（`HINGE_X/HINGE_Y`）与弹射件（`EJECT`）逻辑不动。
- body 材质改用 `physical()`（`../materials/Materials.js`），新增 `planeNormal` 贴图 + `albedoBoost` / `normalScale` 两个 uniform：

  ```wgsl
  let c  = textureSample( planeMap, smpAnisoRepeat, in.uv );
  let nm = textureSample( planeNormal, smpAnisoRepeat, in.uv ).xyz * 2.0 - 1.0;
  nm = vec3f( nm.xy * mat.normalScale, nm.z );
  let lum = dot( c.rgb, vec3f( 0.2126, 0.7152, 0.0722 ) );
  s.albedo = c.rgb * mat.color * mat.albedoBoost;
  s.normal = perturbNormalByMap( in.P, in.N, in.uv, nm );
  s.roughness = clamp( mat.roughness + ( 0.16 - lum ) * 0.55, 0.16, 0.9 );
  s.ao = mix( 0.7, 1.0, smoothstep( 0.015, 0.14, lum ) );
  ```
  参数起步值：`roughness 0.5`、`metalness 0.25`（有 IBL 后金属度不再只会变黑）、`clearcoat 0.55 / clearcoatRoughness 0.14`、`envMapIntensity 1.15`、`albedoBoost 1.85`（保留原补偿，改成 uniform 便于调）。`physical()` 的 prelude 已写 `s.clearcoat/clearcoatRoughness/specularIntensity/envIntensity`，surface 里不要重复赋值。
- pilot / seat：`standard()` + 各自贴图（roughness 0.85 / 0.6，metalness 0 / 0.3，albedo ×1.3）。
- glass：`physical({ color:0x0b1218, roughness:0.04, clearcoat:1, clearcoatRoughness:0.03, opacity:0.5, transparent:true, envMapIntensity:1.5 })`。
- 坑：surface 片段里 `textureSample` 必须在无分支的 uniform 控制流中；导数 TBN 天然支持镜像 UV 岛，不需要切线属性；normal map 绿通道方向用 `?nmFlip` 做一次 A/B（用漫反射亮度梯度做过相关性检验，结论是**默认不翻转**）；若清漆+IBL 把迷彩洗白，先降 `albedoBoost` 到 ~1.55、`clearcoat` 到 0.35。

## 2. 锁定系统 + 红框 HUD

- `Weapons.js`：新增 `this.lock = { target, t, locked, dist, acquire: cos(12°), keep: cos(17°), range: 2600, keepRange: 3000, need: 0.35, grace: 0.45 }` 与 `_updateLock(dt)`，在 `update()` 最前面调用（先于 `_updateGuns`）。对每辆 `alive` 车算方向与距离：锥内（`dot > acquire`、`d < range`）为候选，打分 `dot − d*1e-5`，当前目标 `+0.02` 粘性；同一目标累计 `t >= need` 才置 `locked`；目标离开 `keep` 锥/超出 `keepRange` 且超过 `grace` 秒才丢弃。
- 同时算出"扇形面内全部目标"列表 `this.lock.inCone`（供 HUD 画多个红框）。
- `_spawnMissile()`：`m.target = this.lock.target || this._pickTarget(p, dir)`（保留旧兜底，没锁也能打）。导弹手感同步加强：`speed0 90→150`、`speed1 420→560`、转向 `3.2→4.6`/s、`life 9→12`、近炸 `13→16` m。
- `AirApp.js`：新增 `_updateLockHUD()`，在 `_frame` 里 `weapons.update()` 之后**每帧**调用（不能塞进 10 Hz 的 `_updateHUD`）。投影自己算，不依赖 `camera.matrixWorldInverse`（`lookAt()` 是先 `updateWorldMatrix` 再改 quaternion，矩阵是旧的）：
  ```js
  _v.copy( t.pos ); _v.y += 1.2;
  _v.sub( cam.position ).applyQuaternion( _q.copy( cam.quaternion ).invert() );
  if ( _v.z > -1 ) { hide; return; }
  const dist = - _v.z, f = 1 / Math.tan( fovRad / 2 ) / cam.zoom;
  const W = dom.clientWidth, H = dom.clientHeight;
  sx = ( _v.x * f / cam.aspect / dist * 0.5 + 0.5 ) * W;
  sy = ( 0.5 - _v.y * f / dist * 0.5 ) * H;
  size = clamp( ( 7.5 / dist ) * ( H / ( 2 * Math.tan( fovRad / 2 ) ) ), 28, 180 );
  ```
  用 CSS 像素（`engine.domElement.clientWidth/Height`），与内部 renderScale 无关；每帧只写 `transform`，`width/height` 仅在取整值变化时写；距离文字降到 10 Hz。
- 顺带把 `#reticle` 从写死的 50%/50% 改成跟随真实炮线（投影 `flight.position + fwd*600`）：相机在机体 (0,8,34)、注视 (0,0,−42)，视线下俯 6°，炮线其实在屏幕中心上方约 100 px —— 这是"打不准/手感差"的直接原因。
- `airCombatWebGPU.html`：加 `#locks` 容器（12 个 `.lockbox` 子元素由 JS 建）+ `#lockcone`（机头锁定锥的淡圆环）。CSS：红框 `border:2px solid rgba(255,64,48,.95)` + 内外发光 + `::before/::after` 四角；`.seek` 虚线半透明、`.locked` 脉冲动画并显示距离。

## 3. 敌方精度 + 防空炮弹幕

- `GroundForces.js` `TYPES[].aa`：interval `0.085/0.10/0.075/0.095 → 0.055/0.062/0.050/0.058`；burst `5/4/6/5 → 9/8/10/9`；spread `→ 0.019/0.022/0.020/0.019`；dmg `0.42/0.36/0.34/0.40 → 0.24/0.21/0.20/0.23`；新增 `aimErr: 0.018`、`leadErr: 0.28`。
- `_makeVehicle` 增 `estVel / estT / errYaw / errElev`；`_aim()` ① 速度估计每 0.5~1.0 s 刷新一次并带 ±`leadErr` 比例误差（提前量改用 `estVel`，不再用真速度）；② 每次点射开火瞬间采样 `errYaw/errElev = (rand−0.5)*2*aimErr` 叠加到 `wantYaw/wantElev`，点射结束清零 —— 弹幕会"围着你走"而不是发发命中。
- `Weapons.js`：`spawnAA(from, dir, speed, dmg, len = 30, rgb = [3.1,1.15,0.32], fuse)`，`life` 改用 `fuse`（时间引信）；`_updateBullets` 里 `owner==='aa'` 且 `life<=0` 时先 `this.fx.flak(b.p, 1)` 再移除（空爆）；AA 曳光基础宽 `0.45→0.6`、随距离增长 `0.0013→0.0022`；`TracerRenderer` capacity `1024→2048`。
- `FX.js`：新增独立 `this.flak = new GlowPool({ scene, count: 300, blending: 'normal', label: 'flak', sort: true })` + `flak(pos, scale)`（1 颗加法亮核走 `sparks`，2 团黑烟走 `flak` 池，寿命 1.4~2.2 s），并在 `FX.update()` 里补 `this.flak.update(dt, camera)`；发射端限流 ≤12/s。**绝不复用 `Fireball`**（单实例，高频调用会被反复重置到第 0 帧）。

## 4. 己方机炮曳光

- `Weapons._spawnCannonRound`：`len 16→46`、`width 0.26→0.42`、`rgb [3.4,2.5,1.25]→[5.2,3.9,1.9]`，`fx.muzzleFlash` scale `0.9→1.35`。
- `_updateBullets`：`owner==='plane'` 宽度随距离增长 `0.0010→0.0024`；并对每发**追加一个头部亮块** `tr.add(b.p, b.p − v̂*2.0, rgb*1.3, width*2.2, camPos)` —— 追尾视角下光条被透视压扁，头部亮块才是"看得清"的关键。

## 5. 武器放宽（同步所有重复处）

- `Weapons.js`：`cannon { max: 100→200, ammo: 200, coolTime: 10→6 }`（30 发/秒 → 约 6.7 s 连射）；`missile { max: 2→4, ammo: 4, coolTime: 20→12 }`；提示字符串 `'机炮过热 · 冷却 10 秒'` / `'导弹挂架复位 · 冷却 20 秒'` 改成用 `coolTime` 拼。
- `airCombatWebGPU.html`：`#keys .sub` 文案、`#gunN` / `#mslN` 初值（"100" / "2"）。
- `blog/airCombat.md`：操作/冷却表、导弹参数（3.2 rad/s / 9 秒 → 4.6 / 12）。

## 验证

用 headless Edge + playwright-core 起真实页面（可拿到 WebGPU adapter），读 `window.__airApp`：

1. `app.flight.parts.map(p => [p.userData.object, p.material.name])` 出现 body / pilot / seat / glass 四种材质。
2. 近机位截图 + `?nmFlip` A/B：铆钉/蒙皮线凹凸方向一致、迷彩没被清漆洗白。
3. 把飞机摆到正对某辆车并步进 40 帧：断言 `app.weapons.lock.target === 该车 && locked === true`，`#lockbox` 的 `getBoundingClientRect()` 与手算投影一致；目标在身后时断言隐藏；`#reticle` 落在炮线上。
4. 置 `input.missile = true` 步进：断言 `missiles[0].target === lock.target`，命中后该车 `hp` 下降。
5. 平飞 14 s 与加力 14 s 各测一次 `flight.hp` 损失（目标 ≤15，现为 25~35）；读 `bullets.filter(b => b.owner==='aa').length`、`fx.flak.live`，确认无 NaN。
6. 断言 `cannon.max===200 / coolTime===6`、`missile.max===4 / coolTime===12`，按住机炮 8 s 看 `#gunN` 文案与冷却条。
7. 1280×720 读 `#fps`，相对改动前掉帧不超过 5 fps。

## 风险

- `Su_27__Su_27_Flankerplane` 部件（舵面/发动机/座舱盖框）的 UV 原本为 `Su-27_Flanker_P01.png`（仓库里没有）制作，是否与现有图集同布局未证实 —— 若验证 2 发现某个部件贴图错位，退路是给该部件换成纯色迷彩（参考 `GroundForces._paintMaterial` 的世界空间 triplanar 做法）。
- 清漆 + IBL 过强会洗白迷彩；`s.ao` 压低会同时压掉清漆反射。
- 弹幕加密后 `sparks`(320) / `smoke`(520) 可能被空爆 + 地面弹着打满，所以空爆走独立池并限流。
- 新增 uniform/贴图会让 `precompile` 多编译几条管线，注意首次加载时间。
