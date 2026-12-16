// 精彩瞬间：导弹规避成功前后的关键帧记录与回放。
//
// 正常飞行时以 20 Hz 滚动保存最近 2 秒的「飞机姿态 / 相机 / 每枚来袭导弹位置」快照；
// 当 Weapons 判定某枚导弹被对应机动成功规避（onEvade）时，取这段前摇 + 之后 1.5 秒
// 拼成一个片段。游戏结束后由 AirApp 调 startReplay()/updateReplay() 逐个回放：
// 幽灵机（Flight 里与主机身共享几何/材质的副本身）+ 幽灵导弹 + 录制时的追尾机位。

import { Vector3, Quaternion } from '../engine/index.js';

const SAMPLE_DT = 0.05;                      // 20 Hz 采样
const PRE_ROLL = 2.0;                        // 规避成功前保留的秒数
const POST_ROLL = 1.5;                       // 规避成功后继续录的秒数
const MAX_RING = Math.round( PRE_ROLL / SAMPLE_DT ) + 2;
const MAX_CLIPS = 4;
const HOLD_END = 0.5;                        // 每个片段播完后的定格时间

const MANEUVER_NAME = { barrel: '快速桶滚规避', cobra: '眼镜蛇机动规避', pendulum: '钟摆机动规避' };
const APPROACH_NAME = { front: '正面来袭', side: '侧面来袭', rear: '追尾来袭' };

const _v1 = new Vector3();
const _v2 = new Vector3();
const _v3 = new Vector3();
const _vel = new Vector3();
const _q1 = new Quaternion();
const _q2 = new Quaternion();
const _zAxis = new Vector3( 0, 0, 1 );

function lerp( a, b, k ) { return a + ( b - a ) * k; }

export class Highlights {

	constructor( { scene, flight, weapons, fx, camera } ) {

		this.scene = scene;
		this.flight = flight;
		this.weapons = weapons;
		this.fx = fx;
		this.camera = camera;

		this.clips = [];          // 已完成的精彩片段
		this._ring = [];          // 滚动快照
		this._rec = [];           // 正在录制的片段
		this._acc = 0;
		this._time = 0;
		this._lastEvade = null;
		this._replay = null;

	}

	get count() { return this.clips.length; }
	get pending() { return this._rec.length; }

	// 把仍在录尾段的片段立即收尾（游戏结束时调用，避免最后一条精彩瞬间丢失）
	flush() {

		while ( this._rec.length ) this._finishClip( this._rec.shift() );

	}

	// ---------------------------------------------------------------- 录制
	_snap() {

		const f = this.flight, c = this.camera, w = this.weapons;
		const p = f.position, q = f.orientation, cp = c.position, cq = c.quaternion;
		const msl = {};
		if ( w ) for ( const s of w.sams ) msl[ s.id ] = [ s.p.x, s.p.y, s.p.z ];
		return {
			p: [ p.x, p.y, p.z ], q: [ q.x, q.y, q.z, q.w ],
			cp: [ cp.x, cp.y, cp.z ], cq: [ cq.x, cq.y, cq.z, cq.w ],
			msl,
		};

	}

	// 正常游戏每帧调用（在 flight.updateCamera / weapons.update 之后）
	update( dt ) {

		if ( this._replay || ! this.flight || ! this.camera ) return;
		this._time += dt;
		this._acc += dt;

		while ( this._acc >= SAMPLE_DT ) {

			this._acc -= SAMPLE_DT;
			const snap = this._snap();
			this._ring.push( snap );
			if ( this._ring.length > MAX_RING ) this._ring.shift();
			for ( const rec of this._rec ) {

				const mp = snap.msl[ rec.id ] || null;
				rec.frames.push( { p: snap.p, q: snap.q, cp: snap.cp, cq: snap.cq, mp } );

			}

		}

		for ( let i = this._rec.length - 1; i >= 0; i -- ) {

			const rec = this._rec[ i ];
			rec.post -= dt;
			if ( rec.post <= 0 ) {

				this._rec.splice( i, 1 );
				this._finishClip( rec );

			}

		}

	}

