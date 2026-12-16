// 空战飞行模型 + 追尾/弹射相机 + Su-27 装配（舵面铰链、弹射座舱盖/座椅/飞行员）。
//
// 坐标约定沿用飞机模型：机头 -Z、上方 +Y、右翼 +X（/model/Su-27.glb 包围盒
// x ∈ [-0.71, 0.71]、y ∈ [-0.19, 0.31]、z ∈ [-1.21, 0.93]，1 单位 ≈ 10 m）。
//
// 姿态用四元数维护（避免欧拉角万向节锁），每帧绕机体轴施加角速度；
// 相机跟着机体但在"世界上下"和"机体上下"之间做混合，避免大滚转时天旋地转。
//
// 三个阶段：
//   fly    正常飞行，尾焰常开；预测到即将撞地（或按 F）→ eject
//   eject  座舱盖先掀飞(canopyT)，随后座椅+飞行员点火弹射，飞机失控俯冲
//   chute  座椅到顶点后开伞，飞行员缓降；飞机已坠毁爆炸，一段时间后重生

import { Group, Mesh, Quaternion, Vector3, Euler, BufferGeometry, Float32BufferAttribute, Uint16BufferAttribute, Uint32BufferAttribute } from '../engine/index.js';
import { standard, physical } from '../materials/Materials.js';
import { loadGLB } from '../engine/loaders/GLTF.js';
import { loadGLBImageTexture } from './Assets.js';

// ---------------------------------------------------------------- 可调参数
export const FLIGHT = {
	scale: 10.0,          // 模型单位 → 米（1 单位 = 10 m，机长约 21 m）
	speed: 118.0,         // 巡航速度 m/s（≈ Mach 0.35）
	// 加力：按住 Shift 时速度平滑趋近的目标值。原来是瞬时 ×1.9 = 224 m/s，连音速边都摸不到；
	// 现在目标 ≈ Mach 1.15，配合加速时间常数，有一个明确的"穿过 Mach 1"的瞬间可供触发音爆。
	boostSpeed: 392.0,    // 加力目标速度 m/s ≈ 1411 km/h ≈ Mach 1.15
	accelTime: 1.1,       // 加速时间常数 τ（秒）：按住约 1.8 s 突破音速，3~4 s 逼近目标
	decelTime: 0.9,       // 松开加力后回落到巡航的时间常数 τ（秒）
	soundSpeed: 340.0,    // 音速 m/s（海平面 15 °C，约 1225 km/h）—— Mach 1 判定线
	boomReset: 0.96,      // 滞回：马赫数回落到 0.96 以下才允许下一次音爆（防阈值附近抖动连发）
	rollRate: 2.3,        // rad/s
	pitchRate: 1.0,
	yawRate: 0.42,
	smooth: 4.0,          // 按下时的操纵输入平滑（1/s）
	// 松键用的平滑率。原来按下/松开共用 smooth=4：松手后操纵量按指数衰减，
	// 残余的"积分量"是 速率/smooth = 0.909/4 ≈ 0.23 rad ≈ 13° —— 实测按住 S 半秒后松开，
	// 飞机还会多抬 13° 的机头。松键改成一档快得多的速率，残余只有 ~2.5°。
	smoothRelease: 22.0,
	surfaceMax: 0.62,     // 舵面最大偏角（rad）≈ 35°，从追尾机位看得清
	camBack: 34.0,        // 追尾距离（米）：机身占画面约三成宽，还能看清舵面与尾焰
	camUp: 8.0,
	camLook: 42.0,        // 注视点前移
	camLag: 5.0,          // 相机跟随速度（1/s）
	camRoll: 0.42,        // 相机"上"跟随机体滚转的比例（0=完全水平，1=完全跟机）
	startAlt: 205.0,      // 初始高度（米，海平面 0）
	crashClear: 4.0,      // 距地/距水面小于此值视为撞毁
	// 岛屿半径软约束：飞出这个水平距离后自动缓缓转向岛心，避免整段演示只剩空海面
	leash: 1200.0,
	leashYaw: 1.0,        // 回岛的最大额外偏航角速度（rad/s）
	leashRamp: 300.0,     // 超出 leash 多少米后回岛转向达到最大值
	// ---- 弹射逃生 ----
	// 自动弹射只在"马上就要撞上"时触发（用户要求）：旧参数是"2.6 s 内会撞 + 离地 < 160 m"，
	// 相当于还剩一百多米就把人弹出去了，俯冲扫射时非常突兀。
	// 现在只看两件事：剩余高度撑不到 ejectPredict 秒，或沿速度前瞻 ejectProbe 秒的位置
	// 已经贴到地面（俯冲扫射山脊时先撞的是侧面，光看下降率会漏判）。
	ejectPredict: 0.80,   // 预测 N 秒内撞地 → 自动弹射
	ejectProbe: 0.5,      // 沿速度前瞻多少秒做地形采样
	ejectMinClear: 4.5,   // 比这还低就来不及弹（直接坠毁）
	canopyT: 0.6,         // 座舱盖弹飞段时长（秒）—— 缩短了，给"最后一刻弹射"留余量
	riseT: 3.2,           // 座椅升到顶点的时长（秒）→ 初速 = g·riseT
	chuteHold: 7.0,       // 开伞后停留多久重生（秒）
	gravity: 9.8,
	// ---- 减速 / 超机动（X 减速键 + 拉杆/推杆/滚转；空中三连 A/D 桶滚）----
	brakeSpeed: 55.0,      // 按住减速键（气动刹车）时速度趋近的目标 m/s
	brakeTime: 0.55,       // 减速时间常数（秒）
	// 眼镜蛇：边抬头边减速并缓慢爬升 → 到 110° 后掉速到"慢但仍在前进"的下限并缓慢下降
	// → 恢复平飞（回落速度是原来 2.4 s 的 2 倍）
	cobraUp: 0.95,         // 抬头段（秒）
	cobraHold: 1.75,       // 110° 保持段（秒）
	cobraDown: 1.2,        // 回落恢复平飞（秒）：原 2.4 s 的一半 → 恢复速度快 2 倍
	cobraDur: 3.9,         // = up + hold + down
	cobraPitch: 1.92,      // 机头最大上仰角（rad）≈ 110°
	cobraStallSpeed: 26.0, // 掉速下限 m/s（≈ 94 km/h）：很慢但仍在前进，不是悬停静止
	cobraDecay: 0.62,      // 减速时间常数（秒）：抬头 0.95 s 时已从巡航掉到 ~46 m/s
	cobraClimb: 15.0,      // 抬头段顶点的上升速度 m/s：抬头时整体缓慢爬升
	cobraSink: 3.5,        // 仰角到 110° 后的缓慢下降速度 m/s
	cobraSinkBlend: 0.45,  // 到 110° 后由爬升过渡到下降的时间（秒）
	// 钟摆：与眼镜蛇相同的抬头 / 掉速 / 先升后降 / 快速改平流程，
	// 但整个过程中同时绕飞机模型自身坐标的 +Y 轴（机体 up 轴，随抬头一起倾斜）偏航一整圈（360°），
	// 完成时回到原航向/原姿态
	pendulumPitch: 1.92,   // 抬头角（rad）≈ 110°
	pendulumYawTurns: 1.0, // 偏航圈数：完成动作时正好偏航一圈
	// 落叶飘：原地失速尾旋 —— 绕机尾后方两个机身长处的固定枢轴偏航一圈
	fallingDur: 5.6,
	fallingPivot: 52.0,    // 枢轴到机头中心的距离（米）= 尾后 2 个机身长 + 半个机身
	fallingTurns: 1.0,     // 尾旋圈数
	fallingSink: 8.0,      // 下沉速度（m/s）
	fallingRoll: 0.55,     // 失速滚转摆幅（rad）
	// 侧视观察机位：眼镜蛇 / 钟摆 / 落叶飘期间把相机放到机体侧边跟随观察
	sideCamDist: 46.0,
	sideCamUp: 9.0,
	sideCamBack: 8.0,
	sideCamLag: 7.0,
	// 桶滚
	barrelDur: 1.15,       // 桶滚时长（秒）
	barrelShift: 78.0,     // 桶滚侧向位移（米）
	// 释放干扰弹时追尾镜头短暂后拉：让机尾后方铺开的弹幕留在画面里飘落
	flareCamDur: 1.9,
	flareCamBack: 110.0,
	flareCamUp: 10.0,
};

