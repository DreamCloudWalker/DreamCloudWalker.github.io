/*
 * CodecModule.js —— 「编解码 / JPEG」教学 Demo 的面板控制器
 *
 * 与 JpegCodec.js 的分工：
 *   JpegCodec.js  纯算法（编码/解码/中间数据），不碰 DOM；
 *   CodecModule.js 负责抓取左窗口像素、调用编解码、并把手里的中间结果画成
 *                  可点击、可对照的教学图表（色彩空间、DCT、量化、ZigZag、Huffman…）。
 *
 * 抓取方式：主画布未开启 preserveDrawingBuffer，只有在同一帧 drawScene 之后
 * 立即 readPixels 才能拿到画面，因此由 learnOpenGLES.js 的渲染循环配合
 * window.mPendingCodecCapture 回调完成。
 */
var App = App || {};

(function () {
    'use strict';

    var TARGET_SIZE = 720;
    var STAGES = [
        { key: 'source', title: '① 原图' },
        { key: 'ycbcr', title: '② 色彩空间' },
        { key: 'downsample', title: '③ 色度下采样' },
        { key: 'dct', title: '④ 分块 + DCT' },
        { key: 'quant', title: '⑤ 量化' },
        { key: 'zigzag', title: '⑥ ZigZag' },
        { key: 'huffman', title: '⑦ Huffman' },
        { key: 'decode', title: '⑧ 解码重建' }
    ];

    var state = {
        inited: false,
        entered: false,
        enterTimer: null,
        source: null,          // { rgba: Uint8ClampedArray, width, height }
        sourceCanvas: null,    // 720×720 离屏画布（预览用）
        decodedCanvas: null,
        lastResult: null,      // JpegCodec.encode 的返回值
        lastDecoded: null,
        encodeMs: 0,
        quality: 80,
        subsample: true,
        traceX: null,
        traceY: null,
        selectedX: null,       // 当前 UI 高亮/放大的区块左上角
        selectedY: null,
        hoverX: null,          // 鼠标悬停预览的区块
        hoverY: null,
        stage: 0,
        encodeSeq: 0
    };

    function $(id) { return document.getElementById(id); }

    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

    // 创建指定尺寸的画布
    function makeCanvas(w, h) {
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    // RGBA 数据 → 画布
    function rgbaToCanvas(rgba, w, h) {
        var c = makeCanvas(w, h);
        var ctx = c.getContext('2d');
        var img = ctx.createImageData(w, h);
        img.data.set(rgba);
        ctx.putImageData(img, 0, 0);
        return c;
    }

    // 把 readPixels 得到的「上下颠倒」像素翻正，再缩放到 720×720
    function normalizeCapture(buf, w, h) {
        var tmp = makeCanvas(w, h);
        var tctx = tmp.getContext('2d');
        var img = tctx.createImageData(w, h);
        var rowBytes = w * 4;
        for (var y = 0; y < h; y++) {
            var src = (h - 1 - y) * rowBytes;
            img.data.set(buf.subarray(src, src + rowBytes), y * rowBytes);
        }
        tctx.putImageData(img, 0, 0);

        var out = makeCanvas(TARGET_SIZE, TARGET_SIZE);
        var octx = out.getContext('2d');
        octx.imageSmoothingEnabled = true;
        if ('imageSmoothingQuality' in octx) octx.imageSmoothingQuality = 'high';
        octx.drawImage(tmp, 0, 0, TARGET_SIZE, TARGET_SIZE);
        var data = octx.getImageData(0, 0, TARGET_SIZE, TARGET_SIZE);
        return { rgba: data.data, width: TARGET_SIZE, height: TARGET_SIZE };
    }

    function setStatus(text) {
        var s = $('id_codec_status');
        if (s) s.textContent = text;
    }

    // ───────────────────────── 初始化 ─────────────────────────

    function buildFlowBar() {
        var box = $('id_codec_flow');
        if (!box) return;
        box.innerHTML = '';
        STAGES.forEach(function (st, i) {
            if (i > 0) {
                var arrow = document.createElement('span');
                arrow.className = 'codec-flow-arrow';
                arrow.textContent = '→';
                box.appendChild(arrow);
            }
            var b = document.createElement('button');
            b.type = 'button';
            b.className = 'codec-flow-btn' + (i === state.stage ? ' active' : '');
            b.setAttribute('data-stage', i);
            b.textContent = st.title;
            b.addEventListener('click', function () {
                state.stage = i;
                updateFlowActive();
                renderStage();
            });
            box.appendChild(b);
        });
    }

    function updateFlowActive() {
        var btns = document.querySelectorAll('#id_codec_flow .codec-flow-btn');
        for (var i = 0; i < btns.length; i++) {
            var on = (+btns[i].getAttribute('data-stage')) === state.stage;
            btns[i].classList[on ? 'add' : 'remove']('active');
        }
    }

    function ensureInit() {
        if (state.inited) return;
        state.inited = true;
        buildFlowBar();

        var q = $('id_codec_quality');
        if (q) {
            state.quality = +q.value;
            q.addEventListener('input', function () {
                state.quality = +this.value;
                var lab = $('id_codec_quality_v');
                if (lab) lab.textContent = this.value;
            });
            q.addEventListener('change', function () {
                if (state.source) reencode();
            });
        }

        var sub = $('id_codec_subsample');
        if (sub) {
            state.subsample = !!sub.checked;
            sub.addEventListener('change', function () {
                state.subsample = !!this.checked;
                if (state.source) reencode();
            });
        }

        var srcCv = $('id_codec_src_canvas');
        if (srcCv) {
            // 把鼠标坐标换算成 720×720 图像坐标，再对齐到 8×8 块
            var blockAtEvent = function (e) {
                var rect = srcCv.getBoundingClientRect();
                var x = (e.clientX - rect.left) / Math.max(1, rect.width) * TARGET_SIZE;
                var y = (e.clientY - rect.top) / Math.max(1, rect.height) * TARGET_SIZE;
                return {
                    x: clamp(Math.floor(x / 8) * 8, 0, TARGET_SIZE - 8),
                    y: clamp(Math.floor(y / 8) * 8, 0, TARGET_SIZE - 8)
                };
            };

            srcCv.addEventListener('click', function (e) {
                if (!state.source) return;
                var block = blockAtEvent(e);
                state.traceX = block.x;
                state.traceY = block.y;
                // 先立即更新选区高亮与放大图，再触发重新编码，点击反馈不会等待计算
                state.selectedX = block.x;
                state.selectedY = block.y;
                drawSourcePreview();
                drawZoom();
                updateSelHint();
                reencode();
            });

            srcCv.addEventListener('mousemove', function (e) {
                if (!state.source) return;
                var block = blockAtEvent(e);
                if (block.x !== state.hoverX || block.y !== state.hoverY) {
                    state.hoverX = block.x;
                    state.hoverY = block.y;
                    drawSourcePreview();
                }
            });

            srcCv.addEventListener('mouseleave', function () {
                if (state.hoverX == null && state.hoverY == null) return;
                state.hoverX = null;
                state.hoverY = null;
                drawSourcePreview();
            });
        }

        renderStage();
    }

    // ───────────────────────── 抓取 / 编码 ─────────────────────────

    function requestCapture(cb) {
        if (typeof window.requestRender !== 'function') {
            setStatus('渲染器尚未就绪，请稍后再试');
            return;
        }
        setStatus('正在抓取左窗口画面…');
        window.mPendingCodecCapture = function (buf, w, h) {
            try {
                var src = normalizeCapture(buf, w, h);
                state.source = src;
                state.sourceCanvas = rgbaToCanvas(src.rgba, src.width, src.height);
                state.traceX = null;   // 新画面：重新自动挑细节最多的块
                state.traceY = null;
                state.selectedX = null;
                state.selectedY = null;
                state.hoverX = null;
                state.hoverY = null;
                cb();
            } catch (err) {
                console.error('[Codec] 抓取失败', err);
                setStatus('抓取失败：' + err.message);
            }
        };
        window.requestRender();
    }

    // 使用上一帧抓取的像素，按当前参数重新编码（点击选区 / 质量滑块 / 下采样开关共用）
    function reencode() {
        ensureInit();
        if (!state.source) {
            App.JpegCodec.captureAndEncode(false);
            return;
        }
        doEncode(false);
    }

    function doEncode(download) {
        if (!state.source) return;
        setStatus('正在编码并解码…');
        var seq = ++state.encodeSeq;
        var t0 = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        // 让状态文字先绘制出来，再执行同步的编码计算
        setTimeout(function () {
            if (seq !== state.encodeSeq) return;
            try {
                var res = window.JpegCodec.encode(state.source.rgba, TARGET_SIZE, TARGET_SIZE, {
                    quality: state.quality,
                    subsample: state.subsample,
                    traceX: state.traceX,
                    traceY: state.traceY
                });
                var dec = window.JpegCodec.decode(res.bytes);
                var t1 = (typeof performance !== 'undefined') ? performance.now() : Date.now();
                state.lastResult = res;
                state.lastDecoded = dec;
                state.encodeMs = t1 - t0;

                if (res.trace) {
                    // 之后的重编码沿用同一个剖析块，方便对比质量参数的影响
                    state.traceX = res.trace.blockX;
                    state.traceY = res.trace.blockY;
                    state.selectedX = res.trace.blockX;
                    state.selectedY = res.trace.blockY;
                }
                state.decodedCanvas = rgbaToCanvas(dec.rgba, dec.width, dec.height);

                drawPreviews();
                renderStage();
                updateStatusText();
                if (download) downloadJpeg();
            } catch (err) {
                console.error('[Codec] 编解码失败', err);
                setStatus('编解码失败：' + err.message);
            }
        }, 20);
    }

    function updateStatusText() {
        var res = state.lastResult;
        if (!res) return;
        var dec = state.lastDecoded;
        var psnr = calcPsnr(state.source.rgba, dec.rgba);
        var raw = TARGET_SIZE * TARGET_SIZE * 3;
        var ratio = raw / res.bytes.length;
        var bpp = res.bytes.length * 8 / (TARGET_SIZE * TARGET_SIZE);
        setStatus(
            '720×720 · Q=' + res.quality +
            ' · ' + (res.subsample ? '4:2:0' : '4:4:4') +
            ' · ' + (res.bytes.length / 1024).toFixed(1) + ' KB' +
            ' · 压缩 ' + ratio.toFixed(1) + '×' +
            ' · ' + bpp.toFixed(2) + ' bpp' +
            ' · PSNR ' + psnr.toFixed(2) + ' dB' +
            ' · 编解码 ' + state.encodeMs.toFixed(0) + ' ms'
        );
    }

    function calcPsnr(a, b) {
        if (!a || !b) return 0;
        var mse = 0, n = TARGET_SIZE * TARGET_SIZE * 3;
        for (var i = 0; i < TARGET_SIZE * TARGET_SIZE; i++) {
            for (var c = 0; c < 3; c++) {
                var d = a[i * 4 + c] - b[i * 4 + c];
                mse += d * d;
            }
        }
        mse /= n;
        return mse === 0 ? 99 : 10 * Math.log10(255 * 255 / mse);
    }

    function downloadJpeg() {
        if (!state.lastResult) return;
        var blob = new Blob([state.lastResult.bytes], { type: 'image/jpeg' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'fighter_leftview_720x720_q' + state.quality + (state.subsample ? '_420' : '_444') + '.jpg';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        var statusEl = $('id_codec_status');
        if (statusEl && statusEl.textContent.indexOf('已保存') === -1) {
            statusEl.textContent += ' · 已保存 JPG';
        }
        setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
    }

    // ───────────────────────── 预览绘制 ─────────────────────────

    // 当前高亮的区块：优先用 UI 选区，其次用编码器追踪块
    function selectedBlock() {
        if (state.selectedX != null) return { x: state.selectedX, y: state.selectedY };
        if (state.lastResult && state.lastResult.trace) {
            return { x: state.lastResult.trace.blockX, y: state.lastResult.trace.blockY };
        }
        return null;
    }

    // 在原图上画选区：全图十字线 + 半透明 8×8 高亮 + 取景框
    function drawBlockMarker(ctx, bx, by, scale, color, filled) {
        var W = ctx.canvas.width, H = ctx.canvas.height;
        var cx = (bx + 4) * scale, cy = (by + 4) * scale;
        ctx.save();

        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        ctx.beginPath();
        ctx.moveTo(0, cy + 0.5); ctx.lineTo(W, cy + 0.5);
        ctx.moveTo(cx + 0.5, 0); ctx.lineTo(cx + 0.5, H);
        ctx.stroke();
        ctx.setLineDash([]);

        var blockSize = 8 * scale;
        if (filled) {
            ctx.fillStyle = 'rgba(255,59,48,0.22)';
            ctx.fillRect(bx * scale, by * scale, blockSize, blockSize);
        }
        var side = Math.max(14, blockSize);
        var left = cx - side / 2, top = cy - side / 2;
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.strokeRect(left, top, side, side);

        // 四角取景框刻度
        var tick = Math.max(4, side * 0.3);
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.moveTo(left, top + tick); ctx.lineTo(left, top); ctx.lineTo(left + tick, top);
        ctx.moveTo(left + side - tick, top); ctx.lineTo(left + side, top); ctx.lineTo(left + side, top + tick);
        ctx.moveTo(left + side, top + side - tick); ctx.lineTo(left + side, top + side); ctx.lineTo(left + side - tick, top + side);
        ctx.moveTo(left + tick, top + side); ctx.lineTo(left, top + side); ctx.lineTo(left, top + side - tick);
        ctx.stroke();
        ctx.restore();
    }

    function drawSourcePreview() {
        var cv = $('id_codec_src_canvas');
        if (!cv || !state.sourceCanvas) return;
        var ctx = cv.getContext('2d');
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(state.sourceCanvas, 0, 0, cv.width, cv.height);
        var scale = cv.width / TARGET_SIZE;

        if (state.hoverX != null) {
            drawBlockMarker(ctx, state.hoverX, state.hoverY, scale, 'rgba(0,110,255,0.9)', false);
        }
        var sel = selectedBlock();
        if (sel) drawBlockMarker(ctx, sel.x, sel.y, scale, '#ff3b30', true);
    }

    // 8×8 选区放大图：让点击结果立即可见
    function drawZoom() {
        var cv = $('id_codec_zoom_canvas');
        var sel = selectedBlock();
        if (!cv || !state.source || !sel) return;
        var ctx = cv.getContext('2d');
        var cell = cv.width / 8;
        var rgba = state.source.rgba;
        for (var y = 0; y < 8; y++) {
            for (var x = 0; x < 8; x++) {
                var i = ((sel.y + y) * TARGET_SIZE + (sel.x + x)) * 4;
                ctx.fillStyle = 'rgb(' + rgba[i] + ',' + rgba[i + 1] + ',' + rgba[i + 2] + ')';
                ctx.fillRect(x * cell, y * cell, cell, cell);
            }
        }
        ctx.strokeStyle = 'rgba(0,0,0,0.15)';
        ctx.lineWidth = 1;
        for (var g = 1; g < 8; g++) {
            ctx.beginPath();
            ctx.moveTo(g * cell + 0.5, 0); ctx.lineTo(g * cell + 0.5, cv.height);
            ctx.stroke();
            ctx.beginPath();
            ctx.moveTo(0, g * cell + 0.5); ctx.lineTo(cv.width, g * cell + 0.5);
            ctx.stroke();
        }
        ctx.strokeStyle = '#ff3b30';
        ctx.lineWidth = 2;
        ctx.strokeRect(1, 1, cv.width - 2, cv.height - 2);
    }

    function updateSelHint() {
        var el = $('id_codec_sel_hint');
        if (!el) return;
        var sel = selectedBlock();
        el.textContent = sel ? '(' + sel.x + ', ' + sel.y + ')' : '—';
    }

    function drawPreviews() {
        drawSourcePreview();

        var decCv = $('id_codec_dec_canvas');
        if (decCv && state.decodedCanvas) {
            var dctx = decCv.getContext('2d');
            dctx.clearRect(0, 0, decCv.width, decCv.height);
            dctx.imageSmoothingEnabled = true;
            dctx.drawImage(state.decodedCanvas, 0, 0, decCv.width, decCv.height);
        }

        var metric = $('id_codec_metric');
        if (metric && state.lastResult) {
            var psnr = calcPsnr(state.source.rgba, state.lastDecoded.rgba);
            metric.textContent = 'PSNR ' + psnr.toFixed(2) + ' dB · ' +
                (state.lastResult.bytes.length / 1024).toFixed(1) + ' KB · 压缩 ' +
                ((TARGET_SIZE * TARGET_SIZE * 3) / state.lastResult.bytes.length).toFixed(1) + '×';
        }

        drawZoom();
        updateSelHint();
    }

    // ───────────────────────── 教学图表绘制 ─────────────────────────

    function drawPlaneGray(canvas, plane, pw, ph) {
        var off = makeCanvas(pw, ph);
        var octx = off.getContext('2d');
        var img = octx.createImageData(pw, ph);
        for (var i = 0; i < pw * ph; i++) {
            var v = plane[i];
            img.data[i * 4] = v;
            img.data[i * 4 + 1] = v;
            img.data[i * 4 + 2] = v;
            img.data[i * 4 + 3] = 255;
        }
        octx.putImageData(img, 0, 0);
        var ctx = canvas.getContext('2d');
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(off, 0, 0, canvas.width, canvas.height);
    }

    // 8×8 热力图：mode = gray | signed
    function drawHeatmap8(canvas, values, mode) {
        var ctx = canvas.getContext('2d');
        var n = 8;
        var cell = canvas.width / n;
        var maxAbs = 1;
        for (var i = 0; i < 64; i++) {
            var a = Math.abs(values[i]);
            if (a > maxAbs) maxAbs = a;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);

        for (var y = 0; y < n; y++) {
            for (var x = 0; x < n; x++) {
                var v = values[y * 8 + x];
                var r, g, b, txt;
                if (mode === 'gray') {
                    var gv = clamp(Math.round(v), 0, 255);
                    r = g = b = gv;
                    txt = gv > 140 ? '#1d2129' : '#ffffff';
                } else {
                    var t = Math.min(1, Math.abs(v) / maxAbs);
                    if (v >= 0) {
                        r = 255;
                        g = Math.round(245 - 120 * t);
                        b = Math.round(240 - 150 * t);
                    } else {
                        r = Math.round(230 - 140 * t);
                        g = Math.round(242 - 100 * t);
                        b = 255;
                    }
                    txt = t > 0.55 ? '#ffffff' : '#1d2129';
                }
                ctx.fillStyle = 'rgb(' + r + ',' + g + ',' + b + ')';
                ctx.fillRect(x * cell, y * cell, cell, cell);
                ctx.strokeStyle = 'rgba(0,0,0,0.08)';
                ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell - 1, cell - 1);
                ctx.fillStyle = txt;
                ctx.font = (cell >= 36 ? 11 : 9) + 'px Menlo, monospace';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(String(v), x * cell + cell / 2, y * cell + cell / 2);
            }
        }
    }

    // 画 ZigZag 顺序编号，并按当前块量化系数着色。
    // progress 为动画进度（0–64）：null 表示静态全图，数值表示已扫描到的位置。
    function drawZigzagGrid(canvas, zigValues, progress) {
        var ctx = canvas.getContext('2d');
        var W = canvas.width, H = canvas.height;
        var cell = W / 8;
        ctx.clearRect(0, 0, W, H);
        var ZIG = window.JpegCodec.ZIGZAG;
        var orderAt = new Int32Array(64); // 自然顺序 → 该位置在 ZigZag 中的序号
        for (var z = 0; z < 64; z++) orderAt[ZIG[z]] = z;

        var anim = (progress != null && progress >= 0);
        var cur = anim ? Math.min(63, Math.floor(progress)) : -1;

        for (var y = 0; y < 8; y++) {
            for (var x = 0; x < 8; x++) {
                var natural = y * 8 + x;
                var order = orderAt[natural];
                var val = zigValues[order];
                var isCur = anim && order === cur;
                var isDone = anim && order < cur;
                var bg = isCur ? '#ffe3d1' : (isDone ? '#dcecff' : (val === 0 ? '#eef1f5' : '#cfe4ff'));

                ctx.fillStyle = bg;
                ctx.fillRect(x * cell, y * cell, cell, cell);
                ctx.strokeStyle = isCur ? '#ff3b30' : 'rgba(0,0,0,0.10)';
                ctx.lineWidth = isCur ? 2 : 1;
                ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell - 1, cell - 1);

                ctx.fillStyle = isCur ? '#ff3b30' : '#4e5969';
                ctx.font = '10px Menlo, monospace';
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(order, x * cell + cell / 2, y * cell + cell / 2 - 6);

                ctx.fillStyle = isCur ? '#d93025' : (val === 0 ? '#86909c' : '#006eff');
                ctx.font = (isCur ? 'bold 12px' : 'bold 11px') + ' Menlo, monospace';
                ctx.fillText(val, x * cell + cell / 2, y * cell + cell / 2 + 9);
            }
        }

        if (!anim) return;

        function centerOf(order2) {
            var n = ZIG[order2];
            return { x: (n % 8 + 0.5) * cell, y: (Math.floor(n / 8) + 0.5) * cell };
        }

        // 已经走过的 Z 字路径
        ctx.save();
        ctx.strokeStyle = 'rgba(255,59,48,0.55)';
        ctx.lineWidth = 2;
        ctx.lineJoin = 'round';
        ctx.beginPath();
        var c0 = centerOf(0);
        ctx.moveTo(c0.x, c0.y);
        for (var z2 = 1; z2 <= cur; z2++) {
            var c = centerOf(z2);
            ctx.lineTo(c.x, c.y);
        }
        ctx.stroke();

        // 正在移动的扫描圆点：在当前格与下一格之间插值，形成连续的 Z 字运动
        var a = centerOf(cur);
        var dotX = a.x, dotY = a.y;
        if (cur < 63) {
            var frac = Math.min(1, progress - cur);
            var b = centerOf(cur + 1);
            dotX = a.x + (b.x - a.x) * frac;
            dotY = a.y + (b.y - a.y) * frac;
        }
        var pulse = 1 + 0.15 * Math.sin((progress - cur) * Math.PI * 2);
        ctx.beginPath();
        ctx.arc(dotX, dotY, 7 * pulse, 0, Math.PI * 2);
        ctx.fillStyle = '#ff3b30';
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = '#ffffff';
        ctx.stroke();
        ctx.restore();
    }

    // ── ZigZag 扫描动画 ──
    var zigAnim = { raf: 0, start: 0, playing: false, lastChip: -1 };
    var ZIG_STEP_MS = 110;   // 每格停留时间
    var ZIG_HOLD_MS = 900;   // 扫完一轮后停顿

    function stopZigAnim() {
        zigAnim.playing = false;
        if (zigAnim.raf) {
            cancelAnimationFrame(zigAnim.raf);
            zigAnim.raf = 0;
        }
    }

    function updateZigChips(idx) {
        if (zigAnim.lastChip === idx) return;
        zigAnim.lastChip = idx;
        var chips = document.querySelectorAll('#id_codec_zig_chips .codec-chip');
        for (var i = 0; i < chips.length; i++) {
            if (i === idx) chips[i].classList.add('current');
            else chips[i].classList.remove('current');
            if (i < idx) chips[i].classList.add('done');
            else chips[i].classList.remove('done');
        }
    }

    function zigFrame(now) {
        if (!zigAnim.playing) return;
        var canvas = $('id_codec_stage_zig');
        var stageKey = STAGES[state.stage] ? STAGES[state.stage].key : '';
        if (!canvas || stageKey !== 'zigzag' || !state.lastResult || !state.lastResult.trace) {
            stopZigAnim();
            return;
        }

        var t = (now - zigAnim.start) % (ZIG_STEP_MS * 64 + ZIG_HOLD_MS);
        var progress = t >= ZIG_STEP_MS * 64 ? 63.999 : t / ZIG_STEP_MS;
        var idx = Math.min(63, Math.floor(progress));

        drawZigzagGrid(canvas, state.lastResult.trace.zigzag, progress);
        updateZigChips(idx);

        var nowEl = $('id_codec_zig_now');
        if (nowEl) {
            nowEl.textContent = '正在扫描 #' + idx + ' → 量化系数 ' + state.lastResult.trace.zigzag[idx];
        }
        zigAnim.raf = requestAnimationFrame(zigFrame);
    }

    function startZigAnim() {
        stopZigAnim();
        zigAnim.lastChip = -1;
        zigAnim.playing = true;
        zigAnim.start = (typeof performance !== 'undefined') ? performance.now() : Date.now();
        var btn = $('id_codec_zig_play');
        if (btn) btn.textContent = '⏸ 暂停动画';
        zigAnim.raf = requestAnimationFrame(zigFrame);
    }

    function toggleZigAnim() {
        if (zigAnim.playing) {
            stopZigAnim();
            var btn = $('id_codec_zig_play');
            if (btn) btn.textContent = '▶ 重新播放';
            var nowEl = $('id_codec_zig_now');
            if (nowEl) nowEl.textContent += '（已暂停）';
        } else {
            startZigAnim();
        }
    }

    function hexDump(bytes, limit) {
        var lines = [];
        var n = Math.min(bytes.length, limit);
        for (var i = 0; i < n; i += 16) {
            var parts = [];
            for (var j = 0; j < 16 && i + j < n; j++) {
                var h = bytes[i + j].toString(16);
                parts.push(h.length < 2 ? '0' + h : h);
            }
            var off = ('0000' + i.toString(16)).slice(-4);
            lines.push(off + '  ' + parts.join(' '));
        }
        if (bytes.length > limit) lines.push('… 共 ' + bytes.length + ' 字节');
        return lines.join('\n');
    }

    // ───────────────────────── 各阶段详情 ─────────────────────────

    function title(text, sub) {
        return '<h4>' + text + (sub ? ' <span class="codec-sub">' + sub + '</span>' : '') + '</h4>';
    }

    function formula(text) {
        return '<div class="codec-formula">' + text + '</div>';
    }

    function matrixBox(caption, canvasId, width, height) {
        return '<div class="codec-matrix-box">' +
            '<div class="codec-matrix-cap">' + caption + '</div>' +
            '<canvas id="' + canvasId + '" width="' + width + '" height="' + height + '"></canvas>' +
            '</div>';
    }

    function renderStage() {
        var box = $('id_codec_detail');
        if (!box) return;
        // 切换阶段/重新编码时先停掉上一轮 ZigZag 动画
        stopZigAnim();
        if (!state.lastResult || !state.lastResult.trace) {
            box.innerHTML = '<div class="codec-empty">点击上方「抓取左窗口 → 编码并保存 JPG」，开始逐步观察 JPEG 编解码流水线。</div>';
            return;
        }

        var res = state.lastResult;
        var tr = res.trace;
        var comps = res.components;
        var st = STAGES[state.stage].key;

        if (st === 'source') {
            box.innerHTML =
                title('① 原始像素：左窗口的 720×720 画面') +
                '<p>WebGL 在绘制完左视口后，用 <code>gl.readPixels</code> 把像素读回 CPU，' +
                '翻转 Y 轴并缩放到 720×720，得到编码器的输入：每个像素 4 字节 R/G/B/A。</p>' +
                formula('原始数据量 = 720 × 720 × 3 字节(RGB) = 1,555,200 字节 ≈ 1.48 MB') +
                '<p>当前剖析区块：左上角 (' + tr.blockX + ', ' + tr.blockY + ')，下面是它的 8×8 像素值（0–255）：</p>' +
                matrixBox('8×8 像素块（灰度）', 'id_codec_stage_canvas', 360, 360) +
                '<p class="codec-note">提示：直接点击左侧原图任意位置，可切换要剖析的块。</p>';
            drawHeatmap8($('id_codec_stage_canvas'), tr.pixels, 'gray');
            return;
        }

        if (st === 'ycbcr') {
            box.innerHTML =
                title('② 色彩空间转换：RGB → YCbCr') +
                '<p>JPEG 不做 RGB 三通道独立压缩，而是先转成「亮度 Y + 蓝色差 Cb + 红色差 Cr」。' +
                '人眼对亮度细节更敏感、对色度细节迟钝，这为下一步的色度下采样创造了条件。</p>' +
                formula('Y  = 0.299R + 0.587G + 0.114B<br>' +
                    'Cb = −0.168736R − 0.331264G + 0.5B + 128<br>' +
                    'Cr = 0.5R − 0.418688G − 0.081312B + 128') +
                '<div class="codec-matrix-row">' +
                matrixBox('Y 亮度 ' + comps.yW + '×' + comps.yH, 'id_codec_y', 200, 200) +
                matrixBox('Cb 蓝色差 ' + comps.cW + '×' + comps.cH, 'id_codec_cb', 200, 200) +
                matrixBox('Cr 红色差 ' + comps.cW + '×' + comps.cH, 'id_codec_cr', 200, 200) +
                '</div>' +
                '<p class="codec-note">Y 保留了画面的大部分结构；Cb/Cr 看起来像“褪色的灰度图”，因为色度只描述颜色偏差。</p>';
            drawPlaneGray($('id_codec_y'), comps.y, comps.yW, comps.yH);
            drawPlaneGray($('id_codec_cb'), comps.cb, comps.cW, comps.cH);
            drawPlaneGray($('id_codec_cr'), comps.cr, comps.cW, comps.cH);
            return;
        }

        if (st === 'downsample') {
            var beforeBytes = 720 * 720;
            var afterBytes = comps.cW * comps.cH;
            var subText = res.subsample
                ? '<p>当前开启 <b>4:2:0</b>：每 2×2 个像素的 Cb/Cr 取平均，只保留一份色度。' +
                    '色度平面从 720×720 降到 ' + comps.cW + '×' + comps.cH + '，面积变为 1/4。</p>' +
                    formula('色度样本：' + beforeBytes.toLocaleString() + ' → ' + afterBytes.toLocaleString() + '（每个通道）<br>' +
                        '总样本：Y 518,400 + Cb ' + afterBytes.toLocaleString() + ' + Cr ' + afterBytes.toLocaleString() +
                        ' = ' + (518400 + afterBytes * 2).toLocaleString()) +
                    '<div class="codec-matrix-row">' +
                    matrixBox('下采样后的 Cb（' + comps.cW + '×' + comps.cH + '）', 'id_codec_cb_sub', 220, 220) +
                    matrixBox('下采样后的 Cr（' + comps.cW + '×' + comps.cH + '）', 'id_codec_cr_sub', 220, 220) +
                    '</div>' +
                    '<p class="codec-note">解码端会再把 Cb/Cr 双线性放大回 720×720，所以色度边缘会有轻微失真——' +
                    '这是 4:2:0 用“画质换码率”的地方。</p>'
                : '<p>当前使用 <b>4:4:4</b>：不做色度下采样，Cb/Cr 与 Y 同分辨率。' +
                    '画质更高，但色度数据量是 4:2:0 的 4 倍。勾选上方「4:2:0 色度下采样」可对比。</p>' +
                    '<div class="codec-matrix-row">' +
                    matrixBox('Cb（' + comps.cW + '×' + comps.cH + '）', 'id_codec_cb_sub', 220, 220) +
                    matrixBox('Cr（' + comps.cW + '×' + comps.cH + '）', 'id_codec_cr_sub', 220, 220) +
                    '</div>';
            box.innerHTML = title('③ 色度下采样：4:2:0 vs 4:4:4') + subText;
            drawPlaneGray($('id_codec_cb_sub'), comps.cb, comps.cW, comps.cH);
            drawPlaneGray($('id_codec_cr_sub'), comps.cr, comps.cW, comps.cH);
            return;
        }

        if (st === 'dct') {
            box.innerHTML =
                title('④ 8×8 分块 + 正向 DCT') +
                '<p>把每个通道切成 8×8 的块，每个像素先减去 128（把取值搬到以 0 为中心），' +
                '再做二维离散余弦变换（DCT）。变换后左上角是 DC（块的平均亮度），越往右下频率越高。</p>' +
                formula('F(u,v) = ¼·C(u)·C(v)·Σ<sub>x,y</sub> f(x,y)·cos((2x+1)uπ/16)·cos((2y+1)vπ/16)<br>' +
                    'C(0)=1/√2，其余 C(k)=1') +
                '<div class="codec-matrix-row">' +
                matrixBox('空域：像素 − 128', 'id_codec_stage_pix', 300, 300) +
                matrixBox('频域：DCT 系数', 'id_codec_stage_dct', 300, 300) +
                '</div>' +
                '<p class="codec-note">DCT 本身是无损可逆的；它只是把能量集中到少数低频系数上，为量化做准备。</p>';
            drawHeatmap8($('id_codec_stage_pix'), tr.pixels, 'gray');
            drawHeatmap8($('id_codec_stage_dct'), tr.dct, 'signed');
            return;
        }

        if (st === 'quant') {
            var zeros = tr.zeroCount;
            box.innerHTML =
                title('⑤ 量化：JPEG 有损压缩的核心') +
                '<p>用当前质量档位缩放标准量化表，再把每个 DCT 系数除以对应的量化步长并四舍五入。' +
                '高频步长很大，所以大量高频系数直接变成 0——这就是“有损”的来源。</p>' +
                formula('Q = ' + res.quality + '，IJG 缩放：' +
                    (res.quality < 50 ? 'scale = 5000 / Q' : 'scale = 200 − 2Q') +
                    '；q[i] = clamp(round((base[i]·scale + 50)/100), 1, 255)<br>' +
                    '量化：Qc[i] = round(F[i] / q[i])') +
                '<div class="codec-matrix-row">' +
                matrixBox('亮度量化表 q（自然顺序）', 'id_codec_stage_qt', 300, 300) +
                matrixBox('当前块的量化系数 Qc', 'id_codec_stage_qc', 300, 300) +
                '</div>' +
                '<p>当前块 64 个系数中有 <b>' + zeros + '</b> 个被量化为 0（' +
                (zeros / 64 * 100).toFixed(0) + '%）；整幅图零系数比例约 <b>' +
                (res.stats.zeroRatio * 100).toFixed(1) + '%</b>。</p>' +
                '<p class="codec-note">调低质量 → 量化步长变大 → 零更多 → 文件更小、块效应更明显；调高质量则相反。</p>';
            drawHeatmap8($('id_codec_stage_qt'), res.quantTables.lum, 'signed');
            drawHeatmap8($('id_codec_stage_qc'), tr.quantized, 'signed');
            return;
        }

        if (st === 'zigzag') {
            var chips = '';
            for (var z = 0; z < 64; z++) {
                var v = tr.zigzag[z];
                chips += '<span class="codec-chip' + (v !== 0 ? ' nz' : '') + '" title="ZigZag #' + z + '">' + v + '</span>';
            }
            box.innerHTML =
                title('⑥ ZigZag 扫描 + DC 差分') +
                '<p>8×8 系数按 Z 字形从低频扫到高频，让“长串 0”连续出现，便于下一步用游程编码压缩。' +
                '下面的红色圆点会沿 Z 字路径逐格移动，走过的格子变蓝，当前系数在下方序列中同步高亮。</p>' +
                formula('扫描顺序：' + Array.prototype.slice.call(window.JpegCodec.ZIGZAG, 0, 16).join(' → ') + ' → …<br>' +
                    'DC 差分：Diff = DC<sub>current</sub> − DC<sub>previous</sub>') +
                '<div class="codec-zig-control">' +
                    '<button type="button" class="codec-btn" id="id_codec_zig_play" onclick="App.JpegCodec.toggleZigzag()">⏸ 暂停动画</button>' +
                    '<span class="codec-zig-now" id="id_codec_zig_now"></span>' +
                '</div>' +
                matrixBox('每个格子：上=ZigZag 序号，下=量化值；红点=当前扫描位置', 'id_codec_stage_zig', 360, 360) +
                '<p>当前块沿 ZigZag 的 64 个量化系数（蓝色为非零）：</p>' +
                '<div class="codec-chips" id="id_codec_zig_chips">' + chips + '</div>' +
                '<p class="codec-note">DC 差分值 = ' + (tr.tokens[0] ? tr.tokens[0].value : 0) +
                '，编码时先写“类别”，再写幅值位。</p>';
            drawZigzagGrid($('id_codec_stage_zig'), tr.zigzag, 0);
            updateZigChips(0);
            startZigAnim();
            return;
        }

        if (st === 'huffman') {
            var rows = '';
            var toks = tr.tokens || [];
            for (var i = 0; i < Math.min(toks.length, 22); i++) {
                var t = toks[i];
                var codeBin = t.code.toString(2);
                while (codeBin.length < t.codeLen) codeBin = '0' + codeBin;
                rows += '<tr><td>' + (i + 1) + '</td><td>' + t.kind + '</td><td>' +
                    (t.kind === 'EOB' ? '0x00' : '0x' + t.symbol.toString(16).toUpperCase()) + '</td><td>' +
                    (t.kind === 'DC' ? '类别 ' + t.cat : 'run=' + t.run + ', size=' + t.size) +
                    '</td><td><code>' + codeBin + '</code></td><td>' + t.codeLen + '</td><td>' +
                    (t.amp !== 0 ? t.amp : '—') + '</td></tr>';
            }
            if (toks.length > 22) {
                rows += '<tr><td colspan="7">… 其余 ' + (toks.length - 22) + ' 个符号已省略</td></tr>';
            }
            box.innerHTML =
                title('⑦ Huffman 熵编码 → JPEG 字节流') +
                '<p>DC 差分类别和 AC 的 (run, size) 组合各查一张标准 Huffman 表，得到变长二进制码；' +
                '幅值本身再用补码式“幅值位”跟在后面。最后把位流按字节写入，遇到 0xFF 自动插入 0x00 防止误判为标记。</p>' +
                formula('编码一个块 ≈ 1 次 DC Huffman + 若干次 AC Huffman<br>' +
                    '当前块实际写入：' + (tr.bitEnd - tr.bitStart) + ' bit（含 DC/AC 与幅值位）') +
                '<table class="codec-tokens"><thead><tr><th>#</th><th>类型</th><th>符号</th>' +
                '<th>含义</th><th>Huffman 码</th><th>码长</th><th>幅值位</th></tr></thead><tbody>' +
                rows + '</tbody></table>' +
                '<p>整幅 720×720 输出 <b>' + res.bytes.length.toLocaleString() + '</b> 字节，' +
                '熵编码阶段共写入 <b>' + res.stats.bitCount.toLocaleString() + '</b> bit。' +
                '文件开头（含 JFIF/DQT/SOF0/DHT/SOS 标记段）：</p>' +
                '<pre class="codec-hex">' + hexDump(res.bytes, 192) + '</pre>';
            return;
        }

        if (st === 'decode') {
            // 用当前块的量化系数做一次反量化 + IDCT，展示块级重建误差
            var jc = window.JpegCodec;
            var coef = new Float64Array(64);
            var recon = new Float64Array(64);
            var reconInt = new Int32Array(64);
            for (var k = 0; k < 64; k++) coef[k] = tr.quantized[k] * tr.quantTable[k];
            jc.idct(coef, recon);
            for (var k2 = 0; k2 < 64; k2++) reconInt[k2] = clamp(Math.round(recon[k2] + 128), 0, 255);

            var psnr = calcPsnr(state.source.rgba, state.lastDecoded.rgba);
            var raw = TARGET_SIZE * TARGET_SIZE * 3;
            box.innerHTML =
                title('⑧ 解码重建：编码的逆过程') +
                '<p>解码按相反顺序执行：解析标记段 → Huffman 解码得到量化系数 → 乘以量化表反量化 → ' +
                '反向 DCT 回到空域 → 色度上采样 → YCbCr 转回 RGB。</p>' +
                formula('① Huffman 解码 → 量化系数 Qc<br>② 反量化：F = Qc · q<br>' +
                    '③ 反向 DCT：f = IDCT(F)<br>④ 每个像素 +128<br>' +
                    '⑤ Cb/Cr 双线性上采样到 720×720<br>⑥ YCbCr → RGB') +
                '<div class="codec-metric">' +
                '<span>PSNR <b>' + psnr.toFixed(2) + ' dB</b></span>' +
                '<span>文件 <b>' + (res.bytes.length / 1024).toFixed(1) + ' KB</b></span>' +
                '<span>压缩比 <b>' + (raw / res.bytes.length).toFixed(1) + '×</b></span>' +
                '<span>每像素 <b>' + (res.bytes.length * 8 / (TARGET_SIZE * TARGET_SIZE)).toFixed(2) + ' bpp</b></span>' +
                '</div>' +
                '<div class="codec-matrix-row">' +
                matrixBox('解码重建后的整幅画面', 'id_codec_stage_dec', 320, 320) +
                matrixBox('当前块：反量化+IDCT 重建', 'id_codec_stage_recon', 300, 300) +
                '</div>' +
                '<p class="codec-note">PSNR 越高表示与原图越接近。JPEG 的误差主要来自量化，' +
                '4:2:0 还会额外引入色度上采样的误差。</p>';
            var decCv = $('id_codec_stage_dec');
            if (decCv && state.decodedCanvas) {
                var dctx = decCv.getContext('2d');
                dctx.imageSmoothingEnabled = true;
                dctx.drawImage(state.decodedCanvas, 0, 0, decCv.width, decCv.height);
            }
            drawHeatmap8($('id_codec_stage_recon'), reconInt, 'gray');
            return;
        }
    }

    // ───────────────────────── 对外接口 ─────────────────────────

    App.JpegCodec = {
        onEnter: function () {
            ensureInit();
            state.entered = true;
            if (state.enterTimer) clearTimeout(state.enterTimer);
            // 进入后自动抓一帧，立刻把教学流水线填满（不触发下载）
            state.enterTimer = setTimeout(function () {
                state.enterTimer = null;
                if (state.entered) requestCapture(function () { doEncode(false); });
            }, 450);
        },

        onLeave: function () {
            state.entered = false;
            stopZigAnim();
            // 离开时取消可能尚未执行的帧尾抓取，避免把别的 demo 画面编进来
            window.mPendingCodecCapture = null;
            if (state.enterTimer) {
                clearTimeout(state.enterTimer);
                state.enterTimer = null;
            }
        },

        /** ZigZag 扫描动画的播放 / 暂停 */
        toggleZigzag: toggleZigAnim,

        /** 抓取左窗口 → 编码 → 自动下载 JPG（同时刷新教学图表） */
        captureAndEncode: function (download) {
            ensureInit();
            // 手动抓取时取消「进入 demo 后自动抓取」的延时任务，避免重复编码
            if (state.enterTimer) {
                clearTimeout(state.enterTimer);
                state.enterTimer = null;
            }
            requestCapture(function () { doEncode(download !== false); });
        },

        /** 使用上一帧抓取的像素，按当前质量/下采样参数重新编码 */
        reencode: reencode
    };
})();
