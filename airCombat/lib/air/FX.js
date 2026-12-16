// 空战特效：加力尾焰 / 坠毁爆炸 / 降落伞。
//
// 三套系统都基于同一类"相机朝向的发光片"（billboard quad）：
//   · GlowPool  —— 实例化粒子池，CPU 侧模拟，顶点着色器里按相机方向展开成方形，
//                  片元用径向软边画出圆斑；加法混合用于火焰/火星，普通混合用于黑烟。
//   · Fireball  —— 复用了主站 texture/explosion.png（8 列 × 5 行 = 40 帧）当作序列帧，
//                  每帧只改 UV 偏移，尺寸随寿命膨胀。
//   · Parachute —— 程序化生成的伞盖（16 × 5 网格，橙白相间）+ 8 根伞绳，顶点色着色。
//
// 之所以不用贴图做尾焰：引擎没有 point sprite，而小方块贴图在 4K 下会露出方形边缘；
// 直接在片元里算径向渐变，任何分辨率下都是干净的光斑，还省一次采样。

import { Mesh, InstancedMesh, Group, PlaneGeometry, InstancedBufferAttribute, BufferGeometry, Float32BufferAttribute, Vector2, Vector3, Quaternion } from '../engine/index.js';
import { Material } from '../engine/render/Material.js';
import { LAYERS } from '../core/SceneRenderer.js';
import { loadTexture } from './Assets.js';

const _v = new Vector3();
const _q = new Quaternion();
// 音爆凝结云：构造垂直于机头方向的正交基用（偶发事件，不在逐帧热路径上）
const _right = new Vector3();
const _up = new Vector3();
const _worldUp = new Vector3( 0, 1, 0 );

// 爆炸序列帧在主站 texture/ 下，本文件在 airCombat/lib/air/ —— 必须按模块位置解析，
// 裸相对串会相对 document 解析，站点挂到子路径时会 404（飞机没了/火球没了）。
const EXPLOSION_URL = new URL( '../../../texture/explosion.png', import.meta.url ).href;

// ---------------------------------------------------------------- 发光片材质
function glowMaterial( name, blending ) {

	return new Material( {
		name,
		lit: false,
		transparent: true,
		blending,
		depthWrite: false,
		side: 'double',
		attributes: { aCenter: 'vec3f', aSize: 'f32', aTint: 'vec4f', aSoft: 'f32' },
		varyings: { vTint: 'vec4f', vSoft: 'f32' },
		vertex: /* wgsl */`
	let center = v.aCenter;
	let toCam = frame.cameraPos - center;
	let f = toCam * inverseSqrt( max( dot( toCam, toCam ), 1e-4 ) );
	var right = cross( vec3f( 0.0, 1.0, 0.0 ), f );
	if ( dot( right, right ) < 1e-6 ) { right = vec3f( 1.0, 0.0, 0.0 ); }
	right = normalize( right );
	let up = cross( f, right );
	let p = center + right * ( v.position.x * v.aSize ) + up * ( v.position.y * v.aSize );
	v.useWorld = true;
	v.worldPos = p;
	v.worldNormal = - f;
	o.vTint = v.aTint;
	o.vSoft = v.aSoft;
`,
		surface: /* wgsl */`
	let d = length( in.uv - vec2f( 0.5 ) ) * 2.0;
	let edge = smoothstep( 1.0, max( in.vs.vSoft, 0.01 ), d );
	s.albedo = vec3f( 0.0 );
	s.emissive = in.vs.vTint.rgb;
	s.alpha = edge * edge * in.vs.vTint.a;
	s.roughness = 1.0;
	s.metalness = 0.0;
`,
	} );

}

// ---------------------------------------------------------------- 粒子池
export class GlowPool {

	constructor( { scene, count = 200, blending = 'additive', label = 'glow', sort = false, material = null } ) {

		this.count = count;
		this.sort = sort;
		this.live = 0;
		this.ids = new Int32Array( count );
		this.free = new Int32Array( count );
		this.freeN = count;
		for ( let i = 0; i < count; i ++ ) this.free[ i ] = i;

		this.pos = new Float32Array( count * 3 );
		this.vel = new Float32Array( count * 3 );
		this.age = new Float32Array( count );
		this.life = new Float32Array( count );
		this.s0 = new Float32Array( count );
		this.s1 = new Float32Array( count );
		this.c0 = new Float32Array( count * 3 );
		this.c1 = new Float32Array( count * 3 );
		this.a0 = new Float32Array( count );
		this.fade = new Float32Array( count );
		this.drag = new Float32Array( count );
		this.grav = new Float32Array( count );
		this.soft = new Float32Array( count );

		this.aCenter = new Float32Array( count * 3 );
		this.aSize = new Float32Array( count );
		this.aTint = new Float32Array( count * 4 );
		this.aSoft = new Float32Array( count );

		const g = this.geometry = new PlaneGeometry( 1, 1 );
		this.attrCenter = new InstancedBufferAttribute( this.aCenter, 3 );
		this.attrSize = new InstancedBufferAttribute( this.aSize, 1 );
		this.attrTint = new InstancedBufferAttribute( this.aTint, 4 );
		this.attrSoft = new InstancedBufferAttribute( this.aSoft, 1 );
		g.setAttribute( 'aCenter', this.attrCenter );
		g.setAttribute( 'aSize', this.attrSize );
		g.setAttribute( 'aTint', this.attrTint );
		g.setAttribute( 'aSoft', this.attrSoft );

		this.material = material || glowMaterial( label, blending );
		// 必须用 InstancedMesh：引擎的 INSTANCED 分支与 instanceMatrix 绑定都挂在 isInstancedMesh 上，
		// 普通 Mesh 只会画 1 个实例（其余实例属性读到的都是第 0 个粒子）。
		this.mesh = new InstancedMesh( g, this.material, count );
		this.mesh.frustumCulled = false;
		this.mesh.castShadow = false;
		this.mesh.receiveShadow = false;
		this.mesh.layers.set( LAYERS.TRANSPARENT );
		this.mesh.renderOrder = 8;
		scene.add( this.mesh );

	}

