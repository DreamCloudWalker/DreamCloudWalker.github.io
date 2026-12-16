// 岛上的地面防空：87式自行高炮 / 89式步兵战车 / 疾风IFV / 雷兽IFV。
//
// 几何直接读 TankAtWar 烘出来的 .tankgeo（1 单位 = 1 米，+Z 是车头方向），
// 炮塔/火炮按世界目标实时转向，用高射机枪打主角的飞机。
//
// 渲染用 InstancedMesh：同型号的 3 辆车共享几何与材质，一个 (型号 × 节点 × 材质)
// 只有一次 draw call —— 12 辆车总共 ~24 次，而不是 12 × 11 次。

import {
	Group, Mesh, InstancedMesh, Matrix4, Quaternion, Vector3, Color,
} from '../engine/index.js';
import { standard } from '../materials/Materials.js';
import { loadTankGeo } from './TankGeo.js';
import { loadTexture } from './Assets.js';

const ONE = new Vector3( 1, 1, 1 );
const _mA = new Matrix4();
const _mB = new Matrix4();
const _mHull = new Matrix4();
const _mTurret = new Matrix4();
const _mGun = new Matrix4();
const _qA = new Quaternion();
const _qB = new Quaternion();
const _vA = new Vector3();
const _vB = new Vector3();
const _vC = new Vector3();
const _axisY = new Vector3( 0, 1, 0 );
const _axisX = new Vector3( 1, 0, 0 );

// ---------------------------------------------------------------- 型号表
// aa: 高射机枪参数；dmg 是"每发打到飞机"的伤害。
// 现在的取向是"打不准但弹幕密"：点射更长、射速更快、散布更大，并且每次点射带一个随机瞄准误差、
// 提前量用的是带误差的陈旧速度估计（leadErr）。这样弹幕会围着飞机走，而不是发发咬住。
export const TYPES = [
	{ id: 'type87_aw', label: '87式自行高炮', perType: 3, hp: 50, aa: { interval: 0.055, burst: 9, reload: [ 1.3, 2.2 ], spread: 0.019, dmg: 0.24, aimErr: 0.018, leadErr: 0.28 }, sam: { range: 2700, cool: [ 40, 70 ], dmg: 30 } },
	{ id: 'type89', label: '89式步兵战车', perType: 3, hp: 55, aa: { interval: 0.062, burst: 8, reload: [ 1.8, 2.8 ], spread: 0.022, dmg: 0.21, aimErr: 0.018, leadErr: 0.28 }, sam: null },
	{ id: 'hayate_ifv', label: '疾风IFV', perType: 3, hp: 48, aa: { interval: 0.050, burst: 10, reload: [ 1.5, 2.5 ], spread: 0.020, dmg: 0.20, aimErr: 0.018, leadErr: 0.28 }, sam: null },
	{ id: 'raiju_ifv', label: '雷兽IFV', perType: 3, hp: 60, aa: { interval: 0.058, burst: 9, reload: [ 1.6, 2.6 ], spread: 0.019, dmg: 0.23, aimErr: 0.018, leadErr: 0.28 }, sam: { range: 2700, cool: [ 70, 110 ], dmg: 30 } },
];

const AA_RANGE = 1500;        // 高机有效射程（米）
const AA_MIN_RANGE = 70;      // 太近来不及开火
const AA_MUZZLE = 780;        // 弹速 m/s
const TURRET_RATE = 1.5;      // 炮塔转速 rad/s
const GUN_RATE = 1.1;         // 火炮俯仰速率 rad/s

// 敌人刷新：被击毁的车 18~30 秒后在原阵地补一辆新的（残骸冒烟 9 秒，之后一段时间空地）。
// 用户要求"敌人也会刷新"——不刷新的话打完 12 辆岛就空了，弹幕也停了。
const RESPAWN = [ 18, 30 ];

// 确定性随机（mulberry32）：同一个种子每次摆位一致，方便回归对比
function rng( seed ) {

	let a = seed >>> 0;
	return () => {

		a = ( a + 0x6D2B79F5 ) >>> 0;
		let t = a;
		t = Math.imul( t ^ ( t >>> 15 ), t | 1 );
		t ^= t + Math.imul( t ^ ( t >>> 7 ), t | 61 );
		return ( ( t ^ ( t >>> 14 ) ) >>> 0 ) / 4294967296;

	};

}

export class GroundForces {