// 机动动作的屏幕提示文案
const MANEUVER_TIPS = {
	cobra: '眼镜蛇机动！',
	pendulum: '钟摆机动！',
	falling: '落叶飘！',
	barrel: '快速桶滚规避！',
};

const _fwd = new Vector3();
const _up = new Vector3();
const _right = new Vector3();
const _tmp = new Vector3();
const _tmp2 = new Vector3();
const _q = new Quaternion();
const _q2 = new Quaternion();
const _axisX = new Vector3( 1, 0, 0 );
const _axisY = new Vector3( 0, 1, 0 );
const _axisZ = new Vector3( 0, 0, 1 );
const _worldUp = new Vector3( 0, 1, 0 );
const _tmp3 = new Vector3();
const _probe = new Vector3();
// 相机计算用的临时量（不要和 _fwd/_up/_right 混用）
const _want = new Vector3();
const _look = new Vector3();
const _anchor = new Vector3();
const _sideB = new Vector3();
const _upB = new Vector3();
const _fwdB = new Vector3();

function clampRate( v ) {

	return v < - 1.25 ? - 1.25 : v > 1.25 ? 1.25 : v;

}

export class Flight {

	constructor( { scene, terrainData, fx } ) {

		this.scene = scene;
		this.terrain = terrainData;
		this.fx = fx;

		this.group = new Group();
		this.group.name = 'su27';
		scene.add( this.group );

		this.position = new Vector3( 60, FLIGHT.startAlt, 1500 );   // 从外海进场，正对岛屿(-z)
		this.orientation = new Quaternion();
		this.speed = FLIGHT.speed;
		this.velocity = new Vector3();
		// 音爆状态：mach 供 HUD 显示；supersonic 是"当前是否已越过 Mach 1"的锁存，
		// 只在上升沿触发一次音爆（配合 FLIGHT.boomReset 的回落滞回，防止阈值附近连发）。
		this.mach = this.speed / FLIGHT.soundSpeed;
		this.supersonic = false;
		this.alive = true;
		this.crashes = 0;
		this.crashT = 0;
		this.phase = 'fly';

		// 机体耐久：被地面高机打中会掉血，归零按坠毁处理（与撞地同一条爆炸/重生流程）
		this.maxHp = 100;
		this.hp = 100;
		this.hitFlashT = 0;

		// 输入（弧度/秒的角速度目标）与平滑后的当前值
		this.input = { roll: 0, pitch: 0, yaw: 0, boost: false, brake: false, barrel: 0 };
		this.rates = { roll: 0, pitch: 0, yaw: 0 };
		this.surfaces = { elevator: 0, aileron: 0, flap: 0, rudder: 0 };
		// 当前超机动动作（null 或 { type: 'cobra'|'pendulum'|'falling'|'barrel', ... }）
		this.maneuver = null;
		// 游戏结束回放期间冻结自动重生（由 AirApp 控制）
		this.freezeRespawn = false;
		// 回放用幽灵机（load 时建，与主机身共享几何/材质）
		this.ghost = null;

		this._camPos = new Vector3();
		this._camUp = new Vector3( 0, 1, 0 );
		this._camInit = false;
		this.camFlareT = - 1;      // ≥0 表示干扰弹镜头后拉脉冲进行中（秒）

		this.parts = [];
		this.hinges = [];
		this.canopyParts = [];
		this.seatMesh = null;
		this.pilotMesh = null;
		this.nozzles = [];
		this.camPos = this._camPos;

		// 弹射期状态
		this.ejectNodes = [];
		this.ejT = 0;
		this.ejFwd = new Vector3( 0, 0, - 1 );
		this.ejUp = new Vector3( 0, 1, 0 );
		this.planeCrashed = false;
		this.chuteOpen = false;
		this.ejRespawn = 0;
		this._specPos = new Vector3();
		this._specLook = new Vector3();
		this._specInit = false;
		this.crashPos = new Vector3();
		this.crashEjT = - 99;

		// 外部回调（由 AirApp 挂上）
		this.onExplode = null;    // ( pos, scale, power )
		this.onEvent = null;      // ( kind, text )
		this.onSonicBoom = null;  // ( pos, fwd, mach ) —— 速度上穿 Mach 1 的那一帧触发一次

	}

