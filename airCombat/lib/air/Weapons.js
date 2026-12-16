// 机载武器：机炮（曳光弹）+ 空对地导弹。
//
// 规则（用户指定）：
//   · 机炮弹药无限，但每打 200 发强制冷却 6 秒；
//   · 导弹每打 4 发强制冷却 12 秒。
// 两者都是"弹匣"式：打空进冷却，冷却结束自动装满。
//
// 三个子系统：
//   1. TracerRenderer —— 一段"沿速度方向拉长、永远侧对相机"的发光四边形。
//      引擎没有线拓扑，用细长 billboard 代替曳光弹；每帧重建顶点（子弹数 < 200，代价可忽略）。
//   2. 弹道 —— 机炮/高机弹共用一份子弹表（owner 区分），每帧分段做碰撞：
//      · 对地：与战车包围球求"线段-球"距离；
//      · 对空：高机弹打飞机。
//   3. 导弹 —— 有限转向的追踪弹，接近目标或撞地就炸。

import {
	Group, Mesh, Vector3,
	BufferGeometry, BufferAttribute, CylinderGeometry, ConeGeometry, BoxGeometry,
} from '../engine/index.js';
import { standard } from '../materials/Materials.js';
import { Material } from '../engine/render/Material.js';

const _a = new Vector3();
const _b = new Vector3();
const _c = new Vector3();
const _d = new Vector3();
const _prev = new Vector3();
const _tail = new Vector3();
const _tmpV = new Vector3();
const _up = new Vector3( 0, 1, 0 );
const _zAxis = new Vector3( 0, 0, 1 );
// 干扰弹抛射用的机体系三轴
const _fwdB = new Vector3();
const _sideB = new Vector3();
const _upB = new Vector3();
// 敌方导引头用的：当前视线方向与候选诱饵方向
const _losB = new Vector3();
const _candB = new Vector3();

// 敌方防空导弹：速度比之前整体调慢一档（用户要求），转弯一般、引信近。
// 正面 / 侧面 / 追尾来袭分别用桶滚 / 眼镜蛇 / 钟摆机动规避。
const SAM = { speed0: 65, speed1: 250, turn: 2.2, life: 18, prox: 18, dmg: 26 };

// 来袭方向分类（spawnSAM 时按导弹初速方向与机头朝向的夹角判定）
export const APPROACH = {
	front: { label: '正面来袭', hint: '连按 A/D 桶滚', counter: 'barrel', maneuver: '快速桶滚' },
	side: { label: '侧面来袭', hint: 'X+S 眼镜蛇', counter: 'cobra', maneuver: '眼镜蛇机动' },
	rear: { label: '追尾来袭', hint: 'X+W 钟摆', counter: 'pendulum', maneuver: '钟摆机动' },
};
export const EVADE_RANGE = 190;      // 正确机动在该距离内完成规避判定（米）

// 干扰弹：一次抛 12 枚铺成一片弹幕，弹体缓慢下坠；
// · 释放瞬间导弹离飞机较近（≤ closeDist）→ 这片弹幕能诱骗导弹；
// · 释放过早 → 导弹不理会，只有追击途中实际穿过弹幕（距任一诱饵 < hitRadius）才丢失目标自毁。
const FLARE = {
	bundle: 12, max: 48, coolTime: 0.95, life: 6.5,
	closeDist: 300,     // 近距释放判定（米）
	hitRadius: 11,      // 导弹穿过弹幕的判定半径（米）
	decoyProx: 12,      // 被诱骗后撞击诱饵的引爆半径（米）
};

// ---------------------------------------------------------------- 曳光弹
export class TracerRenderer {

	constructor( { scene, capacity = 900 } = {} ) {

		this.cap = capacity;
		this.pos = new Float32Array( capacity * 4 * 3 );
		this.col = new Float32Array( capacity * 4 * 4 );
		// 本类自己的临时量：不要和 Weapons 的 _a/_b/_c 共用（add() 的入参就是它们）
		this._dir = new Vector3();
		this._side = new Vector3();
		this._toCam = new Vector3();
		this._alt = new Vector3();

		const idx = new Uint32Array( capacity * 6 );
		for ( let i = 0; i < capacity; i ++ ) {

			const v = i * 4, o = i * 6;
			idx[ o ] = v; idx[ o + 1 ] = v + 1; idx[ o + 2 ] = v + 2;
			idx[ o + 3 ] = v + 2; idx[ o + 4 ] = v + 1; idx[ o + 5 ] = v + 3;

		}

		const g = this.geometry = new BufferGeometry();
		g.setAttribute( 'position', new BufferAttribute( this.pos, 3 ) );
		g.setAttribute( 'color', new BufferAttribute( this.col, 4 ) );
		g.setIndex( new BufferAttribute( idx, 1 ) );
		g.setDrawRange( 0, 0 );

		// 加法混合的自发光片：不参与光照、不写深度
		this.material = new Material( {
			name: 'tracer',
			lit: false,
			transparent: true,
			blending: 'additive',
			depthWrite: false,
			side: 'double',
			vertexColors: true,
			surface: /* wgsl */`
	s.albedo = vec3f( 0.0 );
	s.emissive = in.color.rgb;
	s.alpha = in.color.a;
	s.roughness = 1.0;
	s.metalness = 0.0;
`,
		} );

		this.mesh = new Mesh( g, this.material );
		this.mesh.frustumCulled = false;
		this.mesh.castShadow = false;
		this.mesh.receiveShadow = false;
		this.mesh.renderOrder = 7;
		scene.add( this.mesh );
		this.n = 0;

	}

	begin() { this.n = 0; }