	constructor( { scene, terrain, fx, weapons } ) {

		this.scene = scene;
		this.terrain = terrain;
		this.fx = fx;
		this.weapons = weapons;
		this.vehicles = [];
		this.models = {};
		this.sites = [];
		this.footprints = [];
		this.group = new Group();
		this.group.name = 'GroundForces';
		scene.add( this.group );
		this.loaded = false;
		this.onEvent = null;      // ( kind, text ) —— 由 AirApp 挂上（增援/导弹来袭提示）

	}

	baseURL() {

		return new URL( '../../public/vehicles/', import.meta.url ).href;

	}

	async load( onProgress = () => {} ) {

		const base = this.baseURL();
		let n = 0;
		for ( const t of TYPES ) {

			onProgress( 0.40 + 0.05 * ( n / TYPES.length ), '装配 ' + t.label + '…' );
			const [ geo, paint ] = await Promise.all( [
				loadTankGeo( base + t.id + '.tankgeo' ),
				loadTexture( base + t.id + '_paint.png' ),
			] );
			geo.paintMaterial = this._paintMaterial( paint, t.id );
			geo.solidMaterial = this._solidMaterial();
			this.models[ t.id ] = geo;
			n ++;

		}

		this.loaded = true;
		return this;

	}

	// 涂装：2 m 一格的迷彩贴图，没有烘焙 UV —— 用世界空间 triplanar 直接铺。
	// 板件线/掉漆/尘污都在图里，比纯色好看得多，而且 4 种车各有一张不同的迷彩。
	_paintMaterial( tex, id ) {

		return standard( {
			name: 'vehPaint-' + id,
			side: 'double',
			roughness: 0.76,
			metalness: 0.06,
			textures: { paintMap: tex },
			surface: /* wgsl */`
	let P = in.P * 0.46;
	var w = abs( normalize( in.N ) );
	w = w * w; w = w / max( w.x + w.y + w.z, 1e-4 );
	let cx = textureSample( paintMap, smpAnisoRepeat, P.zy ).rgb;
	let cy = textureSample( paintMap, smpAnisoRepeat, P.xz ).rgb;
	let cz = textureSample( paintMap, smpAnisoRepeat, P.xy ).rgb;
	let c = cx * w.x + cy * w.y + cz * w.z;
	// 烘出来的迷彩本身偏暗（参考工程按地面视角压过），从 150~250 m 空中看只剩一团黑影，
	// 提亮到 1.35 才在树影里也读得出是辆涂了迷彩的车。
	s.albedo = c * 1.35;
	s.roughness = 0.68 + cy.g * 0.24;
`,
		} );

	}

	// 非涂装件（履带/裙板/玻璃/帆布…）：顶点色已经带好了桶颜色
	_solidMaterial() {

		return standard( {
			name: 'vehSolid',
			side: 'double',
			vertexColors: true,
			roughness: 0.80,
			metalness: 0.05,
			surface: /* wgsl */`
	s.roughness = 0.86 - 0.2 * s.albedo.g;
	s.metalness = 0.04 + 0.3 * step( 0.30, s.albedo.b ) * step( s.albedo.g, 0.05 );
`,
		} );

	}

