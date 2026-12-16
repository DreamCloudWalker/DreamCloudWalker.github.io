// 《空战模拟》WebGPU 版 —— 场景装配。
//
// 由 tidewater 的 App.js 裁剪而来：保留 天空/大气/云 → 岛屿地形/沙滩 → FFT 海洋全程
// （近岸波、破碎浪、浅水冲刷、泡沫、caustics）→ 植被 → 后处理；去掉村庄、码头、船、
// 角色、鱼、鸟蟹、音频与钓鱼玩法，把"步行玩家"换成"飞行中的飞机"。
//
// 复用 tidewater 的工程约定：所有系统第一个参数是 renderer（Engine 实例，GPU 访问是全局的），
// 渲染顺序与 App.js 保持一字不差，方便将来把上游的修 patch 回来。

import { Vector3, Quaternion, Color, MathUtils, Mesh } from '../engine/index.js';
import { GPU } from '../engine/gpu/GPU.js';
import { SunShadows } from '../engine/render/Shadows.js';
import { FrameUniforms } from '../engine/render/Frame.js';

import { Engine } from '../core/Engine.js';
import { Input } from '../core/Input.js';
import { CDLOD } from '../core/CDLOD.js';
import { G } from '../core/Globals.js';
import { Profiler } from '../core/Profiler.js';
import { SceneRenderer, LAYERS } from '../core/SceneRenderer.js';
import { DEPTH_FORMAT } from '../engine/render/SceneRenderer.js';

import { Atmosphere, SUN_ILLUMINANCE } from '../sky/Atmosphere.js';
import { Sky, sunDirectionFromTime } from '../sky/Sky.js';
import { SkyProClouds } from '../sky/SkyProClouds.js';
import { Environment } from '../sky/Environment.js';

import { TerrainData } from '../world/TerrainData.js';
import { TerrainGPU } from '../world/TerrainGPU.js';
import { Terrain } from '../world/Terrain.js';
import { computeShoreField } from '../world/ShoreField.js';
import { WORLD } from '../world/WorldLayout.js';
import { Vegetation } from '../world/Vegetation.js';

import { OceanFFT } from '../ocean/OceanFFT.js';
import { WaterSurface } from '../ocean/WaterSurface.js';
import { WaterMaterial } from '../ocean/WaterMaterial.js';
import { createFoamTexture } from '../ocean/FoamTexture.js';
import { ShoreWaves } from '../ocean/ShoreWaves.js';
import { ShoreSim } from '../ocean/ShoreSim.js';
import { Caustics } from '../ocean/Caustics.js';
import { installUnderwaterLighting } from '../ocean/UnderwaterLighting.js';
import { RefractionPass } from '../ocean/RefractionPass.js';
import { installGroundBounce } from '../materials/GroundBounce.js';
import { WaterQuery } from '../ocean/WaterQuery.js';
import { Breakers } from '../ocean/Breakers.js';
import { SurfFoam } from '../ocean/SurfFoam.js';
import { Spray } from '../fx/Spray.js';
import { SeaDetail } from '../ocean/SeaDetail.js';

import { Underwater, LENS_REACH } from '../post/Underwater.js';
import { PostFX } from '../post/PostFX.js';
import { AirHaze } from '../post/AirHaze.js';
import { updateCameraVelocity, useStaticVelocity } from '../post/CameraVelocity.js';

import { Flight, FLIGHT } from './Flight.js';
import { FX } from './FX.js';
import { Weapons, APPROACH } from './Weapons.js';
import { GroundForces } from './GroundForces.js';
import { Sound } from './Sound.js';
import { Highlights } from './Highlights.js';

const MANEUVER_HUD = { cobra: '眼镜蛇机动', pendulum: '钟摆机动', falling: '落叶飘', barrel: '快速桶滚 ×2' };

const _up = new Vector3( 0, 1, 0 );
const _hudV = new Vector3();
const _hudP = new Vector3();
const _hudQ = new Quaternion();
const _scr = { x: 0, y: 0, z: 0 };

// 飞机模型与全部贴图（漫反射/法线/飞行员/弹射座椅）已打包成单个 GLB（位于仓库根 model/），
// 而本文件在 airCombat/lib/air/ —— 必须按 **模块自身** 位置解析路径。写成裸相对串的话
// fetch 会相对 document（airCombatWebGPU.html）解析：站点部署在根目录时 `../../../` 被裁掉
// 刚好落在正确位置（能侥幸跑通），一旦挂到子路径（DreamSite 的 /dreamCloudWalker/）就会
// 越过挂载点 404。
const MODEL_URL = new URL( '../../../model/Su-27.glb', import.meta.url ).href;

// 弹射各阶段的屏幕提示
const TIPS = {
	eject: '弹射逃生！',
	seat: '座椅点火 · 座舱盖已抛弃',
	chute: '降落伞展开',
	crash: '飞机坠毁',
};

export class AirApp {

	constructor() {

		this.settings = {
			timeOfDay: 15.6,   // 下午，太阳偏西，海面反光足
			sunAzimuth: 0,
			timeSpeed: 0,      // 连续推进速度（小时/秒），默认关；T 键走的是快进补间
			exposure: 0.9,
			renderScale: 1,
		};
		// 昼夜切换的补间（见 toggleDayNight）
		this._tod = null;
		this.qs = new URLSearchParams( location.search );
		// ?scale=0.8（固定内部渲染分辨率）或 ?fixed 可关掉自适应分辨率
		this._autoScale = ! this.qs.has( 'scale' ) && ! this.qs.has( 'fixed' );

	}

