// 贴图载入：把 PNG/JPG 变成引擎 Texture（可选 sRGB / mipmap）。
//
// mipmap 必须显式生成：只声明 mips 层级的数据上传后若不调 generateMipmaps，
// 采样会落到未写入的层级（全黑）—— 这正是第一版飞机发黑的原因。

import { Texture } from '../engine/gpu/Texture.js';
import { generateMipmaps } from '../engine/gpu/Mipmaps.js';
import { decodeImage } from '../engine/loaders/GLTF.js';

// 已解码的 RGBA 像素 → 引擎 Texture（含可选 mipmap）
export function createTexture( { data, width, height }, { label = 'texture', srgb = true, mips = true, sampler = 'anisoRepeat' } = {} ) {

	const tex = new Texture( {
		label,
		width, height,
		format: srgb ? 'rgba8unorm-srgb' : 'rgba8unorm',
		mips, usage: [ 'sample', 'copyDst' ], sampler,
		data,
	} );
	tex.getGPU();
	if ( mips ) generateMipmaps( tex );
	return tex;

}

export async function loadTexture( url, { srgb = true, mips = true, sampler = 'anisoRepeat' } = {} ) {

	if ( globalThis.__assetImageSync ) return globalThis.__assetImageSync( url );

	const res = await fetch( url );
	if ( ! res.ok ) throw new Error( 'texture: ' + url + ' ' + res.status );
	const buf = await res.arrayBuffer();
	const img = globalThis.__assetImage
		? await globalThis.__assetImage( new Uint8Array( buf ), 'image/png' )
		: await decodeImage( new Uint8Array( buf ), 'image/png' );
	return createTexture( img, { label: url.split( '/' ).pop(), srgb, mips, sampler } );

}

// GLB 内嵌图片（gltf.images[ i ] 的 { bytes, mimeType }）→ 引擎 Texture
export async function loadGLBImageTexture( image, { label = 'glb-image', srgb = true, mips = true, sampler = 'anisoRepeat' } = {} ) {

	if ( ! image || ! image.bytes ) throw new Error( 'texture: GLB image is missing embedded bytes' );
	const img = await decodeImage( image.bytes, image.mimeType || 'image/png' );
	return createTexture( img, { label, srgb, mips, sampler } );

}