	// head: 弹头（亮端）；tail: 弹尾（暗端）
	add( head, tail, r, g, b, width, camPos ) {

		if ( this.n >= this.cap ) return;
		const dir = this._dir.subVectors( head, tail );
		const len = dir.length();
		if ( len < 1e-4 ) return;
		dir.multiplyScalar( 1 / len );

		// 侧向 = 段方向 × 到相机的方向；段正好指向相机时退化，换世界上方向兜底
		const side = this._side.subVectors( camPos, head ).cross( dir ).negate();
		let L = side.length();
		if ( L < 1e-5 ) {

			side.copy( this._alt.crossVectors( dir, _up ) );
			L = side.length();
			if ( L < 1e-5 ) return;

		}

		side.multiplyScalar( width / L );

		const i = this.n * 4;
		const P = this.pos, C = this.col, o = this.n * 16;
		const p0 = i * 3;
		P[ p0 ] = head.x + side.x; P[ p0 + 1 ] = head.y + side.y; P[ p0 + 2 ] = head.z + side.z;
		P[ p0 + 3 ] = head.x - side.x; P[ p0 + 4 ] = head.y - side.y; P[ p0 + 5 ] = head.z - side.z;
		const q0 = p0 + 6;
		P[ q0 ] = tail.x + side.x * 0.5; P[ q0 + 1 ] = tail.y + side.y * 0.5; P[ q0 + 2 ] = tail.z + side.z * 0.5;
		P[ q0 + 3 ] = tail.x - side.x * 0.5; P[ q0 + 4 ] = tail.y - side.y * 0.5; P[ q0 + 5 ] = tail.z - side.z * 0.5;

		// 头端过曝（bloom 会带出光晕），尾端淡出
		C[ o ] = r; C[ o + 1 ] = g; C[ o + 2 ] = b; C[ o + 3 ] = 1.0;
		C[ o + 4 ] = r; C[ o + 5 ] = g; C[ o + 6 ] = b; C[ o + 7 ] = 1.0;
		C[ o + 8 ] = r * 0.3; C[ o + 9 ] = g * 0.22; C[ o + 10 ] = b * 0.14; C[ o + 11 ] = 0.0;
		C[ o + 12 ] = r * 0.3; C[ o + 13 ] = g * 0.22; C[ o + 14 ] = b * 0.14; C[ o + 15 ] = 0.0;

		this.n ++;

	}

	end() {

		this.geometry.setDrawRange( 0, this.n * 6 );
		this.geometry.attributes.position.needsUpdate = true;
		this.geometry.attributes.color.needsUpdate = true;
		this.mesh.visible = this.n > 0;

	}

}

// ---------------------------------------------------------------- 机炮子弹
// 子弹要"小椭圆形"，不能是一根光柱。做法：一圈顶点围成椭圆，中心最亮、边缘全透明，
// 加法混合下自然长成一颗发光椭圆核。椭圆永远正对相机，长轴取弹道在成像平面上的投影：
// 侧面看是短椭圆，正好顺着弹道看就是一个圆点 —— 任何视角都不会再拉成长棍。
export class BulletOval {

	constructor( { scene, capacity = 512, segments = 12 } = {} ) {

		const SEG = this.seg = segments;
		const V = SEG + 1;               // 每颗：1 个中心 + 一圈边缘
		this.cap = capacity;
		this.pos = new Float32Array( capacity * V * 3 );
		this.col = new Float32Array( capacity * V * 4 );

		const idx = new Uint32Array( capacity * SEG * 3 );
		for ( let i = 0; i < capacity; i ++ ) {

			const b = i * V, o = i * SEG * 3;
			for ( let k = 0; k < SEG; k ++ ) {

				idx[ o + k * 3 ] = b;
				idx[ o + k * 3 + 1 ] = b + 1 + k;
				idx[ o + k * 3 + 2 ] = b + 1 + ( k + 1 ) % SEG;

			}

		}

		const g = this.geometry = new BufferGeometry();
		g.setAttribute( 'position', new BufferAttribute( this.pos, 3 ) );
		g.setAttribute( 'color', new BufferAttribute( this.col, 4 ) );
		g.setIndex( new BufferAttribute( idx, 1 ) );
		g.setDrawRange( 0, 0 );

		this.material = new Material( {
			name: 'bulletOval',
			lit: false,
			transparent: true,
			blending: 'additive',
			depthWrite: false,
			side: 'double',
			vertexColors: true,
			surface: /* wgsl */`
	s.albedo = vec3f( 0.0 );
	s.emissive = in.color.rgb;
	s.alpha = in.color.a;
	s.roughness = 1.0;
	s.metalness = 0.0;
`,
		} );

		this.mesh = new Mesh( g, this.material );
		this.mesh.frustumCulled = false;
		this.mesh.castShadow = false;
		this.mesh.receiveShadow = false;
		this.mesh.renderOrder = 7;
		scene.add( this.mesh );
		this.n = 0;

		this._view = new Vector3();
		this._ax = new Vector3();
		this._ay = new Vector3();
		this._proj = new Vector3();

	}

	begin() { this.n = 0; }

	// center: 弹头位置；vel: 速度（定椭圆长轴）；rL / rS: 长、短半轴（米）
	add( center, vel, rgb, rL, rS, camPos ) {

		if ( this.n >= this.cap ) return;
		const view = this._view.subVectors( center, camPos );
		const d = view.length();
		if ( d < 0.5 ) return;
		view.multiplyScalar( 1 / d );

		// 弹道在成像平面（垂直于视线）上的投影 → 椭圆长轴
		const proj = this._proj.copy( vel );
		const vl = proj.length();
		proj.addScaledVector( view, - proj.dot( view ) );
		const pl = proj.length();
		let aL = rL, aS = rS;

		if ( vl > 1 && pl > vl * 0.12 ) {

			this._ax.copy( proj ).multiplyScalar( 1 / pl );

		} else {

			// 几乎顺着弹道看（追尾视角）：退化成圆点，横向随便挑一个方向
			this._ax.crossVectors( view, _up );
			if ( this._ax.lengthSq() < 1e-6 ) this._ax.set( 1, 0, 0 );
			else this._ax.normalize();
			aL = aS = ( rL + rS ) * 0.5;

		}

		this._ay.crossVectors( view, this._ax ).normalize();

		const i = this.n * ( this.seg + 1 );
		const P = this.pos, C = this.col;
		const p0 = i * 3, c0 = i * 4;
		P[ p0 ] = center.x; P[ p0 + 1 ] = center.y; P[ p0 + 2 ] = center.z;
		C[ c0 ] = rgb[ 0 ]; C[ c0 + 1 ] = rgb[ 1 ]; C[ c0 + 2 ] = rgb[ 2 ]; C[ c0 + 3 ] = 1.0;

		const step = Math.PI * 2 / this.seg;
		for ( let k = 0; k < this.seg; k ++ ) {

			const a = k * step;
			const ca = Math.cos( a ) * aL, sa = Math.sin( a ) * aS;
			const q = p0 + ( k + 1 ) * 3, qc = c0 + ( k + 1 ) * 4;
			P[ q ] = center.x + this._ax.x * ca + this._ay.x * sa;
			P[ q + 1 ] = center.y + this._ax.y * ca + this._ay.y * sa;
			P[ q + 2 ] = center.z + this._ax.z * ca + this._ay.z * sa;
			// 边缘 alpha = 0：椭圆没有硬边，加法混合下就是一团圆润的光
			C[ qc ] = rgb[ 0 ] * 0.55; C[ qc + 1 ] = rgb[ 1 ] * 0.55; C[ qc + 2 ] = rgb[ 2 ] * 0.55; C[ qc + 3 ] = 0.0;

		}

		this.n ++;

	}