	// ------------------------------------------------------------ 载入模型
	// model/Su-27.glb：模型与贴图合并在一个文件里。节点名、顺序、顶点数据与原 OBJ
	// 逐顶点一致；材质名（su27body / su27glass / su27pilot / su27seat）决定部件用哪套
	// 着色与贴图，贴图本身从 GLB 的 materials → textures → images 内嵌数据解出。
	// opts.nmFlip: 法线贴图绿通道翻转（?nmFlip 做 A/B 用）
	async load( glbURL, opts = {} ) {

		const gltf = await loadGLB( glbURL );
		const matIndex = ( name ) => gltf.materials.findIndex( ( m ) => m && m.name === name );
		const textureImage = ( matIdx, slot ) => {

			const m = gltf.materials[ matIdx ];
			if ( ! m ) return null;
			const ref = slot === 'normal' ? m.normalTexture : m.pbrMetallicRoughness && m.pbrMetallicRoughness.baseColorTexture;
			if ( ! ref ) return null;
			const tex = gltf.textures[ ref.index ];
			if ( ! tex ) return null;
			return gltf.images[ tex.source !== undefined ? tex.source : 0 ] || null;

		};
		const bodyIdx = matIndex( 'su27body' ), pilotIdx = matIndex( 'su27pilot' ), seatIdx = matIndex( 'su27seat' );
		const [ map, normalMap, pilotMap, seatMap ] = await Promise.all( [
			loadGLBImageTexture( textureImage( bodyIdx, 'baseColor' ), { label: 'Su-27_diffuse' } ),
			loadGLBImageTexture( textureImage( bodyIdx, 'normal' ), { label: 'Su-27_normal', srgb: false } ),
			loadGLBImageTexture( textureImage( pilotIdx, 'baseColor' ), { label: 'Su-27_pilot' } ),
			loadGLBImageTexture( textureImage( seatIdx, 'baseColor' ), { label: 'Su-27_ejectseat' } ),
		] );

		// 机身：漫反射图集 + 同布局的切线空间法线贴图（蒙皮线/铆钉）+ 清漆层。
		// 贴图本身偏暗（平均 sRGB ≈ 0.27），albedoBoost 保留原来的 1.85 补偿；metalness 从 0.12 提到
		// 0.25 —— 场景里已经装了真 IBL（Environment 的预过滤 env cube + SH9），金属度不再只会变黑。
		const mat = physical( {
			name: 'su27body',
			color: 0xffffff,
			roughness: 0.5,
			metalness: 0.25,
			clearcoat: 0.55,
			clearcoatRoughness: 0.14,
			envMapIntensity: 1.15,
			textures: normalMap ? { planeMap: map, planeNormal: normalMap } : { planeMap: map },
			uniforms: {
				albedoBoost: [ 'f32', 1.85 ],
				normalScale: [ 'f32', opts.nmFlip ? - 1 : 1 ],
			},
			surface: /* wgsl */`
	let c = textureSample( planeMap, smpAnisoRepeat, in.uv );
	let lum = dot( c.rgb, vec3f( 0.2126, 0.7152, 0.0722 ) );
	s.albedo = c.rgb * mat.color * mat.albedoBoost;
	// 深色迷彩块略糙、浅色略亮；纯黑的面板线同时压一点 AO
	s.roughness = clamp( mat.roughness + ( 0.16 - lum ) * 0.55, 0.16, 0.9 );
	s.ao = mix( 0.75, 1.0, smoothstep( 0.0, 0.05, lum ) );
` + ( normalMap ? /* wgsl */`
	let nm = textureSample( planeNormal, smpAnisoRepeat, in.uv ).xyz * 2.0 - 1.0;
	s.normal = perturbNormalByMap( in.P, in.N, in.uv, vec3f( nm.xy * mat.normalScale, nm.z ) );
` : '' ),
		} );
		const glass = physical( {
			name: 'su27glass', color: 0x0b1218, roughness: 0.04, metalness: 0.0,
			clearcoat: 1.0, clearcoatRoughness: 0.03, envMapIntensity: 1.5,
			opacity: 0.5, transparent: true,
		} );
		// 飞行员 / 弹射座椅：模型里这两件的 UV 是 0..1 全幅，为各自的贴图而做，
		// 套机身图集会整片错位（这就是"UV 没对齐"的来源）。
		const partMat = ( tex, name, roughness, metalness ) => tex ? standard( {
			name, color: 0xffffff, roughness, metalness,
			textures: { partMap: tex },
			surface: /* wgsl */`
	let c = textureSample( partMap, smpAnisoRepeat, in.uv );
	s.albedo = c.rgb * 1.3;
`,
		} ) : mat;
		const pilotMat = partMat( pilotMap, 'su27pilot', 0.85, 0.0 );
		const seatMat = partMat( seatMap, 'su27seat', 0.6, 0.3 );

		const HINGE_X = [ 'Elevator', 'Aileron', 'Flap', 'Volet', 'Brake' ];
		const HINGE_Y = [ 'Rudder' ];
		// 铰链线：真实舵面绕**前缘**铰接（副翼/升降舵/襟翼/方向舵都是后缘操纵面），
		// 前缘缝翼（Volet）挂点在贴着翼面的一侧（后缘），减速板绕自身中线翻起。
		//
		// 这一条是"机翼好像没动"的根因：原来一律取几何包围盒中心当枢轴，于是一块薄板
		// 绕自己中线原地扭 —— 前缘往上、后缘往下，位移互相抵消。实测升降舵 3.6 m 长、
		// 偏 21° 时后缘只走 0.64 m，在 34 m 的追尾机位下约 12 px，等于没动。
		// 改成前缘铰接后同样是 3.6 m 的板子，后缘位移翻倍到 1.3 m。
		const HINGE_EDGE = { Elevator: 'min', Aileron: 'min', Flap: 'min', Rudder: 'min', Volet: 'max', Brake: 'mid' };
		// 弹射件：座舱盖(含玻璃) / 座椅 / 飞行员 —— 各自单独留一个网格，弹射时整体脱离机身
		const EJECT = { Canopy01: 'canopy', Glass_Canopy01: 'canopy', Eject_Seat01: 'seat', Pilot01: 'pilot' };

		// GLB 节点 → 部件（每节点一个单材质 primitive；顶点仍在整机局部坐标系，与原 OBJ 相同）
		const parts = [];
		for ( const rootIndex of gltf.roots ) {

			const node = gltf.nodes[ rootIndex ];
			if ( ! node || node.mesh === undefined ) continue;
			const mesh = gltf.meshes[ node.mesh ];
			if ( ! mesh ) continue;
			for ( const prim of mesh ) {

				const attr = prim.attributes || {};
				const posAttr = attr.POSITION, nrmAttr = attr.NORMAL, uvAttr = attr.TEXCOORD_0;
				if ( ! posAttr ) continue;
				const objectName = node.name || mesh.name || 'part';
				if ( ! nrmAttr || ! uvAttr ) throw new Error( 'GLB 部件缺少 NORMAL / TEXCOORD_0：' + objectName );
				const g = new BufferGeometry();
				g.name = objectName;
				g.setAttribute( 'position', new Float32BufferAttribute( posAttr.array, 3 ) );
				g.setAttribute( 'normal', new Float32BufferAttribute( nrmAttr.array, 3 ) );
				g.setAttribute( 'uv', new Float32BufferAttribute( uvAttr.array, 2 ) );
				if ( prim.indices ) {

					// loadGLB 的 prim.indices 已经是裸的 Uint16Array/Uint32Array（loader 内部
					// 做过 read( accessor ).array），不是 { array, itemSize } 包装对象。
					// 这里若再取 .array 会得到 undefined → Uint16Array(undefined) 变成空索引，
					// GPU 收到 drawIndexed(0)，飞机只剩尾焰（顶点属性那几个才是包装对象）。
					const idx = prim.indices;
					const IdxAttr = idx instanceof Uint32Array ? Uint32BufferAttribute : Uint16BufferAttribute;
					g.setIndex( new IdxAttr( idx, 1 ) );

				}

				g.computeBoundingBox();
				g.computeBoundingSphere();
				const matDef = prim.material !== undefined ? gltf.materials[ prim.material ] : null;
				parts.push( { name: objectName, object: objectName, material: ( matDef && matDef.name ) || '', geometry: g } );

			}

		}

		for ( const part of parts ) {

			// 部件名如 ElevatorL01 / RudderR01：去掉左右后缀和序号得到类别
			const kind = part.object.replace( /[LR]?\d+$/, '' );
			const isGlass = /glass/i.test( part.object ) || /glass/i.test( part.material );
			// 材质按 GLB 材质名分派（比 object 名可靠）：pilot / seat 各有自己的贴图
			const matName = part.material || '';
			const m = new Mesh( part.geometry, isGlass ? glass
				: /pilot$/i.test( matName ) ? pilotMat
					: /seat$/i.test( matName ) ? seatMat : mat );
			m.name = part.name;
			m.userData.object = part.object;

			const ejectKind = EJECT[ part.object ];
			// 铰链件：把几何移到枢轴原点，网格再放到枢轴上，之后只转网格
			const axis = HINGE_X.includes( kind ) ? 'x' : ( HINGE_Y.includes( kind ) ? 'y' : null );
			if ( axis && ! isGlass ) {

				const bb = part.geometry.boundingBox;
				const pivot = new Vector3().addVectors( bb.min, bb.max ).multiplyScalar( 0.5 );
				// 铰链线挪到前缘（机头 -Z，后缘操纵面的前缘就是较小的 z）
				const edge = HINGE_EDGE[ kind ] || 'mid';
				if ( edge === 'min' ) pivot.z = bb.min.z;
				else if ( edge === 'max' ) pivot.z = bb.max.z;
				part.geometry.translate( - pivot.x, - pivot.y, - pivot.z );
				m.position.copy( pivot );
				this.hinges.push( { mesh: m, axis, kind, base: pivot.clone() } );

			} else if ( ejectKind ) {

				// 弹射件也把几何移到自身中心，之后可以绕自己转
				const bb = part.geometry.boundingBox;
				const center = new Vector3().addVectors( bb.min, bb.max ).multiplyScalar( 0.5 );
				part.geometry.translate( - center.x, - center.y, - center.z );
				m.position.copy( center );
				if ( ejectKind === 'canopy' ) this.canopyParts.push( m );
				else if ( ejectKind === 'seat' ) this.seatMesh = m;
				else this.pilotMesh = m;

			}

			// 双喷口：取发动机部件的最后端中心作为喷口位置（模型单位）
			if ( part.object === 'EngineL01' || part.object === 'EngineR01' ) {

				const bb = part.geometry.boundingBox;
				this.nozzles.push( new Vector3(
					( bb.min.x + bb.max.x ) * 0.5,
					( bb.min.y + bb.max.y ) * 0.5,
					bb.max.z - 0.02,
				) );

			}

			this.group.add( m );
			this.parts.push( m );

		}

		this.group.scale.setScalar( FLIGHT.scale );
		// 回放用幽灵机：共享同一批几何/材质，但用独立节点 —— 弹射会从原 group 上拆走
		// 座舱盖/座椅/飞行员，而精彩瞬间回放需要一架完整的飞机。
		const ghost = this.ghost = new Group();
		ghost.name = 'su27-replay';
		for ( const mesh of this.parts ) {

			const g = new Mesh( mesh.geometry, mesh.material );
			g.position.copy( mesh.position );
			g.quaternion.copy( mesh.quaternion );
			ghost.add( g );

		}

		ghost.scale.setScalar( FLIGHT.scale );
		ghost.visible = false;
		this.scene.add( ghost );
		this.applyTransform();
		return this;

	}

