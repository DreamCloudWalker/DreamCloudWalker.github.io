// 程序化音效层。
//
// 这个引擎没有音频子系统，而空战只需要几种短音（机炮、高机、导弹发射、爆炸、弹着），
// 为了不往仓库里塞音频资源，全部用 WebAudio 现场合成。
//
// 两条硬约束：
//   1. 浏览器自动播放策略：AudioContext 必须在用户手势之后才能出声。所以 attach()
//      只挂一次性监听，真正的 ctx 在第一次按键/点击时才创建（之前出声会被静音）。
//   2. 机炮 30 发/秒 + 12 辆防空车齐射，每发都新建 buffer 会拖死主线程。这里共用一段
//      预生成的白噪声 buffer，每发只 new 一个 BufferSource，并对同类音效全局限流。
//
// 音量按听者（相机）到声源的距离衰减，远了再加一级低通 —— 否则远处的爆炸和贴脸爆炸
// 一样响，混在一起就是噪音。

const ATT_MIN = 0.05;

// 距离衰减：0 m 为 1，130 m 约 0.5，1 km 约 0.1（再低就不给听，避免 12 辆车刷屏）
function atten( d ) {

	const x = Math.max( 0, d ) / 130;
	return Math.max( ATT_MIN, 1 / ( 1 + Math.pow( x, 1.3 ) ) );

}

export class Sound {

	constructor() {

		this.ctx = null;
		this.master = null;
		this.noise = null;
		this.enabled = true;
		this.volume = 0.5;
		this._last = Object.create( null );
		this._attached = false;

	}

	// 在第一次用户手势时把 AudioContext 建起来。监听器一直挂到 ctx 真的 running 为止 ——
	// attach() 在加载进度里调用，用户可能在它之前就已经点过页面，只挂一次会永远等不到手势。
	attach( target = typeof window !== 'undefined' ? window : null ) {

		if ( ! target || this._attached ) return;
		this._attached = true;
		const kick = () => {

			const ctx = this._ensure();
			if ( ctx && ctx.state !== 'suspended' ) {

				target.removeEventListener( 'pointerdown', kick, true );
				target.removeEventListener( 'keydown', kick, true );

			}

		};
		target.addEventListener( 'pointerdown', kick, { capture: true } );
		target.addEventListener( 'keydown', kick, { capture: true } );

	}

	_ensure() {

		if ( ! this.enabled ) return null;
		if ( this.ctx ) {

			if ( this.ctx.state === 'suspended' ) this.ctx.resume().catch( () => {} );
			return this.ctx;

		}

		const AC = typeof window !== 'undefined' && ( window.AudioContext || window.webkitAudioContext );
		if ( ! AC ) { this.enabled = false; return null; }

		try {

			const ctx = this.ctx = new AC();
			const master = this.master = ctx.createGain();
			master.gain.value = this.volume;
			// 机炮 30 发/秒很容易叠爆，压一道总线压缩把峰值收住
			// 机炮 30 发/秒很容易叠爆，压一道总线压缩把峰值收住。
			// 阈值别压太狠：爆炸的"炸点"全在最初几十毫秒，-12 dB 会直接把它拍平成一坨
			// 低频，听感就是"闷"而不是"震撼"。
			const comp = ctx.createDynamicsCompressor();
			comp.threshold.value = - 6;
			comp.knee.value = 8;
			comp.ratio.value = 3.5;
			comp.attack.value = 0.004;
			comp.release.value = 0.24;
			master.connect( comp ).connect( ctx.destination );
			this.noise = this._makeNoise( 1.0 );

			// 爆炸的空间感：一条固定的反馈延迟（0.17 s 一轮、低通 1.6 kHz、反馈 0.42），
			// 爆炸只往里送一点，就有开阔地形上的回声。**只建一次** —— 每次爆炸都新建延迟线
			// 会一直挂在 destination 上，等于长期漏节点。
			const verb = this.verbIn = ctx.createGain();
			verb.gain.value = 1;
			const dl = ctx.createDelay( 1.0 );
			dl.delayTime.value = 0.17;
			const damp = ctx.createBiquadFilter();
			damp.type = 'lowpass';
			damp.frequency.value = 1600;
			const fb = ctx.createGain();
			fb.gain.value = 0.42;
			verb.connect( dl );
			dl.connect( damp );
			damp.connect( fb );
			fb.connect( dl );                 // 反馈回路：一串逐渐变暗的回声
			const verbOut = this.verbOut = ctx.createGain();
			verbOut.gain.value = 0.85;
			damp.connect( verbOut );
			verbOut.connect( master );

		} catch ( e ) {

			console.warn( '音效初始化失败：', e );
			this.enabled = false;
			this.ctx = null;
			return null;

		}

		return this.ctx;

	}

