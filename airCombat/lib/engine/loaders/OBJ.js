// Wavefront .obj reader (positions / uvs / normals / usemtl / o|g 分组)，返回纯数据，不建 GPU 对象：
//
//   const obj = await loadOBJ( url )        // 或 parseOBJ( text )
//   obj.parts[ i ] = { name, material, geometry }   geometry 是引擎的 BufferGeometry
//   obj.materials  = { name: { kd: [ r, g, b ], ns, map_kd, ... } }   （来自同名 .mtl，可选）
//
// 分块规则：每遇到 `o` / `g` 开一个新块；块内 `usemtl` 变化也开新块（名字加 #材质），
// 这样 Su-27 这种"一个物体多个材质"的模型能正确分组。
//
// 与 GLTF 载入器一致，支持 headless 钩子：globalThis.__assetText( url ) -> string。

import { BufferGeometry, Float32BufferAttribute, Uint16BufferAttribute, Uint32BufferAttribute } from '../index.js';
import { Vector3 } from '../math/index.js';

export async function loadOBJ( url ) {

	let text;
	if ( globalThis.__assetText ) text = await globalThis.__assetText( url );
	else {

		const res = await fetch( url );
		if ( ! res.ok ) throw new Error( 'OBJ: ' + url + ' ' + res.status );
		text = await res.text();

	}

	return parseOBJ( text );

}

// 同一目录下同名 .mtl（失败不致命：材质颜色有默认值）
export async function loadMTL( url ) {

	let text;
	try {

		if ( globalThis.__assetText ) text = await globalThis.__assetText( url );
		else {

			const res = await fetch( url );
			if ( ! res.ok ) return {};
			text = await res.text();

		}

	} catch ( e ) {

		return {};

	}

	return parseMTL( text );

}

export function parseMTL( text ) {

	const out = {};
	let cur = null;
	for ( const line of text.split( '\n' ) ) {

		const t = line.trim();
		if ( ! t || t[ 0 ] === '#' ) continue;
		const sp = t.indexOf( ' ' );
		const key = sp < 0 ? t : t.slice( 0, sp );
		const rest = sp < 0 ? '' : t.slice( sp + 1 ).trim();
		if ( key === 'newmtl' ) {

			cur = out[ rest ] = { name: rest };
			continue;

		}

		if ( ! cur ) continue;
		if ( key === 'Kd' ) cur.kd = rest.split( /\s+/ ).map( Number );
		else if ( key === 'Ks' ) cur.ks = rest.split( /\s+/ ).map( Number );
		else if ( key === 'Ke' ) cur.ke = rest.split( /\s+/ ).map( Number );
		else if ( key === 'Ns' ) cur.ns = Number( rest );
		else if ( key === 'd' ) cur.d = Number( rest );
		else if ( key === 'map_Kd' ) cur.map_kd = rest;
		else if ( key === 'map_Bump' || key === 'bump' ) cur.map_bump = rest;

	}

	return out;

}