	// ---------------------------------------------------------------- 摆位
	// 在岛上撒点：海拔 6~150 m、坡度 < ~11.5°、离岸 ≥ 35 m、避开村庄，然后做"最远点采样"
	// 让 12 辆车铺开，而不是挤在同一个山坳里。
	//
	// 坡度门槛一开始放到 0.935（20.8°），结果有一辆车停在 18° 的斜坡上 —— 车体整个歪着、
	// 炮塔转台也跟着斜，从空中看像翻车。实测 0.98（11.5°）时岛上仍有 49 个候选点、
	// 最远点采样照样能铺满 12 辆且最小间距 170 m，所以收到 0.98。
	//
	// 关键：落点必须在**植被种下去之前**定下来，因为每辆车都要在雨林里清出一块 ~17 m 的
	// 空地（见 villageObstacles）。不清的话，从 200 m 高空看下去只有树冠，战车完全看不见。
	planSites( seed = 20261205 ) {

		const T = this.terrain;
		const rand = rng( seed );
		const total = TYPES.reduce( ( s, t ) => s + t.perType, 0 );

		const cand = [];
		for ( let x = - 430; x <= 430; x += 24 ) {

			for ( let z = - 790; z <= 140; z += 24 ) {

				const px = x + ( rand() - 0.5 ) * 18;
				const pz = z + ( rand() - 0.5 ) * 18;
				const h = T.heightAt( px, pz );
				if ( h < 6 || h > 150 ) continue;
				_vA.set( 0, 0, 0 );
				T.normalAt( px, pz, _vA );
				if ( _vA.y < 0.98 ) continue;                      // 太陡站不住（> 11.5° 车体会明显歪）
				if ( T.coastDistance( px, pz ).d > - 35 ) continue; // 离海太近
				const vdx = px - 40, vdz = pz + 118;                // 村庄中心（WorldLayout）
				if ( Math.hypot( vdx, vdz ) < 130 ) continue;
				cand.push( { x: px, z: pz, h, ny: _vA.y } );

			}

		}

		const chosen = this._spread( cand, total );
		if ( ! chosen || chosen.length < total ) throw new Error( 'GroundForces: 岛屿可用落点不足（' + ( chosen ? chosen.length : 0 ) + '）' );

		this.sites = chosen.slice( 0, total );
		// 空地半径给到 24 m：17 m 时树干确实不长了，但雨林的大树冠（冠幅 10~14 m）仍然
		// 会垂到车顶上方 —— 从 120 m 高空看下去，车刚好藏在一片叶子底下，等于白摆。
		this.footprints = this.sites.map( ( s ) => ( { x: s.x, z: s.z, r: 24 } ) );
		return this;

	}

	// 交给 Vegetation 的"村庄"替身：只要 getFootprints()，植被就会在这些圆里留空
	villageObstacles() {

		return {
			getFootprints: () => this.footprints || [],
			path: null,
			sidePaths: [],
		};

	}

	// 模型加载完成后：按落点建车 + 建实例
	build() {

		const rand = rng( 991 );
		let k = 0;
		for ( const t of TYPES ) {

			for ( let i = 0; i < t.perType; i ++ ) {

				const c = this.sites[ k % this.sites.length ];
				k ++;
				this.vehicles.push( this._makeVehicle( t, c, rand ) );

			}

		}

		this._buildInstances();
		return this;

	}

	// 一次性摆位（模型已加载时用；调试/probe 直接调这个）
	place( seed = 20261205 ) {

		this.planSites( seed );
		return this.build();

	}

	// 最远点采样：从最靠近进场航线的一块空地起步，每次挑"离已选点最远"的候选
	_spread( cand, total ) {

		let pick = cand[ 0 ], bestD = Infinity;
		for ( const c of cand ) {

			const d = Math.hypot( c.x - 40, c.z + 260 );
			if ( d < bestD ) { bestD = d; pick = c; }

		}

		const chosen = [ pick ];
		const taken = new Set( [ cand.indexOf( pick ) ] );
		while ( chosen.length < total ) {

			let bi = - 1, bd = - 1;
			for ( let i = 0; i < cand.length; i ++ ) {

				if ( taken.has( i ) ) continue;
				let md = Infinity;
				for ( const p of chosen ) md = Math.min( md, Math.hypot( cand[ i ].x - p.x, cand[ i ].z - p.z ) );
				if ( md > bd ) { bd = md; bi = i; }

			}

			if ( bi < 0 || bd < 55 ) return chosen;
			taken.add( bi );
			chosen.push( cand[ bi ] );

		}

		return chosen;

	}

