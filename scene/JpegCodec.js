/*
 * JpegCodec.js —— 纯前端基线(Baseline) JPEG 编解码器（教学实现）
 *
 * 参考 https://github.com/serge-rgb/TinyJPEG 的「最小 JPEG 编码器」思路：
 * 不依赖任何库，把一张 RGBA 位图按 JPEG 标准流程压缩成 .jpg 字节流，并提供一个
 * 只针对本编码器输出的基线解码器，用于课堂上把「编码 → 解码」的每一步都摊开看。
 *
 * 编码流程（与 JPEG 标准 / TinyJPEG 一致）：
 *   RGB → YCbCr → (可选 4:2:0 色度下采样) → 8×8 分块 → 电平搬移(-128)
 *   → 正向 DCT → 量化 → ZigZag 扫描 → DC 差分 + AC 游程/尺寸
 *   → 标准 Huffman 表熵编码 → 拼装 JFIF 头 → .jpg 字节流
 *
 * 解码流程（编码的逆过程）：
 *   JPEG 字节流 → 解析标记段(DQT/SOF0/DHT/SOS) → Huffman 解码
 *   → 反量化 → 反向 DCT → 上采样色度 → YCbCr → RGB
 *
 * 说明：
 *  - 仅实现 Baseline Sequential（SOF0），灰度/彩色、4:4:4 与 4:2:0；
 *  - 使用 JPEG 标准推荐的量化表与标准 Huffman 表，因此生成的文件可被浏览器/看图软件识别；
 *  - 解码器覆盖本编码器产生的子集（非任意 JPEG 全兼容），足够教学闭环。
 */