	// pos/vel: [x,y,z]；c0/c1: [r,g,b]（线性空间亮度，可 > 1 触发 bloom）
	emit( pos, vel, o ) {

		if ( this.freeN === 0 ) return;
		const id = this.free[ -- this.freeN ];
		const b = id * 3;
		this.pos[ b ] = pos[ 0 ]; this.pos[ b + 1 ] = pos[ 1 ]; this.pos[ b + 2 ] = pos[ 2 ];
		this.vel[ b ] = vel[ 0 ]; this.vel[ b + 1 ] = vel[ 1 ]; this.vel[ b + 2 ] = vel[ 2 ];
		this.age[ id ] = 0;
		this.life[ id ] = o.life;
		this.s0[ id ] = o.s0;
		this.s1[ id ] = o.s1;
		const c0 = o.c0, c1 = o.c1;
		this.c0[ b ] = c0[ 0 ]; this.c0[ b + 1 ] = c0[ 1 ]; this.c0[ b + 2 ] = c0[ 2 ];
		this.c1[ b ] = c1[ 0 ]; this.c1[ b + 1 ] = c1[ 1 ]; this.c1[ b + 2 ] = c1[ 2 ];
		this.a0[ id ] = o.a0 ?? 1;
		this.fade[ id ] = o.fade ?? 1;
		this.drag[ id ] = o.drag ?? 0;
		this.grav[ id ] = o.grav ?? 0;
		this.soft[ id ] = o.soft ?? 0.25;
		this.ids[ this.live ++ ] = id;

	}

	update( dt, camera ) {

		// 1) 推进 + 压实存活表
		let n = 0;
		for ( let i = 0; i < this.live; i ++ ) {

			const id = this.ids[ i ];
			const age = this.age[ id ] + dt;
			if ( age >= this.life[ id ] ) {

				this.life[ id ] = 0;
				this.free[ this.freeN ++ ] = id;
				continue;

			}

			this.age[ id ] = age;
			const b = id * 3;
			const k = Math.exp( - this.drag[ id ] * dt );
			this.vel[ b ] *= k;
			this.vel[ b + 1 ] = this.vel[ b + 1 ] * k - this.grav[ id ] * dt;
			this.vel[ b + 2 ] *= k;
			this.pos[ b ] += this.vel[ b ] * dt;
			this.pos[ b + 1 ] += this.vel[ b + 1 ] * dt;
			this.pos[ b + 2 ] += this.vel[ b + 2 ] * dt;
			this.ids[ n ++ ] = id;

		}

		this.live = n;

		// 2) 透明混合要从远到近画（加法混合不需要，省一次排序）
		if ( this.sort && camera ) {

			const cp = camera.position;
			const order = this.ids.subarray( 0, n );
			const d = new Float32Array( n );
			for ( let i = 0; i < n; i ++ ) {

				const b = order[ i ] * 3;
				const dx = this.pos[ b ] - cp.x, dy = this.pos[ b + 1 ] - cp.y, dz = this.pos[ b + 2 ] - cp.z;
				d[ i ] = dx * dx + dy * dy + dz * dz;

			}

			const idx = Array.from( { length: n }, ( _, i ) => i ).sort( ( a, b ) => d[ b ] - d[ a ] );
			const tmp = Int32Array.from( idx, ( i ) => order[ i ] );
			order.set( tmp );

		}

		// 3) 写实例数据（渲染顺序 = 数组前 n 个）
		for ( let i = 0; i < n; i ++ ) {

			const id = this.ids[ i ];
			const b = id * 3;
			const t = this.age[ id ] / this.life[ id ];
			const ib = i * 3;
			this.aCenter[ ib ] = this.pos[ b ];
			this.aCenter[ ib + 1 ] = this.pos[ b + 1 ];
			this.aCenter[ ib + 2 ] = this.pos[ b + 2 ];
			this.aSize[ i ] = this.s0[ id ] + ( this.s1[ id ] - this.s0[ id ] ) * t;
			const q = i * 4;
			this.aTint[ q ] = this.c0[ b ] + ( this.c1[ b ] - this.c0[ b ] ) * t;
			this.aTint[ q + 1 ] = this.c0[ b + 1 ] + ( this.c1[ b + 1 ] - this.c0[ b + 1 ] ) * t;
			this.aTint[ q + 2 ] = this.c0[ b + 2 ] + ( this.c1[ b + 2 ] - this.c0[ b + 2 ] ) * t;
			this.aTint[ q + 3 ] = this.a0[ id ] * Math.pow( 1 - t, this.fade[ id ] );
			this.aSoft[ i ] = this.soft[ id ];

		}

		this.mesh.count = n;
		this.mesh.visible = n > 0;
		if ( n > 0 ) {

			this.attrCenter.needsUpdate = true;
			this.attrSize.needsUpdate = true;
			this.attrTint.needsUpdate = true;
			this.attrSoft.needsUpdate = true;

		}

	}

}

// ---------------------------------------------------------------- 序列帧火球
export class Fireball {