	_makeVehicle( t, c, rand ) {

		// 车体姿态对齐地面法线：先按"上方向"把 +Z 车头投到切平面
		const n = new Vector3();
		this.terrain.normalAt( c.x, c.z, n );
		const yaw = Math.atan2( c.x + ( rand() - 0.5 ) * 60, c.z + 40 + ( rand() - 0.5 ) * 60 );
		const fwd = new Vector3( Math.sin( yaw ), 0, Math.cos( yaw ) );
		fwd.addScaledVector( n, - fwd.dot( n ) ).normalize();
		const right = new Vector3().crossVectors( n, fwd ).normalize();
		const up = new Vector3().crossVectors( fwd, right ).normalize();

		const m = new Matrix4().makeBasis( right, up, fwd );
		const q = new Quaternion().setFromRotationMatrix( m );

		return {
			type: t, label: t.label,
			pos: new Vector3( c.x, c.h, c.z ),
			quat: q,
			yaw,
			turretYaw: 0, elev: 0.25,
			aimYaw: 0, aimElev: 0.25,
			hp: t.hp, maxHp: t.hp, alive: true,
			burst: 0, fireT: 0, reload: rand() * 2.0,
			// 瞄准用的"陈旧速度估计"与点射级瞄准误差（见 _aim）
			estVel: new Vector3(), estT: 0, errYaw: 0, errElev: 0, aimDist: 0, shots: 0,
			// 高机弹幕的"擦身而过"偏置（每轮点射换一个方位）：永远打飞机周围，不会直瞄机身中心
			missVec: new Vector3(), missSet: false, aimPoint: new Vector3(),
			// 防空导弹：首发冷却随机错开，避免 6 辆车同时齐射
			samT: ( t.sam ? t.sam.cool[ 0 ] * ( 0.25 + rand() * 0.9 ) : 0 ),
			reborn: 0,
			burn: 0, hitFlash: 0,
			matHull: new Matrix4(), matTurret: new Matrix4(), matGun: new Matrix4(),
			muzzle: new Vector3(),
		};

	}

	// ---------------------------------------------------------------- 实例化
	_buildInstances() {

		this.instances = [];
		const counts = {};
		for ( const v of this.vehicles ) counts[ v.type.id ] = ( counts[ v.type.id ] || 0 ) + 1;

		for ( const t of TYPES ) {

			const geo = this.models[ t.id ];
			if ( ! geo ) continue;
			const count = counts[ t.id ] || 0;
			const nodes = [];

			for ( let gi = 0; gi < 3; gi ++ ) {

				const p = geo.parts[ gi ];
				const list = [];
				if ( p.paint ) list.push( this._inst( p.paint, geo.paintMaterial, count ) );
				if ( p.solid ) list.push( this._inst( p.solid, geo.solidMaterial, count ) );
				nodes.push( list );

			}

			this.instances.push( { type: t, nodes, list: this.vehicles.filter( ( v ) => v.type.id === t.id ) } );

		}

		// 初始摆放（炮口朝向也先算一次，第一帧就有正确姿态）
		for ( const v of this.vehicles ) this._composeVehicle( v );

	}

	_inst( geometry, material, count ) {

		const im = new InstancedMesh( geometry, material, count );
		im.frustumCulled = false;      // 实例分散在整座岛上，几何包围球没有意义
		im.castShadow = true;
		im.receiveShadow = true;
		this.group.add( im );
		return im;

	}

	// 计算 hull / turret / gun 的世界矩阵与炮口位置
	_composeVehicle( v ) {

		const geo = this.models[ v.type.id ];
		if ( ! geo ) return;

		_mHull.compose( v.pos, v.quat, ONE );

		// 炮塔：绕自身 Y 转 turretYaw
		_qA.setFromAxisAngle( _axisY, v.turretYaw ).multiply( geo.turretQuat );
		_mA.compose( geo.turretOffset, _qA, ONE );
		_mTurret.multiplyMatrices( _mHull, _mA );

		// 火炮：绕自身 X 抬 -elev（+Z 车头，正 X 旋转会把炮口压低）
		_qB.setFromAxisAngle( _axisX, - v.elev ).multiply( geo.gunQuat );
		_mA.compose( geo.gunOffset, _qB, ONE );
		_mGun.multiplyMatrices( _mTurret, _mA );

		v.matHull.copy( _mHull );
		v.matTurret.copy( _mTurret );
		v.matGun.copy( _mGun );
		v.muzzle.copy( geo.muzzle ).applyMatrix4( _mGun );

	}

	_writeInstances() {

		for ( const inst of this.instances ) {

			const list = inst.list;
			for ( let i = 0; i < list.length; i ++ ) {

				const v = list[ i ];
				if ( inst.nodes[ 0 ].length ) for ( const im of inst.nodes[ 0 ] ) im.setMatrixAt( i, v.matHull );
				if ( inst.nodes[ 1 ].length ) for ( const im of inst.nodes[ 1 ] ) im.setMatrixAt( i, v.matTurret );
				if ( inst.nodes[ 2 ].length ) for ( const im of inst.nodes[ 2 ] ) im.setMatrixAt( i, v.matGun );

			}

			for ( const arr of inst.nodes ) for ( const im of arr ) im.instanceMatrix.needsUpdate = true;

		}

	}