	async init( onProgress = () => {} ) {

		const qs = this.qs;
		const progress = async ( p, text, until ) => {

			onProgress( p, text, until );
			if ( typeof requestAnimationFrame === 'function' ) await new Promise( ( r ) => requestAnimationFrame( () => setTimeout( r, 0 ) ) );

		};

		await progress( 0.02, '启动 WebGPU…' );
		const engine = this.engine = new Engine( document.getElementById( 'app' ) );
		await engine.init();
		const renderer = engine;
		const { scene, camera } = engine;
		// 空战视野远：近裁剪面放大一点，远裁剪面拉到 60 km（引擎默认已是 60000）
		camera.near = 0.5;
		camera.fov = 58;
		camera.updateProjectionMatrix();
		this.renderer = renderer;
		this.scene = scene;
		this.camera = camera;

		this.input = new Input( engine.domElement );

		// ---------------------------------------------------------------- 天空
		await progress( 0.05, '构建大气与天空…' );
		this.atmosphere = new Atmosphere( renderer );
		this.sky = new Sky( this.atmosphere );
		if ( ! qs.has( 'noClouds' ) ) {

			this.clouds = new SkyProClouds( renderer, this.atmosphere );
			if ( this.clouds.ready ) await this.clouds.ready;
			this.sky.clouds = this.clouds;

		}

		this.csm = this.shadows = new SunShadows( { size: 2048, splits: [ 30, 160, 700 ], lightMargin: 300, normalBias: [ 0.03, 0.1, 0.4 ], bias: 0.00002 } );
		this.shadows.layerMask = ( 1 << LAYERS.OPAQUE ) | ( 1 << LAYERS.TRANSPARENT );
		this.environment = new Environment( renderer, scene, this.sky );

		// ---------------------------------------------------------------- 岛屿
		await progress( 0.10, '塑造小岛…' );
		this.terrainData = new TerrainData();

		// 防空阵地必须先于植被定下来：Vegetation 会把每辆车周围 ~17 m 的雨林清成空地，
		// 否则 12 m 高的树冠从 200 m 高空看下去会把战车整个盖住（肉眼只见树顶）。
		await progress( 0.13, '标定防空阵地…' );
		this.ground = new GroundForces( { scene, terrain: this.terrainData } );
		try {

			this.ground.planSites();

		} catch ( e ) {

			// 岛屿地形改动后可能凑不满 12 个落点 —— 宁可没有地面防空，也不要整个场景起不来
			console.error( '防空阵地标定失败（跳过地面防空）：', e );
			this.ground = null;

		}

		if ( ! qs.has( 'noVeg' ) ) {

			await progress( 0.16, '种植植被…' );
			this.vegetation = new Vegetation( {
				scene, terrain: this.terrainData,
				village: this.ground ? this.ground.villageObstacles() : null,
			} );
			useStaticVelocity( this.vegetation.group );

		}

		await progress( 0.22, '铺开岸线…' );
		this.shoreField = computeShoreField( this.terrainData, { res: 512, swellDir: [ WORLD.swellDir.x, WORLD.swellDir.y ] } );
		this.terrainGPU = new TerrainGPU( this.terrainData, this.shoreField );
		this.terrain = new Terrain( { scene, terrainData: this.terrainData, terrainGPU: this.terrainGPU, renderer } );
		this.terrain.mesh.material.appliesHillShadow = true;

		// ---------------------------------------------------------------- 海洋
		await progress( 0.30, '模拟海面…' );
		this.fft = new OceanFFT( renderer );
		this.foamTexture = createFoamTexture( renderer );
		// 空战是高空视角：网格更粗、层级更多，保证从 200 m 到 20 km 都有覆盖
		this.oceanLOD = new CDLOD( { gridSize: Number( qs.get( 'G' ) || 64 ), leafSize: 16, levels: 13, minY: - 25, maxY: 25 } );
		this.surface = new WaterSurface( { fft: this.fft, cdlod: this.oceanLOD, foamTexture: this.foamTexture } );
		this.surface.terrain = this.terrainGPU;
		this.seaDetail = new SeaDetail();
		this.surface.detail = this.seaDetail;
		this.shore = new ShoreWaves( this.terrainGPU );
		// 空战是高空视角：把默认浪高从 tidewater 的 0.34 提到 0.5，白浪/碎浪在大远景里才看得见
		this.shore.amplitude.value = 0.5;
		this.surface.shore = this.shore;
		this.caustics = qs.has( 'noCaustics' ) ? null : new Caustics( renderer, this.fft );
		if ( this.caustics ) this.caustics.detail = this.seaDetail;

		if ( ! qs.has( 'noSim' ) ) {

			this.shoreSim = new ShoreSim( renderer, { terrainGPU: this.terrainGPU, shore: this.shore } );
			this.surface.shoreSim = this.shoreSim;
			// 沙滩湿痕 + 冲上沙滩的泡沫（ShoreSim 的采样，逐像素）
			this.terrain.wetness = {
				modules: [ this.shoreSim.module ],
				code: /* wgsl */`
fn terrainWetness( xz: vec2f, h: f32 ) -> vec2f {
	let s = shoreSimSample( xz );
	let inside = shoreSimInside( shoreSimUvOf( xz ) );
	let band = smoothstep( 0.45, 0.0, h );
	return vec2f( max( s.y, band * ( 1.0 - inside ) ), shoreSimSandFoam( xz, s, h ) );
}`,
			};
			this.terrain.finalizeMaterial();
			this.surfFoam = new SurfFoam( { shoreSim: this.shoreSim } );
			this.surface.foamShading = ( args ) => this.surfFoam.shading( args );

		}

		if ( this.vegetation ) {

			this.vegetation.group.traverse( ( o ) => {

				if ( o.material ) for ( const m of Array.isArray( o.material ) ? o.material : [ o.material ] ) m.underwaterLighting = 'none';

			} );

		}

		this.underwaterLighting = installUnderwaterLighting( {
			fft: this.fft, caustics: this.caustics, clouds: this.clouds, terrain: this.terrainGPU,
			shore: this.shore, surface: this.surface, shoreSim: this.shoreSim,
		} );

		installGroundBounce( { terrain: this.terrainGPU, clouds: this.clouds } );
		this.sceneRenderer = new SceneRenderer( engine.meshRenderer, scene, camera );
		this.refraction = new RefractionPass( { meshRenderer: engine.meshRenderer, scene, camera, sceneRenderer: this.sceneRenderer, scale: 0.5 } );
		this.sceneRenderer.onBeforeWater = () => this.refraction.render( G.seaLevel.value );
		if ( this.sky.background ) this.sceneRenderer.background = this.sky.background;

		this.waterMaterial = new WaterMaterial( {
			surface: this.surface, sky: this.sky, sceneCopy: this.sceneRenderer.opaqueCopy, sceneDepthHalf: this.sceneRenderer.opaqueDepthHalf.texture, refraction: this.refraction,
			hullMask: this.sceneRenderer.hullMaskRT.texture, hullMaskActive: this.sceneRenderer.hullMaskActive,
		} );
		this.waterMaterial.clouds = this.clouds;
		this.ocean = new Mesh( this.oceanLOD.geometry, this.waterMaterial );
		this.ocean.frustumCulled = false;
		this.ocean.receiveShadow = true;
		this.ocean.layers.set( LAYERS.WATER );
		useStaticVelocity( this.terrain.mesh );
		scene.add( this.ocean );

		this.query = new WaterQuery( renderer, this.surface );

		// 破碎浪 + 浪花（GPU 发射粒子）
		this.spray = new Spray( renderer, { query: this.query, terrain: this.terrainGPU, sceneCopy: this.sceneRenderer.opaqueCopy, clouds: this.clouds } );
		scene.add( this.spray.mesh );
		this.breakers = new Breakers( renderer, {
			surface: this.surface, shore: this.shore, terrainData: this.terrainData, sky: this.sky,
			spray: this.spray, clouds: this.clouds,
		} );
		scene.add( this.breakers.mesh );

		// ---------------------------------------------------------------- 特效
		await progress( 0.34, '准备尾焰与爆炸…' );
		// 音效：Attach 只挂"第一次手势"的监听，真正建 AudioContext 要等用户按键/点击
		this.sound = new Sound();
		this.sound.attach();
		this.fx = new FX( { scene, sound: this.sound } );
		await this.fx.init();

		// ---------------------------------------------------------------- 飞机
		await progress( 0.38, '装配 Su-27…' );
		this.flight = new Flight( { scene, terrainData: this.terrainData, fx: this.fx } );
		try {

			await this.flight.load( MODEL_URL, { nmFlip: qs.has( 'nmFlip' ) } );

		} catch ( e ) {

			// 不能只 warn 了事：站点被挂到子路径（DreamSite 的 /dreamCloudWalker/）时，
			// 相对 document 的 ../../../ 会越过挂载点打到站点根，模型 404 而场景照常渲染 ——
			// 表现就是"海洋岛屿都在，唯独没有飞机"，肉眼根本查不出来。
			console.error( 'Su-27 载入失败：', MODEL_URL, e );
			this.loadError = '飞机模型载入失败：' + MODEL_URL;
			const el = typeof document !== 'undefined' && document.getElementById( 'warn' );
			if ( el ) { el.textContent = this.loadError; el.style.display = 'block'; }

		}

		// 特效接线：坠毁爆炸、弹射各阶段提示
		this.flight.onExplode = ( pos, scale, power ) => this.fx.explode( pos, scale, power );
		this.flight.onEvent = ( kind, text ) => this.showTip( text || TIPS[ kind ] || '' );
		// 音爆：Fx 里生成凝结云 + 激波环，并通过 _sfx 触发 WebAudio 音爆声；屏幕给一条短提示
		this.flight.onSonicBoom = ( pos, fwd, mach ) => {
		
			this.fx.sonicBoom( pos, fwd, mach );
			this.showTip( `音障突破 · MACH ${ mach.toFixed( 2 ) }` );

		};

		// ---------------------------------------------------------------- 武器
		await progress( 0.39, '挂载机炮与导弹…' );
		this.weapons = new Weapons( { scene, fx: this.fx, flight: this.flight, sound: this.sound } );
		this.weapons.onEvent = ( kind, text ) => this.showTip( text );
		// 精彩瞬间：规避成功时由 Weapons 回调触发记录；游戏结束后回放
		this.highlights = new Highlights( { scene, flight: this.flight, weapons: this.weapons, fx: this.fx, camera: this.camera } );
		this.weapons.onEvade = ( info ) => this.highlights.addEvade( info );
		this.replayActive = false;

		// ---------------------------------------------------------------- 地面防空
		await progress( 0.40, '部署岛上战车…' );
		if ( this.ground ) {

			this.ground.fx = this.fx;
			this.ground.weapons = this.weapons;
			this.ground.onEvent = ( kind, text ) => this.showTip( text );
			try {

				await this.ground.load( ( p, text ) => onProgress( 0.40 + p * 0.02, text ) );
				this.ground.build();
				this.weapons.ground = this.ground;

			} catch ( e ) {

				console.error( '岛上战车部署失败：', e );
				this.ground = null;
				this.weapons.ground = null;

			}

		}

		// ---------------------------------------------------------------- 后处理
		await progress( 0.42, '准备后处理…' );
		this.underwater = new Underwater( {
			depthTexture: this.sceneRenderer.sceneRT.depthTexture, maskTexture: this.sceneRenderer.waterMaskTexture,
			query: this.query, caustics: this.caustics, fft: this.fft,
		} );
		this.waterMaterial.cameraWaterHeightNode = this.query.cameraState().x;
		this.haze = qs.has( 'noHaze' ) ? null : new AirHaze( {
			depthTexture: this.sceneRenderer.sceneRT.depthTexture, underwater: this.underwater, atmosphere: this.atmosphere,
			sky: this.sky, clouds: this.clouds, terrain: this.terrainGPU, csm: this.csm,
		} );
		// 雾是低频的屏幕空间效果：合成分辨率降到 0.6 换帧时间，肉眼几乎看不出差别
		if ( this.haze ) this.haze.scale = 0.6;
		this.post = new PostFX( renderer, { sceneRenderer: this.sceneRenderer, camera, underwater: this.underwater, clouds: this.clouds, sunDir: this.atmosphere.sunDir, haze: this.haze } );
		// 高速掠地时 180° 快门的拖影过重（地形整片糊掉）：缩到 0.3，同时省一点填充率
		if ( this.post.motionBlur ) this.post.motionBlur.shutter.value = 0.3;
		G.exposure.value = this.settings.exposure;
		if ( qs.has( 'scale' ) ) this.settings.renderScale = Number( qs.get( 'scale' ) ) || 1;
		else {

			// 起始内部像素预算（TAAU 负责放大）：大画布先降到接近 1.3 MP，再交给自适应微调
			const px = this.engine.canvas.width * this.engine.canvas.height;
			this.settings.renderScale = Math.min( 1, Math.sqrt( 1.3e6 / Math.max( 1, px ) ) );

		}

		this.setRenderScale( this.settings.renderScale );

		engine.domElement.addEventListener( 'click', () => {

			if ( this.input ) this.input.requestLock();

		} );

		this.profiler = new Profiler( renderer );
		this.profiler.track( 'fft rows', this.fft.rowKernel );
		this.profiler.track( 'fft columns', this.fft.columnKernel );
		this.profiler.track( 'sky view', this.atmosphere.skyViewKernel );

		this.updateSun();
		window.__airApp = this;
		this.gpu = GPU;

		// HUD（弹药 / 机体 / 命中红闪）：页面里的元素只在浏览器环境存在
		const byId = ( id ) => ( typeof document !== 'undefined' ? document.getElementById( id ) : null );
		this.hud = {
			gunN: byId( 'gunN' ), gunBar: byId( 'gunBar' ), rowGun: byId( 'rowGun' ),
			mslN: byId( 'mslN' ), mslBar: byId( 'mslBar' ), rowMsl: byId( 'rowMsl' ),
			hpN: byId( 'hpN' ), hpBar: byId( 'hpBar' ), rowHp: byId( 'rowHp' ),
			foeN: byId( 'foeN' ), foeBar: byId( 'foeBar' ), rowFoe: byId( 'rowFoe' ),
			flrN: byId( 'flrN' ), flrBar: byId( 'flrBar' ), rowFlr: byId( 'rowFlr' ),
			rwr: byId( 'rwr' ),
			flash: byId( 'hitflash' ),
			maneuver: byId( 'maneuver' ),
			replayLabel: byId( 'replayLabel' ),
			locks: byId( 'locks' ), lockCone: byId( 'lockcone' ), reticle: byId( 'reticle' ),
		};
		this._hudT = 0;
		// 锁定红框：12 辆车各一个，位置每帧由 _updateLockHUD 驱动
		this._lockEls = [];
		if ( this.hud.locks ) for ( let i = 0; i < 12; i ++ ) {

			const el = document.createElement( 'div' );
			el.className = 'lockbox';
			const label = document.createElement( 'span' );
			el.appendChild( label );
			this.hud.locks.appendChild( el );
			this._lockEls.push( { el, label, size: 0, shown: false, cls: '' } );

		}

		await progress( 0.44, '编译着色器…', 0.95 );
		await this.precompile();
		await progress( 0.96, '预热…' );
		for ( let i = 0; i < 2; i ++ ) {

			this.frame( 1 / 60 );
			await GPU.queue.onSubmittedWorkDone();

		}

	}