	constructor( { scene, url = EXPLOSION_URL, cols = 8, rows = 5, fps = 30 } ) {

		this.cols = cols;
		this.rows = rows;
		this.frames = cols * rows;
		this.fps = fps;
		this.t = 0;
		this.active = false;
		this.scale = 1;

		this.material = new Material( {
			name: 'explosion',
			lit: false,
			transparent: true,
			blending: 'additive',
			depthWrite: false,
			side: 'double',
			uniforms: {
				uvOffset: [ 'vec2f', new Vector2( 0, 0 ) ],
				uvScale: [ 'vec2f', new Vector2( 1 / cols, 1 / rows ) ],
				size: [ 'f32', 20 ],
				intensity: [ 'f32', 2.2 ],
			},
			textures: { atlas: () => this.texture },
			varyings: { vUv: 'vec2f' },
			vertex: /* wgsl */`
	let center = v.model[ 3 ].xyz;
	let toCam = frame.cameraPos - center;
	let f = toCam * inverseSqrt( max( dot( toCam, toCam ), 1e-4 ) );
	var right = cross( vec3f( 0.0, 1.0, 0.0 ), f );
	if ( dot( right, right ) < 1e-6 ) { right = vec3f( 1.0, 0.0, 0.0 ); }
	right = normalize( right );
	let up = cross( f, right );
	let s = mat.size;
	let p = center + right * ( v.position.x * s ) + up * ( v.position.y * s );
	v.useWorld = true;
	v.worldPos = p;
	v.worldNormal = - f;
	o.vUv = v.uv;
`,
			surface: /* wgsl */`
	let auv = vec2f( in.vs.vUv.x, 1.0 - in.vs.vUv.y ) * mat.uvScale + mat.uvOffset;
	let c = textureSample( atlas, smpAnisoRepeat, auv );
	s.albedo = vec3f( 0.0 );
	s.emissive = c.rgb * c.a * mat.intensity;
	s.alpha = 1.0;
`,
		} );

		this.mesh = new Mesh( new PlaneGeometry( 1, 1 ), this.material );
		this.mesh.frustumCulled = false;
		this.mesh.layers.set( LAYERS.TRANSPARENT );
		this.mesh.renderOrder = 9;
		this.mesh.visible = false;
		scene.add( this.mesh );
		this.url = url;

	}

	async init() {

		this.texture = await loadTexture( this.url, { mips: false, srgb: true } );
		this.material.needsUpdate = true;

	}

	spawn( pos, scale = 1 ) {

		this.mesh.position.copy( pos );
		this.t = 0;
		this.active = true;
		this.scale = scale;
		this.mesh.visible = !! this.texture;
		this.mesh.updateMatrixWorld( true );

	}

	update( dt ) {

		if ( ! this.active ) return;
		this.t += dt;
		const dur = this.frames / this.fps;
		if ( this.t >= dur ) {

			this.active = false;
			this.mesh.visible = false;
			return;

		}

		const f = Math.min( this.frames - 1, Math.floor( this.t * this.fps ) );
		const col = f % this.cols, row = Math.floor( f / this.cols );
		this.material.uniforms.uvOffset.value.set( col / this.cols, row / this.rows );
		// 火球先胀后收：前 55% 迅速膨胀到最大，之后缓慢长大并整体变暗
		const t = this.t / dur;
		const grow = t < 0.55 ? 0.35 + 0.65 * ( t / 0.55 ) : 1.0 + 0.22 * ( t - 0.55 ) / 0.45;
		this.material.uniforms.size.value = 52 * this.scale * grow;
		this.material.uniforms.intensity.value = 2.4 * ( t < 0.7 ? 1 : 1 - ( t - 0.7 ) / 0.3 * 0.55 );

	}

}

// ---------------------------------------------------------------- 降落伞
function buildParachute( { R = 5.0, H = 2.9, LINE = 7.0, SH = 16, SV = 5 } = {} ) {

	const pos = [], col = [], idx = [];
	const rimY = LINE - H;
	const cA = [ 0.86, 0.32, 0.13 ], cB = [ 0.90, 0.88, 0.82 ];
	const push = ( x, y, z, c ) => {

		pos.push( x, y, z );
		col.push( c[ 0 ], c[ 1 ], c[ 2 ] );
		return pos.length / 3 - 1;

	};

	// 伞盖：纬向 φ 从边缘(0)到顶点(π/2)；经向按段交替配色
	const rowsI = [];
	for ( let v = 0; v <= SV; v ++ ) {

		const phi = ( v / SV ) * Math.PI / 2;
		const r = R * Math.cos( phi );
		const y = rimY + H * Math.sin( phi );
		const row = [];
		for ( let h = 0; h <= SH; h ++ ) {

			const a = ( h / SH ) * Math.PI * 2;
			const c = ( h % 2 === 0 ) ? cA : cB;
			row.push( push( Math.cos( a ) * r, y, Math.sin( a ) * r, c ) );

		}

		rowsI.push( row );

	}

	for ( let v = 0; v < SV; v ++ ) {

		for ( let h = 0; h < SH; h ++ ) {

			const a = rowsI[ v ][ h ], b = rowsI[ v ][ h + 1 ];
			const c = rowsI[ v + 1 ][ h + 1 ], d = rowsI[ v + 1 ][ h ];
			idx.push( a, b, d, b, c, d );

		}

	}

	// 伞绳：从伞盖边缘各点收到底部吊点（原点）
	const grey = [ 0.16, 0.16, 0.17 ];
	const apex = push( 0, 0, 0, grey );
	for ( let h = 0; h < SH; h += 2 ) {

		const a = ( h / SH ) * Math.PI * 2;
		const x = Math.cos( a ) * R, z = Math.sin( a ) * R;
		// 一根绳做成细长四边形（引擎没有线拓扑，薄片在远处看起来一样）
		const w = 0.07;
		const p0 = push( x - w, rimY, z - w, grey );
		const p1 = push( x + w, rimY, z + w, grey );
		idx.push( apex, p0, p1 );

	}

	const g = new BufferGeometry();
	g.setAttribute( 'position', new Float32BufferAttribute( pos, 3 ) );
	g.setAttribute( 'color', new Float32BufferAttribute( col, 3 ) );
	g.setIndex( idx );
	g.computeVertexNormals();
	return g;

}

export class Parachute {

	constructor( { scene } ) {

		this.material = new Material( {
			name: 'chute',
			side: 'double',
			vertexColors: true,
			surface: /* wgsl */`
	s.albedo = in.color.rgb;
	s.roughness = 0.88;
	s.metalness = 0.0;
`,
		} );
		this.group = new Group();
		this.group.name = 'parachute';
		this.mesh = new Mesh( buildParachute(), this.material );
		this.mesh.castShadow = false;
		this.group.add( this.mesh );
		this.group.visible = false;
		scene.add( this.group );
		this.open = 0;

	}

	setVisible( v ) {

		this.group.visible = v;
		if ( v ) this.open = 0;

	}