	// ---------------------------------------------------------------- 每帧
	update( dt, flight ) {

		if ( ! this.loaded ) return;
		const target = ( flight && flight.alive && flight.phase === 'fly' ) ? flight.position : null;

		for ( const v of this.vehicles ) {

			if ( v.alive ) {

				if ( target ) this._aim( v, target, flight.velocity, dt );
				if ( v.burn > 0 ) this._burn( v, dt );

			} else {

				// 残骸先冒 9 秒黑烟，之后推迟到 18~30 秒再补一辆新的
				if ( v.burn > 0 ) this._burn( v, dt );
				v.reborn -= dt;
				if ( v.reborn <= 0 ) this._revive( v );

			}

			this._composeVehicle( v );

		}

		this._writeInstances();

	}

	// 被击毁的车到点在原阵地补一辆（用户要求"敌人也会刷新"）。留在原地是为了让玩家
	// 可以回头再打同一个阵地，而不是岛上一半都空掉。
	_revive( v ) {

		v.alive = true;
		v.hp = v.maxHp;
		v.burn = 0;
		v.burst = 0;
		v.reload = 1.0 + Math.random() * 2.0;
		v.errYaw = 0;
		v.errElev = 0;
		v.missSet = false;
		v.missVec.set( 0, 0, 0 );
		v.estVel.set( 0, 0, 0 );
		v.estT = 0;
		v.samT = v.type.sam ? v.type.sam.cool[ 0 ] * ( 0.3 + Math.random() * 0.8 ) : 0;
		if ( this.fx ) {

			// 一点动静，否则车是"凭空变出来的"
			_vA.copy( v.pos ).setY( v.pos.y + 1.2 );
			this.fx.impact( _vA, 'ground' );

		}

		if ( this.onEvent ) this.onEvent( 'reinforce', '敌军增援 · 剩余 ' + this.aliveCount + '/' + this.total );

	}

	_aim( v, target, vel, dt ) {

		const geo = this.models[ v.type.id ];
		const t = v.type.aa;

		// 提前量：用"陈旧且带误差"的速度估计（每 0.5~1.0 s 才刷新一次），而不是飞机的真实速度。
		// 飞机一机动，弹幕就整体滞后 —— 打得不准，但看起来是一整片追着你跑的弹幕。
		v.estT -= dt;
		if ( v.estT <= 0 && vel ) {

			v.estT = 0.5 + Math.random() * 0.5;
			v.estVel.copy( vel ).multiplyScalar( 1 + ( Math.random() - 0.5 ) * 2 * t.leadErr );

		}

		_vA.copy( target );
		if ( vel ) _vA.addScaledVector( v.estVel, Math.min( 1.2, v.pos.distanceTo( target ) / AA_MUZZLE ) );
		// 擦身偏置：这一轮点射追着飞机周围的一个偏移点打，弹幕围着飞机炸但不会命中
		_vA.add( v.missVec );
		v.aimPoint.copy( _vA );
		_vB.subVectors( _vA, v.pos );

		const dist = _vB.length();
		v.aimDist = dist;
		const rangeOk = dist > AA_MIN_RANGE && dist < AA_RANGE;

		// 目标方位（世界）→ 车体局部（hull 可能带坡度，用逆变换最准）
		// 注意用 transformDirection：这是**方向**不是点，applyMatrix4 会把平移也加进来，
		// 得到的方向会歪到十几度（实测炮塔指向完全反了、飞机打不着）。
		_mB.copy( v.matHull ).invert();
		_vC.copy( _vB ).transformDirection( _mB );

		const wantYaw = Math.atan2( _vC.x, _vC.z );
		const horiz = Math.hypot( _vC.x, _vC.z );
		const wantElev = Math.atan2( _vC.y, Math.max( horiz, 1e-3 ) );

		// 点射级瞄准误差：每个点射整体偏一个随机角度（点射结束清零），所以弹着是"围着你走"
		v.aimYaw = wantYaw + v.errYaw;
		v.aimElev = Math.max( - 0.10, Math.min( 1.30, wantElev + v.errElev ) );   // -6° ~ +74°

		// 转速限制
		let dy = wrapPi( v.aimYaw - v.turretYaw );
		const maxY = TURRET_RATE * dt;
		v.turretYaw += Math.max( - maxY, Math.min( maxY, dy ) );
		const de = v.aimElev - v.elev;
		const maxE = GUN_RATE * dt;
		v.elev += Math.max( - maxE, Math.min( maxE, de ) );

		// 开火：方位/俯仰都对准、在射程内、有射界
		const aligned = Math.abs( wrapPi( v.aimYaw - v.turretYaw ) ) < 0.055 && Math.abs( v.aimElev - v.elev ) < 0.05;

		if ( v.burst > 0 ) {

			v.fireT -= dt;
			if ( v.fireT <= 0 ) {

				this._shoot( v, t.spread, t.dmg );
				v.burst --;
				v.fireT = t.interval;
				if ( v.burst === 0 ) {

					v.reload = t.reload[ 0 ] + Math.random() * ( t.reload[ 1 ] - t.reload[ 0 ] );
					v.errYaw = 0;
					v.errElev = 0;
					v.missSet = false;   // 下一轮点射换一个擦身方位

				}

			}

		} else {

			v.reload -= dt;
			if ( v.reload <= 0 && rangeOk && aligned ) {

				if ( ! v.missSet ) {

					// 新点射：先挑这一轮的擦身落点，再给炮塔一点时间转过去；
					// 转到位前 aligned 为假不会开火，保证整串弹幕都不穿过机身
					this._pickMissVec( v, target );
					v.missSet = true;
					v.reload = 0.45;
					return;

				}

				v.burst = t.burst;
				v.fireT = 0;
				v.errYaw = ( Math.random() - 0.5 ) * 2 * t.aimErr;
				v.errElev = ( Math.random() - 0.5 ) * 2 * t.aimErr;

			}

		}

		// 防空导弹：这一型有 sam、目标在射程内、炮塔大致对着飞机才打（不要求精确对准 ——
		// 导弹是发射后不管的）。空中同时最多 2 发：6 个发射车各自 24~78 秒冷却，
		// 观感是"偶尔来一发"，而不是被导弹雨淹没。
		if ( v.type.sam ) {

			v.samT -= dt;
			const s = v.type.sam;
			const airborne = this.weapons ? this.weapons.sams.length : 0;
			if ( v.samT <= 0 && airborne < 2 && dist < s.range && Math.abs( wrapPi( wantYaw - v.turretYaw ) ) < 0.45 ) {

				v.samT = s.cool[ 0 ] + Math.random() * ( s.cool[ 1 ] - s.cool[ 0 ] );
				this._launchSAM( v, target, s );

			}

		}

	}