	end() {

		this.geometry.setDrawRange( 0, this.n * this.seg * 3 );
		this.geometry.attributes.position.needsUpdate = true;
		this.geometry.attributes.color.needsUpdate = true;
		this.mesh.visible = this.n > 0;

	}

}

// ---------------------------------------------------------------- 武器总成
export class Weapons {

	// 音频层是可选依赖，而且是最容易"版本对不上"的一层（浏览器缓存了旧 Sound.js 时
	// 方法会短暂缺失）。这里统一走一个安全派发：方法不存在就静默降级成没声音。
	// 绝对不能让它抛 —— 调用点在 rAF 主循环里，抛一次整帧就断，画面会永久卡死。
	_sfx( name, ...args ) {

		const s = this.sound;
		if ( ! s ) return;
		const fn = s[ name ];
		if ( typeof fn === 'function' ) return fn.apply( s, args );
		if ( ! s.__missing ) s.__missing = new Set();
		if ( ! s.__missing.has( name ) ) {

			s.__missing.add( name );
			console.warn( `[air] Sound.${name}() 不存在，已降级为静音（多半是浏览器缓存了旧版 Sound.js，硬刷新即可）` );

		}

	}

	constructor( { scene, fx, flight, sound = null } ) {

		this.scene = scene;
		this.fx = fx;
		this.flight = flight || null;
		this.sound = sound;      // 可选：没有音效层时全部是空操作
		this.camera = null;      // update() 里记下，给距离衰减用
		this.ground = null;      // AirApp 在 GroundForces 建好后挂上
		this.onEvent = null;     // ( kind, text )

		// 机炮：200 发 / 冷却 6 秒，射速 1800 发/分（30 发/秒 → 约 6.7 秒打完一个弹匣）
		this.cannon = { max: 200, ammo: 200, coolTime: 6, cool: 0, interval: 1 / 30, acc: 0, speed: 940, life: 2.4, dmg: 2.2 };
		// 导弹：4 发 / 冷却 12 秒
		this.missile = { max: 4, ammo: 4, coolTime: 12, cool: 0, speed0: 150, speed1: 560, dmg: 140, life: 12, turn: 4.6, prox: 16 };

		this.bullets = [];
		this.missiles = [];
		this.tracers = new TracerRenderer( { scene, capacity: 2048 } );
		this.ovals = new BulletOval( { scene, capacity: 512 } );   // 机炮子弹（小椭圆光点）
		this._pylon = 0;

		// 锁定：机头前方锥形（扇形面）内的目标先"搜索"，持续对准 need 秒后"锁定"。
		// 锁定目标导弹必定追踪；没锁也能打（退回旧的"锥内最近"兜底）。
		this.lock = {
			target: null, t: 0, locked: false, dist: 0, inCone: [],
			acquire: Math.cos( 12 * Math.PI / 180 ), keep: Math.cos( 17 * Math.PI / 180 ),
			range: 2600, keepRange: 3000, need: 0.35, grace: 0.45, lost: 0,
		};

		// 热诱饵（干扰弹）：一次抛 12 枚铺成弹幕（约 1 秒一组），整机 48 枚（4 组），重生补满。
		// 释放后弹体脱载机、被阻力拽慢并缓慢下坠；是否有效见 _releaseFlares / _updateSAMS。
		this.flare = { max: FLARE.max, ammo: FLARE.max, bundle: FLARE.bundle, coolTime: FLARE.coolTime, cool: 0, life: FLARE.life };
		this.flares = [];
		this._flareBundle = 0;

		// 敌方防空导弹（GroundForces 调 spawnSAM 发射），独立于玩家的对地导弹
		this.sams = [];
		this.samSeq = 0;
		this._incoming = 0;
		this._threatDist = Infinity;
		this._threatApproach = null;
		this._alarmT = 0;
		this._alarmOn = false;
		// 成功规避回调：{ id, maneuver, approach, dist } —— 由 AirApp 挂上，用于记录精彩瞬间
		this.onEvade = null;

		this._buildMissileAssets();

	}

	_buildMissileAssets() {

		const body = standard( {
			name: 'missileBody', color: 0xa8a49c, roughness: 0.42, metalness: 0.35,
		} );
		const dark = standard( { name: 'missileDark', color: 0x2a2a2c, roughness: 0.7, metalness: 0.1 } );

		const makeOne = () => {

			const g = new Group();
			const b = new Mesh( new CylinderGeometry( 0.15, 0.15, 2.6, 14, 1 ), body );
			b.rotation.x = Math.PI / 2;
			b.position.z = 0.5;
			g.add( b );
			const nose = new Mesh( new ConeGeometry( 0.15, 0.8, 14, 1 ), body );
			nose.rotation.x = Math.PI / 2;
			nose.position.z = 2.2;
			g.add( nose );
			// 尾翼：四片小盒子绕 Z 排开
			for ( let i = 0; i < 4; i ++ ) {

				const f = new Mesh( new BoxGeometry( 0.02, 0.5, 0.7 ), dark );
				f.position.set( 0, 0.26, - 0.45 );
				f.rotation.z = i * Math.PI / 2;
				g.add( f );

			}

			g.traverse( ( o ) => { if ( o.isMesh ) { o.castShadow = false; o.receiveShadow = false; } } );
			return g;

		};

		this.makeMissile = makeOne;

	}