	// pos: 飞行员世界坐标；sway: 摆动相位；dt 推进开伞鼓起
	update( dt, pos, sway ) {

		if ( ! this.group.visible ) return;
		this.open = Math.min( 1, this.open + dt / 0.55 );
		const s = 0.18 + 0.82 * ( 1 - Math.pow( 1 - this.open, 3 ) );
		this.group.position.copy( pos );
		this.group.position.y += 1.6;
		this.group.scale.setScalar( s );
		this.group.rotation.set(
			Math.sin( sway * 1.7 ) * 0.05,
			sway * 0.35,
			Math.cos( sway * 1.3 ) * 0.07,
		);

	}

}

// ---------------------------------------------------------------- 总成
export class FX {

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

	constructor( { scene, sound = null } ) {

		this.scene = scene;
		// 音效是可选的：没有 Sound 时所有 play* 调用都是空操作
		this.sound = sound;
		this._cam = new Vector3();
		// 尾焰：短寿命、高频发射；加法混合在 HDR 管线下会自然带上 bloom
		this.exhaust = new GlowPool( { scene, count: 420, blending: 'additive', label: 'exhaust' } );
		// 弹射座椅的火箭单独一个池：它的发射率比尾焰高一个量级，共用池会被尾焰占满、
		// 座椅底下就什么都冒不出来（实测就是这样）。
		this.rocket = new GlowPool( { scene, count: 320, blending: 'additive', label: 'rocket' } );
		// 火星 / 火球碎屑
		this.sparks = new GlowPool( { scene, count: 320, blending: 'additive', label: 'spark' } );
		// 黑烟：普通混合 + 由远到近排序
		this.smoke = new GlowPool( { scene, count: 520, blending: 'normal', label: 'smoke', sort: true } );
		// 高机弹空爆的黑烟单独一个池：弹幕加密后空爆 + 地面弹着会把 smoke 池打满，
		// 残骸/受损拖烟就冒不出来了
		this.flakPool = new GlowPool( { scene, count: 300, blending: 'normal', label: 'flak', sort: true } );
		// 空爆的亮核也单独一个池：弹幕加密后 12 辆车的高机枪口焰会把 sparks 池（320）吃到接近满，
		// 亮核挤不进去就只剩黑烟，看不出"炸开"
		this.flakCore = new GlowPool( { scene, count: 120, blending: 'additive', label: 'flakCore' } );
		// 热诱饵：镁光火点（加法）+ 白烟。都是独立池 —— 一次抛 12 枚、每枚烧 6 秒，
		// 借用 sparks / smoke 会把机炮火星和残骸拖烟挤出去。
		this.flareCore = new GlowPool( { scene, count: 760, blending: 'additive', label: 'flareCore' } );
		this.flareSmoke = new GlowPool( { scene, count: 700, blending: 'normal', label: 'flareSmoke', sort: true } );
		// 音爆凝结云：白色蒸汽环（普通混合 + 排序）+ 一圈薄激波亮环（加法）。
		// 一次性事件（每次穿音速几十颗），独立池 —— 借用 smoke 会被残骸拖烟挤占。
		this.sonicCloud = new GlowPool( { scene, count: 140, blending: 'normal', label: 'sonicCloud', sort: true } );
		this.sonicRing = new GlowPool( { scene, count: 80, blending: 'additive', label: 'sonicRing' } );
		this.fireball = new Fireball( { scene } );
		this.chute = new Parachute( { scene } );

		this.exhaustAcc = 0;
		this.boomT = - 1;
		this.boomPos = new Vector3();
		this._flakBudget = 12;

	}

	async init() {

		try {

			await this.fireball.init();

		} catch ( e ) {

			console.warn( '爆炸图集载入失败：', e );

		}

	}

	// -------------------------------------------------- 尾焰
	// nozzle: 世界坐标；fwd: 机头方向；boost: 加力
	// nozzle: 世界坐标；fwd: 喷口朝向（火焰沿 -fwd 喷）；boost: 加力；
	// trail: 沿 -fwd 把这一帧的发射点铺开多少米 —— 发射器每帧移动 speed/60 米，
	//        不铺开就会得到"一串分离的白球"，铺开后才是连续的火舌。
	emitExhaust( nozzle, fwd, boost, dt, trail = 0 ) {

		// 机速 118 m/s、粒子寿命 0.1 s → 尾迹只有 ~12 m，要让 12 m 里是连续的一束光，
		// 发射率必须到 2000+/s（粒子间距 < 6 cm）。低了就变成一串分离的白球。
		const rate = boost ? 3600 : 2400;
		this.exhaustAcc += rate * dt;
		const n = Math.min( 90, Math.floor( this.exhaustAcc ) );
		if ( n <= 0 ) return;
		this.exhaustAcc -= n;
		const life = boost ? 0.13 : 0.1;
		for ( let i = 0; i < n; i ++ ) {

			const r = Math.random();
			const jx = ( Math.random() - 0.5 ) * 0.5;
			const jy = ( Math.random() - 0.5 ) * 0.5;
			const jz = ( Math.random() - 0.5 ) * 0.5;
			const back = boost ? 20 : 14;
			const d = trail > 0 ? Math.random() * trail : 0;
			_v.set( fwd.x * - back + jx * 1.6, fwd.y * - back + jy * 1.6, fwd.z * - back + jz * 1.6 );
			this.exhaust.emit(
				[ nozzle.x - fwd.x * d + jx, nozzle.y - fwd.y * d + jy, nozzle.z - fwd.z * d + jz ],
				[ _v.x, _v.y, _v.z ],
				{
					life: life * ( 0.8 + r * 0.45 ),
					s0: boost ? 0.8 : 0.5,
					s1: boost ? 1.8 : 1.2,
					c0: boost ? [ 1.8, 1.9, 2.7 ] : [ 1.75, 1.15, 0.55 ],
					c1: boost ? [ 0.42, 0.38, 0.95 ] : [ 0.9, 0.24, 0.06 ],
					a0: boost ? 0.66 : 0.44,
					fade: 1.6,
					soft: 0.02,
					drag: 3.0,
				},
			);

		}

	}