	async precompile() {

		const mr = this.engine.meshRenderer;
		const refr = this.refraction.enabled;
		if ( ! this.post._built ) {

			this.post._build();
			this.post._outW = 0;

		}

		await GPU.pipelinesReady();
		mr.precompiling = true;
		this.refraction.enabled = true;
		try {

			for ( const hull of [ 0, 1 ] ) {

				this.waterMaterial.hullOverride = hull;
				this.frame( 1 / 60 );

			}

		} catch ( e ) {

			console.warn( 'precompile failed', e );

		}

		this.waterMaterial.hullOverride = null;
		mr.precompiling = false;
		this.refraction.enabled = refr;
		await GPU.pipelinesReady();
		await GPU.queue.onSubmittedWorkDone();

	}

	// ---------------------------------------------------------------- 昼夜
	// T 的旧实现是把 timeSpeed 拨到 0.08（4.8 分钟走完一天）——按一下十几秒内
	// 太阳只挪几度，肉眼判定为"没反应"，再按一下又正好拨回 0，观感就是"按键时灵时不灵"。
	// 现在改成 2.4 秒的快进补间：按下立刻能看到日落/日出，再按回来也是同样的速度。
	_updateTimeOfDay( dt ) {

		const s = this.settings;
		const tw = this._tod;
		if ( ! tw ) {

			if ( s.timeSpeed !== 0 ) s.timeOfDay = ( s.timeOfDay + dt * s.timeSpeed + 24 ) % 24;
			return;

		}

		tw.t = Math.min( tw.dur, tw.t + dt );
		const k = tw.t / tw.dur;
		const e = k < 0.5 ? 2 * k * k : 1 - Math.pow( - 2 * k + 2, 2 ) / 2;   // easeInOutQuad
		s.timeOfDay = ( tw.from + tw.delta * e + 24 ) % 24;
		if ( tw.t >= tw.dur ) this._tod = null;

	}