	// ------------------------------------------------------------ 每帧
	frame( dt, input ) {

		const F = FLIGHT;
		// 输入平滑：按下慢、松开快（见 FLIGHT.smoothRelease 的说明）。按下有个 ~0.25 s 的
		// 建立过程才像"打舵"；松开必须立刻收，否则松手后还会多转十几度。
		const pressing = Math.abs( this.input.roll ) + Math.abs( this.input.pitch ) + Math.abs( this.input.yaw ) > 0;
		const k = 1 - Math.exp( - ( pressing ? F.smooth : F.smoothRelease ) * dt );
		this.rates.roll += ( this.input.roll - this.rates.roll ) * k;
		this.rates.pitch += ( this.input.pitch - this.rates.pitch ) * k;
		this.rates.yaw += ( this.input.yaw - this.rates.yaw ) * k;
		// 指数衰减永远不会真的到 0：低于阈值直接掐死，避免"松手后残余的万分之一"
		// 让飞机继续缓慢改姿态（视觉上是"松手了还在漂"）
		for ( const a of [ 'roll', 'pitch', 'yaw' ] ) {

			if ( this.input[ a ] === 0 && Math.abs( this.rates[ a ] ) < 1e-4 ) this.rates[ a ] = 0;

		}

		if ( this.phase !== 'fly' ) {

			this._updateEject( dt );
			return;

		}

		if ( ! this.alive ) {

			this.crashT += dt;
			if ( this.crashT > 2.2 && ! this.freezeRespawn ) this.respawn();
			return;

		}

		const inp = input || this.input;

		// 三连 A/D 触发的快速桶滚（由 AirApp 识别连击后写入 input.barrel：+1 左 / -1 右）
		if ( inp.barrel && ! this.maneuver ) this.startManeuver( 'barrel', inp.barrel > 0 ? 1 : - 1 );

		if ( this.maneuver ) {

			// 超机动动作期间由动作脚本接管姿态 / 速度 / 位移
			this._updateManeuver( dt );

		} else {

			// 绕机体轴施加角速度：先本体坐标系，避免万向节锁
			_q.setFromAxisAngle( _axisZ, this.rates.roll * F.rollRate * dt );
			this.orientation.multiply( _q ).normalize();
			_q.setFromAxisAngle( _axisX, this.rates.pitch * F.pitchRate * dt );
			this.orientation.multiply( _q ).normalize();
			_fwd.set( 0, 0, - 1 ).applyQuaternion( this.orientation );
			_q.setFromAxisAngle( _axisY, ( this.rates.yaw * F.yawRate + this.leashTurn( _fwd ) ) * dt );
			this.orientation.multiply( _q ).normalize();

			// 前进
			_fwd.set( 0, 0, - 1 ).applyQuaternion( this.orientation );
			// 速度平滑趋近目标（不再瞬时切换）：加力时约 1.8 s 穿过 Mach 1，松开则回落到巡航。
			// 减速键按住时目标降到 brakeSpeed 并用更短的时间常数（气动刹车）。
			let targetSpeed = F.speed, tau = F.decelTime;
			if ( inp.boost ) { targetSpeed = F.boostSpeed; tau = F.accelTime; }
			if ( inp.brake ) { targetSpeed = Math.min( targetSpeed, F.brakeSpeed ); tau = F.brakeTime; }
			this.speed += ( targetSpeed - this.speed ) * ( 1 - Math.exp( - dt / tau ) );
			this.velocity.copy( _fwd ).multiplyScalar( this.speed );
			this.position.addScaledVector( this.velocity, dt );

		}

		// _fwd 始终与当前姿态同步（音爆回调 / 尾焰等都要用）
		_fwd.set( 0, 0, - 1 ).applyQuaternion( this.orientation ).normalize();

		// ---- 音爆：速度上穿 Mach 1 的那一帧触发一次 ----
		// 只在正常飞行且存活时判定；弹射/坠毁阶段速度会失控，不该再放音爆。
		this.mach = this.speed / F.soundSpeed;
		if ( ! this.supersonic && this.speed >= F.soundSpeed ) {
		
			this.supersonic = true;
			if ( this.onSonicBoom ) this.onSonicBoom( this.position, _fwd, this.mach );

		} else if ( this.supersonic && this.speed < F.soundSpeed * F.boomReset ) {
		
			// 滞回：必须明显回落到亚音速才解锁，避免巡航速度在阈值附近抖动时连发。
			this.supersonic = false;

		}

		this.applyTransform();
		this.updateSurfaces( dt );
		this._emitExhaust( dt, input.boost );

		// 耐久掉到 55% 以下开始拖黑烟：越残越浓，给玩家一个"该撤了"的信号
		if ( this.hitFlashT > 0 ) this.hitFlashT = Math.max( 0, this.hitFlashT - dt );
		if ( this.fx && this.hp < this.maxHp * 0.55 ) {

			this.fx.damageTrail( this.position, 1 - this.hp / ( this.maxHp * 0.55 ), dt );

		}

		// 撞地判定：先看是否该弹射（还有时间），否则直接爆炸
		const clearance = this.position.y - this.groundHeight();
		if ( clearance < F.crashClear ) {

			this._crash();
			return;

		}

		if ( clearance > F.ejectMinClear ) {

			const descent = - _fwd.y * this.speed;   // >0 正在下降
			const tImpact = descent > 1 ? clearance / descent : Infinity;
			// 前瞻采样：高速掠地时"正下方还有高度"不代表不会撞上前方的山脊
			_probe.copy( this.velocity ).multiplyScalar( F.ejectProbe ).add( this.position );
			const probeClear = _probe.y - this.groundAt( _probe.x, _probe.z );
			if ( tImpact <= F.ejectPredict || probeClear < F.crashClear + 2 ) {

				this.eject();
				return;

			}

		}

	}

	// ------------------------------------------------------------ 超机动动作
	// 当前机动类型（'cobra' | 'pendulum' | 'falling' | 'barrel'）或 null
	get currentManeuver() { return this.maneuver ? this.maneuver.type : null; }

	// 开始一个机动动作。type: 'cobra' | 'pendulum' | 'falling' | 'barrel'；side: +1 左 / -1 右
	startManeuver( type, side = 1 ) {

		if ( this.phase !== 'fly' || ! this.alive || this.maneuver ) return false;
		const F = FLIGHT;
		const m = {
			type, side, t: 0, dur: 1,
			baseQ: this.orientation.clone(),
			speed0: this.speed,
			prevTheta: 0, prevRoll: 0, prevYaw: 0, prevAng: 0, prevLat: 0, latNow: 0,
			camSide: 1,
		};

		if ( type === 'cobra' ) {

			m.dur = F.cobraDur;
			m.amp = F.cobraPitch;
			m.dir = new Vector3( 0, 0, - 1 ).applyQuaternion( this.orientation ).normalize();

		} else if ( type === 'pendulum' ) {

			m.dur = F.cobraUp + F.cobraHold + F.cobraDown;
			m.amp = F.pendulumPitch;
			m.dir = new Vector3( 0, 0, - 1 ).applyQuaternion( this.orientation ).normalize();

		} else if ( type === 'falling' ) {

			m.dur = F.fallingDur;
			// 原地失速尾旋的固定枢轴：在机尾后方两倍机身长处（机体系 +Z 指向机尾）
			m.pivot = new Vector3( 0, 0, F.fallingPivot ).applyQuaternion( this.orientation ).add( this.position );
			m.r0 = new Vector3().copy( this.position ).sub( m.pivot );
			m.camSide = side;

		} else if ( type === 'barrel' ) {

			m.dur = F.barrelDur;
			m.shift = F.barrelShift;
			m.dir = new Vector3( 0, 0, - 1 ).applyQuaternion( this.orientation ).normalize();
			const right = new Vector3( 1, 0, 0 ).applyQuaternion( this.orientation );
			right.y = 0;
			if ( right.lengthSq() < 1e-6 ) right.set( 1, 0, 0 );
			right.normalize();
			// side +1 = 左：朝左翼（-X 机体方向）位移
			m.moveVec = right.multiplyScalar( - side );

		} else return false;

		this.maneuver = m;
		this.rates.roll = this.rates.pitch = this.rates.yaw = 0;
		if ( this.onEvent ) this.onEvent( 'maneuver', MANEUVER_TIPS[ type ] || '' );
		return true;

	}

	// 眼镜蛇 / 钟摆共用的"过失速掉速 + 升降"剖面（t = 动作开始后的秒数）：
	//   抬头段：边抬头边减速，同时缓慢爬升（上升速度 sin 缓入到 cobraClimb）
	//   110° 段：cobraSinkBlend 秒内由爬升平滑过渡到缓慢下降（cobraSink），速度衰减到 cobraStallSpeed 附近
	//   回落段：继续缓慢下降，临近改平时把下降速度平滑收回 0
	_stallProfile( t, speed0 ) {

		const F = FLIGHT;
		const up = F.cobraUp, holdEnd = up + F.cobraHold;
		const speed = F.cobraStallSpeed + ( speed0 - F.cobraStallSpeed ) * Math.exp( - t / F.cobraDecay );
		let vy;
		if ( t < up ) {

			vy = F.cobraClimb * Math.sin( 0.5 * Math.PI * ( t / up ) );

		} else if ( t < holdEnd ) {

			const k = Math.min( 1, ( t - up ) / F.cobraSinkBlend );
			const s = k * k * ( 3 - 2 * k );
			vy = F.cobraClimb + ( - F.cobraSink - F.cobraClimb ) * s;

		} else {

			const k = Math.min( 1, ( t - holdEnd ) / F.cobraDown );
			const s = k * k * ( 3 - 2 * k );
			vy = - F.cobraSink * ( 1 - s );

		}

		return { speed, vy };

	}