	// ---------------------------------------------------------------- 每帧
	update( dt, input, camera ) {

		if ( this.flight ) this._updateLock( dt );
		if ( this.flight ) this._updateGuns( dt, input );
		this.camera = camera || this.camera;

		// 重生（R 键或坠毁后自动复活）要把消耗品与来袭弹清干净，否则上一命飞出去的
		// 导弹会追着新飞机打，干扰弹也不会补满。
		const alive = !! this.flight && this.flight.alive && this.flight.phase === 'fly';
		if ( alive && ! this._wasAlive ) this._resetAfterRespawn();
		this._wasAlive = alive;

		// 弹匣冷却
		for ( const w of [ this.cannon, this.missile, this.flare ] ) {

			if ( w.cool > 0 ) {

				w.cool -= dt;
				if ( w.cool <= 0 ) {

					w.cool = 0;
					if ( w !== this.flare ) w.ammo = w.max;   // 干扰弹不自动补满

				}

			}

		}

		this._updateFlares( dt, input );
		this._updateBullets( dt, camera );
		this._updateMissiles( dt );
		this._updateSAMS( dt );

	}

	// ---------------------------------------------------------------- 锁定
	// 每帧在机头前方的锥形里挑目标：角度越正、距离越近分越高；已经在锁的目标加一点粘性，
	// 避免两辆车在锥边缘时来回跳。持续对准 need 秒才算"锁定"，锁定后导弹必定追踪它。
	_updateLock( dt ) {

		const L = this.lock, f = this.flight;
		L.inCone.length = 0;
		if ( ! f || f.phase !== 'fly' || ! f.alive || ! this.ground ) {

			L.target = null; L.t = 0; L.locked = false; L.lost = 0;
			return;

		}

		_b.set( 0, 0, - 1 ).applyQuaternion( f.orientation );
		const p = f.position;
		let best = null, bestScore = - Infinity;

		for ( const v of this.ground.vehicles ) {

			if ( ! v.alive ) continue;
			_a.set( v.pos.x - p.x, v.pos.y + 1.2 - p.y, v.pos.z - p.z );
			const d = _a.length();
			if ( d > L.keepRange ) continue;
			const dot = _a.dot( _b ) / Math.max( d, 1e-3 );
			if ( dot > L.acquire && d < L.range ) {

				L.inCone.push( v );
				let score = dot - d * 1e-5;
				if ( v === L.target ) score += 0.02;
				if ( score > bestScore ) { bestScore = score; best = v; }

			} else if ( v === L.target && dot > L.keep ) {

				// 目标还在"保持"锥里：不算候选，但先别丢
				best = best || v;

			}

		}

		if ( best && best === L.target ) {

			L.t += dt;
			L.lost = 0;

		} else if ( ! best && L.target && L.lost < L.grace ) {

			// 目标短暂滑出锥外：先留着（保持锁定计时），超过 grace 秒才真丢
			L.lost += dt;
			best = L.target;

		} else {

			L.t = 0;
			L.lost = 0;

		}

		L.target = best;
		L.dist = best ? Math.hypot( best.pos.x - p.x, best.pos.y + 1.2 - p.y, best.pos.z - p.z ) : 0;
		L.locked = !! best && L.t >= L.need;

	}

	// ---------------------------------------------------------------- 机炮 / 导弹发射
	_updateGuns( dt, input ) {

		const f = this.flight;
		const canFire = f.phase === 'fly' && f.alive;
		const c = this.cannon;
		if ( canFire && input && input.cannon && c.cool <= 0 ) {

			c.acc += dt;
			while ( c.acc >= c.interval && c.ammo > 0 ) {

				c.acc -= c.interval;
				this._spawnCannonRound();
				c.ammo --;
				if ( c.ammo <= 0 ) {

					c.cool = c.coolTime;
					if ( this.onEvent ) this.onEvent( 'gunEmpty', '机炮过热 · 冷却 ' + c.coolTime + ' 秒' );
					break;

				}

			}

		} else {

			// 松扳机就把节流清零：否则攒着的累计时间会在下一次扣扳机时"喷"出一串
			c.acc = 0;

		}

		if ( canFire && input && input.missile && this.missile.cool <= 0 && this.missile.ammo > 0 ) {

			this._spawnMissile();
			this.missile.ammo --;
			if ( this.missile.ammo <= 0 ) {

				this.missile.cool = this.missile.coolTime;
				if ( this.onEvent ) this.onEvent( 'mslEmpty', '导弹挂架复位 · 冷却 ' + this.missile.coolTime + ' 秒' );

			}

		}

	}

	_spawnCannonRound() {

		const f = this.flight;
		// 炮口：机头右侧（Su-27 的 GSh-30-1），机体系 (0.22, -0.02, -1.12) 单位 × 10 m
		_a.set( 0.22, - 0.02, - 1.12 ).multiplyScalar( 10 ).applyQuaternion( f.orientation ).add( f.position );
		_b.set( 0, 0, - 1 ).applyQuaternion( f.orientation );
		const s = 0.0035;
		const dir = new Vector3(
			_b.x + ( Math.random() - 0.5 ) * s,
			_b.y + ( Math.random() - 0.5 ) * s,
			_b.z + ( Math.random() - 0.5 ) * s,
		).normalize();

		const v = new Vector3().copy( dir ).multiplyScalar( this.cannon.speed ).add( f.velocity );
		// 子弹画成一颗小椭圆光点（3.4 × 1.7 m），不再拉成几十米的光柱。
		// 每发尺寸带一点随机，30 发/秒连起来才不会像同一条直线上的等距刻度。
		const j = 0.88 + Math.random() * 0.28;
		this.bullets.push( {
			p: _a.clone(), v, life: this.cannon.life, dmg: this.cannon.dmg,
			owner: 'plane', rL: 1.7 * j, rS: 0.85 * j, rgb: [ 5.2, 3.9, 1.9 ],
		} );

		if ( this.fx ) this.fx.muzzleFlash( _a, dir, 1.35, [ 3.2, 2.2, 0.9 ] );
		this._sfx( 'cannon', 0 );

	}

