/*
 * H264Module.js —— 「编解码 / H.264」教学 Demo 的面板控制器
 *
 * 与 H264Codec.js 的分工：
 *   H264Codec.js   纯算法：YUV 4:2:0、16×16 宏块、帧内预测、4×4 整数变换、
 *                  量化、CAVLC、SPS/PPS/IDR 封装，输出真实 .264 字节流；
 *   H264Module.js  抓取左窗口、调用编码器、把每一步中间结果画成教学图表。
 *
 * 抓取方式与 JPEG 章节一致：WebGL 未开启 preserveDrawingBuffer，必须在
 * drawScene 之后同一帧内 readPixels，因此复用 learnOpenGLES.js 的
 * window.mPendingCodecCapture 回调。
 */
var App = App || {};

(function () {
    'use strict';

    var TARGET_SIZE = 720;
    var MB_SIZE = 16;
    var STAGES = [
        { key: 'source', title: '① 原图' },
        { key: 'yuv', title: '② YUV 4:2:0' },
        { key: 'mb', title: '③ 16×16 宏块' },
        { key: 'intra', title: '④ 帧内预测' },
        { key: 'transform', title: '⑤ 变换 + 量化' },
        { key: 'cavlc', title: '⑥ CAVLC 熵编码' },
        { key: 'nal', title: '⑦ NAL 封装' },
        { key: 'decode', title: '⑧ 解码重建' }
    ];

    var state = {
        inited: false,
        entered: false,
        enterTimer: null,
        source: null,
        sourceCanvas: null,
        reconCanvas: null,
        lastResult: null,
        encodeMs: 0,
        qp: 26,
        selectedMbX: null,
        selectedMbY: null,
        traceMbX: null,
        traceMbY: null,
        hoverMbX: null,
        hoverMbY: null,
        stage: 0,
        encodeSeq: 0
    };

    function $(id) { return document.getElementById(id); }
    function clamp(v, a, b) { return v < a ? a : (v > b ? b : v); }

    function makeCanvas(w, h) {
        var c = document.createElement('canvas');
        c.width = w;
        c.height = h;
        return c;
    }

    function rgbaToCanvas(rgba, w, h) {
        var c = makeCanvas(w, h);
        var ctx = c.getContext('2d');
        var img = ctx.createImageData(w, h);
        img.data.set(rgba);
        ctx.putImageData(img, 0, 0);
        return c;
    }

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
        var s = $('id_h264_status');
        if (s) s.textContent = text;
    }

    // ───────────────────────── 初始化 ─────────────────────────

    function buildFlowBar() {
        var box = $('id_h264_flow');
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
        var btns = document.querySelectorAll('#id_h264_flow .codec-flow-btn');
        for (var i = 0; i < btns.length; i++) {
            var on = (+btns[i].getAttribute('data-stage')) === state.stage;
            btns[i].classList[on ? 'add' : 'remove']('active');
        }
    }

    function mbAtEvent(e) {
        var cv = $('id_h264_src_canvas');
        var rect = cv.getBoundingClientRect();
        var x = (e.clientX - rect.left) / Math.max(1, rect.width) * TARGET_SIZE;
        var y = (e.clientY - rect.top) / Math.max(1, rect.height) * TARGET_SIZE;
        var mbCols = TARGET_SIZE / MB_SIZE;
        return {
            x: clamp(Math.floor(x / MB_SIZE), 0, mbCols - 1),
            y: clamp(Math.floor(y / MB_SIZE), 0, mbCols - 1)
        };
    }

    function ensureInit() {
        if (state.inited) return;
        state.inited = true;
        buildFlowBar();

        var q = $('id_h264_qp');
        if (q) {
            state.qp = +q.value;
            q.addEventListener('input', function () {
                state.qp = +this.value;
                var lab = $('id_h264_qp_v');
                if (lab) lab.textContent = this.value;
            });
            q.addEventListener('change', function () {
                if (state.source) reencode();
            });
        }

        var cv = $('id_h264_src_canvas');
        if (cv) {
            cv.addEventListener('click', function (e) {
                if (!state.source) return;
                var mb = mbAtEvent(e);
                state.selectedMbX = mb.x;
                state.selectedMbY = mb.y;
                state.traceMbX = mb.x;
                state.traceMbY = mb.y;
                drawSourcePreview();
                drawZoom();
                updateSelHint();
                reencode();
            });
            cv.addEventListener('mousemove', function (e) {
                if (!state.source) return;
                var mb = mbAtEvent(e);
                if (mb.x !== state.hoverMbX || mb.y !== state.hoverMbY) {
                    state.hoverMbX = mb.x;
                    state.hoverMbY = mb.y;
                    drawSourcePreview();
                }
            });
            cv.addEventListener('mouseleave', function () {
                if (state.hoverMbX == null) return;
                state.hoverMbX = null;
                state.hoverMbY = null;
                drawSourcePreview();
            });
        }

        renderStage();
    }

    // ───────────────────────── 抓取 / 编码 ─────────────────────────

    // 自动挑一个细节最多的宏块：亮度梯度能量最大
    function pickTraceMb(rgba, width, height) {
        var best = -1, bx = (width / MB_SIZE / 2) | 0, by = (height / MB_SIZE / 2) | 0;
        for (var my = 0; my < height / MB_SIZE; my++) {
            for (var mx = 0; mx < width / MB_SIZE; mx++) {
                var score = 0;
                for (var y = 0; y < MB_SIZE; y += 2) {
                    for (var x = 0; x < MB_SIZE; x += 2) {
                        var px = mx * MB_SIZE + x, py = my * MB_SIZE + y;
                        var i = (py * width + px) * 4;
                        var l0 = rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114;
                        var i2 = (py * width + Math.min(width - 1, px + 2)) * 4;
                        var l1 = rgba[i2] * 0.299 + rgba[i2 + 1] * 0.587 + rgba[i2 + 2] * 0.114;
                        score += Math.abs(l0 - l1);
                    }
                }
                if (score > best) { best = score; bx = mx; by = my; }
            }
        }
        return { x: bx, y: by };
    }

    function requestCapture(cb) {
        if (typeof window.requestRender !== 'function') {
            setStatus('渲染器尚未就绪，请稍后再试');
            return;
        }
        setStatus('正在抓取左窗口画面…');
        window.mPendingCodecCapture = function (buf, w, h) {
            try {
                state.source = normalizeCapture(buf, w, h);
                state.sourceCanvas = rgbaToCanvas(state.source.rgba, TARGET_SIZE, TARGET_SIZE);
                state.selectedMbX = null;
                state.selectedMbY = null;
                state.traceMbX = null;
                state.traceMbY = null;
                state.hoverMbX = null;
                state.hoverMbY = null;
                cb();
            } catch (err) {
                console.error('[H264] 抓取失败', err);
                setStatus('抓取失败：' + err.message);
            }
        };
        window.requestRender();
    }

    function reencode() {
        ensureInit();
        if (!state.source) {
            App.H264Codec.captureAndEncode(false);
            return;
        }
        doEncode(false);
    }

    function doEncode(download) {
        if (!state.source) return;
        setStatus('正在编码 H.264…');
        var seq = ++state.encodeSeq;
        var t0 = (typeof performance !== 'undefined') ? performance.now() : Date.now();

        setTimeout(function () {
            if (seq !== state.encodeSeq) return;
            try {
                var tb = state.traceMbX;
                var tby = state.traceMbY;
                if (tb == null) {
                    var pick = pickTraceMb(state.source.rgba, TARGET_SIZE, TARGET_SIZE);
                    tb = pick.x;
                    tby = pick.y;
                    state.traceMbX = tb;
                    state.traceMbY = tby;
                    state.selectedMbX = tb;
                    state.selectedMbY = tby;
                }

                var res = window.H264Codec.encode(state.source.rgba, TARGET_SIZE, TARGET_SIZE, {
                    qp: state.qp,
                    traceMbX: tb,
                    traceMbY: tby
                });
                var t1 = (typeof performance !== 'undefined') ? performance.now() : Date.now();
                state.lastResult = res;
                state.encodeMs = t1 - t0;
                if (res.trace) {
                    state.traceMbX = res.trace.mbX;
                    state.traceMbY = res.trace.mbY;
                    state.selectedMbX = res.trace.mbX;
                    state.selectedMbY = res.trace.mbY;
                }
                state.reconCanvas = rgbaToCanvas(res.recon.rgba, res.recon.width, res.recon.height);

                drawPreviews();
                renderStage();
                updateStatusText();
                if (download) downloadH264();
            } catch (err) {
                console.error('[H264] 编码失败', err);
                setStatus('编码失败：' + err.message);
            }
        }, 20);
    }

    function calcPsnr(a, b) {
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

    function updateStatusText() {
        var res = state.lastResult;
        if (!res) return;
        var psnr = calcPsnr(state.source.rgba, res.recon.rgba);
        var raw = TARGET_SIZE * TARGET_SIZE * 3;
        var ratio = raw / res.bytes.length;
        var bpp = res.bytes.length * 8 / (TARGET_SIZE * TARGET_SIZE);
        setStatus(
            '720×720 · QP=' + res.qp + ' · 4:2:0 · ' +
            (res.bytes.length / 1024).toFixed(1) + ' KB · 压缩 ' + ratio.toFixed(1) + '× · ' +
            bpp.toFixed(2) + ' bpp · PSNR ' + psnr.toFixed(2) + ' dB · 编码 ' +
            state.encodeMs.toFixed(0) + ' ms'
        );
    }

    function downloadH264() {
        if (!state.lastResult) return;
        var blob = new Blob([state.lastResult.bytes], { type: 'video/h264' });
        var url = URL.createObjectURL(blob);
        var a = document.createElement('a');
        a.href = url;
        a.download = 'fighter_leftview_720x720_qp' + state.qp + '.h264';
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        var statusEl = $('id_h264_status');
        if (statusEl && statusEl.textContent.indexOf('已保存') === -1) {
            statusEl.textContent += ' · 已保存 .h264';
        }
        setTimeout(function () { URL.revokeObjectURL(url); }, 3000);
    }

    // ───────────────────────── 预览 ─────────────────────────

    function selectedMb() {
        if (state.selectedMbX != null) return { x: state.selectedMbX, y: state.selectedMbY };
        if (state.lastResult && state.lastResult.trace) {
            return { x: state.lastResult.trace.mbX, y: state.lastResult.trace.mbY };
        }
        return null;
    }

    function drawMbMarker(ctx, mbX, mbY, scale, color, filled) {
        var W = ctx.canvas.width;
        var x = mbX * MB_SIZE * scale, y = mbY * MB_SIZE * scale;
        var s = MB_SIZE * scale;
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([5, 4]);
        var cx = x + s / 2, cy = y + s / 2;
        ctx.beginPath();
        ctx.moveTo(0, cy + 0.5); ctx.lineTo(W, cy + 0.5);
        ctx.moveTo(cx + 0.5, 0); ctx.lineTo(cx + 0.5, ctx.canvas.height);
        ctx.stroke();
        ctx.setLineDash([]);
        if (filled) {
            ctx.fillStyle = 'rgba(0,110,255,0.18)';
            ctx.fillRect(x, y, s, s);
        }
        var side = Math.max(16, s);
        ctx.lineWidth = 2;
        ctx.strokeStyle = color;
        ctx.strokeRect(cx - side / 2, cy - side / 2, side, side);
        ctx.restore();
    }

    function drawSourcePreview() {
        var cv = $('id_h264_src_canvas');
        if (!cv || !state.sourceCanvas) return;
        var ctx = cv.getContext('2d');
        ctx.clearRect(0, 0, cv.width, cv.height);
        ctx.imageSmoothingEnabled = true;
        ctx.drawImage(state.sourceCanvas, 0, 0, cv.width, cv.height);
        var scale = cv.width / TARGET_SIZE;
        if (state.hoverMbX != null) {
            drawMbMarker(ctx, state.hoverMbX, state.hoverMbY, scale, 'rgba(0,110,255,0.85)', false);
        }
        var sel = selectedMb();
        if (sel) drawMbMarker(ctx, sel.x, sel.y, scale, '#ff3b30', true);
    }

    function drawZoom() {
        var cv = $('id_h264_zoom_canvas');
        var sel = selectedMb();
        if (!cv || !state.source || !sel) return;
        var ctx = cv.getContext('2d');
        var cell = cv.width / MB_SIZE;
        var rgba = state.source.rgba;
        for (var y = 0; y < MB_SIZE; y++) {
            for (var x = 0; x < MB_SIZE; x++) {
                var px = sel.x * MB_SIZE + x, py = sel.y * MB_SIZE + y;
                var i = (py * TARGET_SIZE + px) * 4;
                ctx.fillStyle = 'rgb(' + rgba[i] + ',' + rgba[i + 1] + ',' + rgba[i + 2] + ')';
                ctx.fillRect(x * cell, y * cell, cell, cell);
            }
        }
        ctx.strokeStyle = 'rgba(0,0,0,0.12)';
        ctx.lineWidth = 1;
        for (var g = 1; g < MB_SIZE; g++) {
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
        var el = $('id_h264_sel_hint');
        if (!el) return;
        var sel = selectedMb();
        el.textContent = sel ? '宏块 (' + sel.x + ', ' + sel.y + ') · 像素 (' + (sel.x * MB_SIZE) + ', ' + (sel.y * MB_SIZE) + ')' : '—';
    }

    function drawPreviews() {
        drawSourcePreview();
        var rc = $('id_h264_dec_canvas');
        if (rc && state.reconCanvas) {
            var ctx = rc.getContext('2d');
            ctx.clearRect(0, 0, rc.width, rc.height);
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(state.reconCanvas, 0, 0, rc.width, rc.height);
        }
        var metric = $('id_h264_metric');
        if (metric && state.lastResult) {
            var psnr = calcPsnr(state.source.rgba, state.lastResult.recon.rgba);
            metric.textContent = 'PSNR ' + psnr.toFixed(2) + ' dB · ' +
                (state.lastResult.bytes.length / 1024).toFixed(1) + ' KB';
        }
        drawZoom();
        updateSelHint();
    }

    // ───────────────────────── 教学图表 ─────────────────────────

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

    // n×n 热力图：mode = gray | signed | error
    function drawHeatmap(canvas, values, n, mode, showValues) {
        var ctx = canvas.getContext('2d');
        var cell = canvas.width / n;
        var maxAbs = 1;
        for (var i = 0; i < n * n; i++) {
            var a = Math.abs(values[i]);
            if (a > maxAbs) maxAbs = a;
        }
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        for (var y = 0; y < n; y++) {
            for (var x = 0; x < n; x++) {
                var v = values[y * n + x];
                var r, g, b, txt;
                if (mode === 'gray') {
                    var gv = clamp(Math.round(v), 0, 255);
                    r = g = b = gv;
                    txt = gv > 140 ? '#1d2129' : '#ffffff';
                } else if (mode === 'error') {
                    var t2 = Math.min(1, Math.abs(v) / maxAbs);
                    r = Math.round(255 * t2 + 245 * (1 - t2));
                    g = Math.round(90 * t2 + 245 * (1 - t2));
                    b = Math.round(90 * t2 + 245 * (1 - t2));
                    txt = t2 > 0.55 ? '#ffffff' : '#1d2129';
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
                ctx.strokeStyle = 'rgba(0,0,0,0.10)';
                ctx.strokeRect(x * cell + 0.5, y * cell + 0.5, cell - 1, cell - 1);
                if (showValues && cell >= 26) {
                    ctx.fillStyle = txt;
                    ctx.font = (cell >= 36 ? 11 : 9) + 'px Menlo, monospace';
                    ctx.textAlign = 'center';
                    ctx.textBaseline = 'middle';
                    ctx.fillText(String(Math.round(v)), x * cell + cell / 2, y * cell + cell / 2);
                }
            }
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
            lines.push(('0000' + i.toString(16)).slice(-4) + '  ' + parts.join(' '));
        }
        if (bytes.length > limit) lines.push('… 共 ' + bytes.length + ' 字节');
        return lines.join('\n');
    }

    function scanNals(bytes) {
        var nals = [];
        var i = 0, len = bytes.length;
        while (i + 3 < len) {
            if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 1) {
                var start = i + 3;
                var header = bytes[start];
                var type = header & 31;
                var j = start + 1;
                while (j + 2 < len && !(bytes[j] === 0 && bytes[j + 1] === 0 && bytes[j + 2] === 1)) j++;
                nals.push({ offset: i, type: type, start: start, end: j });
                i = j;
            } else if (bytes[i] === 0 && bytes[i + 1] === 0 && bytes[i + 2] === 0 && bytes[i + 3] === 1) {
                var start2 = i + 4;
                var header2 = bytes[start2];
                var type2 = header2 & 31;
                var j2 = start2 + 1;
                while (j2 + 3 < len && !(bytes[j2] === 0 && bytes[j2 + 1] === 0 && (bytes[j2 + 2] === 1 || (bytes[j2 + 2] === 0 && bytes[j2 + 3] === 1)))) j2++;
                nals.push({ offset: i, type: type2, start: start2, end: j2 });
                i = j2;
            } else {
                i++;
            }
        }
        return nals;
    }

    function title(text, sub) {
        return '<h4>' + text + (sub ? ' <span class="codec-sub">' + sub + '</span>' : '') + '</h4>';
    }
    function formula(text) { return '<div class="codec-formula">' + text + '</div>'; }
    function matrixBox(caption, canvasId, width, height) {
        return '<div class="codec-matrix-box">' +
            '<div class="codec-matrix-cap">' + caption + '</div>' +
            '<canvas id="' + canvasId + '" width="' + width + '" height="' + height + '"></canvas>' +
            '</div>';
    }

    function getMbPixels(rgba, mbX, mbY) {
        var out = new Int32Array(256);
        for (var y = 0; y < MB_SIZE; y++) {
            for (var x = 0; x < MB_SIZE; x++) {
                var i = ((mbY * MB_SIZE + y) * TARGET_SIZE + mbX * MB_SIZE + x) * 4;
                out[y * MB_SIZE + x] = Math.round(0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2]);
            }
        }
        return out;
    }

    function modeName(m) {
        return ['垂直 Vertical', '水平 Horizontal', 'DC', '平面 Plane'][m] || ('模式 ' + m);
    }

    // ───────────────────────── 各阶段详情 ─────────────────────────

    function renderStage() {
        var box = $('id_h264_detail');
        if (!box) return;
        if (!state.lastResult || !state.lastResult.trace) {
            box.innerHTML = '<div class="codec-empty">点击上方「抓取左窗口 → 编码并保存 H.264」，开始逐步观察 H.264 编码流水线。</div>';
            return;
        }

        var res = state.lastResult;
        var tr = res.trace;
        var planes = res.planes;
        var st = STAGES[state.stage].key;

        if (st === 'source') {
            var pix = getMbPixels(state.source.rgba, tr.mbX, tr.mbY);
            box.innerHTML =
                title('① 原始画面 → 8bit YUV 采样') +
                '<p>和 JPEG 一样，H.264 先把 RGB 转成亮度/色度；不同之处是它以 <b>16×16 宏块</b> 为单位，' +
                '并在宏块内部做帧内预测、4×4 整数变换和 CAVLC 熵编码。</p>' +
                formula('原始 RGB：720 × 720 × 3 = 1,555,200 字节<br>' +
                    'YUV 4:2:0：Y 518,400 + Cb 129,600 + Cr 129,600 = 777,600 字节') +
                '<p>当前剖析宏块：(' + tr.mbX + ', ' + tr.mbY + ')，像素位置 (' + (tr.mbX * 16) + ', ' + (tr.mbY * 16) + ')。' +
                '下面是它的 16×16 亮度采样：</p>' +
                matrixBox('16×16 亮度块（点击左侧画面可切换宏块）', 'id_h264_stage_mb', 360, 360) +
                '<p class="codec-note">一个宏块 = 16×16 亮度 + 8×8 Cb + 8×8 Cr，后续所有工具都以它为处理单元。</p>';
            drawHeatmap($('id_h264_stage_mb'), pix, 16, 'gray', false);
            return;
        }

        if (st === 'yuv') {
            box.innerHTML =
                title('② 色彩空间：YUV 4:2:0') +
                '<p>人眼对亮度更敏感，所以 Y 保留全分辨率，Cb/Cr 每 2×2 取平均，面积降为 1/4。' +
                'H.264 的采样格式写作 4:2:0，编码时以宏块为单位读取这三种平面。</p>' +
                formula('Y  = 0.299R + 0.587G + 0.114B<br>' +
                    'Cb = −0.168736R − 0.331264G + 0.5B + 128<br>' +
                    'Cr = 0.5R − 0.418688G − 0.081312B + 128') +
                '<div class="codec-matrix-row">' +
                matrixBox('Y ' + planes.yw + '×' + planes.yh, 'id_h264_y', 200, 200) +
                matrixBox('Cb ' + planes.cw + '×' + planes.ch, 'id_h264_cb', 200, 200) +
                matrixBox('Cr ' + planes.cw + '×' + planes.ch, 'id_h264_cr', 200, 200) +
                '</div>';
            drawPlaneGray($('id_h264_y'), planes.y, planes.yw, planes.yh);
            drawPlaneGray($('id_h264_cb'), planes.cb, planes.cw, planes.ch);
            drawPlaneGray($('id_h264_cr'), planes.cr, planes.cw, planes.ch);
            return;
        }

        if (st === 'mb') {
            box.innerHTML =
                title('③ 16×16 宏块划分') +
                '<p>720×720 被切成 45×45 = 2,025 个宏块。每个宏块包含 16 个亮度 4×4 块、' +
                '4 个 Cb 4×4 块和 4 个 Cr 4×4 块，正好覆盖 16×16 亮度 + 8×8 色度。</p>' +
                formula('宏块数 = (720 / 16) × (720 / 16) = 45 × 45 = 2,025<br>' +
                    '每个宏块亮度样本 256，色度样本 64 + 64') +
                matrixBox('宏块网格（16×16 像素一格，红框为当前宏块）', 'id_h264_stage_grid', 360, 360) +
                '<p class="codec-note">点击左侧原图任意位置，可以切换到对应的宏块；右侧所有阶段都会同步刷新。</p>';
            var cv = $('id_h264_stage_grid');
            var ctx = cv.getContext('2d');
            ctx.imageSmoothingEnabled = true;
            ctx.drawImage(state.sourceCanvas, 0, 0, cv.width, cv.height);
            var scale = cv.width / TARGET_SIZE;
            ctx.save();
            ctx.strokeStyle = 'rgba(255,255,255,0.28)';
            ctx.lineWidth = 0.5;
            var stepPx = MB_SIZE * scale;
            for (var gx = 0; gx <= 45; gx++) {
                ctx.beginPath();
                ctx.moveTo(gx * stepPx + 0.5, 0); ctx.lineTo(gx * stepPx + 0.5, cv.height);
                ctx.stroke();
                ctx.beginPath();
                ctx.moveTo(0, gx * stepPx + 0.5); ctx.lineTo(cv.width, gx * stepPx + 0.5);
                ctx.stroke();
            }
            ctx.restore();
            drawMbMarker(ctx, tr.mbX, tr.mbY, scale, '#ff3b30', true);
            return;
        }

        if (st === 'intra') {
            var pred = tr.predY || new Int32Array(256);
            var orig = getMbPixels(state.source.rgba, tr.mbX, tr.mbY);
            var residualAbs = new Int32Array(256);
            for (var i2 = 0; i2 < 256; i2++) residualAbs[i2] = clamp(Math.abs(orig[i2] - pred[i2]) * 4, 0, 255);
            box.innerHTML =
                title('④ 帧内预测：用邻居猜当前宏块') +
                '<p>H.264 不直接编码像素，而是先用已重建的左边/上边像素预测当前宏块，只编码「预测误差」。' +
                '亮度 Intra16x16 有 4 种模式，编码器用 SAD 选最小误差的一种；色度 8×8 同理。</p>' +
                formula('预测模式：垂直 / 水平 / DC（邻居平均） / 平面<br>' +
                    '当前亮度模式：<b>' + modeName(tr.predModeLuma) + '</b>，色度模式：<b>' + modeName(tr.predModeChroma) + '</b><br>' +
                    '残差 = 原始 − 预测') +
                '<div class="codec-matrix-row">' +
                matrixBox('原始 16×16', 'id_h264_intra_orig', 260, 260) +
                matrixBox('帧内预测值', 'id_h264_intra_pred', 260, 260) +
                matrixBox('残差（放大 4×）', 'id_h264_intra_res', 260, 260) +
                '</div>' +
                '<p class="codec-note">预测越准，残差越接近 0，后面的变换/量化/熵编码就越省比特——这就是帧内预测的价值。</p>';
            drawHeatmap($('id_h264_intra_orig'), orig, 16, 'gray', false);
            drawHeatmap($('id_h264_intra_pred'), pred, 16, 'gray', false);
            drawHeatmap($('id_h264_intra_res'), residualAbs, 16, 'error', false);
            return;
        }

        if (st === 'transform') {
            var blocks = tr.blocks || [];
            var bestB = blocks[0], bestE = -1;
            for (var bi = 0; bi < blocks.length; bi++) {
                var e = 0;
                for (var k = 0; k < 16; k++) e += Math.abs(blocks[bi].coeff ? blocks[bi].coeff[k] : 0);
                if (e > bestE) { bestE = e; bestB = blocks[bi]; }
            }
            var quant = bestB && bestB.quant ? bestB.quant : new Int32Array(16);
            var coeff = bestB && bestB.coeff ? bestB.coeff : new Int32Array(16);
            var origB = bestB && bestB.original ? bestB.original : new Int32Array(16);
            var zz = bestB && bestB.zigzag ? bestB.zigzag : new Int32Array(16);
            var chips = '';
            for (var z = 0; z < 16; z++) {
                chips += '<span class="codec-chip' + (zz[z] !== 0 ? ' nz' : '') + '">' + zz[z] + '</span>';
            }
            box.innerHTML =
                title('⑤ 4×4 整数变换 + 量化') +
                '<p>H.264 使用可在整数上精确计算的 4×4 变换（近似 DCT）。变换后除以 QP 对应的量化步长，' +
                '大量高频系数变成 0。这里展示当前宏块中能量最大的一个 4×4 亮度块。</p>' +
                formula('QP = ' + res.qp + '（滑块可调）<br>' +
                    '前向变换 → 量化 → ZigZag 扫描（4×4 顺序）<br>' +
                    '整个宏块的量化零系数比例：' + ((res.stats.zeroRatio || 0) * 100).toFixed(1) + '%') +
                '<div class="codec-matrix-row">' +
                matrixBox('残差 4×4', 'id_h264_tr_res', 240, 240) +
                matrixBox('变换系数', 'id_h264_tr_coef', 240, 240) +
                matrixBox('量化系数', 'id_h264_tr_q', 240, 240) +
                '</div>' +
                '<p>ZigZag 后的 16 个量化系数（蓝色为非零）：</p>' +
                '<div class="codec-chips">' + chips + '</div>' +
                '<p class="codec-note">H.264 的变换/量化是整数运算，解码端可以逐位复现；QP 越大，量化越粗、码率越低。</p>';
            drawHeatmap($('id_h264_tr_res'), origB, 4, 'signed', true);
            drawHeatmap($('id_h264_tr_coef'), coeff, 4, 'signed', true);
            drawHeatmap($('id_h264_tr_q'), quant, 4, 'signed', true);
            return;
        }

        if (st === 'cavlc') {
            var toks = (tr.cavlc && tr.cavlc.tokens) ? tr.cavlc.tokens : [];
            var rows = '';
            for (var ti = 0; ti < Math.min(toks.length, 20); ti++) {
                var tk = toks[ti];
                rows += '<tr><td>' + (ti + 1) + '</td><td>' + (tk.kind || '') + '</td><td>' +
                    (tk.symbol != null ? String(tk.symbol) : '') + '</td><td>' +
                    (tk.codeLen != null ? tk.codeLen : '') + '</td><td>' +
                    (tk.value != null ? tk.value : '') + '</td></tr>';
            }
            if (toks.length > 20) rows += '<tr><td colspan="5">… 其余 ' + (toks.length - 20) + ' 个符号已省略</td></tr>';
            box.innerHTML =
                title('⑥ CAVLC 熵编码：把系数变成比特') +
                '<p>H.264 Baseline 使用 CAVLC（上下文自适应变长编码）。它先写总系数个数和拖尾 1 的个数，' +
                '再写每个非零系数的幅值，最后用 total_zeros / run_before 描述 0 的位置。' +
                '上下文 nC 由左边和上边块的系数数量决定，所以同一个符号在不同位置码长不同。</p>' +
                formula('coeff_token → level 前缀/后缀 → total_zeros → run_before<br>' +
                    '当前宏块熵编码位长：' + ((tr.bitEnd || 0) - (tr.bitStart || 0)).toLocaleString() + ' bit') +
                '<table class="codec-tokens"><thead><tr><th>#</th><th>类型</th><th>符号</th><th>码长</th><th>幅值</th></tr></thead><tbody>' +
                (rows || '<tr><td colspan="5">（本块没有可展示的符号）</td></tr>') +
                '</tbody></table>' +
                '<p>整帧输出 <b>' + res.bytes.length.toLocaleString() + '</b> 字节。前缀码与上下文相关，' +
                '是 CAVLC 比固定 Huffman 更高效的原因。</p>';
            return;
        }

        if (st === 'nal') {
            var nals = scanNals(res.bytes);
            var names = { 5: 'IDR 切片', 7: 'SPS 序列参数集', 8: 'PPS 图像参数集', 1: '非 IDR 切片' };
            var rows2 = '';
            for (var ni = 0; ni < nals.length; ni++) {
                var nl = nals[ni];
                rows2 += '<tr><td>' + ni + '</td><td>' + (names[nl.type] || ('type ' + nl.type)) + '</td><td>' +
                    (nl.end - nl.start) + '</td></tr>';
            }
            box.innerHTML =
                title('⑦ NAL 封装：SPS / PPS / IDR') +
                '<p>编码后的数据不是裸比特流，而是被拆成 NAL 单元，每个单元前加 4 字节起始码 <code>00 00 00 01</code>。' +
                '播放器先读 SPS/PPS 了解分辨率、profile、量化参数，再读 IDR 切片还原图像。' +
                '如果数据里出现 <code>00 00 01</code>，编码器会插入 <code>0x03</code> 做转义（emulation prevention）。</p>' +
                '<table class="codec-tokens"><thead><tr><th>#</th><th>NAL 类型</th><th>字节数</th></tr></thead><tbody>' +
                rows2 + '</tbody></table>' +
                formula('文件总大小：' + res.bytes.length.toLocaleString() + ' 字节<br>' +
                    '起始码：00 00 00 01（Annex-B）') +
                '<pre class="codec-hex">' + hexDump(res.bytes, 224) + '</pre>' +
                '<p class="codec-note">可以直接把下载的 .h264 拖进 VLC / ffplay / PotPlayer 播放。</p>';
            return;
        }

        if (st === 'decode') {
            var psnr = calcPsnr(state.source.rgba, res.recon.rgba);
            var raw = TARGET_SIZE * TARGET_SIZE * 3;
            var reconMb = new Int32Array(256);
            for (var ry = 0; ry < 16; ry++) {
                for (var rx = 0; rx < 16; rx++) {
                    var idx = (ry * 16 + rx) * 4;
                    reconMb[ry * 16 + rx] = Math.round(
                        0.299 * res.recon.rgba[((tr.mbY * 16 + ry) * TARGET_SIZE + tr.mbX * 16 + rx) * 4] +
                        0.587 * res.recon.rgba[((tr.mbY * 16 + ry) * TARGET_SIZE + tr.mbX * 16 + rx) * 4 + 1] +
                        0.114 * res.recon.rgba[((tr.mbY * 16 + ry) * TARGET_SIZE + tr.mbX * 16 + rx) * 4 + 2]
                    );
                }
            }
            box.innerHTML =
                title('⑧ 解码重建：逆运算') +
                '<p>解码是编码的逆过程：CAVLC 解码 → 反量化 → 反向 4×4 变换 → 加上帧内预测 → 得到重建宏块。' +
                '本教学 Demo 为聚焦变换/量化，关闭了去块滤波（disable_deblocking_filter_idc=1），' +
                '所以边界会比真实播放器略硬一点。</p>' +
                formula('① CAVLC 解码 → 量化系数<br>② 反量化 × 量化步长<br>③ 反向 4×4 整数变换<br>' +
                    '④ 加回帧内预测值<br>⑤ 得到重建图像（可选去块滤波）') +
                '<div class="codec-metric">' +
                '<span>PSNR <b>' + psnr.toFixed(2) + ' dB</b></span>' +
                '<span>文件 <b>' + (res.bytes.length / 1024).toFixed(1) + ' KB</b></span>' +
                '<span>压缩比 <b>' + (raw / res.bytes.length).toFixed(1) + '×</b></span>' +
                '<span>每像素 <b>' + (res.bytes.length * 8 / (TARGET_SIZE * TARGET_SIZE)).toFixed(3) + ' bpp</b></span>' +
                '</div>' +
                '<div class="codec-matrix-row">' +
                matrixBox('整帧解码重建', 'id_h264_dec_full', 320, 320) +
                matrixBox('当前宏块重建', 'id_h264_dec_mb', 260, 260) +
                '</div>' +
                '<p class="codec-note">PSNR 越高越接近原图。H.264 的误差来自量化，' +
                '可通过调低 QP 提升画质；调高 QP 则文件更小。</p>';
            var dcv = $('id_h264_dec_full');
            var dctx = dcv.getContext('2d');
            dctx.imageSmoothingEnabled = true;
            dctx.drawImage(state.reconCanvas, 0, 0, dcv.width, dcv.height);
            drawHeatmap($('id_h264_dec_mb'), reconMb, 16, 'gray', false);
            return;
        }
    }

    // ───────────────────────── 对外接口 ─────────────────────────

    App.H264Codec = {
        onEnter: function () {
            ensureInit();
            state.entered = true;
            if (state.enterTimer) clearTimeout(state.enterTimer);
            state.enterTimer = setTimeout(function () {
                state.enterTimer = null;
                if (state.entered) requestCapture(function () { doEncode(false); });
            }, 450);
        },

        onLeave: function () {
            state.entered = false;
            window.mPendingCodecCapture = null;
            if (state.enterTimer) {
                clearTimeout(state.enterTimer);
                state.enterTimer = null;
            }
        },

        captureAndEncode: function (download) {
            ensureInit();
            if (state.enterTimer) {
                clearTimeout(state.enterTimer);
                state.enterTimer = null;
            }
            requestCapture(function () { doEncode(download !== false); });
        },

        reencode: reencode
    };
})();
