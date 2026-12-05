// .tankgeo 解析器 —— 把 TankAtWar（Godot）烘出来的整辆战车几何直接读进本引擎。
//
// 为什么用二进制而不是 Obj：
//   TankAtWar 的 .tankgeo 是参考工程逐车量测后烘出来的（每辆 2~10 万顶点），原始结构里带
//   rig 节点（hull / turret / gun / recoil / muzzle），炮塔与火炮要独立转动。OBJ 没有层级，
//   转成 OBJ 文本还会把 500 KB 膨胀到 2 MB 以上。这里按 TankAtWar 的 scripts/core/tank_geo.gd
//   同样的布局直接解码，几何保持原样（1 单位 = 1 米）。
//
// 格式（小端，见 TankAtWar/docs/vehicle-bake.md）：
//   header 38B  u32 magic 'GKNT' | u16 ver | u16 flags | f32×6 aabb | u16 groups | u16 surfs | u16 buckets
//   groups      每项 u8 名长 + 名 + i8 parent + f32×3 pos + f32×4 quat + f32×3 scale
//   surfs   44B 每项 u16 group | u8 bucket | u8 flags | u32 verts | u32 idx | u32 v_off | u32 i_off
//                + f32×3 该面的 mn + f32×3 该面的 span（位置按**该面自己的**包围盒量化）
//   verts       int16×3 位置（先整块位置）+ int8×3 法线（再整块法线），每 3 个顶点一个三角形
//
// 两条关键点（TankAtWar 踩过的坑，这里必须照抄）：
//   1. 顶点块是"先位置后法线"，不是逐顶点 9 字节交错；按 9 字节步进会把法线当顶点读，整车碎成三角。
//   2. 顶点空间是各 rig 节点的局部空间，炮塔顶点不能被炮塔变换带着走两遍。
//
// 法线：烘出来的三角绕序与顶点法线 100% 一致（实测 4 辆车 9.4 万个三角，cos 中位数 1.00），
// 但参考工程里有整片甲板"朝下建"的情况。所以材质统一用 side:'double'：引擎在
// fragInput 里按 front_facing 把 N 翻向观察者，等价于 TankAtWar 在着色器里"翻向相机求面法线"，
// 车顶不会再读成死黑。

import { BufferGeometry, BufferAttribute, Vector3, Quaternion, Matrix4, Group, Mesh } from '../engine/index.js';

const MAGIC = 0x544E4B47; // 'GKNT' 字节序 → u32 LE

export const BUCKETS = [ 'paint', 'dark', 'rubber', 'glass', 'wood', 'canvas', 'detail', 'net', 'leaf' ];

// 除 paint 之外的材质桶：按顶点色画（paint 走涂装贴图的 triplanar）。
// 颜色是线性空间的 albedo，和参考工程的材质表对得上但压暗了一点 —— 战车在 200~400 m
// 外看只剩轮廓，颜色过亮会像塑料玩具。
const BUCKET_COLOR = {
	dark: [ 0.030, 0.032, 0.034 ],
	rubber: [ 0.016, 0.016, 0.017 ],
	glass: [ 0.035, 0.055, 0.060 ],
	wood: [ 0.085, 0.058, 0.032 ],
	canvas: [ 0.105, 0.102, 0.070 ],
	detail: [ 0.055, 0.056, 0.058 ],
	net: [ 0.070, 0.075, 0.050 ],
	leaf: [ 0.060, 0.085, 0.040 ],
};

// 只关心这三个可动节点，其余（recoil / muzzle / 各种装饰）并进最近的祖先
const ANIM = [ 'rig_hull', 'rig_turret', 'rig_gun' ];