	// -------------------------------------------------- 音爆（突破 Mach 1）
	// pos: 触发瞬间机位；fwd: 机头朝向（单位向量）；mach: 当时马赫数。
	// 视觉对应真实的普朗特-格劳厄特凝结云：跨音速时机身周围空气骤然膨胀降温，
	// 水汽凝结成一圈白色锥面，随激波向后扩张、迅速消散。这里用两层 billboard 近似：
	//   1. 蒸汽锥：两圈白色软云沿机头方向排布，径向向外扩张 + 淡出（普通混合，有体积感）；
	//   2. 激波环：一圈更薄更亮的青白光片，扩张更快（加法混合，HDR 下带 bloom）。
	sonicBoom( pos, fwd, mach = 1.0 ) {

		this._sfx( 'sonicBoom', mach );

		// 垂直机头的正交基：right ⟂ fwd，up = fwd × right。俯冲时 fwd 接近竖直，
		// 与 worldUp 的叉积退化，退化就用世界 X 轴兜底（偶发，视觉上无感）。
		_right.crossVectors( fwd, _worldUp );
		if ( _right.lengthSq() < 1e-6 ) _right.set( 1, 0, 0 );
		_right.normalize();
		_up.crossVectors( _right, fwd ).normalize();

		const s = Math.min( 1.3, Math.max( 0.8, 0.8 + ( mach - 1 ) * 0.8 ) );

		// 1. 蒸汽锥：沿机头前后两圈，每圈 16 片，径向向外 + 略微向后（相对气流）扩张
		for ( const along of [ 0, - 8 ] ) {

			const cx = pos.x + fwd.x * along, cy = pos.y + fwd.y * along, cz = pos.z + fwd.z * along;
			for ( let i = 0; i < 16; i ++ ) {

				const a = ( i / 16 ) * Math.PI * 2 + Math.random() * 0.15;
				const ca = Math.cos( a ), sa = Math.sin( a );
				const rx = _right.x * ca + _up.x * sa;
				const ry = _right.y * ca + _up.y * sa;
				const rz = _right.z * ca + _up.z * sa;
				const r0 = 4.5 + Math.random() * 1.5;
				const sp = ( 16 + Math.random() * 8 ) * s;   // 径向膨胀速度
				this.sonicCloud.emit(
					[ cx + rx * r0, cy + ry * r0, cz + rz * r0 ],
					[ rx * sp - fwd.x * 6, ry * sp - fwd.y * 6, rz * sp - fwd.z * 6 ],
					{
						life: 0.55 + Math.random() * 0.35,
						s0: 5.0 * s, s1: 15.0 * s,
						c0: [ 0.95, 1.0, 1.05 ], c1: [ 0.55, 0.66, 0.78 ],
						a0: 0.62, fade: 1.5, soft: 0.0, drag: 2.2,
					},
				);

			}

		}

		// 2. 激波环：一圈薄亮环，扩张更快、寿命更短，给出"炸开"的瞬时冲击
		for ( let i = 0; i < 20; i ++ ) {

			const a = ( i / 20 ) * Math.PI * 2;
			const ca = Math.cos( a ), sa = Math.sin( a );
			const rx = _right.x * ca + _up.x * sa;
			const ry = _right.y * ca + _up.y * sa;
			const rz = _right.z * ca + _up.z * sa;
			const sp = 48 * s;
			this.sonicRing.emit(
				[ pos.x + rx * 4, pos.y + ry * 4, pos.z + rz * 4 ],
				[ rx * sp, ry * sp, rz * sp ],
				{
					life: 0.3 + Math.random() * 0.1,
					s0: 2.2 * s, s1: 6.0 * s,
					c0: [ 1.5, 1.9, 2.4 ], c1: [ 0.4, 0.6, 0.95 ],
					a0: 0.85, fade: 1.1, soft: 0.15, drag: 1.0,
				},
			);

		}

	}

	// -------------------------------------------------- 座椅火箭
	// 沿 -up 喷出一束高亮火舌（喷口朝向 = up，火焰朝下）
	emitRocket( pos, up, dt, trail = 3.0 ) {

		// 发射率不能太高：3200/s × 0.1s 寿命会把 3 m 长的火舌塞进 320 颗叠加粒子，
		// 加性混合下直接饱和成一片白雾（实测截图里像烟不像火）。
		// 1500/s 大致 150 颗粒子，颜色才吃得出来。
		this.rocketAcc = ( this.rocketAcc || 0 ) + 1500 * dt;
		const n = Math.min( 120, Math.floor( this.rocketAcc ) );
		if ( n <= 0 ) return;
		this.rocketAcc -= n;
		for ( let i = 0; i < n; i ++ ) {

			const d = Math.random() * trail;
			const jx = ( Math.random() - 0.5 ) * 0.5;
			const jz = ( Math.random() - 0.5 ) * 0.5;
			this.rocket.emit(
				[ pos.x - up.x * d + jx, pos.y - up.y * d, pos.z - up.z * d + jz ],
				[ jx * 2, - 26 + Math.random() * 6, jz * 2 ],
				{
					life: 0.08 + Math.random() * 0.04,
					s0: 0.55, s1: 1.15,
					// 芯部留一点过曝（火箭焰本来就刺眼），但尾巴必须快速掉成橙色，
					// 否则整条焰都是白的 —— c1 决定"火"的识别度。
					c0: [ 2.9, 1.75, 0.7 ], c1: [ 2.3, 0.42, 0.05 ],
					a0: 1.0, fade: 1.1, soft: 0.02, drag: 2.4,
				},
			);

		}

	}