	_launchSAM( v, target, s ) {

		if ( ! this.weapons ) return;
		// 弹从炮塔顶部出（发射架），初速朝目标方向
		_vA.set( 0, 0, 1 ).transformDirection( v.matTurret );
		_vB.set( target.x - v.pos.x, target.y - ( v.pos.y + 3.0 ), target.z - v.pos.z ).normalize();
		// 竖直分量压低一点：先窜起来再拐向飞机，看起来像防空导弹而不是平射
		_vB.y += 0.45;
		_vB.normalize();

		const from = new Vector3( v.pos.x, v.pos.y + 3.2, v.pos.z ).addScaledVector( _vA, 1.2 );
		this.weapons.spawnSAM( from, _vB, { dmg: s.dmg } );

		if ( this.onEvent ) this.onEvent( 'samLaunch', v.label + ' 发射防空导弹 · 按上方方向提示机动或近距抛 C 干扰弹' );

	}

	// 给这一轮点射挑一个"擦身"落点：在垂直于瞄准线的平面里随机偏 30~75 m，
	// 让高机弹幕围着飞机四周炸开而不是直瞄机身（除非飞机机动机动到自己撞进弹道）
	_pickMissVec( v, target ) {

		const ang = Math.random() * Math.PI * 2;
		const rad = 34 + Math.random() * 42;
		_vA.subVectors( target, v.pos );
		_vA.y = 0;
		if ( _vA.lengthSq() < 1e-6 ) _vA.set( 0, 0, 1 );
		_vA.normalize();
		v.missVec.set( - _vA.z, 0, _vA.x ).multiplyScalar( Math.cos( ang ) * rad );
		v.missVec.y = Math.sin( ang ) * rad * 0.75;

	}