	// 姿态回落：0 → 1 的 smoothstep 回正量（恢复段共用）
	_recoverK( t, holdEnd ) {

		const k = Math.max( 0, Math.min( 1, ( t - holdEnd ) / FLIGHT.cobraDown ) );
		return k * k * ( 3 - 2 * k );

	}

	// 机动动作每帧脚本：接管姿态、速度与位移，舵面角速度由姿态导数反推（视觉用）
	_updateManeuver( dt ) {

		const F = FLIGHT;
		const m = this.maneuver;
		const safeDt = Math.max( dt, 1e-4 );
		m.t += dt;
		const t = m.t;
		const u = Math.min( 1, t / m.dur );
		const up = F.cobraUp, holdEnd = up + F.cobraHold;
		let theta = 0, roll = 0, yaw = 0, angNow = null;

		if ( m.type === 'cobra' ) {

			// 眼镜蛇：边抬头边减速并缓慢爬升 → 110° 掉速下限（仍在前进）并缓慢下降 → 快速恢复平飞
			if ( t < up ) theta = m.amp * ( 1 - Math.pow( 1 - t / up, 3 ) );
			else if ( t < holdEnd ) theta = m.amp;
			else theta = m.amp * ( 1 - this._recoverK( t, holdEnd ) );

			const prof = this._stallProfile( t, m.speed0 );
			this.speed = prof.speed;
			this.velocity.copy( m.dir ).multiplyScalar( this.speed );
			this.velocity.y += prof.vy;
			this.position.addScaledVector( this.velocity, dt );
			this.orientation.copy( m.baseQ ).multiply( _q.setFromAxisAngle( _axisX, theta ) );

		} else if ( m.type === 'pendulum' ) {

			// 钟摆：与眼镜蛇相同的抬头 / 掉速 / 先缓升后缓降 / 快速改平；
			// 同时整个动作过程绕飞机模型自身坐标的 +Y 轴（机体 up 轴，随抬头倾斜）偏航一整圈，完成时回到原航向
			if ( t < up ) theta = m.amp * ( 1 - Math.pow( 1 - t / up, 3 ) );
			else if ( t < holdEnd ) theta = m.amp;
			else theta = m.amp * ( 1 - this._recoverK( t, holdEnd ) );

			const su = u * u * ( 3 - 2 * u );
			yaw = m.side * Math.PI * 2 * F.pendulumYawTurns * su;

			const prof = this._stallProfile( t, m.speed0 );
			this.speed = prof.speed;
			// 位移与眼镜蛇一致：沿原航向缓慢前进，先缓升后缓降（偏航只改姿态，不改变飞行轨迹）
			this.velocity.copy( m.dir ).multiplyScalar( this.speed );
			this.velocity.y += prof.vy;
			this.position.addScaledVector( this.velocity, dt );
			// 机体坐标内先抬头 Rx(theta) 再绕自身 Y 轴偏航 Ry(yaw)：旋转轴是飞机模型自己的 +Y
			this.orientation.copy( m.baseQ )
				.multiply( _q.setFromAxisAngle( _axisX, theta ) )
				.multiply( _q2.setFromAxisAngle( _axisY, yaw ) );

		} else if ( m.type === 'falling' ) {

			// 落叶飘：原地失速尾旋 —— 绕机尾后两个机身长处的固定枢轴偏航一圈，同时失速滚转 + 缓慢下沉
			const s = u * u * ( 3 - 2 * u );
			const phi = m.side * Math.PI * 2 * F.fallingTurns * s;
			const env = Math.sin( Math.PI * u );
			const wob = Math.sin( 2 * Math.PI * t / 1.9 );
			roll = m.side * F.fallingRoll * env * wob;
			theta = 0.22 * env;
			yaw = phi;

			_tmp3.copy( this.position );
			_tmp.copy( m.r0 ).applyAxisAngle( _worldUp, phi );
			this.position.copy( m.pivot ).add( _tmp );
			this.position.y -= F.fallingSink * s;
			this.velocity.copy( this.position ).sub( _tmp3 ).multiplyScalar( 1 / safeDt );
			this.speed = this.velocity.length();
			_q.setFromAxisAngle( _axisY, phi );   // 绕世界竖直轴偏航（枢轴在后）
			this.orientation.copy( _q ).multiply( m.baseQ )
				.multiply( _q2.setFromAxisAngle( _axisX, theta ) )
				.multiply( _q2.setFromAxisAngle( _axisZ, roll ) );

		} else if ( m.type === 'barrel' ) {

			// 快速桶滚：绕机身纵轴连续两整圈，同时向一侧平移
			const s = u * u * ( 3 - 2 * u );
			angNow = m.side * Math.PI * 4 * s;
			const lat = m.shift * s;
			const dLat = lat - m.prevLat;
			m.prevLat = lat;
			m.latNow = lat;
			this.orientation.copy( m.baseQ ).multiply( _q.setFromAxisAngle( _axisZ, angNow ) );
			this.speed = m.speed0;
			this.position.addScaledVector( m.dir, this.speed * dt ).addScaledVector( m.moveVec, dLat );
			this.velocity.copy( m.dir ).multiplyScalar( this.speed ).addScaledVector( m.moveVec, dLat / safeDt );

		}

		if ( angNow !== null ) {

			this.rates.roll = clampRate( ( angNow - m.prevAng ) / safeDt / F.rollRate );
			this.rates.pitch = 0;
			this.rates.yaw = 0;
			m.prevAng = angNow;

		} else {

			this.rates.pitch = clampRate( ( theta - m.prevTheta ) / safeDt / F.pitchRate );
			this.rates.roll = clampRate( ( roll - m.prevRoll ) / safeDt / F.rollRate );
			this.rates.yaw = clampRate( ( yaw - m.prevYaw ) / safeDt / F.yawRate );

		}

		m.prevTheta = theta;
		m.prevRoll = roll;
		m.prevYaw = yaw;

		if ( m.t >= m.dur ) {

			// 动作收尾：姿态精确回到起始基准，避免数值误差累积（桶滚 4π 后本就该回正）
			this.orientation.copy( m.baseQ ).normalize();
			this.rates.roll = this.rates.pitch = this.rates.yaw = 0;
			this.maneuver = null;

		}

	}

	// 尾焰：两个喷口各喷一束
	_emitExhaust( dt, boost ) {

		if ( ! this.fx ) return;
		_fwd.set( 0, 0, - 1 ).applyQuaternion( this.orientation );
		// 一帧飞出去多远就沿尾迹铺多长，否则近距离看是一串白球
		const trail = this.speed * dt * 1.1;
		for ( const n of this.nozzles ) {

			_tmp.copy( n ).multiplyScalar( FLIGHT.scale ).applyQuaternion( this.orientation ).add( this.position );
			this.fx.emitExhaust( _tmp, _fwd, boost, dt / this.nozzles.length, trail );

		}

	}

	groundAt( x, z ) {

		const g = this.terrain ? this.terrain.heightAt( x, z ) : - 1e9;
		return Math.max( g, 0 );   // 海平面 0

	}

	groundHeight() {

		return this.groundAt( this.position.x, this.position.z );

	}

	// 离岛太远时，缓缓把机头带回岛心。这是演示用的软约束（不是气动/物理），
	// 否则一路直飞十几秒后画面里只剩海面和天空。返回额外的偏航角速度（rad/s）。
	leashTurn( fwd ) {

		const F = FLIGHT;
		const d = Math.hypot( this.position.x, this.position.z );
		if ( d < F.leash ) return 0;
		// 机头朝向角的约定：forward = ( -sinθ, 0, -cosθ )，所以 cur = atan2( -fwd.x, -fwd.z )；
		// 指向岛心的方向是 -position，对应 θ = atan2( x, z )。
		const want = Math.atan2( this.position.x, this.position.z );
		const cur = Math.atan2( - fwd.x, - fwd.z );
		let diff = want - cur;
		while ( diff > Math.PI ) diff -= Math.PI * 2;
		while ( diff < - Math.PI ) diff += Math.PI * 2;
		// 越远越急，最多 leashYaw
		const w = Math.min( 1, ( d - F.leash ) / F.leashRamp );
		return Math.max( - F.leashYaw, Math.min( F.leashYaw, diff * 2.5 ) ) * w;

	}