	toggleDayNight() {

		const s = this.settings;
		const sunUp = sunDirectionFromTime( s.timeOfDay ).y > - 0.06;
		// 白天 → 21:30（星星与月光都出来）；夜里 → 正午（阴影最短，看得清地面部队）
		const target = sunUp ? 21.5 : 12.0;
		let delta = ( target - s.timeOfDay + 24 ) % 24;
		if ( delta > 12 ) delta -= 24;   // 沿时间更短的一侧快进
		this._tod = { from: s.timeOfDay, delta, t: 0, dur: 2.4 };
		if ( this.showTip ) this.showTip( sunUp ? '入夜' : '破晓' );

	}

	// ---------------------------------------------------------------- 太阳 / 天空
	updateSun() {

		const s = this.settings;
		const dir = sunDirectionFromTime( s.timeOfDay ).applyAxisAngle( _up, MathUtils.degToRad( s.sunAzimuth || 0 ) );
		this.atmosphere.sunDir.value.copy( dir );
		const night = MathUtils.smoothstep( - dir.y, 0.02, 0.18 );
		G.night.value = night;
		this.sky.starIntensity.value = night;
		const moon = new Vector3( - dir.x, Math.abs( dir.y ) * 0.8 + 0.25, - dir.z ).normalize();
		this.sky.moonDir.value.copy( moon );
		const light = dir.y > - 0.07 ? dir : moon;
		G.sunDir.value.copy( light );

	}