	_spawnMissile() {

		const f = this.flight;
		this._pylon ++;
		const side = this._pylon % 2 ? 1 : - 1;   // 左右挂架交替
		const p = new Vector3( side * 0.52, - 0.12, 0.15 ).multiplyScalar( 10 ).applyQuaternion( f.orientation ).add( f.position );
		const dir = new Vector3( 0, 0, - 1 ).applyQuaternion( f.orientation );

		const node = this.makeMissile();
		node.position.copy( p );
		this.scene.add( node );

		const m = {
			node, p, v: new Vector3().copy( dir ).multiplyScalar( this.missile.speed0 ),
			speed: this.missile.speed0, life: this.missile.life, target: null, trailAcc: 0,
		};
		m.target = this.lock.target || this._pickTarget( p, dir );
		this.missiles.push( m );

		if ( this.fx ) this.fx.muzzleFlash( p, dir, 1.6, [ 3.0, 1.7, 0.55 ] );
		this._sfx( 'missileLaunch' );
		if ( this.onEvent ) this.onEvent( 'launch', '导弹发射' );

	}

	_pickTarget( p, dir ) {

		if ( ! this.ground ) return null;
		let best = null, bestD = Infinity;
		for ( const v of this.ground.vehicles ) {

			if ( ! v.alive ) continue;
			_a.set( v.pos.x - p.x, v.pos.y + 1.2 - p.y, v.pos.z - p.z );
			const d = _a.length();
			if ( d > 2600 ) continue;
			_a.multiplyScalar( 1 / d );
			if ( _a.dot( dir ) < 0.45 ) continue;   // 只锁定机头前方 ~63° 锥内
			if ( d < bestD ) { bestD = d; best = v; }

		}

		return best;

	}

	_resetAfterRespawn() {

		this.flare.ammo = this.flare.max;
		this.flare.cool = 0;
		this.flares.length = 0;
		for ( const s of this.sams ) this.scene.remove( s.node );
		this.sams.length = 0;
		this._incoming = 0;
		this._threatDist = Infinity;
		this._threatApproach = null;
		this._alarmT = 0;
		this._alarmOn = false;
		this.lock.target = null;
		this.lock.t = 0;
		this.lock.locked = false;

	}

	// ---------------------------------------------------------------- 热诱饵
	// 一次抛 12 枚：在机尾后方铺成一片横向 ~38 m、上下错开的弹幕；先继承一小部分载机速度，
	// 随即被阻力拽慢、在重力作用下缓慢下坠（终端约 4 m/s），在释放点后方飘 6 秒多。
	// 是否骗得走导弹不在这里决定 —— 见 _releaseFlares 的近距离标记与 _updateSAMS 的穿幕判定。
	_updateFlares( dt, input ) {

		const f = this.flight;
		const fl = this.flare;

		if ( f && f.phase === 'fly' && f.alive && input && input.flare && fl.cool <= 0 ) {

			if ( fl.ammo > 0 ) this._releaseFlares();
			else if ( this.onEvent ) this.onEvent( 'flareEmpty', '干扰弹已耗尽 · 重生后补满' );

		}

		for ( let i = this.flares.length - 1; i >= 0; i -- ) {

			const s = this.flares[ i ];
			s.life -= dt;
			if ( s.life <= 0 ) { this.flares.splice( i, 1 ); continue; }

			// 缓慢下坠：重力 5.5、阻力 1.35/s → 终端下落速度约 4 m/s
			s.v.y -= 5.5 * dt;
			s.v.multiplyScalar( Math.exp( - 1.35 * dt ) );
			s.p.addScaledVector( s.v, dt );

			const g = this.ground ? this.ground.groundHeight( s.p.x, s.p.z ) : 0;
			if ( s.p.y < g + 0.6 ) {

				s.p.y = g + 0.6;
				s.v.set( s.v.x * 0.3, 0, s.v.z * 0.3 );

			}

			if ( this.fx ) this.fx.flare( s.p, s.v, dt, s.life );

		}

	}

	_releaseFlares() {

		const f = this.flight;
		const fl = this.flare;
		fl.ammo = Math.max( 0, fl.ammo - fl.bundle );
		fl.cool = fl.coolTime;
		const bid = ++ this._flareBundle;

		_fwdB.set( 0, 0, - 1 ).applyQuaternion( f.orientation );
		_sideB.set( 1, 0, 0 ).applyQuaternion( f.orientation );
		_upB.set( 0, 1, 0 ).applyQuaternion( f.orientation );

		// 12 枚排成 3 排 × 4 列，铺成一片弹幕（横向 ±19 m、前后与高度错开）
		const cols = 4, rows = Math.ceil( fl.bundle / cols );
		for ( let i = 0; i < fl.bundle; i ++ ) {

			const cx = i % cols, rz = Math.floor( i / cols );
			const lat = ( ( cx + 0.5 ) / cols - 0.5 ) * 38 + ( Math.random() - 0.5 ) * 5;
			const dep = - ( 0.5 - ( rz + 0.5 ) / rows ) * 8 + ( Math.random() - 0.5 ) * 3;
			const p = new Vector3()
				.addScaledVector( _sideB, lat )
				.addScaledVector( _upB, - 1.2 - Math.random() * 3.0 )
				.addScaledVector( _fwdB, - 2.0 + dep )
				.add( f.position );

			// 只继承 22% 的载机速度 + 少量抛射初速 → 很快落到机尾后方，然后慢慢飘落
			const v = new Vector3().copy( f.velocity ).multiplyScalar( 0.22 )
				.addScaledVector( _sideB, lat * 0.18 + ( Math.random() - 0.5 ) * 4 )
				.addScaledVector( _upB, - 1.5 - Math.random() * 4.5 )
				.addScaledVector( _fwdB, - 5 + ( Math.random() - 0.5 ) * 4 );

			this.flares.push( { p, v, life: fl.life * ( 0.8 + Math.random() * 0.2 ), bundle: bid } );

		}

		// 近距离判定：只有「释放这一刻」导弹已经在飞机附近（≤ closeDist），这片弹幕才能诱骗它；
		// 提前很远释放的弹幕不参与诱骗（导弹只有穿过弹幕才丢目标，见 _updateSAMS）。
		for ( const s of this.sams ) {

			if ( s.state === 'track' && s.p.distanceTo( f.position ) <= FLARE.closeDist ) s.seducedBy = bid;

		}

		// 镜头短暂后拉，让机尾后方的弹幕留在画面里
		if ( f.pulseFlareCam ) f.pulseFlareCam();

		this._sfx( 'flare' );
		if ( this.onEvent ) this.onEvent( 'flare', fl.ammo > 0 ? '释放干扰弹 ×' + fl.bundle + ' · 剩 ' + fl.ammo : '干扰弹已耗尽' );

	}