	_makeNoise( seconds ) {

		const ctx = this.ctx;
		const len = Math.max( 1, Math.floor( ctx.sampleRate * seconds ) );
		const buf = ctx.createBuffer( 1, len, ctx.sampleRate );
		const d = buf.getChannelData( 0 );
		for ( let i = 0; i < len; i ++ ) d[ i ] = Math.random() * 2 - 1;
		return buf;

	}

	// 从共享噪声里取一路（loop 打开，超长也安全，省掉 offset+duration 的边界判断）
	_noiseVoice( dur ) {

		const ctx = this.ctx;
		const src = ctx.createBufferSource();
		src.buffer = this.noise;
		src.loop = true;
		src._dur = dur;
		return src;

	}

	_start( src, when ) {

		src.start( when );
		src.stop( when + src._dur + 0.05 );

	}

	// 限流：同类音效在 window 秒内只放一次（返回 false 表示这次跳过）
	_rate( key, window ) {

		const t = ( typeof performance !== 'undefined' ? performance.now() : Date.now() ) / 1000;
		const last = this._last[ key ] ?? - 1e9;
		if ( t - last < window ) return false;
		this._last[ key ] = t;
		return true;

	}

	// ---------------------------------------------------------------- 机炮
	// 30 发/秒，单发很短：一声"咔 + 低沉的咚"。射速够密时连起来就是机炮的嗡鸣。
	cannon( dist = 0 ) {

		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const peak = 0.30 * atten( dist ) * ( 0.85 + Math.random() * 0.3 );

		const src = this._noiseVoice( 0.09 );
		const bp = ctx.createBiquadFilter();
		bp.type = 'bandpass';
		bp.frequency.value = 900 + Math.random() * 320;
		bp.Q.value = 1.0;
		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( peak, t + 0.004 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.075 );
		src.connect( bp ).connect( g ).connect( this.master );
		this._start( src, t );

		const osc = ctx.createOscillator();
		osc.type = 'triangle';
		osc.frequency.setValueAtTime( 190, t );
		osc.frequency.exponentialRampToValueAtTime( 64, t + 0.08 );
		const og = ctx.createGain();
		og.gain.setValueAtTime( peak * 0.9, t );
		og.gain.exponentialRampToValueAtTime( 0.0001, t + 0.09 );
		osc.connect( og ).connect( this.master );
		osc.start( t );
		osc.stop( t + 0.1 );

	}