export function parseOBJ( text ) {

	const v = [];   // 位置
	const vt = [];  // uv
	const vn = [];  // 法线
	const parts = [];
	let cur = null;
	let curMat = '';
	let name = 'part';
	const mtls = [];

	const newPart = () => {

		cur = { name: curMat ? name + '#' + curMat : name, object: name, material: curMat, map: new Map(), pos: [], uv: [], nrm: [], idx: [] };
		parts.push( cur );

	};

	const openVert = ( a, b, c ) => {

		const key = a + '/' + b + '/' + c;
		let i = cur.map.get( key );
		if ( i !== undefined ) return i;
		i = cur.pos.length / 3;
		cur.map.set( key, i );
		const P = v[ a ];
		cur.pos.push( P[ 0 ], P[ 1 ], P[ 2 ] );
		const T = b >= 0 ? vt[ b ] : null;
		cur.uv.push( T ? T[ 0 ] : 0, T ? T[ 1 ] : 0 );
		const N = c >= 0 ? vn[ c ] : null;
		cur.nrm.push( N ? N[ 0 ] : 0, N ? N[ 1 ] : 0, N ? N[ 2 ] : 0 );
		return i;

	};

	// 索引引用：1 基；负数表示相对末尾
	const ref = ( s, arr ) => {

		const i = parseInt( s, 10 );
		if ( Number.isNaN( i ) ) return - 1;
		return i < 0 ? arr.length + i : i - 1;

	};

	for ( const line of text.split( '\n' ) ) {

		if ( ! line ) continue;
		const c0 = line.charCodeAt( 0 );
		// 快路径：绝大多数行是 v / vt / vn / f
		if ( c0 === 118 ) { // 'v'

			if ( line[ 1 ] === ' ' ) {

				const s = line.slice( 2 ).trim().split( /\s+/ );
				v.push( [ + s[ 0 ], + s[ 1 ], + s[ 2 ] ] );
				continue;

			}

			if ( line[ 1 ] === 't' ) {

				const s = line.slice( 3 ).trim().split( /\s+/ );
				vt.push( [ + s[ 0 ], + s[ 1 ] ] );
				continue;

			}

			if ( line[ 1 ] === 'n' ) {

				const s = line.slice( 3 ).trim().split( /\s+/ );
				vn.push( [ + s[ 0 ], + s[ 1 ], + s[ 2 ] ] );
				continue;

			}

			continue;

		}

		if ( c0 === 102 ) { // 'f'

			if ( ! cur ) newPart();
			const s = line.slice( 2 ).trim().split( /\s+/ );
			const tri = [];
			for ( const tok of s ) {

				const p = tok.split( '/' );
				tri.push( openVert( ref( p[ 0 ], v ), p.length > 1 && p[ 1 ] ? ref( p[ 1 ], vt ) : - 1, p.length > 2 && p[ 2 ] ? ref( p[ 2 ], vn ) : - 1 ) );

			}

			// 扇形三角化（n 边形）
			for ( let k = 1; k + 1 < tri.length; k ++ ) cur.idx.push( tri[ 0 ], tri[ k ], tri[ k + 1 ] );
			continue;

		}

		const t = line.trim();
		if ( ! t || t[ 0 ] === '#' ) continue;
		const sp = t.indexOf( ' ' );
		const key = sp < 0 ? t : t.slice( 0, sp );
		const rest = sp < 0 ? '' : t.slice( sp + 1 ).trim();

		if ( key === 'o' || key === 'g' ) {

			name = rest || 'part';
			newPart();

		} else if ( key === 'usemtl' ) {

			if ( rest !== curMat ) {

				curMat = rest;
				newPart();

			}

		} else if ( key === 'mtllib' ) {

			mtls.push( rest );

		}

	}

	// 生成几何
	const out = { parts: [], materials: {}, mtllib: mtls };
	const _a = new Vector3(), _b = new Vector3(), _c = new Vector3();

	for ( const p of parts ) {

		if ( p.idx.length === 0 ) continue;
		const g = new BufferGeometry();
		g.name = p.name;
		g.setAttribute( 'position', new Float32BufferAttribute( p.pos, 3 ) );
		g.setAttribute( 'uv', new Float32BufferAttribute( p.uv, 2 ) );
		// 没有法线就按面算法线（平直面，够用）
		let hasNormal = false;
		for ( let i = 0; i < p.nrm.length; i ++ ) if ( p.nrm[ i ] !== 0 ) { hasNormal = true; break; }
		if ( ! hasNormal ) {

			const nrm = new Float32Array( p.pos.length );
			for ( let i = 0; i < p.idx.length; i += 3 ) {

				const ia = p.idx[ i ] * 3, ib = p.idx[ i + 1 ] * 3, ic = p.idx[ i + 2 ] * 3;
				_a.fromArray( p.pos, ia ); _b.fromArray( p.pos, ib ); _c.fromArray( p.pos, ic );
				_b.sub( _a ); _c.sub( _a ); _b.cross( _c ).normalize();
				for ( const k of [ ia, ib, ic ] ) { nrm[ k ] += _b.x; nrm[ k + 1 ] += _b.y; nrm[ k + 2 ] += _b.z; }

			}

			for ( let i = 0; i < nrm.length; i += 3 ) {

				_a.set( nrm[ i ], nrm[ i + 1 ], nrm[ i + 2 ] ).normalize();
				nrm[ i ] = _a.x; nrm[ i + 1 ] = _a.y; nrm[ i + 2 ] = _a.z;

			}

			g.setAttribute( 'normal', new Float32BufferAttribute( nrm, 3 ) );

		} else g.setAttribute( 'normal', new Float32BufferAttribute( p.nrm, 3 ) );

		let max = 0;
		for ( let i = 0; i < p.idx.length; i ++ ) if ( p.idx[ i ] > max ) max = p.idx[ i ];
		g.setIndex( max > 65534 ? new Uint32BufferAttribute( p.idx, 1 ) : new Uint16BufferAttribute( p.idx, 1 ) );
		g.computeBoundingBox();
		g.computeBoundingSphere();
		out.parts.push( { name: p.name, object: p.object, material: p.material, geometry: g } );

	}

	return out;

}