	applyAtmosphereReadback() {

		const a = this.atmosphere;
		if ( ! a.sunTransmittance ) return;
		const sunTrue = a.sunDir.value;
		const sunUp = sunTrue.y > - 0.07;
		const T = a.sunTransmittance;
		const horizonFade = MathUtils.smoothstep( sunTrue.y, - 0.03, 0.02 );
		let c;
		if ( sunUp ) c = new Color( T[ 0 ], T[ 1 ], T[ 2 ] ).multiplyScalar( SUN_ILLUMINANCE * horizonFade );
		else c = new Color( 0.6, 0.7, 1.0 ).multiplyScalar( 0.12 * G.night.value );
		G.sunColor.value.copy( c );
		const irr = a.skyIrradiance;
		const nightAmb = 0.012 * G.night.value;
		G.skyIrradiance.value.setRGB( irr[ 0 ] + nightAmb * 0.6, irr[ 1 ] + nightAmb * 0.7, irr[ 2 ] + nightAmb );
		G.horizonColor.value.setRGB( a.horizon[ 0 ], a.horizon[ 1 ], a.horizon[ 2 ] );

	}

	// ---------------------------------------------------------------- 循环
	start() {

		this.engine.start( ( dt, t ) => this.frame( dt, t ) );

	}

	frame( dt ) {

		GPU.beginFrame();
		FrameUniforms.fields.frameIndex.value = GPU.frame;
		this._frame( dt );
		GPU.submit();

	}

	_frame( dt ) {

		const s = this.settings;
		G.dt.value = dt;
		G.time.value += dt;
		this._updateTimeOfDay( dt );

		this._clock = ( this._clock || 0 ) + dt;

		if ( this.replayActive ) {

			// 游戏结束精彩回放：暂停飞行/武器/地面逻辑，只推进回放镜头与特效
			this._updateReplay( dt );

		} else {

			this.readControls();
			this.flight.frame( dt, this.flight.input );
			this.flight.updateCamera( this.camera, dt );
			if ( this.ground ) this.ground.update( dt, this.flight );
			if ( this.weapons ) this.weapons.update( dt, this.flight.input, this.camera );
			if ( this.highlights ) this.highlights.update( dt );
			this._checkGameOver( dt );

		}

		this._updateLockHUD();
		this.fx.update( dt, this.camera );
		this._updateHUD( dt );
		this.updateSun();

		this.atmosphere.update( dt, this.camera.position.y );
		this.applyAtmosphereReadback();

		// ---- 水面模拟
		this.fft.update( dt );
		this.seaDetail.update( dt );
		this.query.setCamera( this.camera.position.x, this.camera.position.z );
		this.query.update();
		if ( this.query.cpuValid ) {

			const h0 = this.query.cpu[ 0 ];
			const h = Number.isFinite( h0 ) ? h0 : ( this.cameraWaterHeight ?? 0 );
			G.cameraUnderwater.value = this.camera.position.y < h - LENS_REACH ? 1 : 0;
			G.cameraWaterHeight.value = h;
			this.cameraWaterHeight = h;

		}

		if ( this.caustics ) this.caustics.update();
		if ( this.shoreSim ) this.shoreSim.update();
		this.underwaterLighting.update( this.camera );
		this.breakers.update( this.camera );
		this.spray.update();
		if ( this.clouds ) this.clouds.update( dt, this.camera );
		this.environment.update( dt );

		// ---- 世界
		this.oceanLOD.update( this.camera );
		this.terrain.update( this.camera );
		if ( this.vegetation ) this.vegetation.update( dt, this.camera );

		// ---- 渲染
		G.exposure.value = s.exposure;
		updateCameraVelocity( this.camera );
		this.post.lens.update( dt, this.camera.position.y < ( this.cameraWaterHeight ?? 0 ) );
		if ( this.post.flare ) {

			this.post.flare.setDepthHeight( this.sceneRenderer.sceneRT.height );
			this.post.flare.update( this.camera, dt, { aboveWater: this.camera.position.y > ( this.cameraWaterHeight ?? 0 ) - 0.02 } );

		}

		this.post.beginFrame();
		this.underwater.updateCamera( this.camera );
		this.shadows.render( this.scene, this.engine.meshRenderer, this.shadows.update( this.camera, G.sunDir.value ) );
		this.sceneRenderer.render();
		if ( this.post.flare ) this.post.flare.kernel.dispatch( 1 );
		this.post.render();
		this.post.endFrame();
		this.profiler.update( dt );
		this.input.endFrame();
		this._autoResolution( dt );

	}

	// 自适应内部渲染分辨率：帧时间偏长就降一档（TAAU 负责放大回输出尺寸），有余量再升回去。
	// 目标 60 fps；只在 0.6–1.0 之间调整，最多每 2 秒动一次，避免反复重建 render target。
	_autoResolution( dt ) {

		if ( ! this._autoScale ) return;
		const a = this._rs || ( this._rs = { t: 0, n: 0, cool: 2 } );
		a.t += dt;
		a.n ++;
		a.cool -= dt;
		if ( a.t < 1.5 ) return;
		const avg = a.t / a.n;
		a.t = 0;
		a.n = 0;
		if ( a.cool > 0 ) return;
		let s = this.settings.renderScale;
		if ( avg > 0.0195 && s > 0.6 ) s = Math.max( 0.6, s - ( avg > 0.026 ? 0.08 : 0.05 ) );
		else if ( avg < 0.0155 && s < 1 ) s = Math.min( 1, s + 0.05 );
		if ( s !== this.settings.renderScale ) {

			this.setRenderScale( s );
			a.cool = 1.5;

		}

	}