// ---------------------------------------------------------------- 解析
export function parseTankGeo( buffer ) {

	const dv = new DataView( buffer );
	if ( dv.byteLength < 38 || dv.getUint32( 0, true ) !== MAGIC ) throw new Error( 'tankgeo: bad magic' );
	const ver = dv.getUint16( 4, true );
	if ( ver !== 1 ) throw new Error( 'tankgeo: unsupported version ' + ver );

	const aabbMin = [ dv.getFloat32( 8, true ), dv.getFloat32( 12, true ), dv.getFloat32( 16, true ) ];
	const aabbMax = [ dv.getFloat32( 20, true ), dv.getFloat32( 24, true ), dv.getFloat32( 28, true ) ];
	const groupN = dv.getUint16( 32, true );
	const surfN = dv.getUint16( 34, true );

	let o = 38;
	const groups = [];
	for ( let i = 0; i < groupN; i ++ ) {

		const nl = dv.getUint8( o ); o += 1;
		let name = '';
		for ( let k = 0; k < nl; k ++ ) name += String.fromCharCode( dv.getUint8( o + k ) );
		o += nl;
		const parent = dv.getInt8( o ); o += 1;
		const pos = new Vector3( dv.getFloat32( o, true ), dv.getFloat32( o + 4, true ), dv.getFloat32( o + 8, true ) );
		const quat = new Quaternion( dv.getFloat32( o + 12, true ), dv.getFloat32( o + 16, true ), dv.getFloat32( o + 20, true ), dv.getFloat32( o + 24, true ) );
		const scale = new Vector3( dv.getFloat32( o + 28, true ), dv.getFloat32( o + 32, true ), dv.getFloat32( o + 36, true ) );
		o += 40;
		groups.push( { name, parent, pos, quat, scale } );

	}

	const surfs = [];
	for ( let i = 0; i < surfN; i ++ ) {

		const b = o + i * 44;
		const group = dv.getUint16( b, true );
		const bucket = BUCKETS[ dv.getUint8( b + 2 ) ] || 'paint';
		const flags = dv.getUint8( b + 3 );
		const verts = dv.getUint32( b + 4, true );
		const idx = dv.getUint32( b + 8, true );
		const vOff = dv.getUint32( b + 12, true );
		const iOff = dv.getUint32( b + 16, true );
		const mn = [ dv.getFloat32( b + 20, true ), dv.getFloat32( b + 24, true ), dv.getFloat32( b + 28, true ) ];
		const span = [ dv.getFloat32( b + 32, true ), dv.getFloat32( b + 36, true ), dv.getFloat32( b + 40, true ) ];
		surfs.push( { group, bucket, hasUv: ( flags & 1 ) === 1, verts, idx, vOff, iOff, mn, span } );

	}
	o += surfN * 44;

	let p = o;
	for ( const s of surfs ) { s.dataOff = p; p += s.verts * 9; }
	for ( const s of surfs ) {

		if ( ! s.hasUv ) continue;
		s.uvOff = p; p += s.verts * 4;

	}

	return { aabbMin, aabbMax, groups, surfs, dv };

}

// ---------------------------------------------------------------- 构建
// 输出按"可动节点"归并的几何：每组两种材质（paint / solid），几何已经变换到该节点的局部空间。
const _m = new Matrix4();
const _rel = new Matrix4();
const _inv = new Matrix4();
const _v = new Vector3();
const _n = new Vector3();

function groupMatrix( g ) {

	_m.compose( g.pos, g.quat, g.scale );
	return new Matrix4().copy( _m );

}

function rootMatrix( groups, i ) {

	const chain = [];
	let k = i;
	while ( k >= 0 && k < groups.length ) { chain.push( k ); k = groups[ k ].parent; }
	let m = null;
	for ( let j = chain.length - 1; j >= 0; j -- ) {

		const lm = groupMatrix( groups[ chain[ j ] ] );
		m = m ? new Matrix4().multiplyMatrices( m, lm ) : lm;

	}

	return m || new Matrix4();

}

function animAncestor( groups, i ) {

	let k = i;
	while ( k >= 0 && k < groups.length ) {

		const n = groups[ k ].name;
		const ai = ANIM.indexOf( n );
		if ( ai >= 0 ) return { index: ai, name: n, groupIndex: k };
		k = groups[ k ].parent;

	}

	return { index: 0, name: 'rig_hull', groupIndex: 0 };

}

// 顶点色打包：一个 Float32Array（r,g,b），solid 材质片上直接用
function buildGeo( acc, color ) {

	if ( acc.verts === 0 ) return null;
	const g = new BufferGeometry();
	g.setAttribute( 'position', new BufferAttribute( new Float32Array( acc.pos ), 3 ) );
	g.setAttribute( 'normal', new BufferAttribute( new Float32Array( acc.nrm ), 3 ) );
	if ( color ) g.setAttribute( 'color', new BufferAttribute( new Float32Array( acc.col ), 3 ) );
	g.computeBoundingBox?.();
	g.computeBoundingSphere?.();
	return g;

}