	// ---------------------------------------------------------------- 高射机枪
	// 比机炮更脆更远：12 辆车同时开火，全局限流 30/s 并压低音量。
	aaShot( dist = 0 ) {

		if ( dist > 1600 ) return;
		if ( ! this._rate( 'aa', 0.032 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const far = Math.min( 1, dist / 900 );
		const peak = 0.19 * atten( dist ) * ( 0.8 + Math.random() * 0.4 );

		const src = this._noiseVoice( 0.075 );
		const bp = ctx.createBiquadFilter();
		bp.type = 'bandpass';
		bp.frequency.value = 1500 - far * 900 + Math.random() * 300;
		bp.Q.value = 1.4;
		const lp = ctx.createBiquadFilter();
		lp.type = 'lowpass';
		lp.frequency.value = 5200 - far * 3800;
		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( peak, t + 0.003 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.06 );
		src.connect( bp ).connect( lp ).connect( g ).connect( this.master );
		this._start( src, t );

	}

	// ---------------------------------------------------------------- 导弹发射
	// 助推器"哧"的一声：噪声带通从低往高扫，再加一记闷响。
	missileLaunch() {

		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;

		const src = this._noiseVoice( 0.75 );
		const bp = ctx.createBiquadFilter();
		bp.type = 'bandpass';
		bp.Q.value = 1.1;
		bp.frequency.setValueAtTime( 260, t );
		bp.frequency.exponentialRampToValueAtTime( 2600, t + 0.55 );
		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( 0.34, t + 0.06 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.7 );
		src.connect( bp ).connect( g ).connect( this.master );
		this._start( src, t );

		const osc = ctx.createOscillator();
		osc.type = 'sine';
		osc.frequency.setValueAtTime( 120, t );
		osc.frequency.exponentialRampToValueAtTime( 46, t + 0.3 );
		const og = ctx.createGain();
		og.gain.setValueAtTime( 0.28, t );
		og.gain.exponentialRampToValueAtTime( 0.0001, t + 0.34 );
		osc.connect( og ).connect( this.master );
		osc.start( t );
		osc.stop( t + 0.36 );

	}

	// ---------------------------------------------------------------- 干扰弹
	// 抛射药"噗"的一声：短噪声带通 + 一点低频 —— 比机炮闷、比爆炸短。
	flare() {

		if ( ! this._rate( 'flare', 0.2 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;

		const src = this._noiseVoice( 0.22 );
		const bp = ctx.createBiquadFilter();
		bp.type = 'bandpass';
		bp.frequency.setValueAtTime( 1400, t );
		bp.frequency.exponentialRampToValueAtTime( 420, t + 0.2 );
		bp.Q.value = 0.9;
		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( 0.26, t + 0.01 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.2 );
		src.connect( bp ).connect( g ).connect( this.master );
		this._start( src, t );

	}

	// ---------------------------------------------------------------- 敌方防空导弹
	// 比玩家导弹更远更闷（按距离衰减），听感上"从地面窜上来"。
	samLaunch( dist = 0 ) {

		if ( dist > 4000 ) return;
		if ( ! this._rate( 'sam', 0.12 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const a = atten( dist * 0.6 );

		const src = this._noiseVoice( 0.9 );
		const bp = ctx.createBiquadFilter();
		bp.type = 'bandpass';
		bp.Q.value = 0.7;
		bp.frequency.setValueAtTime( 180, t );
		bp.frequency.exponentialRampToValueAtTime( 1500, t + 0.7 );
		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( 0.30 * a, t + 0.08 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.85 );
		src.connect( bp ).connect( g ).connect( this.master );
		this._start( src, t );

	}

	// ---------------------------------------------------------------- 导弹逼近告警
	// RWR 告警音：方波"滴"声。urgency 0..1：越接近 1 音调越高、音更长，并依次叠成双响/三连音。
	// 重复间隔由 Weapons._updateAlarm 按最近来袭导弹距离调度（0.85 s → 0.08 s）。
	missileAlarm( urgency = 0.5 ) {

		if ( ! this._rate( 'missileAlarm', 0.05 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const u = Math.max( 0, Math.min( 1, urgency ) );
		const f0 = 1080 + u * 520;

		const beep = ( at, len, freq, amp ) => {

			const osc = ctx.createOscillator();
			osc.type = 'square';
			osc.frequency.setValueAtTime( freq, at );
			const bp = ctx.createBiquadFilter();
			bp.type = 'bandpass';
			bp.frequency.value = freq;
			bp.Q.value = 2.2;
			const g = ctx.createGain();
			g.gain.setValueAtTime( 0.0001, at );
			g.gain.exponentialRampToValueAtTime( amp, at + 0.004 );
			g.gain.exponentialRampToValueAtTime( 0.0001, at + len );
			osc.connect( bp ).connect( g ).connect( this.master );
			osc.start( at );
			osc.stop( at + len + 0.02 );

		};

		const amp = 0.07 + 0.11 * u;
		beep( t, 0.04 + 0.05 * u, f0, amp );
		if ( u > 0.62 ) beep( t + 0.055, 0.035 + 0.03 * u, f0 * 1.12, amp * 0.9 );
		if ( u > 0.85 ) beep( t + 0.105, 0.035, f0 * 1.2, amp * 0.85 );

	}

	// ---------------------------------------------------------------- 爆炸
	// 五层叠加，缺一层都会"不够震撼"：
	//   1. 起爆脆响（~0.1 s 的高频噪声）：近处先听到一声"炸"；
	//   2. 主爆轰（噪声低通从 3 kHz 扫到 110 Hz）：火球本身；
	//   3. 次声（正弦 88 → 28 Hz）：胸口那一下，靠低音单元和身体才听得到；
	//   4. 低音谐波（三角波 176 → 56 Hz）：小喇叭放不出 30 Hz，这层让它"听着有低音"；
	//   5. 长尾隆隆（2.6 s 的极低频噪声）：爆炸过去之后地面还在响。
	// 整组再送一路进固定混响，才有开阔地形上的回声。power 控规模
	// （坠机 1.15 / 导弹 1.5 / 战车 1.45）。
	boom( dist = 0, power = 1 ) {

		if ( dist > 4000 ) return;
		if ( ! this._rate( 'boom', 0.03 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const p = Math.min( 2.0, Math.max( 0.4, power ) );
		const a = atten( dist );
		const far = Math.min( 1, dist / 1400 );     // 1.4 km 外高频全没，只剩闷响
		const dur = 1.0 + 0.5 * p;

		// 所有层先汇到一个总线：统一进混响、统一进 master
		const bus = ctx.createGain();
		bus.gain.value = 1;
		bus.connect( this.master );
		if ( this.verbIn ) {

			const send = ctx.createGain();
			send.gain.value = 0.55 * ( 1 - far * 0.5 );
			bus.connect( send ).connect( this.verbIn );

		}

		// 1. 起爆脆响
		const n1 = this._noiseVoice( 0.14 );
		const hp = ctx.createBiquadFilter();
		hp.type = 'highpass';
		hp.frequency.value = 500 + far * 900;
		const lp1 = ctx.createBiquadFilter();
		lp1.type = 'lowpass';
		lp1.frequency.value = 9000 - far * 6000;
		const g1 = ctx.createGain();
		g1.gain.setValueAtTime( 0.0001, t );
		g1.gain.exponentialRampToValueAtTime( 0.5 * p * a * ( 1 - far * 0.75 ), t + 0.006 );
		g1.gain.exponentialRampToValueAtTime( 0.0001, t + 0.13 );
		n1.connect( hp ).connect( lp1 ).connect( g1 ).connect( bus );
		this._start( n1, t );

		// 2. 主爆轰
		const n2 = this._noiseVoice( dur );
		const lp2 = ctx.createBiquadFilter();
		lp2.type = 'lowpass';
		lp2.Q.value = 0.7;
		lp2.frequency.setValueAtTime( 3000 - far * 1600, t );
		lp2.frequency.exponentialRampToValueAtTime( 110, t + dur * 0.9 );
		const g2 = ctx.createGain();
		g2.gain.setValueAtTime( 0.0001, t );
		g2.gain.exponentialRampToValueAtTime( 0.45 * p * a, t + 0.01 );
		g2.gain.exponentialRampToValueAtTime( 0.0001, t + dur );
		n2.connect( lp2 ).connect( g2 ).connect( bus );
		this._start( n2, t );

		// 3 + 4. 次声 + 低音谐波
		for ( const [ type, f0, f1, amp, len ] of [ [ 'sine', 88, 28, 0.72, 0.95 ], [ 'triangle', 176, 56, 0.32, 0.6 ] ] ) {

			const osc = ctx.createOscillator();
			osc.type = type;
			osc.frequency.setValueAtTime( f0, t );
			osc.frequency.exponentialRampToValueAtTime( f1, t + len * 0.8 );
			const g = ctx.createGain();
			g.gain.setValueAtTime( 0.0001, t );
			g.gain.exponentialRampToValueAtTime( amp * p * a, t + 0.012 );
			g.gain.exponentialRampToValueAtTime( 0.0001, t + len );
			osc.connect( g ).connect( bus );
			osc.start( t );
			osc.stop( t + len + 0.02 );

		}

		// 5. 长尾隆隆：慢起、慢落，像爆炸过去后地面还在嗡嗡响
		const n3 = this._noiseVoice( 3.0 );
		const lp3 = ctx.createBiquadFilter();
		lp3.type = 'lowpass';
		lp3.frequency.value = 170;
		const g3 = ctx.createGain();
		g3.gain.setValueAtTime( 0.0001, t );
		g3.gain.linearRampToValueAtTime( 0.34 * p * a, t + 0.22 );
		// 指数斜坡在增益域里掉得极快，1 s 后就没声了；用带时间常数的目标值才是
		// "自然衰减"的听感 —— 每 0.75 s 掉到 37%，2 s 之后仍有余响。
		g3.gain.setTargetAtTime( 0.0001, t + 0.3, 0.75 );
		n3.connect( lp3 ).connect( g3 ).connect( bus );
		this._start( n3, t );

	}

	// ---------------------------------------------------------------- 音爆（突破 Mach 1）
	// 声学上是典型的 N 波：先一记尖锐的爆裂（前激波），隔 ~80 ms 一声低沉轰鸣（后激波），
	// 再拖一条开阔天空的混响尾音。听者就在机上，按距离衰减没意义，所以强度只由 mach 决定。
	// 飞行层已有滞回防连发，这里再用 _rate 兜一道底（浏览器缓存旧版 Flight 时也能限流）。
	sonicBoom( mach = 1.0 ) {

		if ( ! this._rate( 'boomSonic', 0.5 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		// 刚过 Mach 1 最猛，之后保持超音速时力度收敛到 ~0.7，别一直轰轰响
		const p = Math.min( 1.15, Math.max( 0.65, 0.65 + ( mach - 1 ) * 0.9 ) );

		// 所有层汇到一条总线，统一进混响（开阔高空）与 master
		const bus = ctx.createGain();
		bus.gain.value = 1;
		bus.connect( this.master );
		if ( this.verbIn ) {

			const send = ctx.createGain();
			send.gain.value = 0.7;
			bus.connect( send ).connect( this.verbIn );

		}

		// 1. 前激波：高频噪声脆响，极短，一记"啪"
		const crack = this._noiseVoice( 0.12 );
		const hp = ctx.createBiquadFilter();
		hp.type = 'highpass';
		hp.frequency.value = 1300;
		const cg = ctx.createGain();
		cg.gain.setValueAtTime( 0.0001, t );
		cg.gain.exponentialRampToValueAtTime( 0.62 * p, t + 0.004 );
		cg.gain.exponentialRampToValueAtTime( 0.0001, t + 0.11 );
		crack.connect( hp ).connect( cg ).connect( bus );
		this._start( crack, t );

		// 2. 后激波（t + 0.08）：低频噪声低通从 2.4 kHz 扫到 90 Hz，是"轰"的主体
		const t2 = t + 0.08;
		const rumble = this._noiseVoice( 0.9 );
		const lp = ctx.createBiquadFilter();
		lp.type = 'lowpass';
		lp.Q.value = 0.8;
		lp.frequency.setValueAtTime( 2400, t2 );
		lp.frequency.exponentialRampToValueAtTime( 90, t2 + 0.75 );
		const rg = ctx.createGain();
		rg.gain.setValueAtTime( 0.0001, t2 );
		rg.gain.exponentialRampToValueAtTime( 0.72 * p, t2 + 0.02 );
		rg.gain.exponentialRampToValueAtTime( 0.0001, t2 + 0.85 );
		rumble.connect( lp ).connect( rg ).connect( bus );
		this._start( rumble, t2 );

		// 3. 次声 + 低音谐波：胸口那一下（sine 74→26 Hz）+ 小喇叭也能听见的三角波（148→52 Hz）
		for ( const [ type, f0, f1, amp, len ] of [ [ 'sine', 74, 26, 0.8, 0.8 ], [ 'triangle', 148, 52, 0.3, 0.55 ] ] ) {
		
			const osc = ctx.createOscillator();
			osc.type = type;
			osc.frequency.setValueAtTime( f0, t2 );
			osc.frequency.exponentialRampToValueAtTime( f1, t2 + len * 0.8 );
			const og = ctx.createGain();
			og.gain.setValueAtTime( 0.0001, t2 );
			og.gain.exponentialRampToValueAtTime( amp * p, t2 + 0.015 );
			og.gain.exponentialRampToValueAtTime( 0.0001, t2 + len );
			osc.connect( og ).connect( bus );
			osc.start( t2 );
			osc.stop( t2 + len + 0.02 );

		}

	}

	// ---------------------------------------------------------------- 弹着
	// kind: 'metal'（打装甲）/ 'ground'（打土石）/ 'water'（打水面）
	hit( dist = 0, kind = 'ground' ) {

		if ( dist > 900 ) return;
		if ( ! this._rate( 'hit', 0.045 ) ) return;
		const ctx = this._ensure();
		if ( ! ctx ) return;
		const t = ctx.currentTime;
		const peak = 0.12 * atten( dist );

		const src = this._noiseVoice( 0.07 );
		const f = ctx.createBiquadFilter();
		if ( kind === 'metal' ) {

			f.type = 'bandpass';
			f.frequency.value = 2400 + Math.random() * 1400;
			f.Q.value = 2.4;

		} else if ( kind === 'water' ) {

			f.type = 'bandpass';
			f.frequency.value = 900 + Math.random() * 400;
			f.Q.value = 0.8;

		} else {

			f.type = 'lowpass';
			f.frequency.value = 700 + Math.random() * 300;

		}

		const g = ctx.createGain();
		g.gain.setValueAtTime( 0.0001, t );
		g.gain.exponentialRampToValueAtTime( peak, t + 0.004 );
		g.gain.exponentialRampToValueAtTime( 0.0001, t + 0.08 );
		src.connect( f ).connect( g ).connect( this.master );
		this._start( src, t );

	}

	setVolume( v ) {

		this.volume = Math.max( 0, Math.min( 1, v ) );
		if ( this.master ) this.master.gain.value = this.volume;

	}

}