	// 给某发敌方导弹挑近距离释放的诱饵（s.seducedBy 指向释放时它已在近距的那一组弹幕）。
	// 返回 null 表示继续咬飞机。
	_pickDecoy( s ) {

		if ( ! s.seducedBy || ! this.flares.length ) return null;
		let best = null, bestD = Infinity;
		for ( const fl of this.flares ) {

			if ( fl.life <= 0 || fl.bundle !== s.seducedBy ) continue;
			const d = _candB.subVectors( fl.p, s.p ).length();
			if ( d > 600 ) continue;
			if ( d < bestD ) { bestD = d; best = fl; }

		}

		return best;

	}

	// ---------------------------------------------------------------- 敌方防空导弹
	// 来袭方向分类：按发射瞬间导弹速度方向与飞机机头方向的点积判定
	// 正面（迎头飞来）/ 追尾（从后咬上）/ 侧面（横切）
	_classifyApproach( dir ) {

		const f = this.flight;
		if ( ! f || ! f.alive || f.phase !== 'fly' ) return 'side';
		_fwdB.set( 0, 0, - 1 ).applyQuaternion( f.orientation ).normalize();
		const d = _candB.copy( dir ).normalize().dot( _fwdB );
		if ( d < - 0.45 ) return 'front';
		if ( d > 0.45 ) return 'rear';
		return 'side';

	}

	spawnSAM( from, dir, opts = {} ) {

		const o = Object.assign( {}, SAM, opts );
		const node = this.makeMissile();
		node.position.copy( from );
		this.scene.add( node );

		const approach = o.approach || this._classifyApproach( dir );
		const s = {
			node, p: from.clone(),
			v: new Vector3().copy( dir ).normalize().multiplyScalar( o.speed0 ),
			speed: o.speed0, speed0: o.speed0, speed1: o.speed1, turn: o.turn, life: o.life,
			prox: o.prox, dmg: o.dmg, id: ++ this.samSeq, trailAcc: 0,
			approach,
			state: 'track',        // track 咬飞机 / decoy 被近距弹幕诱骗 / lost 丢失目标自毁中
			decoy: null,           // 当前盯着的诱饵
			seducedBy: 0,          // 释放时处于近距的那组弹幕 id（0 = 无）
			lostT: 0,              // lost 状态下剩余自毁倒计时
		};
		this.sams.push( s );

		if ( this.fx ) this.fx.muzzleFlash( from, dir, 1.5, [ 2.8, 1.5, 0.5 ] );
		this._sfx( 'samLaunch', this.camera ? this.camera.position.distanceTo( from ) : 0 );

		return s;

	}

	_steer( s, tgt, vel, lead, dt ) {

		_b.subVectors( tgt, s.p );
		const d = _b.length();
		_a.copy( s.v ).normalize();
		_b.multiplyScalar( 1 / Math.max( d, 1e-3 ) );
		// 少量提前量：咬飞机时偏一点拦截航线，咬诱饵时直冲（诱饵几乎不横向移动）
		if ( lead && vel ) _b.addScaledVector( vel, 0.0012 ).normalize();
		_a.lerp( _b, Math.min( 1, s.turn * dt ) ).normalize();
		s.v.copy( _a ).multiplyScalar( s.speed );

	}

	// 导弹本帧飞行路径是否穿过任一枚燃烧中的诱饵（半径 FLARE.hitRadius）
	_checkFlareIntercept( p0, p1 ) {

		for ( const fl of this.flares ) {

			if ( fl.life <= 0 ) continue;
			if ( segmentSphere( p0, p1, fl.p, FLARE.hitRadius ) ) return fl;

		}

		return null;

	}