	// -------------------------------------------------- 爆炸
	// power 只影响声音（缺省跟火球尺寸一致）：坠毁的火球不必更大，但要更"重"。
	explode( pos, scale = 1, power = scale ) {

		this.boomPos.copy( pos );
		this.boomT = 0;
		this.fireball.spawn( pos, scale );
		this._sfx( 'boom', this._cam.distanceTo( pos ), power );

		// 火星：向四周抛射
		for ( let i = 0; i < 90; i ++ ) {

			const a = Math.random() * Math.PI * 2;
			const u = Math.random() * 2 - 1;
			const s = Math.sqrt( 1 - u * u );
			const sp = 22 + Math.random() * 55;
			this.sparks.emit(
				[ pos.x, pos.y, pos.z ],
				[ Math.cos( a ) * s * sp, u * sp * 0.8 + 18, Math.sin( a ) * s * sp ],
				{
					life: 0.7 + Math.random() * 1.1,
					s0: 1.6, s1: 0.5,
					c0: [ 3.2, 1.6, 0.5 ], c1: [ 0.7, 0.1, 0.02 ],
					a0: 1.0, fade: 1.2, soft: 0.15,
					grav: 26, drag: 0.9,
				},
			);

		}

	}

	// 爆炸后持续冒烟（每帧调用，boomT 控制只在前 0.6 s 发射）
	_updateSmoke( dt ) {

		if ( this.boomT < 0 ) return;
		this.boomT += dt;
		if ( this.boomT > 1.4 ) return;
		const rate = 95;
		this._smokeAcc = ( this._smokeAcc || 0 ) + rate * dt;
		const n = Math.floor( this._smokeAcc );
		this._smokeAcc -= n;
		for ( let i = 0; i < n && this.boomT < 1.4; i ++ ) {

			const a = Math.random() * Math.PI * 2;
			const r = Math.random() * 9;
			this.smoke.emit(
				[ this.boomPos.x + Math.cos( a ) * r, this.boomPos.y + Math.random() * 6, this.boomPos.z + Math.sin( a ) * r ],
				[ Math.cos( a ) * 4, 7 + Math.random() * 6, Math.sin( a ) * 4 ],
				{
					life: 2.8 + Math.random() * 2.2,
					s0: 4.5, s1: 17 + Math.random() * 13,
					c0: [ 0.055, 0.05, 0.048 ], c1: [ 0.16, 0.155, 0.15 ],
					a0: 0.3, fade: 1.9, soft: 0.0,
					drag: 0.5, grav: - 1.4,
				},
			);

		}

	}

	// -------------------------------------------------- 枪口焰 / 弹着 / 导弹尾焰
	// 机炮与高机的枪口焰：沿弹道方向喷一小簇火星 + 一颗瞬间的亮斑。
	// 别用爆炸那套序列帧 —— 30 发/秒会把 40 帧图集当成频闪灯。
	muzzleFlash( pos, dir, scale = 1, rgb = [ 3.0, 2.0, 0.8 ] ) {

		const n = Math.round( 5 * scale ) + 2;
		for ( let i = 0; i < n; i ++ ) {

			const sp = ( 18 + Math.random() * 34 ) * scale;
			this.sparks.emit(
				[ pos.x, pos.y, pos.z ],
				[
					dir.x * sp + ( Math.random() - 0.5 ) * 9,
					dir.y * sp + ( Math.random() - 0.5 ) * 9,
					dir.z * sp + ( Math.random() - 0.5 ) * 9,
				],
				{
					life: 0.045 + Math.random() * 0.05,
					s0: 0.35 * scale, s1: 1.5 * scale,
					c0: [ rgb[ 0 ], rgb[ 1 ], rgb[ 2 ] ],
					c1: [ rgb[ 0 ] * 0.35, rgb[ 1 ] * 0.16, rgb[ 2 ] * 0.05 ],
					a0: 0.9, fade: 1.4, soft: 0.05, drag: 5.0,
				},
			);

		}

		// 枪口亮斑（一颗，极短）
		this.sparks.emit( [ pos.x, pos.y, pos.z ], [ dir.x * 6, dir.y * 6, dir.z * 6 ], {
			life: 0.04, s0: 1.2 * scale, s1: 3.0 * scale,
			c0: [ rgb[ 0 ] * 1.1, rgb[ 1 ], rgb[ 2 ] ], c1: [ 0.6, 0.1, 0.02 ],
			a0: 1.0, fade: 2.0, soft: 0.0,
		} );

	}

	// 弹着：金属火星 / 地面尘土 / 水面水柱
	impact( pos, kind = 'metal' ) {

		this._sfx( 'hit', this._cam.distanceTo( pos ), kind );

		if ( kind === 'water' ) {

			// 水柱：白亮的细小颗粒向上（没有折射粒子，靠白色 + 快速上抛近似）
			for ( let i = 0; i < 5; i ++ ) {

				this.sparks.emit(
					[ pos.x, pos.y + 0.3, pos.z ],
					[ ( Math.random() - 0.5 ) * 5, 9 + Math.random() * 12, ( Math.random() - 0.5 ) * 5 ],
					{
						life: 0.35 + Math.random() * 0.3, s0: 0.6, s1: 1.8,
						c0: [ 1.5, 1.7, 1.9 ], c1: [ 0.5, 0.6, 0.7 ],
						a0: 0.85, fade: 1.2, soft: 0.2, grav: 16, drag: 1.2,
					},
				);

			}

			return;

		}

		if ( kind === 'ground' ) {

			for ( let i = 0; i < 4; i ++ ) {

				this.smoke.emit(
					[ pos.x, pos.y + 0.4, pos.z ],
					[ ( Math.random() - 0.5 ) * 4, 3 + Math.random() * 5, ( Math.random() - 0.5 ) * 4 ],
					{
						life: 1.2 + Math.random() * 1.0, s0: 1.6, s1: 6,
						c0: [ 0.20, 0.17, 0.13 ], c1: [ 0.30, 0.27, 0.22 ],
						a0: 0.28, fade: 1.5, soft: 0.0, drag: 0.9, grav: - 0.6,
					},
				);

			}

			return;

		}

		// metal：短促的火星 + 一点点烟
		for ( let i = 0; i < 7; i ++ ) {

			this.sparks.emit( [ pos.x, pos.y, pos.z ], [
				( Math.random() - 0.5 ) * 34, Math.random() * 26, ( Math.random() - 0.5 ) * 34,
			], {
				life: 0.14 + Math.random() * 0.2, s0: 0.5, s1: 0.12,
				c0: [ 3.2, 2.0, 0.7 ], c1: [ 0.9, 0.2, 0.03 ],
				a0: 1.0, fade: 1.3, soft: 0.08, grav: 22, drag: 1.4,
			} );

		}

		this.smoke.emit( [ pos.x, pos.y, pos.z ], [ 0, 2, 0 ], {
			life: 0.6, s0: 0.8, s1: 2.6,
			c0: [ 0.10, 0.09, 0.085 ], c1: [ 0.16, 0.15, 0.14 ],
			a0: 0.25, fade: 1.6, soft: 0.0, drag: 1.5,
		} );

	}