	// HUD 用：高度（米）、速度（km/h）、离岛距离（米）
	get telemetry() {

		const flying = this.phase === 'fly';
		const p = ( ! flying && this.pilotNode ) ? this.pilotNode.node.position : this.position;
		return {
			alt: p.y,
			kmh: flying ? this.speed * 3.6 : 0,
			mach: flying ? this.mach : 0,
			dist: Math.hypot( p.x, p.z ),
			phase: this.phase,
		};

	}

	applyTransform() {

		this.group.position.copy( this.position );
		this.group.quaternion.copy( this.orientation );

	}

	// 释放干扰弹时调用：追尾镜头短暂后拉，之后自动收回
	pulseFlareCam() {

		this.camFlareT = 0;

	}

	updateSurfaces( dt ) {

		// 舵面偏角跟操纵输入同步（视觉用，最大 ±FLIGHT.surfaceMax ≈ 35°）
		const max = FLIGHT.surfaceMax;
		const k = 1 - Math.exp( - 10 * dt );
		const rp = Math.max( - 1, Math.min( 1, this.rates.pitch ) );
		const rr = Math.max( - 1, Math.min( 1, this.rates.roll ) );
		const ry = Math.max( - 1, Math.min( 1, this.rates.yaw ) );
		this.surfaces.elevator += ( - rp * max - this.surfaces.elevator ) * k;
		this.surfaces.aileron += ( rr * max - this.surfaces.aileron ) * k;
		this.surfaces.rudder += ( - ry * max - this.surfaces.rudder ) * k;
		// 襟副翼：苏-27 的内侧襟翼在滚转时也差动参与（flaperon），只是幅度比外侧副翼小。
		// 只靠翼尖那 1.4 m 的小副翼，桶滚时整片机翼几乎看不出在动。
		this.surfaces.flap += ( rr * max * 0.62 - this.surfaces.flap ) * k;

		// 真实气动方向（SURFACE_DIR = +1）。舵面偏转是靠"把气流弹开"产生反作用力：
		// 后缘朝 v 偏，翼面受力为 −v，力传到机尾/机翼再改变姿态。
		//   抬头（pitch>0）→ 升降舵后缘上抬 → 平尾受压向下 → 机尾下沉、机头抬起；
		//   左滚（roll>0，右翼上抬左翼下沉）→ 左副翼/左襟副翼上抬减左翼升力、右副翼下扣增右翼升力；
		//   左偏航（yaw>0）→ 方向舵后缘向左 → 垂尾受力向右 → 机尾右移、机头左转。
		// 注：这里曾经是 −1（把三轴整体翻成"跟着要去的方向推"的视觉约定），
		// 实测与真实气动 10/10 项相反，已改回。要复现那一版改成 −1 即可。
		const SURFACE_DIR = 1;

		for ( const h of this.hinges ) {

			// 按部件类别映射到操纵量：升降舵同向、副翼左右差动、方向舵同向；
			// 襟翼做襟副翼同向差动；前缘缝翼/减速板巡航里不动（保留网格，将来做起降再驱动）。
			let a = 0, sign = 1;
			if ( h.kind === 'Elevator' ) a = this.surfaces.elevator;
			else if ( h.kind === 'Rudder' ) a = this.surfaces.rudder;
			else if ( h.kind === 'Aileron' ) {

				a = this.surfaces.aileron;
				sign = this._wingSign( h );

			} else if ( h.kind === 'Flap' ) {

				a = this.surfaces.flap;
				sign = this._wingSign( h );

			}

			if ( h.axis === 'x' ) h.mesh.rotation.x = a * sign * SURFACE_DIR;
			else h.mesh.rotation.y = a * sign * SURFACE_DIR;

		}

	}

	// 副翼 / 襟副翼的左右差动方向。
	// 机头朝 -Z、机尾 +Z，操纵面后缘在 +z 一侧：rotation.x < 0 时后缘才往上抬。
	// 左滚（rates.roll > 0）时右翼抬起、左翼下沉 —— 下沉那一侧要减升力，所以
	// 左下（-X 侧取负）、右上（+X 侧取正）。命名里的 L/R 与 x 符号一致，但直接按
	// 几何 x 判断更稳：换模型 / 改命名都不会再翻。
	_wingSign( h ) {

		return h.mesh.position.x > 0 ? 1 : - 1;

	}

	// ------------------------------------------------------------ 受伤
	// 地面高机命中的回调（由 Weapons 调用）。这里只做掉血与掉到 0 的坠毁，
	// 单发的命中特效在 Weapons 里放（它知道弹着点）。
	hit( dmg, pos ) {

		if ( ! this.alive || this.phase !== 'fly' ) return;
		this.hp -= dmg;
		this.hitFlashT = 0.22;
		if ( this.hp <= 0 ) {

			this.hp = 0;
			this._crash();

		}

	}

	// ------------------------------------------------------------ 坠毁
	_crash() {

		if ( ! this.alive ) return;
		this.alive = false;
		this.crashT = 0;
		this.maneuver = null;
		this.rates.roll = this.rates.pitch = this.rates.yaw = 0;
		this.group.visible = false;
		this.crashes ++;
		if ( this.onExplode ) this.onExplode( this.position, 1.15, 1.6 );   // 火球 1.15，声音按 1.6 的力度
		if ( this.onEvent ) this.onEvent( 'crash' );

	}

	// ------------------------------------------------------------ 弹射
	// 把某个部件从机身摘出来，挂到一个独立节点上（世界位姿 = 飞机当前位姿）。
	_detach( mesh, vel, spinAxis ) {

		const node = new Group();
		node.name = 'eject-' + ( mesh.userData.object || mesh.name );
		node.position.copy( this.position );
		node.quaternion.copy( this.orientation );
		node.scale.setScalar( FLIGHT.scale );

		const base = mesh.position.clone();
		this.group.remove( mesh );
		node.add( mesh );
		mesh.position.copy( base );
		mesh.quaternion.identity();
		this.scene.add( node );

		const n = { node, mesh, base, offset: base.clone().multiplyScalar( FLIGHT.scale ), vel: vel.clone(), spin: 0, spinAxis: spinAxis.clone() };
		this.ejectNodes.push( n );
		return n;

	}

	// 弹射件的真实世界位置：节点原点在弹射瞬间的机身中心，部件本身还有 base 偏移
	// （座舱盖/座椅在机身上本来就不在原点）。相机、伞、地面夹紧都要用这个点。
	_nodeWorld( n, out ) {

		return out.copy( n.offset ).applyQuaternion( n.node.quaternion ).add( n.node.position );

	}

	eject() {

		if ( this.phase !== 'fly' || ! this.alive ) return false;

		this.phase = 'eject';
		this.ejT = 0;
		this.maneuver = null;
		this.rates.roll = this.rates.pitch = this.rates.yaw = 0;
		this.planeCrashed = false;
		this.chuteOpen = false;
		this.ejRespawn = 0;
		this._specInit = false;
		this.diveV = 0;

		this.ejFwd.set( 0, 0, - 1 ).applyQuaternion( this.orientation );
		this.ejUp.set( 0, 1, 0 ).applyQuaternion( this.orientation );

		// 座舱盖：继承载机前速 + 向上后掠弹开
		const cv = new Vector3().copy( this.velocity ).multiplyScalar( 0.9 )
			.addScaledVector( _worldUp, 13 ).addScaledVector( this.ejFwd, - 6 );
		this.canopyNodes = this.canopyParts.map( ( m ) => this._detach( m, cv, _axisX ) );
		this.seatNode = null;
		this.pilotNode = null;

		if ( this.onEvent ) this.onEvent( 'eject' );

		return true;

	}

	_launchSeat() {

		// 座椅与飞行员一起点火：初速竖直向上 = g·riseT（正好在 riseT 秒后到顶点）
		const v0 = FLIGHT.gravity * FLIGHT.riseT;
		const dir = new Vector3( 0, 1, 0 ).addScaledVector( this.ejUp, 0.25 ).addScaledVector( this.ejFwd, - 0.18 ).normalize();
		const v = new Vector3().copy( this.velocity ).multiplyScalar( 0.45 ).addScaledVector( dir, v0 );
		this.seatNode = this.seatMesh ? this._detach( this.seatMesh, v, _axisZ ) : null;
		this.pilotNode = this.pilotMesh ? this._detach( this.pilotMesh, v, _axisZ ) : null;
		this.seatFireT = 0;
		if ( this.onEvent ) this.onEvent( 'seat' );

	}

