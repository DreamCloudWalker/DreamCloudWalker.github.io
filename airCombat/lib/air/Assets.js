// 贴图载入：把 PNG/JPG 变成引擎 Texture（可选 sRGB / mipmap）。
//
// mipmap 必须显式生成：只声明 mips 层级的数据上传后若不调 generateMipmaps，
// 采样会落到未写入的层级（全黑）—— 这正是第一版飞机发黑的原因。

import { Texture } from '../engine/gpu/Texture.js';
import { generateMipmaps } from '../engine/gpu/Mipmaps.js';
import { decodeImage } from '../engine/loaders/GLTF.js';

export async function loadTexture( url, { srgb = true, mips = true, sampler = 'anisoRepeat' } = {} ) {

	if ( globalThis.__assetImageSync ) return globalThis.__assetImageSync( url );

	const res = await fetch( url );
	if ( ! res.ok ) throw new Error( 'texture: ' + url + ' ' + res.status );
	const buf = await res.arrayBuffer();
	const img = globalThis.__assetImage
		? await globalThis.__assetImage( new Uint8Array( buf ), 'image/png' )
		: await decodeImage( new Uint8Array( buf ), 'image/png' );

	const tex = new Texture( {
		label: url.split( '/' ).pop(),
		width: img.width, height: img.height,
		format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
		mips, usage: [ 'sample', 'copyDst' ], sampler,
		data: img.data,
	} );
	tex.getGPU();
	if ( mips ) generateMipmaps( tex );
	return tex;

}