	_updateSAMS( dt ) {

		const f = this.flight;
		const planeAlive = !! f && f.alive && f.phase === 'fly';
		let incoming = 0, nearest = Infinity, nearestApproach = null;

		for ( let i = this.sams.length - 1; i >= 0; i -- ) {

			const s = this.sams[ i ];
			s.life -= dt;
			s.speed = Math.min( s.speed1, s.speed + 90 * dt );
			_prev.copy( s.p );
			let boom = false, hitPlane = false, boomScale = 1.1;

			// ---- 状态迁移（正在咬飞机的）：正确机动规避 / 近距弹幕诱骗
			if ( s.state === 'track' ) {

				if ( planeAlive ) {

					const want = APPROACH[ s.approach ].counter;
					const cur = f.maneuver ? f.maneuver.type : null;
					const dist = s.p.distanceTo( f.position );
					if ( cur && cur === want && dist < EVADE_RANGE ) {

						// 对应方向的规避机动在导弹逼近时完成：导弹丢失目标，掠过自毁
						s.state = 'lost';
						s.lostT = 0.3;
						if ( this.onEvade ) this.onEvade( { id: s.id, maneuver: cur, approach: s.approach, dist } );
						if ( this.onEvent ) this.onEvent( 'evade', APPROACH[ s.approach ].maneuver + '规避成功！' );

					}

				}

				if ( s.state === 'track' && planeAlive && s.seducedBy ) {

					const fl = this._pickDecoy( s );
					if ( fl ) { s.state = 'decoy'; s.decoy = fl; s.seducedBy = 0; }

				}

			}

			// ---- 运动 / 命中判定
			if ( s.state === 'track' ) {

				if ( planeAlive ) {

					incoming ++;
					const d = s.p.distanceTo( f.position );
					if ( d < nearest ) { nearest = d; nearestApproach = s.approach; }
					this._steer( s, f.position, f.velocity, true, dt );
					s.p.addScaledVector( s.v, dt );

					// 飞行路径穿过干扰弹幕 → 导引头被强光致盲/丢失目标，自毁
					if ( this._checkFlareIntercept( _prev, s.p ) ) {

						s.state = 'lost';
						s.lostT = 0.22;
						if ( this.onEvent ) this.onEvent( 'flareEvade', '导弹穿过干扰弹幕 · 丢失目标自毁' );

					} else if ( s.p.distanceTo( f.position ) < s.prox ) {

						boom = true; hitPlane = true; boomScale = 1.4;

					}

				} else {

					// 飞机已不在：直飞
					s.v.normalize().multiplyScalar( s.speed );
					s.p.addScaledVector( s.v, dt );

				}

			} else if ( s.state === 'decoy' ) {

				const fl = s.decoy;
				if ( ! fl || fl.life <= 0 || ! this.flares.includes( fl ) ) {

					// 诱饵烧完还没撞上：导弹丢了目标，自毁
					s.state = 'lost';
					s.lostT = 0.2;

				} else {

					this._steer( s, fl.p, null, false, dt );
					s.p.addScaledVector( s.v, dt );
					if ( s.p.distanceTo( fl.p ) < FLARE.decoyProx ) {

						boom = true; boomScale = 1.05;
						if ( this.onEvent ) this.onEvent( 'flareEvade', '干扰弹诱骗成功 · 导弹自毁' );

					}

				}

			} else {

				// lost：直飞 + 定时自毁（不再追踪飞机，不再造成伤害）
				s.v.normalize().multiplyScalar( s.speed );
				s.p.addScaledVector( s.v, dt );
				s.lostT -= dt;
				if ( s.lostT <= 0 ) boom = true;

			}

			if ( ! boom && this.ground && s.p.y <= this.ground.groundHeight( s.p.x, s.p.z ) ) boom = true;
			if ( ! boom && s.life <= 0 ) boom = true;

			// ---- 姿态与尾焰
			_a.copy( s.v ).normalize();
			s.node.position.copy( s.p );
			s.node.quaternion.setFromUnitVectors( _zAxis, _a );

			_tail.copy( s.p ).addScaledVector( _a, - 1.2 );
			if ( this.fx ) {

				this.fx.rocketExhaust( _tail, _a, dt );
				s.trailAcc += dt;
				while ( s.trailAcc > 0.02 ) {

					s.trailAcc -= 0.02;
					this.fx.missileSmoke( _tail, s.v );

				}

			}

			if ( boom ) {

				if ( this.fx ) this.fx.explode( s.p, boomScale );
				this._sfx( 'boom', this.camera ? this.camera.position.distanceTo( s.p ) : 0, 1.2 );
				if ( hitPlane && f && f.alive && f.phase === 'fly' ) {

					f.hit( s.dmg, s.p );
					if ( this.onEvent ) this.onEvent( 'samHit', '被防空导弹命中 · 机体 ' + Math.max( 0, Math.ceil( f.hp ) ) );

				}

				this.scene.remove( s.node );
				this.sams.splice( i, 1 );

			}

		}

		this._incoming = incoming;
		this._threatDist = nearest;
		this._threatApproach = nearestApproach;
		this._updateAlarm( dt );

	}

	// 来袭告警音：离得越近间隔越短（0.85 s → 0.08 s）、音调越尖
	_updateAlarm( dt ) {

		const d = this._threatDist;
		if ( ! ( d < Infinity ) ) { this._alarmT = 0; this._alarmOn = false; return; }
		const u = Math.max( 0, Math.min( 1, ( 1500 - d ) / ( 1500 - 90 ) ) );
		const interval = 0.85 - 0.77 * Math.pow( u, 1.2 );
		if ( ! this._alarmOn ) { this._alarmOn = true; this._alarmT = interval; }
		this._alarmT += dt;
		if ( this._alarmT >= interval ) {

			this._alarmT = 0;
			this._sfx( 'missileAlarm', u );

		}

	}

	// HUD：正在咬飞机的敌方导弹数（诱骗/丢失目标的不算）
	get incoming() { return this._incoming; }

	// HUD：最近一枚来袭导弹的距离与方向（无威胁时返回 null）
	get threat() {

		return this._threatDist < Infinity ? { dist: this._threatDist, approach: this._threatApproach } : null;

	}

	// HUD：告警紧迫度 0..1（用于闪烁频率）
	get alarmUrgency() {

		if ( ! ( this._threatDist < Infinity ) ) return 0;
		return Math.max( 0, Math.min( 1, ( 1500 - this._threatDist ) / ( 1500 - 90 ) ) );

	}