	// Weapons 判定机动规避成功时调用：{ id, maneuver, approach, dist }
	addEvade( info ) {

		if ( ! info ) return null;
		// 同一次规避动作（同类型、0.8 秒内）只记一条，避免多枚导弹同时计入重复片段
		if ( this._lastEvade && this._lastEvade.maneuver === info.maneuver && this._time - this._lastEvade.time < 0.8 ) return null;
		this._lastEvade = { maneuver: info.maneuver, time: this._time };

		// 前摇：滚动缓冲里的快照（只挑这枚导弹的位置）
		const frames = this._ring.map( ( s ) => ( {
			p: s.p, q: s.q, cp: s.cp, cq: s.cq, mp: s.msl[ info.id ] || null,
		} ) );

		if ( ! frames.length || ! frames[ frames.length - 1 ].mp ) {

			const s = this._snap();
			frames.push( { p: s.p, q: s.q, cp: s.cp, cq: s.cq, mp: s.msl[ info.id ] || null } );

		}

		const rec = {
			id: info.id, frames, post: POST_ROLL,
			meta: { maneuver: info.maneuver, approach: info.approach, dist: info.dist, time: this._time },
		};
		this._rec.push( rec );
		return rec;

	}

	_finishClip( rec ) {

		if ( rec.frames.length < 4 ) return;
		this.clips.push( { frames: rec.frames, meta: rec.meta } );
		if ( this.clips.length > MAX_CLIPS ) this.clips.shift();

	}

	// ---------------------------------------------------------------- 回放
	_label( idx, total, meta ) {

		const ma = MANEUVER_NAME[ meta.maneuver ] || '机动规避';
		const ap = APPROACH_NAME[ meta.approach ] || '导弹来袭';
		return `精彩瞬间 ${ idx + 1 }/${ total } · ${ ap } → ${ ma }`;

	}

	startReplay( { onLabel = null } = {} ) {

		if ( this._replay || ! this.clips.length ) return false;

		const ghostNode = this.weapons.makeMissile();
		ghostNode.visible = false;
		this.scene.add( ghostNode );

		const r = this._replay = {
			clips: this.clips.slice(),
			idx: 0,
			t: 0,
			onLabel,
			ghostNode,
			smokeAcc: 0,
			lastMsl: new Vector3(),
			hadMsl: false,
			exploded: false,
			hiddenNodes: [],
		};

		// 隐藏场上还活着的导弹，避免和回放里的幽灵导弹重影
		for ( const s of this.weapons.sams ) {

			if ( s.node.visible ) { s.node.visible = false; r.hiddenNodes.push( s.node ); }

		}

		// 主机身（可能已坠毁/弹射）换成完整的幽灵机
		this.flight.group.visible = false;
		if ( this.flight.ghost ) this.flight.ghost.visible = true;
		if ( onLabel ) onLabel( this._label( 0, r.clips.length, r.clips[ 0 ].meta ) );
		return true;

	}