	// 小爆炸：机炮/高机打在土石、岩体、树上的火光 + 碎屑 + 一小团烟。
	// 不能直接用 Fireball —— 序列帧火球在场景里只有一个实例，30 发/秒会把动画
	// 反复重置在第 0 帧，看起来是一团常亮的光斑。这里用加法混合的火星做亮核。
	blast( pos, scale = 0.6 ) {

		// 亮核：一颗很快胀大又消失的火团。颜色压在 2.0 上下、偏橙红 —— 加法混合里
		// 通道值一到 3 以上就是纯白，看起来像"发光气泡"而不是火。
		this.sparks.emit( [ pos.x, pos.y + 0.3, pos.z ], [ 0, 1.6, 0 ], {
			life: 0.2 + Math.random() * 0.08,
			s0: 2.4 * scale, s1: 9.0 * scale,
			c0: [ 1.9, 0.62, 0.12 ], c1: [ 1.0, 0.19, 0.02 ],
			a0: 0.92, fade: 1.0, soft: 0.12,
		} );

		// 四散的火星与土块
		const n = 8 + Math.round( 9 * scale );
		for ( let i = 0; i < n; i ++ ) {

			const a = Math.random() * Math.PI * 2;
			const sp = 8 + Math.random() * 30;
			this.sparks.emit( [ pos.x, pos.y + 0.3, pos.z ], [
				Math.cos( a ) * sp, 8 + Math.random() * 22, Math.sin( a ) * sp,
			], {
				life: 0.22 + Math.random() * 0.38, s0: 0.95 * scale, s1: 0.12,
				c0: [ 2.6, 1.15, 0.28 ], c1: [ 0.8, 0.15, 0.02 ],
				a0: 1.0, fade: 1.2, soft: 0.08, grav: 24, drag: 1.1,
			} );

		}

		// 爆炸掀起的灰烟
		this.smoke.emit( [ pos.x, pos.y + 0.5, pos.z ], [ ( Math.random() - 0.5 ) * 3, 4 + Math.random() * 4, ( Math.random() - 0.5 ) * 3 ], {
			life: 1.1 + Math.random() * 1.0, s0: 2.2 * scale + 0.8, s1: 12.5 * scale,
			c0: [ 0.13, 0.115, 0.10 ], c1: [ 0.30, 0.275, 0.24 ],
			a0: 0.44, fade: 1.3, soft: 0.0, drag: 0.8, grav: - 0.7,
		} );

	}

