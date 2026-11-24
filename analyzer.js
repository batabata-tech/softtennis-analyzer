/*
 * analyzer.js — ソフトテニス試合動画の自動解析（第1段階）
 *
 * 試合動画（音声）から「打球音」を検出し、
 *   - ポイントの区切り（start / end）
 *   - 1stサーブが入ったか（serveIn: true / false / null=不明）
 * の候補を出す。すべてブラウザ内で完結し、動画をどこにも送らない。
 *
 * 公開 API: window.STNAnalyzer（node では module.exports）
 *   detectPoints(file, {onProgress, ...params}) → Promise<Point[]>
 *   detectPointsFromSamples(samples, sampleRate, params) → Point[]   ← 純粋関数（テスト対象）
 *   core: { highpassEnergy, onsetEnvelope, pickHits, groupBursts, buildPoints, refineWithMotion, ... }
 *   analyzeMotion(file, {intervalSec, onProgress}) → Promise<{t, motion}[]>（映像の動き量・任意）
 *
 * 仕組みとパラメータは README_analyzer.md を参照。
 */
(function (root, factory) {
  var api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  else root.STNAnalyzer = api;
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  var DEFAULTS = {
    // --- 音声の取り出し ---
    sampleRate: 16000,        // 解析用サンプルレート（打球音の主成分 1〜6kHz が残る最小限）
    maxDecodeBytes: 0,        // これより大きいファイルは一括デコードせず再生しながら取り込む（0=端末で自動）
    fallbackRate: 2,          // 再生取り込み時の再生速度（音が出る範囲で速く。Chrome/Safari は 2〜4 で可）
    streamLatencySec: 0,      // 再生取り込みの時刻補正（端末で打球時刻が一定にずれる場合に秒で指定）
    // --- 打球音の検出 ---
    hpHz: 1500,               // 高域通過フィルタ。足音・声の低い成分・ボールのバウンド音を落とす
    hopSec: 0.005,            // 解析フレームの間隔（5ms）。窓は 2 フレーム分（10ms）
    bgBlockSec: 0.25,         // 背景雑音レベルを測るブロック長
    bgBlocks: 7,              // 背景 = 前後 bgBlocks ブロックの下位パーセンタイルの中央値
    bgPercentile: 0.2,
    thresholdDb: 10,          // 背景より何 dB 大きければ打球音候補か
    attackDb: 8,              // 直前 attackSec からの立ち上がり（鋭さ）
    attackSec: 0.03,
    decayDb: 6,               // ピーク後 decaySec 以内にこれだけ下がること（短さ。声・歓声を除く）
    decaySec: 0.08,
    minHitGapSec: 0.25,       // 打球音どうしの最小間隔（反響・二重検出を1つにまとめる）
    relFloorDb: 26,           // 全打球音の中央値の強さからこれ以上弱いものは捨てる（遠くの雑音）
    // --- ポイントの組み立て ---
    rallyGapSec: 4.0,         // 打球音の間隔がこれ以下なら同じラリー（遠い側の打球を聞き逃しても切れない長さ）
    faultGapSec: 12,          // 1打だけのまとまりの後、これ以内に次のまとまりが来たら「1stフォルト→2nd」
    autoFaultGap: true,       // ラリー後の間隔（=ポイント間）の分布から faultGap を自動で狭める
    padBeforeSec: 1.5,        // ポイント開始 = 最初の打球 − padBefore
    padAfterSec: 2.0          // ポイント終了 = 最後の打球 + padAfter
  };

  function merge(a, b) {
    var o = {}, k;
    for (k in a) o[k] = a[k];
    if (b) for (k in b) if (b[k] !== undefined && k in a) o[k] = b[k];
    return o;
  }
  function r2(x) { return Math.round(x * 100) / 100; }
  function clamp(x, lo, hi) { return x < lo ? lo : x > hi ? hi : x; }
  function quantile(arr, q) {
    if (!arr.length) return NaN;
    var s = Array.prototype.slice.call(arr).sort(function (a, b) { return a - b; });
    var i = clamp(Math.floor(q * (s.length - 1)), 0, s.length - 1);
    return s[i];
  }
  function median(arr) { return quantile(arr, 0.5); }

  // ===================== 純粋関数（AudioBuffer に依存しない） =====================

  /**
   * 2次 高域通過（RBJ biquad）をかけながら、hop ごとの二乗和を返す。
   * フィルタ後の波形は保持しない（30分でもメモリはフレーム数ぶんだけ）。
   * 複数回に分けて渡せるよう state を受け取れる。
   */
  function highpassEnergy(samples, sampleRate, hpHz, hopSamples, state) {
    var w0 = 2 * Math.PI * hpHz / sampleRate, cw = Math.cos(w0), al = Math.sin(w0) / (2 * Math.SQRT1_2);
    var a0 = 1 + al;
    var b0 = (1 + cw) / 2 / a0, b1 = -(1 + cw) / a0, b2 = b0, a1 = -2 * cw / a0, a2 = (1 - al) / a0;
    var st = state || { x1: 0, x2: 0, y1: 0, y2: 0, acc: 0, n: 0, out: [] };
    var x1 = st.x1, x2 = st.x2, y1 = st.y1, y2 = st.y2, acc = st.acc, n = st.n, out = st.out;
    for (var i = 0, L = samples.length; i < L; i++) {
      var x = samples[i];
      var y = b0 * x + b1 * x1 + b2 * x2 - a1 * y1 - a2 * y2;
      x2 = x1; x1 = x; y2 = y1; y1 = y;
      acc += y * y;
      if (++n === hopSamples) { out.push(acc); acc = 0; n = 0; }
    }
    st.x1 = x1; st.x2 = x2; st.y1 = y1; st.y2 = y2; st.acc = acc; st.n = n;
    return st;
  }

  /**
   * hop ごとの二乗和 → フレームのエネルギー(dB) と 背景レベル(dB)。
   * 窓 = 隣り合う 2 hop。背景はブロックごとの下位パーセンタイルを前後で中央値をとったもの。
   */
  function onsetEnvelope(hopEnergy, hopSamples, p) {
    var N = Math.max(0, hopEnergy.length - 1);
    var e = new Float32Array(N);
    var win = 2 * hopSamples;
    for (var i = 0; i < N; i++) e[i] = 10 * Math.log10((hopEnergy[i] + hopEnergy[i + 1]) / win + 1e-12);
    var bpf = Math.max(1, Math.round(p.bgBlockSec / p.hopSec)); // frames per block
    var nb = Math.ceil(N / bpf), blk = new Float32Array(nb);
    for (var b = 0; b < nb; b++) blk[b] = quantile(e.subarray(b * bpf, Math.min(N, (b + 1) * bpf)), p.bgPercentile);
    var bg = new Float32Array(nb), half = Math.floor(p.bgBlocks / 2);
    for (b = 0; b < nb; b++) bg[b] = median(blk.subarray(Math.max(0, b - half), Math.min(nb, b + half + 1)));
    var floor = new Float32Array(N);
    for (i = 0; i < N; i++) floor[i] = bg[Math.floor(i / bpf)];
    return { e: e, floor: floor };
  }

  /**
   * 打球音（短く鋭いインパルス）の時刻を取り出す。
   * 条件: 背景より thresholdDb 以上 ／ 直前からの立ち上がり attackDb 以上 ／ 直後 decaySec 以内に decayDb 下がる。
   * 戻り値: [{t:秒, db:背景からの強さ, conf:0..1}]
   */
  function pickHits(env, p) {
    var e = env.e, floor = env.floor, N = e.length, hop = p.hopSec;
    var aF = Math.max(1, Math.round(p.attackSec / hop)), dF = Math.max(1, Math.round(p.decaySec / hop));
    var cands = [];
    for (var i = 1; i < N - 1; i++) {
      var s = e[i] - floor[i];
      if (s < p.thresholdDb || e[i] < e[i - 1] || e[i] < e[i + 1]) continue;
      var mn = Infinity, j;
      for (j = Math.max(0, i - aF); j < i; j++) if (e[j] < mn) mn = e[j];
      if (e[i] - mn < p.attackDb) continue;
      var md = Infinity;
      for (j = i + 1; j <= Math.min(N - 1, i + dF); j++) if (e[j] < md) md = e[j];
      if (e[i] - md < p.decayDb) continue;
      cands.push({ i: i, s: s, sharp: Math.min(e[i] - mn, e[i] - md) });
    }
    // 強い順に、minHitGap 以内の弱い候補を抑制
    cands.sort(function (a, b) { return b.s - a.s; });
    var gapF = Math.round(p.minHitGapSec / hop), taken = [], hits = [];
    var occupied = new Uint8Array(N);
    for (var k = 0; k < cands.length; k++) {
      var c = cands[k];
      if (occupied[c.i]) continue;
      for (j = Math.max(0, c.i - gapF); j <= Math.min(N - 1, c.i + gapF); j++) occupied[j] = 1;
      taken.push(c);
    }
    if (!taken.length) return hits;
    var medS = median(taken.map(function (c) { return c.s; }));
    for (k = 0; k < taken.length; k++) {
      c = taken[k];
      if (c.s < medS - p.relFloorDb) continue;
      // 窓の中心（hop*(i+1)）を打球時刻とする
      var conf = clamp((c.s - p.thresholdDb) / 15, 0, 1) * 0.6 + clamp((c.sharp - p.decayDb) / 15, 0, 1) * 0.4;
      hits.push({ t: (c.i + 1) * hop, db: Math.round(c.s * 10) / 10, conf: Math.round(clamp(0.2 + 0.8 * conf, 0, 1) * 100) / 100 });
    }
    hits.sort(function (a, b) { return a.t - b.t; });
    return hits;
  }

  /** 打球音を「間隔 rallyGapSec 以下」でまとまり（バースト）にする */
  function groupBursts(hits, p) {
    var bursts = [], cur = null;
    for (var i = 0; i < hits.length; i++) {
      var h = hits[i];
      if (cur && h.t - cur.end <= p.rallyGapSec) { cur.hits.push(h); cur.end = h.t; }
      else { cur = { start: h.t, end: h.t, hits: [h] }; bursts.push(cur); }
    }
    return bursts;
  }

  /**
   * ラリー（2打以上）の後の間隔はポイント間の間隔。その下位 25% の 0.7 倍を
   * 「1stフォルト→2ndサーブ」の上限にする（faultGapSec より広くはしない）。
   */
  function estimateFaultGap(bursts, p) {
    if (!p.autoFaultGap) return p.faultGapSec;
    var gaps = [];
    for (var i = 0; i + 1 < bursts.length; i++) if (bursts[i].hits.length >= 2) gaps.push(bursts[i + 1].start - bursts[i].end);
    if (gaps.length < 5) return p.faultGapSec;
    return clamp(0.7 * quantile(gaps, 0.25), p.rallyGapSec + 0.5, p.faultGapSec);
  }

  /**
   * バースト列 → ポイント列。
   *  - 1打だけのバーストのすぐ後（faultGap 以内）に次のバースト → 1stフォルト（serveIn=false）。2つを1ポイントにまとめる
   *  - 先頭のバーストが2打以上（サーブ＋レシーブ…） → 1st イン（serveIn=true）
   *  - 1打だけで後が空く → サービスエース／2ndの聞き逃し等で判別不可（serveIn=null）
   */
  function buildPoints(bursts, p) {
    var faultGap = estimateFaultGap(bursts, p);
    var pts = [];
    for (var i = 0; i < bursts.length; i++) {
      var b = bursts[i], nx = bursts[i + 1], serveIn, sconf, parts = [b];
      var gapNext = nx ? nx.start - b.end : Infinity;
      if (b.hits.length === 1 && gapNext <= faultGap) {
        serveIn = false; parts.push(nx); i++;
        // 間隔が faultGap に近いほど自信を下げる
        sconf = 0.55 + 0.4 * clamp((faultGap - gapNext) / faultGap, 0, 1);
      } else if (b.hits.length >= 2) {
        serveIn = true;
        sconf = b.hits.length >= 3 ? 0.9 : 0.7;
      } else {
        serveIn = null; sconf = 0.3;
      }
      var hits = [];
      parts.forEach(function (q) { q.hits.forEach(function (h) { hits.push(h); }); });
      var hconf = hits.reduce(function (s, h) { return s + h.conf; }, 0) / hits.length;
      pts.push({
        start: r2(Math.max(0, hits[0].t - p.padBeforeSec)),
        end: r2(hits[hits.length - 1].t + p.padAfterSec),
        hits: hits.map(function (h) { return r2(h.t); }),
        serveIn: serveIn,
        conf: r2(clamp(0.5 * hconf + 0.5 * sconf, 0, 1))
      });
    }
    // 前後の余白が隣のポイントに食い込まないよう調整
    for (i = 1; i < pts.length; i++) {
      if (pts[i].start < pts[i - 1].end) {
        var mid = r2((pts[i - 1].hits[pts[i - 1].hits.length - 1] + pts[i].hits[0]) / 2);
        pts[i - 1].end = mid; pts[i].start = mid;
      }
    }
    pts.faultGapSec = faultGap;
    return pts;
  }

  /** モノラル音声配列 → ポイント候補（中核。node のテストはここを叩く） */
  function detectPointsFromSamples(samples, sampleRate, params, timeMap) {
    var p = merge(DEFAULTS, params);
    var hopSamples = Math.max(1, Math.round(p.hopSec * sampleRate));
    p.hopSec = hopSamples / sampleRate;
    var st = highpassEnergy(samples, sampleRate, p.hpHz, hopSamples);
    return pointsFromHopEnergy(st.out, hopSamples, p, timeMap);
  }

  function pointsFromHopEnergy(hopEnergy, hopSamples, p, timeMap) {
    var env = onsetEnvelope(hopEnergy, hopSamples, p);
    var hits = pickHits(env, p);
    if (timeMap) hits.forEach(function (h) { h.t = timeMap(h.t); });
    var bursts = groupBursts(hits, p);
    var pts = buildPoints(bursts, p);
    var out = pts.slice();
    Object.defineProperty(out, 'meta', { enumerable: false, value: {
      hits: hits.length, bursts: bursts.length, faultGapSec: r2(pts.faultGapSec), params: p
    } });
    return out;
  }

  /**
   * 映像の動き量で結果を補強（任意）。motion: [{t, motion}] （analyzeMotion の結果）
   * ポイント中の動き量が全体の中央値より低ければ conf を下げ、高ければ少し上げる。motion 値も付ける。
   */
  function refineWithMotion(points, motion) {
    if (!motion || !motion.length) return points;
    var med = median(motion.map(function (m) { return m.motion; })) || 1e-9;
    return points.map(function (pt) {
      var v = motion.filter(function (m) { return m.t >= pt.start && m.t <= pt.end; }).map(function (m) { return m.motion; });
      var q = Object.assign({}, pt);
      if (!v.length) return q;
      var ratio = v.reduce(function (s, x) { return s + x; }, 0) / v.length / med;
      q.motion = r2(ratio);
      if (ratio < 0.8) q.conf = r2(q.conf * 0.7);
      else if (ratio > 1.2) q.conf = r2(Math.min(1, q.conf * 1.1));
      return q;
    });
  }

  /** 2枚の縮小グレースケール画像の平均絶対差（0..255） */
  function frameDiff(a, b) {
    var s = 0;
    for (var i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length;
  }

  // ===================== ブラウザ部分（音声の取り出し・映像） =====================

  function isMobile() {
    return typeof navigator !== 'undefined' && /iPhone|iPad|Android|Mobile/i.test(navigator.userAgent || '');
  }

  function downmix(buf) {
    var n = buf.numberOfChannels, L = buf.length;
    if (n === 1) return buf.getChannelData(0);
    var out = new Float32Array(L);
    for (var c = 0; c < n; c++) {
      var d = buf.getChannelData(c);
      for (var i = 0; i < L; i++) out[i] += d[i] / n;
    }
    return out;
  }

  /** 方法A: ファイル全体を decodeAudioData（低サンプルレートの OfflineAudioContext で → 自動でリサンプル） */
  function decodeWhole(file, sampleRate, onProgress) {
    var OAC = self.OfflineAudioContext || self.webkitOfflineAudioContext;
    if (!OAC) return Promise.reject(new Error('OfflineAudioContext がありません'));
    onProgress(0.02);
    return file.arrayBuffer().then(function (ab) {
      onProgress(0.1);
      var ctx;
      try { ctx = new OAC(1, 1, sampleRate); } catch (e) { ctx = new OAC(1, 1, 44100); }
      return new Promise(function (res, rej) {
        // Safari の古い版はコールバック形式のみ
        var pr = ctx.decodeAudioData(ab, res, rej);
        if (pr && pr.then) pr.then(res, rej);
      });
    }).then(function (buf) {
      onProgress(0.6);
      return { samples: downmix(buf), sampleRate: buf.sampleRate, duration: buf.duration };
    });
  }

  /**
   * 方法B（代替）: <video> で再生しながら Web Audio で取り込む。
   * decodeAudioData が読めない形式や、大きすぎて ArrayBuffer に載らないファイル用。
   * 音はスピーカーに出さない（無音のゲインに接続）。時刻は video.currentTime を基準に補正する。
   * 取り込みと同時に高域エネルギーを計算するので、波形はメモリに残さない。
   */
  function streamViaMediaElement(file, p, onProgress) {
    return new Promise(function (resolve, reject) {
      var AC = self.AudioContext || self.webkitAudioContext;
      if (!AC) return reject(new Error('AudioContext がありません'));
      var ctx = new AC();
      var v = document.createElement('video');
      v.playsInline = true; v.preload = 'auto'; v.crossOrigin = 'anonymous';
      v.setAttribute('playsinline', '');
      if ('preservesPitch' in v) v.preservesPitch = false;
      else if ('webkitPreservesPitch' in v) v.webkitPreservesPitch = false;
      var url = URL.createObjectURL(file);
      v.src = url;
      var rate = p.fallbackRate, effSr = ctx.sampleRate / rate;
      var hopSamples = Math.max(1, Math.round(p.hopSec * effSr));
      var st = null, anchors = [], total = 0, done = false;
      var src, proc, mute;
      function cleanup() {
        done = true;
        try { proc.disconnect(); src.disconnect(); mute.disconnect(); } catch (e) {}
        try { v.pause(); } catch (e) {}
        URL.revokeObjectURL(url);
        ctx.close && ctx.close();
      }
      v.onerror = function () { cleanup(); reject(new Error('動画を再生できません（形式非対応の可能性）')); };
      v.onloadedmetadata = function () {
        var dur = v.duration;
        src = ctx.createMediaElementSource(v);
        proc = ctx.createScriptProcessor(4096, 2, 1);
        mute = ctx.createGain(); mute.gain.value = 0;
        src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
        proc.onaudioprocess = function (ev) {
          if (done || v.paused) return;
          var ib = ev.inputBuffer, n = ib.numberOfChannels, L = ib.length;
          var mono = new Float32Array(L);
          for (var c = 0; c < n; c++) { var d = ib.getChannelData(c); for (var i = 0; i < L; i++) mono[i] += d[i] / n; }
          // 受け取ったブロックの「末尾」が今の video.currentTime にほぼ対応する（実測: 先頭に対応させると 1 ブロック分≒0.17秒遅れる）
          total += L;
          anchors.push([total, v.currentTime - p.streamLatencySec]);
          st = highpassEnergy(mono, effSr, p.hpHz, hopSamples, st);
          onProgress(0.05 + 0.85 * clamp(v.currentTime / dur, 0, 1));
        };
        v.onended = function () {
          var out = st ? st.out : [];
          cleanup();
          // サンプル位置(秒) → 動画時刻 の写像: アンカーの最小二乗直線
          var tm = null;
          if (anchors.length > 4) {
            var n = anchors.length, sx = 0, sy = 0, sxx = 0, sxy = 0;
            anchors.forEach(function (a) { var x = a[0] / effSr; sx += x; sy += a[1]; sxx += x * x; sxy += x * a[1]; });
            var k = (n * sxy - sx * sy) / (n * sxx - sx * sx || 1), b0 = (sy - k * sx) / n;
            tm = function (t) { return Math.max(0, k * t + b0); };
          }
          var pp = merge(p, {}); pp.hopSec = hopSamples / effSr;
          var res = pointsFromHopEnergy(out, hopSamples, pp, tm);
          res.meta.stream = { rate: rate, ctxRate: ctx.sampleRate, slope: tm ? Math.round(k * 1000) / 1000 : null, offset: tm ? Math.round(b0 * 1000) / 1000 : null, blocks: anchors.length, playbackRate: v.playbackRate };
          resolve(res);
        };
        ctx.resume().then(function () {
          v.playbackRate = rate;
          return v.play();
        }).catch(function (e) { cleanup(); reject(new Error('再生を開始できません: ' + e.message + '（ボタン操作から呼んでください）')); });
      };
    });
  }

  /**
   * ファイル（mp4/mov/wav/m4a…）→ ポイント候補。
   * まず方法A（一括デコード）、失敗したら／大きすぎたら方法B（再生取り込み）。
   * 結果配列の .meta に { method, hits, bursts, faultGapSec, ... }。
   */
  function detectPoints(file, opts) {
    opts = opts || {};
    var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    var p = merge(DEFAULTS, opts);
    var limit = p.maxDecodeBytes || (isMobile() ? 400e6 : 1200e6);
    var tooBig = file.size > limit;
    var A = tooBig ? Promise.reject(new Error('too big')) : decodeWhole(file, p.sampleRate, onProgress).then(function (a) {
      // 解析はメインスレッドで数秒（30分でも）。UI が描画できるよう一拍置く
      return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
        var pts = detectPointsFromSamples(a.samples, a.sampleRate, opts);
        pts.meta.method = 'decode'; pts.meta.duration = a.duration;
        return pts;
      });
    });
    var useB = opts.method === 'stream';
    var run = useB ? streamViaMediaElement(file, p, onProgress).then(function (pts) { pts.meta.method = 'stream'; return pts; })
      : A.catch(function (err) {
        if (typeof document === 'undefined') throw err;
        return streamViaMediaElement(file, p, onProgress).then(function (pts) {
          pts.meta.method = 'stream'; pts.meta.decodeError = tooBig ? 'file too big' : String(err && err.message || err);
          return pts;
        });
      });
    return run.then(function (pts) {
      if (!opts.useVideo) { onProgress(1); return pts; }
      return analyzeMotion(file, { intervalSec: opts.motionIntervalSec || 1, onProgress: function (x) { onProgress(0.9 + 0.1 * x); } })
        .then(function (m) { var r = refineWithMotion(pts, m); Object.defineProperty(r, 'meta', { value: pts.meta }); onProgress(1); return r; })
        .catch(function (e) { pts.meta.motionError = String(e && e.message || e); onProgress(1); return pts; });
    });
  }

  /**
   * 映像の動き量（任意・遅い）: intervalSec ごとに 64x36 に縮小したグレー画像の前フレームとの差。
   * ベースライン後方の固定カメラなら、ラリー中は選手が大きく動くので値が上がる。
   */
  function analyzeMotion(file, opts) {
    opts = opts || {};
    var step = opts.intervalSec || 1, W = 64, H = 36;
    var onProgress = opts.onProgress || function () {};
    return new Promise(function (resolve, reject) {
      var v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto';
      var url = URL.createObjectURL(file); v.src = url;
      var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      var g = cv.getContext('2d', { willReadFrequently: true });
      var out = [], prev = null, t = 0;
      v.onerror = function () { URL.revokeObjectURL(url); reject(new Error('映像を読めません')); };
      v.onloadeddata = function () {
        var dur = v.duration;
        function next() {
          if (t > dur) { URL.revokeObjectURL(url); resolve(out); return; }
          v.currentTime = t;
        }
        v.onseeked = function () {
          g.drawImage(v, 0, 0, W, H);
          var d = g.getImageData(0, 0, W, H).data, gray = new Uint8Array(W * H);
          for (var i = 0; i < W * H; i++) gray[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
          if (prev) out.push({ t: r2(t), motion: Math.round(frameDiff(prev, gray) * 100) / 100 });
          prev = gray; onProgress(clamp(t / dur, 0, 1)); t += step; next();
        };
        next();
      };
    });
  }

  return {
    version: '0.1.0',
    DEFAULTS: DEFAULTS,
    detectPoints: detectPoints,
    detectPointsFromSamples: detectPointsFromSamples,
    analyzeMotion: analyzeMotion,
    refineWithMotion: refineWithMotion,
    core: {
      highpassEnergy: highpassEnergy, onsetEnvelope: onsetEnvelope, pickHits: pickHits,
      groupBursts: groupBursts, estimateFaultGap: estimateFaultGap, buildPoints: buildPoints,
      pointsFromHopEnergy: pointsFromHopEnergy, frameDiff: frameDiff, merge: merge
    }
  };
});