	_updateEject( dt ) {

		const F = FLIGHT;
		this.ejT += dt;
		const inCanopyPhase = this.ejT < F.canopyT;

		// ---- 飞机：弹射后先保持平飞一小段（让人看清座舱盖），再失控俯冲
		if ( ! this.planeCrashed ) {

			_tmp.set( 0, 0, - 1 ).applyQuaternion( this.orientation );
			this.position.addScaledVector( _tmp, F.speed * 0.85 * dt );
			if ( ! inCanopyPhase ) {

				// 机头下沉：绕 +X 负向旋转才是低头（+X 正向会把机头抬起来）
				this.diveV = ( this.diveV || 0 ) + F.gravity * 1.9 * dt;
				this.position.y -= this.diveV * dt;
				_q.setFromAxisAngle( _axisX, - 0.85 * dt );
				this.orientation.multiply( _q ).normalize();

			}

			this.applyTransform();
			this._emitExhaust( dt, false );

			const clearance = this.position.y - this.groundHeight();
			if ( clearance < F.crashClear + 2 ) {

				this.position.y = this.groundHeight() + 2;
				this.planeCrashed = true;
				this.crashEjT = this.ejT;
				this.crashPos.copy( this.position );
				this.group.visible = false;
				if ( this.onExplode ) this.onExplode( this.position, 1.35, 1.6 );

			}

		}

		// ---- 座舱盖：重力 + 自转
		for ( const n of this.canopyNodes ) {

			n.vel.y -= F.gravity * dt;
			n.node.position.addScaledVector( n.vel, dt );
			// 每帧转 dA（不要写成 spin*dt，否则角速度会随时间线性增长）
			const dA = 3.2 * dt;
			n.spin += dA;
			n.node.quaternion.premultiply( _q.setFromAxisAngle( n.spinAxis, dA ) );
			this._clampToGround( n.node, 0.4 );

		}

		// ---- 座椅 / 飞行员
		if ( inCanopyPhase ) {

			// 座舱盖飞出的同时，座椅还在机舱里（跟随机身），到点再点火
			return;

		}

		if ( ! this.seatNode ) this._launchSeat();

		// 座椅底部火箭：前 55% 上升段持续喷火（火焰朝下 = 沿 -up 方向喷）
		this.seatFireT += dt;
		if ( this.fx && this.seatNode && this.seatFireT < F.riseT * 0.55 ) {

			this._nodeWorld( this.seatNode, _tmp );
			// 只下移 0.55 m（座椅底面）。原来写 2.2 m：喷口离人太远，20 m 机位下
			// 火焰整体沉到座椅下方 80 px 处，看着像"人和火分家了"。
			_tmp.y -= 0.55;
			_tmp2.copy( _worldUp );
			this.fx.emitRocket( _tmp, _tmp2, dt, 2.2 );

		}

		if ( this.pilotNode && ! this.chuteOpen ) {

			// 上升段：重力 + 空气阻力（水平速度衰减，避免跟着飞机一起飞出去）
			for ( const n of [ this.seatNode, this.pilotNode ] ) {

				if ( ! n ) continue;
				n.vel.y -= F.gravity * dt;
				const k = Math.exp( - 0.85 * dt );
				n.vel.x *= k;
				n.vel.z *= k;
				n.node.position.addScaledVector( n.vel, dt );
				// 座椅翻得凶一点，飞行员保持基本直立（否则开伞前已经转了十几圈）
				const dA = ( n === this.pilotNode ? 0.8 : 3.0 ) * dt;
				n.spin += dA;
				n.node.quaternion.premultiply( _q.setFromAxisAngle( n.spinAxis, dA ) );

			}

			// 到顶点（垂直速度转负）→ 开伞
			if ( this.pilotNode.vel.y <= 0 && this.ejT > F.canopyT + F.riseT * 0.82 ) {

				this.chuteOpen = true;
				this.phase = 'chute';
				this.pilotNode.vel.set( this.pilotNode.vel.x * 0.25, - 2.4, this.pilotNode.vel.z * 0.25 );
				this.pilotNode.spin = 0;
				if ( this.fx ) this.fx.chute.setVisible( true );
				if ( this.onEvent ) this.onEvent( 'chute' );

			}

		}

		if ( this.chuteOpen && this.pilotNode ) {

			// 伞的阻力：垂直速度趋于 -2.6 m/s，水平速度快速衰减
			this.pilotNode.vel.y += ( - 2.6 - this.pilotNode.vel.y ) * Math.min( 1, 2.2 * dt );
			this.pilotNode.vel.x *= Math.exp( - 1.6 * dt );
			this.pilotNode.vel.z *= Math.exp( - 1.6 * dt );
			this.pilotNode.node.position.addScaledVector( this.pilotNode.vel, dt );
			this._clampToGround( this.pilotNode.node, 1.2 );
			// 开伞后慢慢把机身姿态摆正（吊在伞下）
			this.pilotNode.node.quaternion.slerp( new Quaternion(), Math.min( 1, 1.4 * dt ) );
			const p = this._nodeWorld( this.pilotNode, _tmp3 );
			if ( this.fx ) this.fx.chute.update( dt, p, this.ejT );

			// 座椅自由落体
			if ( this.seatNode ) {

				this.seatNode.vel.y -= F.gravity * dt;
				this.seatNode.node.position.addScaledVector( this.seatNode.vel, dt );
				const dA = 2.4 * dt;
				this.seatNode.spin += dA;
				this.seatNode.node.quaternion.premultiply( _q.setFromAxisAngle( this.seatNode.spinAxis, dA ) );
				this._clampToGround( this.seatNode.node, 0.5 );

			}

			this.ejRespawn += dt;
			const nearGround = p.y - this._groundAt( p.x, p.z ) < 2.2;
			if ( ( this.ejRespawn > F.chuteHold || ( nearGround && this.ejRespawn > 2.5 ) ) && ! this.freezeRespawn ) this.respawn();

		}

	}

	_clampToGround( node, lift ) {

		const g = this._groundAt( node.position.x, node.position.z );
		if ( node.position.y < g + lift ) node.position.y = g + lift;

	}

	_groundAt( x, z ) {

		const g = this.terrain ? this.terrain.heightAt( x, z ) : - 1e9;
		return Math.max( g, 0 );

	}

	// ------------------------------------------------------------ 重生
	respawn() {

		// 把弹射件收回机身
		for ( const n of this.ejectNodes ) {

			n.node.remove( n.mesh );
			n.mesh.position.copy( n.base );
			n.mesh.quaternion.identity();
			this.group.add( n.mesh );
			this.scene.remove( n.node );

		}

		this.ejectNodes.length = 0;
		this.canopyNodes = [];
		this.seatNode = null;
		this.pilotNode = null;
		if ( this.fx ) this.fx.chute.setVisible( false );

		this.alive = true;
		this.phase = 'fly';
		this.hp = this.maxHp;
		this.hitFlashT = 0;
		// 音爆状态一并复位：否则上一架飞机超音速坠毁后，重生加速时会因锁存未清而不响。
		this.speed = FLIGHT.speed;
		this.mach = this.speed / FLIGHT.soundSpeed;
		this.supersonic = false;
		this.planeCrashed = false;
		this.chuteOpen = false;
		this.ejT = 0;
		this.ejRespawn = 0;
		this.crashT = 0;
		this.diveV = 0;
		this.maneuver = null;
		this.freezeRespawn = false;
		if ( this.ghost ) this.ghost.visible = false;
		this.group.visible = true;
		this.orientation.identity();
		this.position.set( 60, FLIGHT.startAlt, 1500 );
		this.rates.roll = this.rates.pitch = this.rates.yaw = 0;
		this.surfaces.elevator = this.surfaces.aileron = this.surfaces.rudder = this.surfaces.flap = 0;
		this._camInit = false;
		this._specInit = false;
		this.camFlareT = - 1;
		for ( const h of this.hinges ) h.mesh.rotation.set( 0, 0, 0 );

	}