	// -------------------------------------------------- 高机弹空爆
	// 时间引信到点的一小团火光 + 两团黑烟。**不能**用 Fireball（单实例，高频调用会被反复重置到第 0 帧）。
	// 限流 12 次/秒：12 辆车同时开火时不至于把池子打满。
	flak( pos, scale = 1 ) {

		if ( this._flakBudget < 1 ) return;
		this._flakBudget -= 1;

		this.flakCore.emit( [ pos.x, pos.y, pos.z ], [ 0, 0, 0 ], {
			life: 0.12, s0: 3.0 * scale, s1: 11.0 * scale,
			c0: [ 2.2, 1.3, 0.5 ], c1: [ 0.9, 0.2, 0.03 ],
			a0: 0.9, fade: 1.2, soft: 0.1,
		} );

		for ( let i = 0; i < 2; i ++ ) {

			this.flakPool.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 3, pos.y + ( Math.random() - 0.5 ) * 3, pos.z + ( Math.random() - 0.5 ) * 3 ],
				[ ( Math.random() - 0.5 ) * 5, ( Math.random() - 0.5 ) * 4, ( Math.random() - 0.5 ) * 5 ],
				{
					life: 1.4 + Math.random() * 0.8, s0: 4.0 * scale, s1: 16.0 * scale,
					c0: [ 0.06, 0.055, 0.05 ], c1: [ 0.16, 0.155, 0.15 ],
					a0: 0.4, fade: 1.4, soft: 0.0, drag: 1.2,
				},
			);

		}

	}

	// 热诱饵：一颗亮到过曝的镁光火点，一路掉一路冒白烟。life 用来让它在最后 30% 熄灭，
	// 否则 5 秒都是一颗恒星，看着不像"烧完的诱饵"。
	flare( pos, vel, dt, life ) {

		const fade = Math.min( 1, Math.max( 0.15, life / 1.4 ) );
		// 一次抛 12 枚：单枚的发光粒子/烟量比过去 4 枚时压低，12 颗连起来才是"一片弹幕"
		const n = Math.min( 2, Math.max( 1, Math.round( 30 * dt ) ) );
		for ( let i = 0; i < n; i ++ ) {

			this.flareCore.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 0.8, pos.y + ( Math.random() - 0.5 ) * 0.8, pos.z + ( Math.random() - 0.5 ) * 0.8 ],
				[ - vel.x * 0.15 + ( Math.random() - 0.5 ) * 4, - vel.y * 0.15 + ( Math.random() - 0.5 ) * 4, - vel.z * 0.15 + ( Math.random() - 0.5 ) * 4 ],
				{
					// 尺寸/亮度都压过一轮：一次抛 4 颗、每颗 70 颗/秒时，加法混合会糊成一个
					// 直径几米的纯白光团，看不出是"一颗颗掉下去的诱饵"。
					life: 0.13 + Math.random() * 0.09, s0: 1.3, s1: 2.7,
					c0: [ 2.6 * fade, 1.45 * fade, 0.5 * fade ], c1: [ 1.0 * fade, 0.22, 0.03 ],
					a0: 0.82, fade: 1.15, soft: 0.12, drag: 2.0,
				},
			);

		}

		if ( Math.random() < 16 * dt ) {

			this.flareSmoke.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 1.2, pos.y, pos.z + ( Math.random() - 0.5 ) * 1.2 ],
				[ - vel.x * 0.1 + ( Math.random() - 0.5 ) * 2.5, 1.2 + Math.random() * 2.2, - vel.z * 0.1 + ( Math.random() - 0.5 ) * 2.5 ],
				{
					life: 1.4 + Math.random() * 1.2, s0: 1.1, s1: 6.2,
					c0: [ 0.40, 0.385, 0.365 ], c1: [ 0.72, 0.705, 0.69 ],
					a0: 0.32, fade: 1.3, soft: 0.0, drag: 0.5, grav: - 0.5,
				},
			);

		}

	}

	// 导弹尾焰：每帧从尾喷口喷 1~4 颗（寿命极短，连起来就是一道火舌）
	rocketExhaust( pos, dir, dt ) {

		const n = Math.min( 4, Math.max( 1, Math.round( 90 * dt ) ) );
		for ( let i = 0; i < n; i ++ ) {

			this.rocket.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 0.3, pos.y + ( Math.random() - 0.5 ) * 0.3, pos.z + ( Math.random() - 0.5 ) * 0.3 ],
				[ - dir.x * 26 + ( Math.random() - 0.5 ) * 3, - dir.y * 26 + ( Math.random() - 0.5 ) * 3, - dir.z * 26 + ( Math.random() - 0.5 ) * 3 ],
				{
					life: 0.07 + Math.random() * 0.05, s0: 0.4, s1: 1.1,
					c0: [ 3.0, 1.9, 0.8 ], c1: [ 1.8, 0.35, 0.05 ],
					a0: 1.0, fade: 1.2, soft: 0.0, drag: 3.0,
				},
			);

		}

	}

	missileSmoke( pos, vel ) {

		this.smoke.emit(
			[ pos.x, pos.y, pos.z ],
			[ - vel.x * 0.03, 0.6 + Math.random(), - vel.z * 0.03 ],
			{
				life: 1.1 + Math.random() * 0.9, s0: 0.9, s1: 4.5,
				c0: [ 0.34, 0.33, 0.32 ], c1: [ 0.52, 0.51, 0.5 ],
				a0: 0.3, fade: 1.3, soft: 0.0, drag: 1.0, grav: - 0.5,
			},
		);

	}

	// 被击毁的战车：残骸冒黑烟 + 偶尔的火苗（每帧调用，内部按概率限流）
	//
	// 第一版太含蓄了（a0=0.34 / fade=1.6 / 11 团每秒），实测从 30 m 外看只剩一缕淡雾，
	// 完全读不出"这辆车已经废了"。现在把烟做浓做黑（a0=0.5，颜色压到 0.02 级）、
	// 发射率翻倍、终态尺寸拉到 13 m —— 200 m 高空俯视时也能一眼看到火点在哪。
	wreckSmoke( pos, dt ) {

		if ( Math.random() < 18 * dt ) {

			this.smoke.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 2.0, pos.y, pos.z + ( Math.random() - 0.5 ) * 2.0 ],
				[ ( Math.random() - 0.5 ) * 1.3, 3.0 + Math.random() * 2.8, ( Math.random() - 0.5 ) * 1.3 ],
				{
					life: 3.2 + Math.random() * 2.2, s0: 2.4, s1: 13.0,
					c0: [ 0.020, 0.019, 0.018 ], c1: [ 0.10, 0.095, 0.090 ],
					a0: 0.50, fade: 1.15, soft: 0.0, drag: 0.45, grav: - 1.0,
				},
			);

		}

		if ( Math.random() < 14 * dt ) {

			this.exhaust.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 1.4, pos.y - 0.3, pos.z + ( Math.random() - 0.5 ) * 1.4 ],
				[ ( Math.random() - 0.5 ) * 1.6, 2.6 + Math.random() * 2.4, ( Math.random() - 0.5 ) * 1.6 ],
				{
					life: 0.45 + Math.random() * 0.55, s0: 1.3, s1: 3.2,
					c0: [ 2.8, 1.05, 0.24 ], c1: [ 1.0, 0.18, 0.03 ],
					a0: 0.55, fade: 1.4, soft: 0.05, drag: 1.2,
				},
			);

		}

	}

	// 飞机受伤拖烟（severity 0..1）
	damageTrail( pos, severity, dt ) {

		if ( severity <= 0 ) return;
		if ( Math.random() < ( 24 + 40 * severity ) * dt ) {

			this.smoke.emit(
				[ pos.x + ( Math.random() - 0.5 ) * 1.2, pos.y, pos.z + ( Math.random() - 0.5 ) * 1.2 ],
				[ ( Math.random() - 0.5 ) * 2, 1 + Math.random(), ( Math.random() - 0.5 ) * 2 ],
				{
					life: 1.6 + Math.random() * 1.4, s0: 1.0, s1: 5.5,
					c0: [ 0.06, 0.055, 0.05 ], c1: [ 0.18, 0.17, 0.16 ],
					a0: 0.32, fade: 1.5, soft: 0.0, drag: 0.8, grav: - 0.8,
				},
			);

		}

	}

	update( dt, camera ) {

		if ( camera ) this._cam.copy( camera.position );
		this._flakBudget = Math.min( 12, this._flakBudget + 12 * dt );
		this.fireball.update( dt );
		this._updateSmoke( dt );
		this.exhaust.update( dt, camera );
		this.rocket.update( dt, camera );
		this.sparks.update( dt, camera );
		this.smoke.update( dt, camera );
		this.flakPool.update( dt, camera );
		this.flakCore.update( dt, camera );
		this.flareCore.update( dt, camera );
		this.flareSmoke.update( dt, camera );
		this.sonicCloud.update( dt, camera );
		this.sonicRing.update( dt, camera );

	}

}