	readControls() {

		const i = this.input, f = this.flight;
		let roll = 0, pitch = 0, yaw = 0;
		// 滚转方向：A = 左桶滚（左翼下沉），D = 右桶滚。
		// 注意这里 rates.roll 的正负号与"机身右翼抬高"同号（绕 +Z 正向），
		// 所以左滚要取 +1 —— 反向的话 A/D 观感是反的。
		if ( i.down( 'KeyA' ) || i.down( 'ArrowLeft' ) ) roll += 1;
		if ( i.down( 'KeyD' ) || i.down( 'ArrowRight' ) ) roll -= 1;
		if ( i.down( 'KeyW' ) || i.down( 'ArrowUp' ) ) pitch -= 1;
		if ( i.down( 'KeyS' ) || i.down( 'ArrowDown' ) ) pitch += 1;
		// 偏航：Q = 左舵（机头往左偏），E = 右舵。
		// 绕机体 +Y 正向旋转就是把机头往 -X 掰（forward 由 (0,0,-1) 变成 (-sinθ,0,-cosθ)），
		// 也就是"向左"。所以 Q 取 +1、E 取 -1 —— 写反了观感就是左舵右转。
		if ( i.down( 'KeyQ' ) ) yaw += 1;
		if ( i.down( 'KeyE' ) ) yaw -= 1;
		f.input.roll = roll;
		f.input.pitch = pitch;
		f.input.yaw = yaw;
		// 减速键：X（按住气动刹车 + 作为超机动的前置键）
		const brake = i.down( 'KeyX' );
		f.input.brake = brake;
		f.input.boost = i.down( 'ShiftLeft' ) || i.down( 'ShiftRight' );
		// 三连 A / D（相邻两次间隔 < 0.55 s）→ 快速桶滚两圈 + 侧向位移；减速键按住时不触发
		f.input.barrel = brake ? 0 : this._readBarrelTaps( i );
		// 机炮：空格或鼠标左键（鼠标只在指针锁定后开火，避免"点一下锁指针"就顺带打出一串）
		f.input.cannon = i.down( 'Space' ) || ( i.mouseDown && i.locked );
		// 导弹：K 键或鼠标右键，取按下沿（一次按键只发射一发）
		const mslKey = i.hit && i.hit( 'KeyK' );
		const mslMouse = i.rightDown && ! this._rightPrev;
		this._rightPrev = i.rightDown;
		f.input.missile = !! ( mslKey || mslMouse );
		// 干扰弹：C 键，按下沿（一次一组 12 枚弹幕）
		f.input.flare = !! ( i.hit && i.hit( 'KeyC' ) );

		// 减速（X）中配合方向触发超机动：S 眼镜蛇 / W 钟摆 / A、D 落叶飘
		if ( brake && f.phase === 'fly' && f.alive && ! f.maneuver ) {

			if ( i.hit && i.hit( 'KeyS' ) ) f.startManeuver( 'cobra' );
			else if ( i.hit && i.hit( 'KeyW' ) ) f.startManeuver( 'pendulum' );
			else if ( i.hit && i.hit( 'KeyA' ) ) f.startManeuver( 'falling', 1 );
			else if ( i.hit && i.hit( 'KeyD' ) ) f.startManeuver( 'falling', - 1 );

		}

		if ( i.hit && i.hit( 'KeyT' ) ) this.toggleDayNight();
		if ( i.hit && i.hit( 'KeyR' ) ) f.respawn();
		if ( i.hit && i.hit( 'KeyF' ) ) f.eject();

	}

	// 连按检测：同一个键在 0.55 秒内再次按下才累计，连满 3 次返回 +1（A 左）/ -1（D 右）
	_readBarrelTaps( i ) {

		if ( ! this._tap ) this._tap = { KeyA: { n: 0, last: - 9 }, KeyD: { n: 0, last: - 9 } };
		const now = this._clock || 0;
		let out = 0;
		for ( const code of [ 'KeyA', 'KeyD' ] ) {

			const t = this._tap[ code ];
			if ( i.hit && i.hit( code ) ) {

				if ( now - t.last > 0.55 ) t.n = 0;
				t.n ++;
				t.last = now;
				if ( t.n >= 3 ) {

					t.n = 0;
					t.last = - 9;
					out = code === 'KeyA' ? 1 : - 1;

				}

			} else if ( now - t.last > 0.6 ) t.n = 0;

		}

		return out;

	}

	// ---------------------------------------------------------------- 游戏结束 / 精彩回放
	_checkGameOver( dt ) {

		const f = this.flight;
		const down = ! f.alive || f.phase !== 'fly';
		if ( ! down ) {

			if ( this._goPending ) { this._goPending = false; f.freezeRespawn = false; }
			this._wasDown = false;
			return;

		}

		if ( ! this._wasDown ) {

			this._wasDown = true;
			this._goT = 0;
			// 本局有精彩瞬间（含仍在录制尾段的）→ 冻结自动重生，稍后先回放再重生
			if ( this.highlights && ( this.highlights.count > 0 || this.highlights.pending > 0 ) ) {

				this._goPending = true;
				f.freezeRespawn = true;

			}

		}

		if ( this._goPending ) {

			this._goT += dt;
			if ( this._goT >= 1.2 ) {

				this._goPending = false;
				this._startReplay();

			}

		}

	}