	_shoot( v, spread, dmg ) {

		if ( ! this.weapons ) return;
		const geo = this.models[ v.type.id ];
		const t = v.type.aa;

		// 炮口在车体的右侧/左侧？直接用 gun 矩阵把 muzzle 点带出去，避免手写偏移
		const from = v.muzzle;

		// 直接朝"擦身落点"（飞机周围的偏移点）射击：不依赖炮塔允许的 0.055 rad 对准误差，
		// 保证整串弹幕从炮口指向飞机周围而不是机身中心（只有飞机自己机动撞进弹道才会中弹）
		_vA.subVectors( v.aimPoint, from );
		if ( _vA.lengthSq() < 1e-6 ) _vA.set( 0, 0, 1 );
		_vA.normalize();

		// 散布
		const jitter = spread;
		_vA.x += ( Math.random() - 0.5 ) * jitter * 2;
		_vA.y += ( Math.random() - 0.5 ) * jitter * 2;
		_vA.z += ( Math.random() - 0.5 ) * jitter * 2;
		_vA.normalize();

		// 时间引信：飞到目标距离附近就空爆（不会一路飞到几公里外的海面上）；每 4 发换一颗黄绿曳光，
		// 弹幕才有可读的层次
		const fuse = v.aimDist / AA_MUZZLE + 0.1 + Math.random() * 0.25;
		v.shots ++;
		const rgb = v.shots % 4 === 0 ? [ 2.4, 2.6, 0.7 ] : [ 3.1, 1.15, 0.32 ];
		this.weapons.spawnAA( from, _vA, AA_MUZZLE, dmg, 30, rgb, fuse );

		if ( this.fx ) {

			this.fx.muzzleFlash( from, _vA, 1.4, [ 2.6, 1.1, 0.35 ] );

		}

	}

	_burn( v, dt ) {

		v.burn -= dt;
		if ( this.fx ) {

			_vA.set( v.pos.x, v.pos.y + 2.0, v.pos.z );
			this.fx.wreckSmoke( _vA, dt );

		}

	}

	// ---------------------------------------------------------------- 命中 / 伤害
	hitSegment( p0, p1, radius ) {

		let best = null, bestD = Infinity;
		for ( const v of this.vehicles ) {

			if ( ! v.alive ) continue;
			_vA.set( v.pos.x, v.pos.y + 1.2, v.pos.z );
			if ( segmentSphereDist( p0, p1, _vA, radius ) ) {

				const d = _vB.subVectors( v.pos, p0 ).lengthSq();
				if ( d < bestD ) { bestD = d; best = v; }

			}

		}

		return best;

	}

	damage( v, amount, pos, kind ) {

		if ( ! v.alive ) return;
		v.hp -= amount;
		if ( v.hp <= 0 ) this._kill( v, pos );
		else if ( this.fx && amount > 4 ) this.fx.impact( pos, 'metal' );

	}

	_kill( v, pos ) {

		v.alive = false;
		v.burn = 9.0;
		v.burst = 0;
		v.reborn = RESPAWN[ 0 ] + Math.random() * ( RESPAWN[ 1 ] - RESPAWN[ 0 ] );
		if ( this.fx ) {

			const p = pos && pos.lengthSq() > 0 ? pos : _vA.copy( v.pos ).setY( v.pos.y + 1.2 );
			this.fx.explode( p, 1.45 );

		}

		if ( this.onEvent ) this.onEvent( 'kill', '击毁 ' + v.label + ' · 剩余 ' + this.aliveCount + '/' + this.total );

	}

	groundHeight( x, z ) {

		const h = this.terrain ? this.terrain.heightAt( x, z ) : - 1e9;
		return Math.max( h, 0 );

	}

	// HUD / 调试
	get aliveCount() { return this.vehicles.filter( ( v ) => v.alive ).length; }
	get total() { return this.vehicles.length; }

}

function wrapPi( a ) {

	while ( a > Math.PI ) a -= Math.PI * 2;
	while ( a < - Math.PI ) a += Math.PI * 2;
	return a;

}

const _p0 = new Vector3(), _p1 = new Vector3(), _p2 = new Vector3();
function segmentSphereDist( p0, p1, center, radius ) {

	_p0.subVectors( p1, p0 );
	_p1.subVectors( center, p0 );
	const l2 = _p0.lengthSq();
	let t = l2 > 1e-9 ? _p1.dot( _p0 ) / l2 : 0;
	t = Math.max( 0, Math.min( 1, t ) );
	_p2.copy( p0 ).addScaledVector( _p0, t );
	return _p2.distanceToSquared( center ) <= radius * radius;

}