export function buildVehicleGeometry( parsed ) {

	const { groups, surfs, dv } = parsed;

	// 每个可动节点一个累加器：0 hull / 1 turret / 2 gun，每种分 paint 与 solid
	const acc = [];
	for ( let i = 0; i < ANIM.length; i ++ ) {

		acc.push( {
			paint: { pos: [], nrm: [], col: [], verts: 0 },
			solid: { pos: [], nrm: [], col: [], verts: 0 },
		} );

	}

	const animRoots = ANIM.map( ( name ) => groups.findIndex( ( g ) => g.name === name ) );
	const animWorld = animRoots.map( ( gi ) => ( gi >= 0 ? rootMatrix( groups, gi ) : new Matrix4() ) );
	const animInv = animWorld.map( ( m ) => new Matrix4().copy( m ).invert() );

	for ( const s of surfs ) {

		if ( s.verts < 3 ) continue;
		const a = animAncestor( groups, s.group );
		const gWorld = rootMatrix( groups, s.group );
		_rel.multiplyMatrices( animInv[ a.index ], gWorld );

		const nm = new Matrix4().copy( _rel ); // 法线用 3x3 部分（缩放都是 1，无需逆转置）
		nm.elements[ 12 ] = nm.elements[ 13 ] = nm.elements[ 14 ] = 0;

		const isPaint = s.bucket === 'paint';
		const target = isPaint ? acc[ a.index ].paint : acc[ a.index ].solid;
		const color = isPaint ? null : ( BUCKET_COLOR[ s.bucket ] || BUCKET_COLOR.detail );
		const off = s.dataOff;
		const n = s.verts;

		for ( let i = 0; i < n; i ++ ) {

			const pb = off + i * 6;
			const px = s.mn[ 0 ] + ( dv.getInt16( pb, true ) + 32767 ) / 65534 * s.span[ 0 ];
			const py = s.mn[ 1 ] + ( dv.getInt16( pb + 2, true ) + 32767 ) / 65534 * s.span[ 1 ];
			const pz = s.mn[ 2 ] + ( dv.getInt16( pb + 4, true ) + 32767 ) / 65534 * s.span[ 2 ];
			_v.set( px, py, pz ).applyMatrix4( _rel );

			const nb = off + n * 6 + i * 3;
			_n.set(
				dv.getInt8( nb ) / 127,
				dv.getInt8( nb + 1 ) / 127,
				dv.getInt8( nb + 2 ) / 127,
			).applyMatrix4( nm ).normalize();

			target.pos.push( _v.x, _v.y, _v.z );
			target.nrm.push( _n.x, _n.y, _n.z );
			if ( color ) {

				// 微小的逐面抖动：同一条桶里几百块板件如果完全同色，会糊成一块铁板
				const j = 0.86 + ( ( i * 2654435761 ) % 1024 ) / 1024 * 0.28;
				target.col.push( color[ 0 ] * j, color[ 1 ] * j, color[ 2 ] * j );

			}

		}

		target.verts += n;

	}

	// 局部偏移：炮塔/火炮/炮口的挂点（相对各自的父节点）
	const turretG = groups[ animRoots[ 1 ] ];
	const gunG = groups[ animRoots[ 2 ] ];
	const muzzleG = groups.find( ( g ) => g.name === 'rig_muzzle' );
	const muzzle = muzzleG ? muzzleG.pos.clone() : new Vector3( 0, 0, 2.5 );

	const out = {
		aabbMin: parsed.aabbMin,
		aabbMax: parsed.aabbMax,
		turretOffset: turretG ? turretG.pos.clone() : new Vector3(),
		turretQuat: turretG ? turretG.quat.clone() : new Quaternion(),
		gunOffset: gunG ? gunG.pos.clone() : new Vector3(),
		gunQuat: gunG ? gunG.quat.clone() : new Quaternion(),
		muzzle,
		parts: acc.map( ( a ) => ( {
			paint: buildGeo( a.paint, null ),
			solid: buildGeo( a.solid, true ),
		} ) ),
	};

	return out;

}

export async function loadTankGeo( url ) {

	const res = await fetch( url );
	if ( ! res.ok ) throw new Error( 'tankgeo: ' + url + ' ' + res.status );
	const buf = await res.arrayBuffer();
	return buildVehicleGeometry( parseTankGeo( buf ) );

}

// 非实例化版本（调试/近距离用）：把三组几何挂成 Group 层级
export function buildVehicleObject( geo, paintMaterial, solidMaterial ) {

	const root = new Group();
	const nodes = [];
	for ( let i = 0; i < 3; i ++ ) {

		const g = new Group();
		if ( i === 1 ) { g.position.copy( geo.turretOffset ); g.quaternion.copy( geo.turretQuat ); }
		if ( i === 2 ) { g.position.copy( geo.gunOffset ); g.quaternion.copy( geo.gunQuat ); }
		const p = geo.parts[ i ];
		if ( p.paint ) { const m = new Mesh( p.paint, paintMaterial ); m.castShadow = true; m.receiveShadow = true; g.add( m ); }
		if ( p.solid ) { const m = new Mesh( p.solid, solidMaterial ); m.castShadow = true; m.receiveShadow = true; g.add( m ); }
		nodes.push( g );

	}

	// 层级：hull 是根，turret 挂 hull，gun 挂 turret
	root.add( nodes[ 0 ] );
	nodes[ 0 ].add( nodes[ 1 ] );
	nodes[ 1 ].add( nodes[ 2 ] );
	return { root, nodes };

}