	_startReplay() {

		if ( ! this.highlights ) return false;
		// 把仍在录制尾段的片段立即收尾，避免漏掉
		this.highlights.flush();
		const started = this.highlights.startReplay( { onLabel: ( text ) => {

			const el = this.hud && this.hud.replayLabel ? this.hud.replayLabel : ( typeof document !== 'undefined' ? document.getElementById( 'replayLabel' ) : null );
			if ( el ) el.textContent = text;

		} } );
		if ( ! started ) { this.flight.freezeRespawn = false; return false; }
		this.replayActive = true;
		if ( typeof document !== 'undefined' ) {

			document.body.classList.add( 'replaying' );
			const el = document.getElementById( 'replay' );
			if ( el ) el.classList.add( 'on' );

		}

		return true;

	}

	_updateReplay( dt ) {

		const i = this.input;
		const skip = !!( i && i.hit && ( i.hit( 'Space' ) || i.hit( 'KeyR' ) || i.hit( 'Enter' ) ) );
		const going = this.highlights.updateReplay( dt, skip );
		if ( ! going ) this._finishReplay();

	}

	_finishReplay() {

		if ( ! this.replayActive ) return;
		this.replayActive = false;
		if ( typeof document !== 'undefined' ) {

			document.body.classList.remove( 'replaying' );
			const el = document.getElementById( 'replay' );
			if ( el ) el.classList.remove( 'on' );

		}

		this.flight.freezeRespawn = false;
		this.flight.respawn();
		this._wasDown = false;
		this._goPending = false;

	}

	// ---------------------------------------------------------------- HUD
	// 世界坐标 → CSS 像素（out.x / out.y）与视空间深度（out.z）。在相机后方返回 false。
	// 投影自己算，不用 camera.matrixWorldInverse：lookAt() 是先 updateWorldMatrix 再改 quaternion，
	// 那一帧的 matrixWorldInverse 还是旧的。
	_project( p, invQ, f, aspect, W, H, out ) {

		_hudV.copy( p ).sub( this.camera.position ).applyQuaternion( invQ );
		if ( _hudV.z > - 1 ) return false;
		out.z = - _hudV.z;
		out.x = ( _hudV.x * f / aspect / out.z * 0.5 + 0.5 ) * W;
		out.y = ( 0.5 - _hudV.y * f / out.z * 0.5 ) * H;
		return true;

	}

	// 锁定红框 + 准星 + 锁定锥圆环：必须每帧更新（10 Hz 的 _updateHUD 跟不上飞机）
	_updateLockHUD() {

		const H = this.hud;
		if ( ! H || ! this.weapons ) return;
		const cam = this.camera, dom = this.engine.domElement;
		const W = dom.clientWidth, Hh = dom.clientHeight;
		if ( ! W || ! Hh ) return;

		const tanHalf = Math.tan( MathUtils.degToRad( cam.fov ) * 0.5 );
		const f = 1 / ( tanHalf * ( cam.zoom || 1 ) );
		const pxPerTan = Hh / ( 2 * tanHalf );   // 屏幕上 1 个 tan 单位 = 多少 CSS 像素
		const inv = _hudQ.copy( cam.quaternion ).invert();
		const flying = !! this.flight && this.flight.phase === 'fly' && this.flight.alive;
		const L = this.weapons.lock;

		// 准星与锁定锥圆环都跟着**真实炮线**（机头方向 600 m 处），而不是屏幕正中：
		// 相机在机体 (0,8,34)、注视 (0,0,-42)，视线下俯约 6°，写死 50%/50% 的准星其实偏在炮线下方 ~100 px。
		let noseOk = false;
		if ( flying ) {

			_hudP.set( 0, 0, - 1 ).applyQuaternion( this.flight.orientation ).multiplyScalar( 600 ).add( this.flight.position );
			noseOk = this._project( _hudP, inv, f, cam.aspect, W, Hh, _scr );

		}

		if ( H.reticle ) {

			H.reticle.style.display = noseOk ? 'block' : 'none';
			if ( noseOk ) H.reticle.style.transform = `translate(${ ( _scr.x - 27 ).toFixed( 1 ) }px,${ ( _scr.y - 27 ).toFixed( 1 ) }px)`;

		}

		if ( H.lockCone ) {

			H.lockCone.style.display = noseOk ? 'block' : 'none';
			if ( noseOk ) {

				const r = Math.tan( Math.acos( L.acquire ) ) * pxPerTan;
				H.lockCone.style.width = H.lockCone.style.height = ( r * 2 ).toFixed( 0 ) + 'px';
				H.lockCone.style.transform = `translate(${ ( _scr.x - r ).toFixed( 1 ) }px,${ ( _scr.y - r ).toFixed( 1 ) }px)`;

			}

		}

		// 红框：扇形锥内的每辆存活战车一个；锁定目标高亮（脉冲），搜索中的目标虚线
		const els = this._lockEls;
		let n = 0;
		this._lockLabel = null;
		if ( flying ) {

			const place = ( v ) => {

				if ( n >= els.length ) return;
				_hudP.copy( v.pos );
				_hudP.y += 1.2;
				if ( ! this._project( _hudP, inv, f, cam.aspect, W, Hh, _scr ) ) return;
				const b = els[ n ++ ];
				const size = Math.round( MathUtils.clamp( ( 7.5 / _scr.z ) * pxPerTan, 28, 180 ) );
				if ( ! b.shown ) { b.el.style.display = 'block'; b.shown = true; }
				if ( b.size !== size ) { b.el.style.width = b.el.style.height = size + 'px'; b.size = size; }
				b.el.style.transform = `translate(${ ( _scr.x - size / 2 ).toFixed( 1 ) }px,${ ( _scr.y - size / 2 ).toFixed( 1 ) }px)`;
				const isTarget = v === L.target;
				const cls = isTarget ? ( L.locked ? 'lockbox locked' : 'lockbox seek' ) : 'lockbox';
				if ( b.cls !== cls ) { b.el.className = cls; b.cls = cls; }
				if ( isTarget ) this._lockLabel = b.label;

			};

			for ( const v of L.inCone ) place( v );
			// 锁定目标可能已滑出"搜索"锥（还在保持锥里），单独补一个框
			if ( L.target && ! L.inCone.includes( L.target ) ) place( L.target );

		}

		for ( let i = n; i < els.length; i ++ ) if ( els[ i ].shown ) { els[ i ].el.style.display = 'none'; els[ i ].shown = false; }

	}