	// ------------------------------------------------------------ 相机
	updateCamera( camera, dt ) {

		if ( this.phase !== 'fly' ) {

			this._ejectCamera( camera, dt );
			return;

		}

		const F = FLIGHT;
		// 干扰弹镜头后拉脉冲：0.23 s 拉出，随后线性收回 → 弹幕在画面里停留约 1.5 s
		let pulse = 0;
		if ( this.camFlareT >= 0 ) {

			this.camFlareT += dt;
			if ( this.camFlareT >= F.flareCamDur ) this.camFlareT = - 1;
			else {

				const u = this.camFlareT / F.flareCamDur;
				pulse = u < 0.12 ? u / 0.12 : 1 - ( u - 0.12 ) / 0.88;

			}

		}

		const m = this.maneuver;
		let camLag = F.camLag;
		let upBasis = this.orientation;

		if ( m && ( m.type === 'cobra' || m.type === 'pendulum' || m.type === 'falling' ) ) {

			// 过失速机动（眼镜蛇 / 钟摆 / 落叶飘）：相机临时移到机体侧边跟随观察，动作结束自动收回尾后
			const right = _sideB.set( 1, 0, 0 ).applyQuaternion( m.baseQ );
			const up = _upB.set( 0, 1, 0 ).applyQuaternion( m.baseQ );
			const fwd = _fwdB.set( 0, 0, - 1 ).applyQuaternion( m.baseQ );
			const side = m.camSide || 1;
			// 以动作起始姿态为基准固定观察方位（落叶飘时机体绕枢轴旋转，镜头本身不跟着翻滚）
			_want.copy( this.position )
				.addScaledVector( right, side * F.sideCamDist )
				.addScaledVector( up, F.sideCamUp )
				.addScaledVector( fwd, - F.sideCamBack );
			_look.copy( this.position ).addScaledVector( fwd, 3 );
			upBasis = m.baseQ;
			camLag = F.sideCamLag;

		} else if ( m && m.type === 'barrel' ) {

			// 桶滚：相机留在原航迹上（忽略机身左右平移）观察飞机滚转；
			// 平移结束动作退出后，追尾机位再平滑跟回到飞机新的尾部位置
			const base = m.baseQ;
			_want.set( 0, F.camUp + F.flareCamUp * pulse, F.camBack + F.flareCamBack * pulse ).applyQuaternion( base );
			_anchor.copy( this.position ).addScaledVector( m.moveVec, - m.latNow );
			_want.add( _anchor ).addScaledVector( m.dir, m.speed0 / camLag );
			_look.set( 0, 0, - F.camLook ).applyQuaternion( base ).add( this.position );
			upBasis = base;

		} else {

			// 机体系的"后上方"偏移
			_want.set( 0, F.camUp + F.flareCamUp * pulse, F.camBack + F.flareCamBack * pulse ).applyQuaternion( this.orientation );
			// 稳态滞后补偿：指数平滑在匀速飞行下会长期偏在目标后方 v/k
			// （118 m/s ÷ 5/s ≈ 24 m），实测相机到机身 50 m 而不是设定的 26 m ——
			// 飞机只画出一半大。把目标点沿速度方向预推 v/k，滞后被抵消。
			_want.add( this.position ).addScaledVector( this.velocity, 1 / camLag );
			_look.set( 0, 0, - F.camLook ).applyQuaternion( this.orientation ).add( this.position );
			upBasis = this.orientation;

		}

		if ( ! this._camInit ) {

			this._camPos.copy( _want );
			this._camInit = true;

		} else {

			const k = 1 - Math.exp( - camLag * dt );
			this._camPos.lerp( _want, k );

		}

		// 相机"上"：世界上下与基准机体上下混合，滚转不至于把地平线转飞
		_up.set( 0, 1, 0 );
		_right.set( 0, 1, 0 ).applyQuaternion( upBasis );
		_up.lerp( _right, F.camRoll ).normalize();
		this._camUp.lerp( _up, 1 - Math.exp( - 6 * dt ) ).normalize();

		camera.position.copy( this._camPos );
		camera.up.copy( this._camUp );
		camera.lookAt( _look );

	}

	// 弹射/开伞期的旁观相机：先怼近座舱盖，再退开框住"飞行员 + 飞机"
	_ejectCamera( camera, dt ) {

		const inCanopy = this.ejT < FLIGHT.canopyT;
		const pilot = this.pilotNode ? this._nodeWorld( this.pilotNode, new Vector3() ) : null;
		const canopy = this.canopyNodes.length ? this._nodeWorld( this.canopyNodes[ 0 ], new Vector3() ) : null;

		const sinceBoom = this.planeCrashed ? Math.max( 0, this.ejT - this.crashEjT ) : 1e9;
		// 开伞就把镜头交还给飞行员：座椅顶点开伞（≈ejT 4.3）时爆炸窗口还没走完
		// （3 s），继续盯着海面的话"降落伞展开"这句提示会在水面镜头里出现。
		const boomView = sinceBoom < 3.0 && ! this.chuteOpen;

		const flat = _fwd.set( this.ejFwd.x, 0, this.ejFwd.z );
		if ( flat.lengthSq() < 1e-6 ) flat.set( 0, 0, - 1 );
		flat.normalize();
		const side = _right.set( - flat.z, 0, flat.x );

		let target = _tmp2;
		const dir = new Vector3();
		let dist;

		if ( inCanopy ) {

			// 座舱盖段：贴着座舱（飞机 + 正在脱离的座舱盖的中点）
			target.copy( this.position );
			if ( canopy ) target.add( canopy ).multiplyScalar( 0.5 );
			dir.addScaledVector( flat, - 0.6 ).addScaledVector( side, 0.72 );
			dir.y = 0.42;
			dist = 21;

		} else if ( boomView && pilot ) {

			// 爆炸窗口（坠地后 3 s）：直接看火球。飞行员这时在 200 m 高空，和火球同框需要
			// 把镜头拉到 300 m 外，两边都只剩几个像素 —— 不如各给一个镜头。
			// 机位再抬高到 0.34、拉远到 120 m：74 m / 0.30 时地平线被挤出画面，
			// 整幅只剩水面 + 一团火，看不出是"坠进海里"。
			target.copy( this.crashPos );
			dir.addScaledVector( flat, - 0.5 ).addScaledVector( side, 0.66 );
			dir.y = 0.34;
			dist = 120;

		} else if ( this.chuteOpen && pilot ) {

			// 伞盖半径 5 m，19 m 外加一点俯视正好占满画面
			target.copy( pilot );
			dir.addScaledVector( flat, - 0.62 ).addScaledVector( side, 0.6 );
			dir.y = 0.62;
			dist = 19;

		} else if ( this.ejT < FLIGHT.canopyT + 0.8 ) {

			// 座椅刚点火出舱（人还贴着机身）：侧方 34 m 拍"飞机 + 座椅喷着火往上射"
			target.copy( this.position );
			dir.addScaledVector( flat, - 0.3 ).addScaledVector( side, 0.92 );
			dir.y = 0.3;
			dist = 34;

		} else if ( pilot ) {

			// 座椅上升段：贴近人（16 m）。这时人已经离机身 30 m 以上，画面里是座椅 + 火箭焰，
			// 飞机在下方远处俯冲 —— 再拉远就什么都看不清了。
			// 机位俯角压到 0.14：火焰在人身下 0.55 m 起、往下铺 2 m 多，机位抬得高
			// 火焰就会挤到画面下边界（早前 dir.y=0.22 / dist=20 时实测焰尾已贴边）。
			target.copy( pilot );
			dir.addScaledVector( flat, - 0.4 ).addScaledVector( side, 0.9 );
			dir.y = 0.14;
			dist = 16;

		} else {

			target.copy( this.position );
			dir.addScaledVector( flat, - 0.9 );
			dir.y = 0.3;
			dist = 26;

		}

		dir.normalize();

		if ( ! this._specInit ) {

			this._specLook.copy( target );
			this._specPos.copy( target ).addScaledVector( dir, dist );
			this._specInit = true;

		} else {

			// 分镜大跳（爆炸窗口 → 开伞，注视点相距 200 m 以上）直接切镜头：
			// 靠 lerp 追过去会有半秒多的"飞越"，这半秒画面里只有一个几十米外的小黑点。
			const cut = this._specLook.distanceTo( target ) > 60;
			if ( cut ) {
				this._specLook.copy( target );
				this._specPos.copy( target ).addScaledVector( dir, dist );
			}

			// 跟随速率要够高：目标以 50–100 m/s 移动，速率低了稳态滞后就是 v·dt/k，
			// 5/s 时滞后十几米，镜头实际距离会比设定的 dist 大一倍以上。
			if ( ! cut ) this._specLook.lerp( target, Math.min( 1, ( inCanopy ? 12 : 18 ) * dt ) );
			const want = _tmp.copy( this._specLook ).addScaledVector( dir, dist );
			if ( ! cut ) this._specPos.lerp( want, Math.min( 1, ( inCanopy ? 10 : 14 ) * dt ) );

		}

		camera.position.copy( this._specPos );
		camera.up.copy( _worldUp );
		camera.lookAt( this._specLook );

	}

}