	// 返回 true 表示还在回放；false 表示已结束（调用方负责后续流程）
	updateReplay( dt, skip = false ) {

		const r = this._replay;
		if ( ! r ) return false;
		if ( skip ) { this._endReplay(); return false; }

		const clip = r.clips[ r.idx ];
		const dur = clip.frames.length * SAMPLE_DT + HOLD_END;
		r.t += dt;

		if ( r.t >= dur ) {

			r.idx ++;
			r.t = 0;
			r.hadMsl = false;
			r.exploded = false;
			r.smokeAcc = 0;
			r.ghostNode.visible = false;
			if ( r.idx >= r.clips.length ) { this._endReplay(); return false; }
			if ( r.onLabel ) r.onLabel( this._label( r.idx, r.clips.length, r.clips[ r.idx ].meta ) );

		}

		const cur = r.clips[ r.idx ];
		const frames = cur.frames;
		const x = Math.min( r.t, ( frames.length - 1 ) * SAMPLE_DT ) / SAMPLE_DT;
		const i = Math.max( 0, Math.min( frames.length - 2, Math.floor( x ) ) );
		const k = frames.length > 1 ? Math.max( 0, Math.min( 1, x - i ) ) : 0;
		const a = frames[ i ], b = frames[ Math.min( frames.length - 1, i + 1 ) ];

		// 幽灵机
		const f = this.flight;
		if ( f.ghost ) {

			f.ghost.visible = true;
			f.ghost.position.set( lerp( a.p[ 0 ], b.p[ 0 ], k ), lerp( a.p[ 1 ], b.p[ 1 ], k ), lerp( a.p[ 2 ], b.p[ 2 ], k ) );
			_q1.set( a.q[ 0 ], a.q[ 1 ], a.q[ 2 ], a.q[ 3 ] );
			_q2.set( b.q[ 0 ], b.q[ 1 ], b.q[ 2 ], b.q[ 3 ] );
			f.ghost.quaternion.copy( _q1.slerp( _q2, k ) );

		}

		// 相机（录制时的追尾机位）
		this.camera.position.set( lerp( a.cp[ 0 ], b.cp[ 0 ], k ), lerp( a.cp[ 1 ], b.cp[ 1 ], k ), lerp( a.cp[ 2 ], b.cp[ 2 ], k ) );
		_q1.set( a.cq[ 0 ], a.cq[ 1 ], a.cq[ 2 ], a.cq[ 3 ] );
		_q2.set( b.cq[ 0 ], b.cq[ 1 ], b.cq[ 2 ], b.cq[ 3 ] );
		this.camera.quaternion.copy( _q1.slerp( _q2, k ) );

		// 幽灵导弹
		const mpA = a.mp, mpB = b.mp;
		if ( mpA || mpB ) {

			const pa = mpA || mpB, pb = mpB || mpA;
			_v1.set( lerp( pa[ 0 ], pb[ 0 ], k ), lerp( pa[ 1 ], pb[ 1 ], k ), lerp( pa[ 2 ], pb[ 2 ], k ) );
			const prev = frames[ Math.max( 0, i - 1 ) ].mp || pa;
			const next = frames[ Math.min( frames.length - 1, i + 2 ) ].mp || pb;
			_v2.set( next[ 0 ] - prev[ 0 ], next[ 1 ] - prev[ 1 ], next[ 2 ] - prev[ 2 ] );
			if ( _v2.lengthSq() < 1e-8 ) _v2.set( 0, 0, - 1 );
			_v2.normalize();
			r.ghostNode.visible = true;
			r.ghostNode.position.copy( _v1 );
			r.ghostNode.quaternion.setFromUnitVectors( _zAxis, _v2 );
			if ( this.fx ) {

				_v3.copy( _v1 ).addScaledVector( _v2, - 1.2 );
				_vel.copy( _v2 ).multiplyScalar( 250 );
				this.fx.rocketExhaust( _v3, _v2, dt );
				r.smokeAcc += dt;
				while ( r.smokeAcc > 0.02 ) {

					r.smokeAcc -= 0.02;
					this.fx.missileSmoke( _v3, _vel );

				}

			}

			r.lastMsl.copy( _v1 );
			r.hadMsl = true;

		} else {

			r.ghostNode.visible = false;
			// 导弹在回放中消失的那一刻（丢失目标自毁）补一个爆炸
			if ( r.hadMsl && ! r.exploded ) {

				r.exploded = true;
				if ( this.fx ) this.fx.explode( r.lastMsl, 1.15 );

			}

		}

		return true;

	}

	_endReplay() {

		const r = this._replay;
		if ( ! r ) return;
		this.scene.remove( r.ghostNode );
		for ( const n of r.hiddenNodes ) n.visible = true;
		if ( this.flight.ghost ) this.flight.ghost.visible = false;
		this._replay = null;
		// 回放结束清空本局记录，下一局重新记
		this.clips.length = 0;
		this._ring.length = 0;
		this._rec.length = 0;
		this._lastEvade = null;
		this._acc = 0;

	}

}