(function (root) {
    'use strict';

    // ── 标准 ZigZag 扫描顺序（下标为自然顺序 8×8 的行优先索引） ──
    var ZIGZAG = new Int32Array([
        0, 1, 8, 16, 9, 2, 3, 10,
        17, 24, 32, 25, 18, 11, 4, 5,
        12, 19, 26, 33, 40, 48, 41, 34,
        27, 20, 13, 6, 7, 14, 21, 28,
        35, 42, 49, 56, 57, 50, 43, 36,
        29, 22, 15, 23, 30, 37, 44, 51,
        58, 59, 52, 45, 38, 31, 39, 46,
        53, 60, 61, 54, 47, 55, 62, 63
    ]);

    // ── JPEG 标准亮度量化表（自然顺序） ──
    var STD_LUM_QUANT = new Int32Array([
        16, 11, 10, 16, 24, 40, 51, 61,
        12, 12, 14, 19, 26, 58, 60, 55,
        14, 13, 16, 24, 40, 57, 69, 56,
        14, 17, 22, 29, 51, 87, 80, 62,
        18, 22, 37, 56, 68, 109, 103, 77,
        24, 35, 55, 64, 81, 104, 113, 92,
        49, 64, 78, 87, 103, 121, 120, 101,
        72, 92, 95, 98, 112, 100, 103, 99
    ]);

    // ── JPEG 标准色度量化表（自然顺序） ──
    var STD_CHR_QUANT = new Int32Array([
        17, 18, 24, 47, 99, 99, 99, 99,
        18, 21, 26, 66, 99, 99, 99, 99,
        24, 26, 56, 99, 99, 99, 99, 99,
        47, 66, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99,
        99, 99, 99, 99, 99, 99, 99, 99
    ]);

    // ── 标准 Huffman 表（JPEG Annex K） ──
    var DC_LUM_BITS = [0, 1, 5, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0, 0, 0];
    var DC_LUM_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    var DC_CHR_BITS = [0, 3, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, 0, 0, 0, 0];
    var DC_CHR_VALS = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    var AC_LUM_BITS = [0, 2, 1, 3, 3, 2, 4, 3, 5, 5, 4, 4, 0, 0, 1, 0x7d];
    var AC_LUM_VALS = [
        0x01, 0x02, 0x03, 0x00, 0x04, 0x11, 0x05, 0x12,
        0x21, 0x31, 0x41, 0x06, 0x13, 0x51, 0x61, 0x07,
        0x22, 0x71, 0x14, 0x32, 0x81, 0x91, 0xa1, 0x08,
        0x23, 0x42, 0xb1, 0xc1, 0x15, 0x52, 0xd1, 0xf0,
        0x24, 0x33, 0x62, 0x72, 0x82, 0x09, 0x0a, 0x16,
        0x17, 0x18, 0x19, 0x1a, 0x25, 0x26, 0x27, 0x28,
        0x29, 0x2a, 0x34, 0x35, 0x36, 0x37, 0x38, 0x39,
        0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x49,
        0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58, 0x59,
        0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68, 0x69,
        0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78, 0x79,
        0x7a, 0x83, 0x84, 0x85, 0x86, 0x87, 0x88, 0x89,
        0x8a, 0x92, 0x93, 0x94, 0x95, 0x96, 0x97, 0x98,
        0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5, 0xa6, 0xa7,
        0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6,
        0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3, 0xc4, 0xc5,
        0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2, 0xd3, 0xd4,
        0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda, 0xe1, 0xe2,
        0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9, 0xea,
        0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
        0xf9, 0xfa
    ];
    var AC_CHR_BITS = [0, 2, 1, 2, 4, 4, 3, 4, 7, 5, 4, 4, 0, 1, 2, 0x77];
    var AC_CHR_VALS = [
        0x00, 0x01, 0x02, 0x03, 0x11, 0x04, 0x05, 0x21,
        0x31, 0x06, 0x12, 0x41, 0x51, 0x07, 0x61, 0x71,
        0x13, 0x22, 0x32, 0x81, 0x08, 0x14, 0x42, 0x91,
        0xa1, 0xb1, 0xc1, 0x09, 0x23, 0x33, 0x52, 0xf0,
        0x15, 0x62, 0x72, 0xd1, 0x0a, 0x16, 0x24, 0x34,
        0xe1, 0x25, 0xf1, 0x17, 0x18, 0x19, 0x1a, 0x26,
        0x27, 0x28, 0x29, 0x2a, 0x35, 0x36, 0x37, 0x38,
        0x39, 0x3a, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48,
        0x49, 0x4a, 0x53, 0x54, 0x55, 0x56, 0x57, 0x58,
        0x59, 0x5a, 0x63, 0x64, 0x65, 0x66, 0x67, 0x68,
        0x69, 0x6a, 0x73, 0x74, 0x75, 0x76, 0x77, 0x78,
        0x79, 0x7a, 0x82, 0x83, 0x84, 0x85, 0x86, 0x87,
        0x88, 0x89, 0x8a, 0x92, 0x93, 0x94, 0x95, 0x96,
        0x97, 0x98, 0x99, 0x9a, 0xa2, 0xa3, 0xa4, 0xa5,
        0xa6, 0xa7, 0xa8, 0xa9, 0xaa, 0xb2, 0xb3, 0xb4,
        0xb5, 0xb6, 0xb7, 0xb8, 0xb9, 0xba, 0xc2, 0xc3,
        0xc4, 0xc5, 0xc6, 0xc7, 0xc8, 0xc9, 0xca, 0xd2,
        0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd8, 0xd9, 0xda,
        0xe2, 0xe3, 0xe4, 0xe5, 0xe6, 0xe7, 0xe8, 0xe9,
        0xea, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8,
        0xf9, 0xfa
    ];

    // ── DCT 余弦表：COS[u][x] = cos((2x+1)uπ/16) * (u==0 ? 1/√2 : 1) ──
    var DCT_COS = (function () {
        var t = [];
        for (var u = 0; u < 8; u++) {
            t[u] = new Float64Array(8);
            for (var x = 0; x < 8; x++) {
                t[u][x] = Math.cos((2 * x + 1) * u * Math.PI / 16) * (u === 0 ? Math.SQRT1_2 : 1);
            }
        }
        return t;
    })();

    var FDCT_TMP = new Float64Array(64);
    var IDCT_TMP = new Float64Array(64);

    // 正向 DCT：输入已做电平搬移的 8×8（行优先），输出自然顺序系数
    function fdct(block, out) {
        var tmp = FDCT_TMP;
        for (var y = 0; y < 8; y++) {
            for (var u = 0; u < 8; u++) {
                var s = 0;
                for (var x = 0; x < 8; x++) s += block[y * 8 + x] * DCT_COS[u][x];
                tmp[y * 8 + u] = s * 0.5;
            }
        }
        for (var u2 = 0; u2 < 8; u2++) {
            for (var v = 0; v < 8; v++) {
                var s2 = 0;
                for (var y2 = 0; y2 < 8; y2++) s2 += tmp[y2 * 8 + u2] * DCT_COS[v][y2];
                out[v * 8 + u2] = s2 * 0.5;
            }
        }
    }

    // 反向 DCT：输入自然顺序系数，输出 8×8 空域值（未加 128）
    function idct(coeff, out) {
        var tmp = IDCT_TMP;
        for (var u = 0; u < 8; u++) {
            for (var y = 0; y < 8; y++) {
                var s = 0;
                for (var v = 0; v < 8; v++) s += coeff[v * 8 + u] * DCT_COS[v][y];
                tmp[y * 8 + u] = s * 0.5;
            }
        }
        for (var y2 = 0; y2 < 8; y2++) {
            for (var x = 0; x < 8; x++) {
                var s2 = 0;
                for (var u2 = 0; u2 < 8; u2++) s2 += tmp[y2 * 8 + u2] * DCT_COS[u2][x];
                out[y2 * 8 + x] = s2 * 0.5;
            }
        }
    }

    function clamp8(v) {
        return v < 0 ? 0 : (v > 255 ? 255 : (v + 0.5) | 0);
    }

    // 质量 → 量化表（IJG 经典缩放公式）
    function scaleQuantTable(base, quality) {
        quality = Math.max(1, Math.min(100, quality | 0));
        var scale = quality < 50 ? (5000 / quality) : (200 - quality * 2);
        var t = new Int32Array(64);
        for (var i = 0; i < 64; i++) {
            var v = Math.floor((base[i] * scale + 50) / 100);
            t[i] = Math.max(1, Math.min(255, v));
        }
        return t;
    }

    // 由「每个码长的码字数量 + 符号表」生成编码用的码字/码长表
    function buildEncodeTable(bits, vals) {
        var codes = new Int32Array(256);
        var sizes = new Int32Array(256);
        var code = 0, k = 0;
        for (var len = 1; len <= 16; len++) {
            for (var i = 0; i < bits[len - 1]; i++) {
                codes[vals[k]] = code;
                sizes[vals[k]] = len;
                code++;
                k++;
            }
            code <<= 1;
        }
        return { codes: codes, sizes: sizes };
    }

    // 解码表：perLen[len][code] = symbol
    function buildDecodeTable(bits, vals) {
        var perLen = [];
        for (var i = 0; i <= 16; i++) perLen[i] = {};
        var code = 0, k = 0;
        for (var len = 1; len <= 16; len++) {
            for (var j = 0; j < bits[len - 1]; j++) {
                perLen[len][code] = vals[k];
                code++;
                k++;
            }
            code <<= 1;
        }
        return perLen;
    }

    var DC_LUM_ENC = buildEncodeTable(DC_LUM_BITS, DC_LUM_VALS);
    var AC_LUM_ENC = buildEncodeTable(AC_LUM_BITS, AC_LUM_VALS);
    var DC_CHR_ENC = buildEncodeTable(DC_CHR_BITS, DC_CHR_VALS);
    var AC_CHR_ENC = buildEncodeTable(AC_CHR_BITS, AC_CHR_VALS);

    // 位写入器：按 MSB 先行，遇到 0xFF 自动插入 0x00（字节填充）
    function BitWriter() {
        this.bytes = [];
        this.buf = 0;
        this.cnt = 0;
        this.bitCount = 0;
    }
    BitWriter.prototype.writeBit = function (b) {
        this.buf = (this.buf << 1) | (b & 1);
        this.cnt++;
        this.bitCount++;
        if (this.cnt === 8) {
            this._emit(this.buf);
            this.buf = 0;
            this.cnt = 0;
        }
    };
    BitWriter.prototype.writeBits = function (value, n) {
        for (var i = n - 1; i >= 0; i--) this.writeBit((value >> i) & 1);
    };
    BitWriter.prototype._emit = function (b) {
        this.bytes.push(b & 255);
        if ((b & 255) === 0xFF) this.bytes.push(0x00);
    };
    BitWriter.prototype.flush = function () {
        while (this.cnt !== 0) this.writeBit(1); // 末尾补 1
    };

    // 位读取器：跳过 0xFF00 填充，遇到真正的标记则置 marker
    function BitReader(bytes, start) {
        this.bytes = bytes;
        this.pos = start;
        this.buf = 0;
        this.cnt = 0;
        this.marker = false;
    }
    BitReader.prototype.readBit = function () {
        if (this.cnt === 0) {
            if (this.pos >= this.bytes.length) { this.marker = true; return 0; }
            var b = this.bytes[this.pos++];
            if (b === 0xFF) {
                var n = this.bytes[this.pos];
                if (n === 0x00) {
                    this.pos++;
                } else {
                    this.marker = true;
                    return 0;
                }
            }
            this.buf = b;
            this.cnt = 8;
        }
        this.cnt--;
        return (this.buf >> this.cnt) & 1;
    };
    BitReader.prototype.readBits = function (n) {
        var v = 0;
        for (var i = 0; i < n; i++) v = (v << 1) | this.readBit();
        return v;
    };

    function decodeHuff(br, table) {
        var code = 0;
        for (var len = 1; len <= 16; len++) {
            code = (code << 1) | br.readBit();
            var sym = table[len][code];
            if (sym !== undefined) return sym;
        }
        throw new Error('非法 Huffman 码');
    }

    // 位宽
    function magnitude(v) {
        if (v < 0) v = -v;
        var n = 0;
        while (v) { n++; v >>= 1; }
        return n;
    }

    // 接收并符号扩展（JPEG 的 "EXTEND"）
    function receiveExtend(br, n) {
        if (n === 0) return 0;
        var v = br.readBits(n);
        if (v < (1 << (n - 1))) v -= (1 << n) - 1;
        return v;
    }

    // 负数幅值编码：value + (1<<n) - 1
    function amplitudeBits(value, n) {
        return value < 0 ? value + (1 << n) - 1 : value;
    }

    // ── RGB → YCbCr（JPEG 全范围公式） ──
    function rgbToYCbCr(r, g, b) {
        return [
            0.299 * r + 0.587 * g + 0.114 * b,
            -0.168736 * r - 0.331264 * g + 0.5 * b + 128,
            0.5 * r - 0.418688 * g - 0.081312 * b + 128
        ];
    }

    function ycbcrToRgb(y, cb, cr) {
        return [
            y + 1.402 * (cr - 128),
            y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128),
            y + 1.772 * (cb - 128)
        ];
    }

    // ───────────────────────────── 编码 ─────────────────────────────
    /**
     * @param {Uint8ClampedArray|Uint8Array} rgba RGBA 像素，长度 = width*height*4
     * @param {number} width
     * @param {number} height
     * @param {object} opts { quality=80, subsample=true, traceX, traceY }
     * @returns {object} { bytes, width, height, quality, subsample, components, trace, stats }
     */
    function encode(rgba, width, height, opts) {
        opts = opts || {};
        var quality = opts.quality == null ? 80 : Math.max(1, Math.min(100, opts.quality | 0));
        var subsample = opts.subsample !== false;

        // 1) 色彩空间转换：先生成完整分辨率的 Y/Cb/Cr 三个平面
        var npix = width * height;
        var Y = new Uint8Array(npix);
        var CbFull = new Uint8Array(npix);
        var CrFull = new Uint8Array(npix);
        for (var i = 0, p = 0; i < npix; i++, p += 4) {
            var r = rgba[p], g = rgba[p + 1], b = rgba[p + 2];
            var ycc = rgbToYCbCr(r, g, b);
            Y[i] = clamp8(ycc[0]);
            CbFull[i] = clamp8(ycc[1]);
            CrFull[i] = clamp8(ycc[2]);
        }

        // 2) 色度下采样 4:2:0：2×2 取平均，面积降为 1/4
        var cw = width, ch = height;
        var Cb = CbFull, Cr = CrFull;
        if (subsample) {
            cw = Math.ceil(width / 2);
            ch = Math.ceil(height / 2);
            Cb = new Uint8Array(cw * ch);
            Cr = new Uint8Array(cw * ch);
            for (var cy = 0; cy < ch; cy++) {
                for (var cx = 0; cx < cw; cx++) {
                    var sumCb = 0, sumCr = 0, cnt = 0;
                    for (var dy = 0; dy < 2; dy++) {
                        var sy = Math.min(height - 1, cy * 2 + dy);
                        for (var dx = 0; dx < 2; dx++) {
                            var sx = Math.min(width - 1, cx * 2 + dx);
                            var idx = sy * width + sx;
                            sumCb += CbFull[idx];
                            sumCr += CrFull[idx];
                            cnt++;
                        }
                    }
                    Cb[cy * cw + cx] = clamp8(sumCb / cnt);
                    Cr[cy * cw + cx] = clamp8(sumCr / cnt);
                }
            }
        }

        // 3) 量化表 + 分量描述
        var qLum = scaleQuantTable(STD_LUM_QUANT, quality);
        var qChr = scaleQuantTable(STD_CHR_QUANT, quality);

        var hMax = subsample ? 2 : 1;
        var vMax = subsample ? 2 : 1;
        var comps = [
            { id: 1, h: hMax, v: vMax, tq: 0, plane: Y, pw: width, ph: height,
              dcEnc: DC_LUM_ENC, acEnc: AC_LUM_ENC, quant: qLum },
            { id: 2, h: 1, v: 1, tq: 1, plane: Cb, pw: cw, ph: ch,
              dcEnc: DC_CHR_ENC, acEnc: AC_CHR_ENC, quant: qChr },
            { id: 3, h: 1, v: 1, tq: 1, plane: Cr, pw: cw, ph: ch,
              dcEnc: DC_CHR_ENC, acEnc: AC_CHR_ENC, quant: qChr }
        ];

        var mcuW = 8 * hMax, mcuH = 8 * vMax;
        var mcuCols = Math.ceil(width / mcuW);
        var mcuRows = Math.ceil(height / mcuH);

            // 追踪区块：用于课堂剖析某个 8×8 块的每一步中间结果。
        // 未指定时自动挑选「梯度能量最大」的块（通常是战机轮廓等细节最丰富的区域）。
        var autoTrace = (opts.traceX == null || opts.traceY == null);
        var traceX, traceY;
        if (autoTrace) {
            var bestScore = -1;
            traceX = 0; traceY = 0;
            for (var ty = 0; ty <= height - 8; ty += 8) {
                for (var tx = 0; tx <= width - 8; tx += 8) {
                    var score = 0;
                    for (var py2 = 0; py2 < 8; py2++) {
                        var row = (ty + py2) * width + tx;
                        for (var px2 = 0; px2 < 8; px2++) {
                            var v0 = Y[row + px2];
                            score += Math.abs(v0 - Y[row + Math.min(7, px2 + 1)]);
                            score += Math.abs(v0 - Y[Math.min(height - 1, ty + py2 + 1) * width + tx + px2]);
                        }
                    }
                    if (score > bestScore) { bestScore = score; traceX = tx; traceY = ty; }
                }
            }
        } else {
            traceX = Math.floor(opts.traceX / 8) * 8;
            traceY = Math.floor(opts.traceY / 8) * 8;
        }
        traceX = Math.max(0, Math.min(width - 8, traceX));
        traceY = Math.max(0, Math.min(height - 8, traceY));

        var bw = new BitWriter();
        var prevDC = [0, 0, 0];
        var trace = null;
        var zeroCountTotal = 0;
        var blockCount = 0;

        var blockPix = new Float64Array(64);
        var dctCoef = new Float64Array(64);
        var qCoef = new Int32Array(64);

        for (var my = 0; my < mcuRows; my++) {
            for (var mx = 0; mx < mcuCols; mx++) {
                for (var ci = 0; ci < comps.length; ci++) {
                    var c = comps[ci];
                    for (var by = 0; by < c.v; by++) {
                        for (var bx = 0; bx < c.h; bx++) {
                            var blockX = (mx * c.h + bx) * 8;
                            var blockY = (my * c.v + by) * 8;

                            // 取 8×8 像素块（越界按边缘复制），并做 -128 电平搬移
                            for (var yy = 0; yy < 8; yy++) {
                                var sy2 = Math.min(c.ph - 1, blockY + yy);
                                for (var xx = 0; xx < 8; xx++) {
                                    var sx2 = Math.min(c.pw - 1, blockX + xx);
                                    blockPix[yy * 8 + xx] = c.plane[sy2 * c.pw + sx2] - 128;
                                }
                            }

                            // 正向 DCT + 量化
                            fdct(blockPix, dctCoef);
                            for (var k = 0; k < 64; k++) {
                                var q = c.quant[k];
                                var d = dctCoef[k] / q;
                                qCoef[k] = d >= 0 ? Math.floor(d + 0.5) : Math.ceil(d - 0.5);
                                if (qCoef[k] === 0) zeroCountTotal++;
                            }
                            blockCount++;

                            var isTrace = (ci === 0 && blockX === traceX && blockY === traceY);
                            var bitStart = bw.bitCount;
                            var tokens = isTrace ? [] : null;

                            // DC：差分 + 类别 + Huffman + 幅值
                            var diff = qCoef[0] - prevDC[ci];
                            prevDC[ci] = qCoef[0];
                            var dcCat = magnitude(diff);
                            bw.writeBits(c.dcEnc.codes[dcCat], c.dcEnc.sizes[dcCat]);
                            if (dcCat > 0) bw.writeBits(amplitudeBits(diff, dcCat), dcCat);
                            if (isTrace) {
                                tokens.push({
                                    kind: 'DC', value: diff, cat: dcCat, symbol: dcCat,
                                    code: c.dcEnc.codes[dcCat], codeLen: c.dcEnc.sizes[dcCat],
                                    amp: dcCat > 0 ? amplitudeBits(diff, dcCat) : 0
                                });
                            }

                            // AC：游程 + 尺寸
                            var run = 0;
                            for (var z = 1; z < 64; z++) {
                                var zz = ZIGZAG[z];
                                var v = qCoef[zz];
                                if (v === 0) { run++; continue; }
                                while (run > 15) {
                                    var zrl = 0xF0;
                                    bw.writeBits(c.acEnc.codes[zrl], c.acEnc.sizes[zrl]);
                                    if (isTrace) tokens.push({ kind: 'AC', symbol: zrl, run: 15, size: 0,
                                        code: c.acEnc.codes[zrl], codeLen: c.acEnc.sizes[zrl], value: 0, amp: 0 });
                                    run -= 16;
                                }
                                var s = magnitude(v);
                                var sym = (run << 4) | s;
                                bw.writeBits(c.acEnc.codes[sym], c.acEnc.sizes[sym]);
                                bw.writeBits(amplitudeBits(v, s), s);
                                if (isTrace) {
                                    tokens.push({
                                        kind: 'AC', value: v, run: run, size: s, symbol: sym,
                                        code: c.acEnc.codes[sym], codeLen: c.acEnc.sizes[sym],
                                        amp: amplitudeBits(v, s)
                                    });
                                }
                                run = 0;
                            }
                            if (run > 0) {
                                var eob = 0x00;
                                bw.writeBits(c.acEnc.codes[eob], c.acEnc.sizes[eob]);
                                if (isTrace) tokens.push({ kind: 'EOB', symbol: eob, run: 0, size: 0,
                                    code: c.acEnc.codes[eob], codeLen: c.acEnc.sizes[eob], value: 0, amp: 0 });
                            }

                            if (isTrace) {
                                var zig = new Int32Array(64);
                                for (var z2 = 0; z2 < 64; z2++) zig[z2] = qCoef[ZIGZAG[z2]];
                                var pixels = new Int32Array(64);
                                var dctInt = new Int32Array(64);
                                for (var k2 = 0; k2 < 64; k2++) {
                                    pixels[k2] = Math.round(blockPix[k2] + 128);
                                    dctInt[k2] = Math.round(dctCoef[k2]);
                                }
                                var qcNatural = new Int32Array(64);
                                qcNatural.set(qCoef);
                                trace = {
                                    component: ci,
                                    blockX: blockX,
                                    blockY: blockY,
                                    pixels: pixels,
                                    dct: dctInt,
                                    quantTable: new Int32Array(c.quant),
                                    quantized: qcNatural,
                                    zigzag: zig,
                                    tokens: tokens,
                                    bitStart: bitStart,
                                    bitEnd: bw.bitCount,
                                    zeroCount: (function () {
                                        var n = 0;
                                        for (var kk = 0; kk < 64; kk++) if (qCoef[kk] === 0) n++;
                                        return n;
                                    })()
                                };
                            }
                        }
                    }
                }
            }
        }
        bw.flush();

        // 4) 拼装 JPEG 文件：SOI + APP0 + DQT + SOF0 + DHT + SOS + 熵数据 + EOI
        var out = [];
        function wByte(v) { out.push(v & 255); }
        function wWord(v) { out.push((v >> 8) & 255, v & 255); }

        wByte(0xFF); wByte(0xD8); // SOI

        // APP0/JFIF
        wByte(0xFF); wByte(0xE0); wWord(16);
        wByte(0x4A); wByte(0x46); wByte(0x49); wByte(0x46); wByte(0x00); // "JFIF\0"
        wByte(1); wByte(1);       // version 1.1
        wByte(0);                 // density units
        wWord(1); wWord(1);       // density 1×1
        wByte(0); wByte(0);       // no thumbnail

        function writeDQT(tableId, table) {
            wByte(0xFF); wByte(0xDB); wWord(2 + 1 + 64);
            wByte(tableId);
            for (var i2 = 0; i2 < 64; i2++) wByte(table[ZIGZAG[i2]]); // DQT 按 ZigZag 顺序存储
        }
        writeDQT(0, qLum);
        writeDQT(1, qChr);

        // SOF0：基线 DCT，8bit
        wByte(0xFF); wByte(0xC0);
        wWord(8 + 3 * comps.length);
        wByte(8); wWord(height); wWord(width); wByte(comps.length);
        wByte(1); wByte((hMax << 4) | vMax); wByte(0);
        wByte(2); wByte(0x11); wByte(1);
        wByte(3); wByte(0x11); wByte(1);

        function writeDHT(classId, tableId, bits, vals) {
            wByte(0xFF); wByte(0xC4);
            wWord(2 + 1 + 16 + vals.length);
            wByte((classId << 4) | tableId);
            for (var i3 = 0; i3 < 16; i3++) wByte(bits[i3]);
            for (var j3 = 0; j3 < vals.length; j3++) wByte(vals[j3]);
        }
        writeDHT(0, 0, DC_LUM_BITS, DC_LUM_VALS); // DC 亮度
        writeDHT(1, 0, AC_LUM_BITS, AC_LUM_VALS); // AC 亮度
        writeDHT(0, 1, DC_CHR_BITS, DC_CHR_VALS); // DC 色度
        writeDHT(1, 1, AC_CHR_BITS, AC_CHR_VALS); // AC 色度

        // SOS
        wByte(0xFF); wByte(0xDA);
        wWord(6 + 2 * comps.length);
        wByte(comps.length);
        wByte(1); wByte(0x00);
        wByte(2); wByte(0x11);
        wByte(3); wByte(0x11);
        wByte(0); wByte(63); wByte(0);

        for (var bi = 0; bi < bw.bytes.length; bi++) out.push(bw.bytes[bi]);
        wByte(0xFF); wByte(0xD9); // EOI

        var bytes = new Uint8Array(out.length);
        bytes.set(out);

        return {
            bytes: bytes,
            width: width,
            height: height,
            quality: quality,
            subsample: subsample,
            components: {
                y: Y, cb: Cb, cr: Cr,
                cbFull: CbFull, crFull: CrFull,
                yW: width, yH: height, cW: cw, cH: ch
            },
            quantTables: { lum: qLum, chr: qChr },
            trace: trace,
            stats: {
                mcuCols: mcuCols,
                mcuRows: mcuRows,
                mcuWidth: mcuW,
                mcuHeight: mcuH,
                blockCount: blockCount,
                zeroRatio: zeroCountTotal / (blockCount * 64),
                bitCount: bw.bitCount
            }
        };
    }

    // ───────────────────────────── 解码 ─────────────────────────────
    /**
     * @param {Uint8Array} bytes JPEG 字节流（本编码器产生）
     * @returns {object} { width, height, rgba }
     */
    function decode(bytes) {
        if (!bytes || bytes.length < 4 || bytes[0] !== 0xFF || bytes[1] !== 0xD8) {
            throw new Error('不是合法的 JPEG 文件（缺少 SOI）');
        }

        var qt = [
            new Int32Array(64),
            new Int32Array(64),
            new Int32Array(64),
            new Int32Array(64)
        ];
        var huffDC = [null, null, null, null];
        var huffAC = [null, null, null, null];
        var frame = null;
        var scan = null;
        var pos = 2;

        function readU16() {
            var v = (bytes[pos] << 8) | bytes[pos + 1];
            pos += 2;
            return v;
        }

        while (pos < bytes.length) {
            if (bytes[pos] !== 0xFF) { pos++; continue; }
            var marker = bytes[pos + 1];
            pos += 2;

            if (marker === 0xD8 || marker === 0xD9) continue;
            if (marker === 0x00) continue;

            var len = readU16();
            var segEnd = pos + len - 2;

            if (marker === 0xDB) { // DQT
                while (pos < segEnd) {
                    var pq = bytes[pos++];
                    var tq = pq & 15;
                    var prec = pq >> 4;
                    var table = qt[tq];
                    for (var i = 0; i < 64; i++) {
                        var val = prec === 0 ? bytes[pos++] : readU16();
                        table[ZIGZAG[i]] = val;
                    }
                }
            } else if (marker === 0xC0) { // SOF0
                var precision = bytes[pos++];
                var height = readU16();
                var width = readU16();
                var nf = bytes[pos++];
                var comps = [];
                for (var ci = 0; ci < nf; ci++) {
                    var id = bytes[pos++];
                    var hv = bytes[pos++];
                    var cqt = bytes[pos++];
                    comps.push({ id: id, h: hv >> 4, v: hv & 15, tq: cqt });
                }
                frame = { precision: precision, width: width, height: height, comps: comps };
            } else if (marker === 0xC4) { // DHT
                while (pos < segEnd) {
                    var tc = bytes[pos++];
                    var th = tc & 15;
                    var cls = tc >> 4;
                    var bits = [];
                    var total = 0;
                    for (var bi2 = 0; bi2 < 16; bi2++) {
                        bits.push(bytes[pos++]);
                        total += bits[bi2];
                    }
                    var vals = [];
                    for (var vi = 0; vi < total; vi++) vals.push(bytes[pos++]);
                    if (cls === 0) huffDC[th] = buildDecodeTable(bits, vals);
                    else huffAC[th] = buildDecodeTable(bits, vals);
                }
            } else if (marker === 0xDA) { // SOS
                var ns = bytes[pos++];
                var scanComps = [];
                for (var si = 0; si < ns; si++) {
                    var sid = bytes[pos++];
                    var tabs = bytes[pos++];
                    scanComps.push({ id: sid, dcId: tabs >> 4, acId: tabs & 15 });
                }
                pos += 3; // Ss, Se, Ah/Al
                scan = { comps: scanComps, start: pos };
                break;
            } else {
                pos = segEnd;
            }
            pos = segEnd;
        }

        if (!frame || !scan) throw new Error('缺少 SOF0/SOS，无法解码');

        var width2 = frame.width;
        var height2 = frame.height;
        var maxH = 1, maxV = 1;
        for (var i2 = 0; i2 < frame.comps.length; i2++) {
            if (frame.comps[i2].h > maxH) maxH = frame.comps[i2].h;
            if (frame.comps[i2].v > maxV) maxV = frame.comps[i2].v;
        }

        // 每个分量分配自己的采样平面
        var compById = {};
        for (var i3 = 0; i3 < frame.comps.length; i3++) {
            var f = frame.comps[i3];
            f.pw = Math.ceil(width2 * f.h / maxH);
            f.ph = Math.ceil(height2 * f.v / maxV);
            f.plane = new Float32Array(f.pw * f.ph);
            f.pred = 0;
            compById[f.id] = f;
        }

        var mcuW2 = 8 * maxH, mcuH2 = 8 * maxV;
        var mcuCols2 = Math.ceil(width2 / mcuW2);
        var mcuRows2 = Math.ceil(height2 / mcuH2);

        var br = new BitReader(bytes, scan.start);
        var blockOut = new Float64Array(64);
        var coef = new Float64Array(64);
        var qc = new Int32Array(64);

        for (var my2 = 0; my2 < mcuRows2; my2++) {
            for (var mx2 = 0; mx2 < mcuCols2; mx2++) {
                for (var sc = 0; sc < scan.comps.length; sc++) {
                    var sel = scan.comps[sc];
                    var comp = compById[sel.id];
                    if (!comp) continue;
                    var dcTab = huffDC[sel.dcId];
                    var acTab = huffAC[sel.acId];

                    for (var by2 = 0; by2 < comp.v; by2++) {
                        for (var bx2 = 0; bx2 < comp.h; bx2++) {
                            // Huffman 解码：DC 差分 + AC 游程
                            qc.fill(0);
                            var cat = decodeHuff(br, dcTab);
                            var diff2 = receiveExtend(br, cat);
                            comp.pred += diff2;
                            qc[0] = comp.pred;

                            var k2 = 1;
                            while (k2 < 64) {
                                var rs = decodeHuff(br, acTab);
                                var run2 = rs >> 4;
                                var size2 = rs & 15;
                                if (size2 === 0) {
                                    if (run2 === 15) { k2 += 16; continue; }
                                    break; // EOB
                                }
                                k2 += run2;
                                if (k2 > 63) break;
                                qc[ZIGZAG[k2]] = receiveExtend(br, size2);
                                k2++;
                            }

                            // 反量化 + 反向 DCT
                            var qtab = qt[comp.tq];
                            for (var k3 = 0; k3 < 64; k3++) coef[k3] = qc[k3] * qtab[k3];
                            idct(coef, blockOut);

                            var ox = (mx2 * comp.h + bx2) * 8;
                            var oy = (my2 * comp.v + by2) * 8;
                            for (var yy2 = 0; yy2 < 8; yy2++) {
                                var py = oy + yy2;
                                if (py >= comp.ph) break;
                                for (var xx2 = 0; xx2 < 8; xx2++) {
                                    var px = ox + xx2;
                                    if (px >= comp.pw) break;
                                    comp.plane[py * comp.pw + px] = blockOut[yy2 * 8 + xx2] + 128;
                                }
                            }
                        }
                    }
                }
            }
        }

        // 上采样（双线性）+ YCbCr → RGB
        var yComp = frame.comps[0], cbComp = frame.comps[1], crComp = frame.comps[2];
        var rgba = new Uint8ClampedArray(width2 * height2 * 4);

        function sampleBilinear(comp, x, y) {
            var fx = (x + 0.5) * comp.pw / width2 - 0.5;
            var fy = (y + 0.5) * comp.ph / height2 - 0.5;
            if (fx < 0) fx = 0; else if (fx > comp.pw - 1) fx = comp.pw - 1;
            if (fy < 0) fy = 0; else if (fy > comp.ph - 1) fy = comp.ph - 1;
            var x0 = Math.floor(fx), y0 = Math.floor(fy);
            var x1 = Math.min(comp.pw - 1, x0 + 1), y1 = Math.min(comp.ph - 1, y0 + 1);
            var tx = fx - x0, ty = fy - y0;
            var p00 = comp.plane[y0 * comp.pw + x0];
            var p10 = comp.plane[y0 * comp.pw + x1];
            var p01 = comp.plane[y1 * comp.pw + x0];
            var p11 = comp.plane[y1 * comp.pw + x1];
            var top = p00 + (p10 - p00) * tx;
            var bot = p01 + (p11 - p01) * tx;
            return top + (bot - top) * ty;
        }

        for (var y3 = 0; y3 < height2; y3++) {
            for (var x3 = 0; x3 < width2; x3++) {
                var yy3 = sampleBilinear(yComp, x3, y3);
                var cb3 = cbComp ? sampleBilinear(cbComp, x3, y3) : 128;
                var cr3 = crComp ? sampleBilinear(crComp, x3, y3) : 128;
                var rgb = ycbcrToRgb(yy3, cb3, cr3);
                var o = (y3 * width2 + x3) * 4;
                rgba[o] = clamp8(rgb[0]);
                rgba[o + 1] = clamp8(rgb[1]);
                rgba[o + 2] = clamp8(rgb[2]);
                rgba[o + 3] = 255;
            }
        }

        return { width: width2, height: height2, rgba: rgba };
    }

    var JpegCodec = {
        encode: encode,
        decode: decode,
        rgbToYCbCr: rgbToYCbCr,
        ycbcrToRgb: ycbcrToRgb,
        scaleQuantTable: scaleQuantTable,
        STD_LUM_QUANT: STD_LUM_QUANT,
        STD_CHR_QUANT: STD_CHR_QUANT,
        ZIGZAG: ZIGZAG,
        fdct: fdct,
        idct: idct
    };

    if (typeof module !== 'undefined' && module.exports) {
        module.exports = JpegCodec;
    }
    root.JpegCodec = JpegCodec;
})(typeof window !== 'undefined' ? window : globalThis);