	// 10 Hz 就够了：这些数字每帧都在变，但 DOM 写入没必要跟 60 fps 同步
	_updateHUD( dt ) {

		this._hudT += dt;
		if ( this._hudT < 0.1 || ! this.hud ) return;
		this._hudT = 0;

		const w = this.weapons;
		const f = this.flight;
		const H = this.hud;
		const set = ( el, fn ) => { if ( el ) fn( el ); };

		if ( w ) {

			const g = w.cannon, m = w.missile;
			const gCool = g.cool > 0;
			set( H.gunN, ( el ) => { el.textContent = gCool ? g.cool.toFixed( 1 ) + 's' : g.ammo + '/' + g.max; } );
			set( H.gunBar, ( el ) => {
				el.style.width = ( gCool ? ( 1 - g.cool / g.coolTime ) : g.ammo / g.max ) * 100 + '%';
			} );
			set( H.rowGun, ( el ) => el.classList.toggle( 'cool', gCool ) );

			const mCool = m.cool > 0;
			set( H.mslN, ( el ) => { el.textContent = mCool ? m.cool.toFixed( 1 ) + 's' : m.ammo + '/' + m.max; } );
			set( H.mslBar, ( el ) => {
				el.style.width = ( mCool ? ( 1 - m.cool / m.coolTime ) : m.ammo / m.max ) * 100 + '%';
			} );
			set( H.rowMsl, ( el ) => el.classList.toggle( 'cool', mCool ) );

		}

		const hp = f ? f.hp : 0;
		const hpF = Math.max( 0, hp / ( f ? f.maxHp : 100 ) );
		set( H.hpN, ( el ) => { el.textContent = Math.ceil( hp ); } );
		set( H.hpBar, ( el ) => {
			el.style.width = hpF * 100 + '%';
			el.style.background = hpF > 0.55 ? '#7fd6a0' : hpF > 0.28 ? '#e8c05c' : '#e8604c';
		} );

		if ( H.flash ) H.flash.style.opacity = f && f.hitFlashT > 0 ? String( Math.min( 1, f.hitFlashT * 3.2 ) ) : '0';

		// 敌人数量（存活 / 总数）：被打掉的车会被击毁、18~30 秒后补一辆新的
		if ( H.foeN ) {

			const g = this.ground;
			const alive = g ? g.aliveCount : 0;
			const total = g ? g.total : 0;
			const text = g ? alive + '/' + total : '—';
			if ( H.foeN.textContent !== text ) H.foeN.textContent = text;
			set( H.foeBar, ( el ) => { el.style.width = ( total ? alive / total : 0 ) * 100 + '%'; } );
			set( H.rowFoe, ( el ) => el.classList.toggle( 'clear', !! g && alive === 0 ) );

		}

		// 干扰弹余量 + 来袭导弹告警
		if ( w ) {

			const fl = w.flare;
			set( H.flrN, ( el ) => { el.textContent = fl.ammo + '/' + fl.max; } );
			set( H.flrBar, ( el ) => { el.style.width = ( fl.max ? fl.ammo / fl.max : 0 ) * 100 + '%'; } );
			set( H.rowFlr, ( el ) => el.classList.toggle( 'cool', fl.ammo <= 0 ) );

		}

		if ( H.rwr ) {

			const inc = w ? w.incoming : 0;
			if ( inc > 0 ) {

				const th = w.threat;
				const info = th && APPROACH[ th.approach ];
				const extra = info ? ` · ${ info.label } ${ Math.round( th.dist ) }m · ${ info.hint }` : '';
				H.rwr.textContent = `导弹来袭 ×${ inc }${ extra } · 近距按 C 抛干扰弹`;
				H.rwr.style.display = 'block';
				// 越近闪得越快（CSS 动画周期随紧迫度收缩）
				H.rwr.style.animationDuration = ( 0.6 - 0.42 * ( w.alarmUrgency || 0 ) ).toFixed( 2 ) + 's';

			} else {

				H.rwr.textContent = '';
				H.rwr.style.display = 'none';

			}

		}

		// 超机动 / 减速状态
		if ( H.maneuver ) {

			let text = '';
			if ( f && f.alive && f.phase === 'fly' ) {

				if ( f.maneuver ) text = MANEUVER_HUD[ f.maneuver.type ] || '';
				else if ( f.input && f.input.brake ) text = '减速 · S 眼镜蛇 / W 钟摆 / A·D 落叶飘';

			}

			if ( H.maneuver.textContent !== text ) H.maneuver.textContent = text;
			H.maneuver.classList.toggle( 'on', !! text );

		}

		// 锁定框下的距离读数（红框位置每帧更，文字 10 Hz 就够）
		if ( w ) {

			const L = w.lock;
			for ( const b of this._lockEls ) {

				const text = ( b.label === this._lockLabel && L.target ) ? ( L.locked ? 'LOCK ' : '' ) + ( L.dist / 1000 ).toFixed( 2 ) + ' km' : '';
				if ( b.label.textContent !== text ) b.label.textContent = text;

			}

		}

	}

	// 画面中央的短提示（弹射/开伞/坠毁/弹药）
	showTip( text ) {

		const el = typeof document !== 'undefined' && document.getElementById( 'tip' );
		if ( ! el || ! text ) return;
		el.textContent = text;
		el.classList.add( 'on' );
		clearTimeout( this._tipTimer );
		this._tipTimer = setTimeout( () => el.classList.remove( 'on' ), 2400 );

	}

	setRenderScale( v ) {

		const scale = MathUtils.clamp( Math.round( v * 20 ) / 20, 0.5, 1 );
		this.settings.renderScale = scale;
		this.post.setScale( scale );
		if ( this.clouds ) this.clouds.resolutionScale = scale;

	}

}

export { FLIGHT, DEPTH_FORMAT };