	// ---------------------------------------------------------------- 子弹
	_updateBullets( dt, camera ) {

		const tr = this.tracers;
		const ov = this.ovals;
		tr.begin();
		ov.begin();
		const camPos = camera ? camera.position : _tmpV.set( 0, 0, 0 );

		for ( let i = this.bullets.length - 1; i >= 0; i -- ) {

			const b = this.bullets[ i ];
			_prev.copy( b.p );
			b.p.addScaledVector( b.v, dt );
			b.life -= dt;

			let dead = b.life <= 0;

			if ( ! dead && b.owner === 'plane' && this.ground ) {

				const v = this.ground.hitSegment( _prev, b.p, 4.2 );
				if ( v ) {

					this.ground.damage( v, b.dmg, b.p, 'cannon' );
					if ( this.fx ) {

						this.fx.impact( b.p, 'metal' );
						this.fx.blast( b.p, 0.75 );   // 打在装甲上也要有炸点

					}
					dead = true;

				}

			}

			if ( ! dead && b.owner === 'aa' && this.flight ) {

				if ( this.flight.phase === 'fly' && this.flight.alive && segmentSphere( _prev, b.p, this.flight.position, 6.2 ) ) {

					this.flight.hit( b.dmg, b.p );
					if ( this.fx ) {

						this.fx.impact( b.p, 'metal' );
						this.fx.blast( b.p, 0.55 );   // 命中机体：一小团曳光爆点

					}
					dead = true;

				}

			}

			if ( ! dead ) {

				const gh = this.ground ? this.ground.groundHeight( b.p.x, b.p.z ) : 0;
				if ( b.p.y <= gh ) {

					if ( this.fx ) {

						this.fx.impact( b.p, gh <= 0.02 ? 'water' : 'ground' );
						this.fx.blast( b.p, 0.9 );   // 打在土石/水面上要看得见炸点，不能只有尘土

					}
					dead = true;

				}

			}

			if ( dead ) {

				// 高机弹是时间引信：飞到点就空爆（一小团火光 + 黑烟），弹幕才有"炸开"的层次
				if ( b.life <= 0 && b.owner === 'aa' && this.fx ) this.fx.flak( b.p, 1 );
				this.bullets.splice( i, 1 );
				continue;

			}

			const dist = camPos.distanceTo( b.p );

			if ( b.owner === 'plane' ) {

				// 机炮弹：一颗会发的椭圆光点。远处按距离略微放大，免得飞出几百米就彻底看不见；
				// 但放大要封顶 —— 弹道是往远处收拢的，远处越放越大就会在准星附近糊成一片白。
				const grow = 1 + Math.min( dist, 700 ) * 0.0014;
				ov.add( b.p, b.v, b.rgb, b.rL * grow, b.rS * grow, camPos );
				continue;

			}

			// 高机弹：仍是长曳光 —— 远处那一片弹幕要靠它才看得出来
			const sp = b.v.length();
			_tail.copy( b.p ).addScaledVector( b.v, - b.len / Math.max( 1, sp ) );
			const width = b.width + dist * 0.0022;
			// 高机弹贴到相机脸上时，30 m 长的光条会横贯整个屏幕（一条巨大的光柱）。
			// 距离相机 40 m 内按距离淡出并收窄：远看是密集弹幕，贴脸时不再糊屏。
			const near = Math.min( 1, Math.max( 0, ( dist - 8 ) / 32 ) );
			if ( near > 0.02 ) {

				tr.add( b.p, _tail, b.rgb[ 0 ] * near, b.rgb[ 1 ] * near, b.rgb[ 2 ] * near, width * ( 0.4 + 0.6 * near ), camPos );

			}

		}

		tr.end();
		ov.end();

	}

	// 供战车调用：高射机枪曳光弹。fuse = 时间引信（秒）：飞到点就空爆，不落到几公里外的海面上
	spawnAA( from, dir, speed = 780, dmg = 0.85, len = 30, rgb = [ 3.1, 1.15, 0.32 ], fuse = 2.6 ) {

		this.bullets.push( {
			p: from.clone(), v: new Vector3().copy( dir ).multiplyScalar( speed ), life: fuse, dmg,
			owner: 'aa', len, width: 0.6, rgb,
		} );
		this._sfx( 'aaShot', this.camera ? this.camera.position.distanceTo( from ) : 0 );

	}

	// ---------------------------------------------------------------- 导弹
	_updateMissiles( dt ) {

		for ( let i = this.missiles.length - 1; i >= 0; i -- ) {

			const m = this.missiles[ i ];
			m.life -= dt;
			m.speed = Math.min( this.missile.speed1, m.speed + 260 * dt );

			if ( m.target && ! m.target.alive ) m.target = this.lock.target;   // 目标被毁：改追当前锁定目标

			if ( m.target ) {

				_b.set( m.target.pos.x - m.p.x, m.target.pos.y + 1.2 - m.p.y, m.target.pos.z - m.p.z );
				const d = _b.length();
				_a.copy( m.v ).normalize();
				_b.multiplyScalar( 1 / Math.max( d, 1e-3 ) );
				// 有限转向：turn/s 混入，转弯半径随速度变化
				const k = Math.min( 1, this.missile.turn * dt );
				_a.lerp( _b, k ).normalize();
				m.v.copy( _a ).multiplyScalar( m.speed );

			} else {

				m.v.normalize().multiplyScalar( m.speed );

			}

			m.p.addScaledVector( m.v, dt );

			// 姿态跟随速度（+Z 对准速度方向）
			_a.copy( m.v ).normalize();
			m.node.position.copy( m.p );
			m.node.quaternion.setFromUnitVectors( _zAxis, _a );

			// 尾焰 + 烟迹
			_tail.copy( m.p ).addScaledVector( _a, - 1.2 );
			if ( this.fx ) {

				this.fx.rocketExhaust( _tail, _a, dt );
				m.trailAcc += dt;
				while ( m.trailAcc > 0.012 ) {

					m.trailAcc -= 0.012;
					this.fx.missileSmoke( _tail, m.v );

				}

			}

			// 命中 / 自毁
			let boom = false;
			if ( m.target && m.p.distanceTo( m.target.pos ) < this.missile.prox ) boom = true;
			if ( ! boom && this.ground && m.p.y <= this.ground.groundHeight( m.p.x, m.p.z ) ) boom = true;
			if ( ! boom && m.life <= 0 ) boom = true;

			if ( boom ) {

				if ( this.fx ) this.fx.explode( m.p, 1.5 );
				if ( m.target && m.target.alive && this.ground ) this.ground.damage( m.target, this.missile.dmg, m.p, 'missile' );
				this.scene.remove( m.node );
				this.missiles.splice( i, 1 );

			}

		}

	}

	// ---------------------------------------------------------------- HUD 数据
	get state() {

		return {
			gun: { ammo: this.cannon.ammo, max: this.cannon.max, cool: this.cannon.cool, coolTime: this.cannon.coolTime },
			msl: { ammo: this.missile.ammo, max: this.missile.max, cool: this.missile.cool, coolTime: this.missile.coolTime },
			flr: { ammo: this.flare.ammo, max: this.flare.max, cool: this.flare.cool, coolTime: this.flare.coolTime },
			incoming: this._incoming,
			sams: this.sams.length,
			flares: this.flares.length,
		};

	}

}

// 线段-球：p0→p1 之间是否穿过球（私有临时量，不能和外部共用）
const _s1 = new Vector3(), _s2 = new Vector3(), _s3 = new Vector3();
export function segmentSphere( p0, p1, center, radius ) {

	_s1.subVectors( p1, p0 );
	_s2.subVectors( center, p0 );
	const len2 = _s1.lengthSq();
	if ( len2 < 1e-9 ) return _s2.lengthSq() <= radius * radius;
	let t = _s2.dot( _s1 ) / len2;
	t = Math.max( 0, Math.min( 1, t ) );
	_s3.copy( p0 ).addScaledVector( _s1, t );
	return _s3.distanceToSquared( center ) <= radius * radius;

}
