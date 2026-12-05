// 机载武器：机炮（曳光弹）+ 空对地导弹。
//
// 规则（用户指定）：
//   · 机炮弹药无限，但每打 100 发强制冷却 10 秒；
//   · 导弹每打 2 发强制冷却 20 秒。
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

// ---------------------------------------------------------------- 武器总成
export class Weapons {

	constructor( { scene, fx, flight, sound = null } ) {

		this.scene = scene;
		this.fx = fx;
		this.flight = flight || null;
		this.sound = sound;      // 可选：没有音效层时全部是空操作
		this.camera = null;      // update() 里记下，给距离衰减用
		this.ground = null;      // AirApp 在 GroundForces 建好后挂上
		this.onEvent = null;     // ( kind, text )

		// 机炮：100 发 / 冷却 10 秒，射速 1800 发/分（30 发/秒 → 3.3 秒打完一个弹匣）
		this.cannon = { max: 100, ammo: 100, coolTime: 10, cool: 0, interval: 1 / 30, acc: 0, speed: 940, life: 2.4, dmg: 2.2 };
		// 导弹：2 发 / 冷却 20 秒
		this.missile = { max: 2, ammo: 2, coolTime: 20, cool: 0, speed0: 90, speed1: 420, dmg: 140, life: 9 };

		this.bullets = [];
		this.missiles = [];
		this.tracers = new TracerRenderer( { scene, capacity: 1024 } );
		this._pylon = 0;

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

		if ( this.flight ) this._updateGuns( dt, input );
		this.camera = camera || this.camera;

		// 弹匣冷却
		for ( const w of [ this.cannon, this.missile ] ) {

			if ( w.cool > 0 ) {

				w.cool -= dt;
				if ( w.cool <= 0 ) {

					w.cool = 0;
					w.ammo = w.max;

				}

			}

		}

		this._updateBullets( dt, camera );
		this._updateMissiles( dt );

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
					if ( this.onEvent ) this.onEvent( 'gunEmpty', '机炮过热 · 冷却 10 秒' );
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
				if ( this.onEvent ) this.onEvent( 'mslEmpty', '导弹挂架复位 · 冷却 20 秒' );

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
		this.bullets.push( {
			p: _a.clone(), v, life: this.cannon.life, dmg: this.cannon.dmg,
			owner: 'plane', len: 16, width: 0.26, rgb: [ 3.4, 2.5, 1.25 ],
		} );

		if ( this.fx ) this.fx.muzzleFlash( _a, dir, 0.9, [ 3.2, 2.2, 0.9 ] );
		if ( this.sound ) this.sound.cannon( 0 );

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
		m.target = this._pickTarget( p, dir );
		this.missiles.push( m );

		if ( this.fx ) this.fx.muzzleFlash( p, dir, 1.6, [ 3.0, 1.7, 0.55 ] );
		if ( this.sound ) this.sound.missileLaunch();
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

	// ---------------------------------------------------------------- 子弹
	_updateBullets( dt, camera ) {

		const tr = this.tracers;
		tr.begin();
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

				this.bullets.splice( i, 1 );
				continue;

			}

			// 曳光：沿速度方向拉出一段光条，宽度随距离增粗（远处才看得见）
			const sp = b.v.length();
			_tail.copy( b.p ).addScaledVector( b.v, - b.len / Math.max( 1, sp ) );
			const dist = camPos.distanceTo( b.p );
			const width = b.width + dist * ( b.owner === 'plane' ? 0.0010 : 0.0013 );
			tr.add( b.p, _tail, b.rgb[ 0 ], b.rgb[ 1 ], b.rgb[ 2 ], width, camPos );

		}

		tr.end();

	}

	// 供战车调用：高射机枪曳光弹
	spawnAA( from, dir, speed = 780, dmg = 0.85, len = 13, rgb = [ 3.1, 1.15, 0.32 ] ) {

		this.bullets.push( {
			p: from.clone(), v: new Vector3().copy( dir ).multiplyScalar( speed ), life: 2.6, dmg,
			owner: 'aa', len, width: 0.45, rgb,
		} );
		if ( this.sound ) this.sound.aaShot( this.camera ? this.camera.position.distanceTo( from ) : 0 );

	}

	// ---------------------------------------------------------------- 导弹
	_updateMissiles( dt ) {

		for ( let i = this.missiles.length - 1; i >= 0; i -- ) {

			const m = this.missiles[ i ];
			m.life -= dt;
			m.speed = Math.min( this.missile.speed1, m.speed + 260 * dt );

			if ( m.target && ! m.target.alive ) m.target = null;

			if ( m.target ) {

				_b.set( m.target.pos.x - m.p.x, m.target.pos.y + 1.2 - m.p.y, m.target.pos.z - m.p.z );
				const d = _b.length();
				_a.copy( m.v ).normalize();
				_b.multiplyScalar( 1 / Math.max( d, 1e-3 ) );
				// 有限转向：3.2/s 混入，转弯半径随速度变化
				const k = Math.min( 1, 3.2 * dt );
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
			if ( m.target && m.p.distanceTo( m.target.pos ) < 13 ) boom = true;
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
