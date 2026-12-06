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
    hpHz: 3000,               // 高域通過フィルタ。足音・声・歓声の低い成分を落とす（実動画で 1500→3000 に調整）
    hopSec: 0.005,            // 解析フレームの間隔（5ms）。窓は 2 フレーム分（10ms）
    bgBlockSec: 0.25,         // 背景雑音レベルを測るブロック長
    bgBlocks: 7,              // 背景 = 前後 bgBlocks ブロックの下位パーセンタイルの中央値
    bgPercentile: 0.2,
    thresholdDb: 13,          // 背景より何 dB 大きければ打球音候補か（実動画で 10→13 に調整）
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
    padAfterSec: 2.0,         // ポイント終了 = 最後の打球 + padAfter
    // --- 映像の動き量（動画ファイルでは既定で使う。2026-11-29 の実動画で決めた値） ---
    useVideo: 'auto',         // 'auto'=動画なら使う / true / false
    usePose: 'auto',          // v0.4: 動画なら姿勢推定を使う（モデルを CDN から読めなければ v0.3 に戻る）。false で v0.3
    motionIntervalSec: 0.5,   // 動き量を測る間隔
    motionRoi: [0.39, 0.83],  // 動きを見る範囲（画面の高さの割合。空・スコア表示・手前の観客を除く）
    motionPreSec: 2,          // サーブ前の「静か」を見る長さ（v0.3 で 3→2）
    motionPostSec: 2,         // サーブ後の「動き出し」を見る長さ（v0.3 で 3→2）
    motionQuietQ: 0.3,        // 静か = 試合全体の動き量の下位 30% 以下
    motionRise: 1.2,          // 動き出し = 前の 1.2 倍以上
    motionMinGapSec: 10,      // ポイントの開始どうしの最小間隔
    motionFaultWin: [3, 9],   // 開始の 3〜9 秒後にもう一度「静か→動き出し」があれば 1st フォルト（2nd サーブ）とみなす
    motionFaultRise: 1.5,
    motionMaxPointSec: 45,    // 1ポイントの最長
    motionRate: 8,            // 動き量を取る時の再生速度（16 にすると約半分の時間だが、配信動画で開始の一致が大きく落ちた）
    // --- 映像＋音声の合わせ方（v0.3。2026-11-29 配信・2026-11-30 自撮りの 2 本で決めた値） ---
    fuseHitPercentile: 0.95,  // 音声は「その動画の衝撃音の上位 5%」だけ使う（手前のペアの打球。動画ごとの音量差に強い）
    fuseRallyGapSec: 4,       // 強い音のまとまり = 同じラリー
    fuseFaultGapSec: 8,       // 強い音 1 つの後 8 秒以内に次のまとまり → 1st フォルト
    fuseAudioLeadSec: 0.4,    // 音（ボールを打った瞬間）は、目で見たサーブの構えより約 0.4 秒遅い
    fuseMergeSec: 3,          // 映像と音声の開始候補がこれ以内なら同じサーブ
    fuseMinGapSec: 12,        // ポイント開始どうしの最小間隔（両方の根拠がある候補を優先）
    // --- 姿勢推定（v0.4 試作） ---
    poseMinVis: 0.3,          // 手首の見えている度合いの下限
    poseArmUp: 0.15,          // 手首が鼻より胴の長さ×これ以上 上なら「腕が上」
    poseJoinSec: 0.75,        // これ以内の「腕が上」は 1 つの動作
    poseSameX: 0.06,          // 同じ人とみなす横位置の差（画面幅の割合）
    poseStillSec: 1.5,        // サーブ前に止まっているかを見る長さ
    poseStillMove: 1.1,       // その間の腰の動き（胴の長さ単位）がこれ以下なら「止まっている」
    poseFaultWin: [3, 12],    // 同じ人のサーブ姿勢がこの間にもう一度 → 1st フォルト
    poseFaultSameX: 0.1,
    poseMinFrames: 1,         // 「腕が上」がこれ以上のフレームで続いたものだけサーブ候補（ラリー中の一瞬の振りを除く）
    poseTossQ: 0.2,           // トスのしきい値を動画ごとに: 姿勢のポイントのトスの高さの下位この割合
    poseTossMin: -0.1,        // トスの手の高さ（肩から胴の長さ単位）がこれ未満の腕上げはサーブとみなさない（レシーブの振り抜き）
    poseBandMinFrac: 0.4,     // サーブ位置の帯: 一番多い帯のこの割合以上ある帯のうち、一番下を選ぶ
    poseBand: 0.05,           // サーブ位置（腰の高さ）の最頻値 ± これ以内だけ残す（＝手前のベースライン）
    poseStep: 0.25,           // 姿勢推定をかける間隔（秒）
    poseWindow: [-5, 13],     // v0.3 の各候補の前後この範囲に姿勢推定をかける
    posePointMergeSec: 6,
    rallyMargin: 0.04,        // 中央線からコート幅のこれだけ離れていれば左右を決める
    rallyFarBack: 0.03,       // 奥ベースラインよりこれだけ奥まで「奥のコート内」とみなす
    rallyStaticFrac: 0.7,     // ポイント中この割合以上同じ場所にいる箱は審判・観客として除く
    rallyMinFrames: 3,        // 両後衛の左右が分かったフレームがこれ未満なら展開は null
    rallyMinConf: 0.7,        // 多数決の割合がこれ未満なら展開は null（精度を確かめられていないので控えめに）
    serverMinRun: 3,          // サーブ側の並びで、これ未満の短い途切れは前後に合わせる
    matchGames: 9,            // 試合のゲーム数（9 = 5 ゲーム先取。ファイナルゲームの判定に使う）
    posePlay: 'auto',         // 姿勢推定の読み方: 'auto'（高さ poseHiResH 以上は再生しながら）/ false（シーク）/ 倍速の数
    posePlayRate: 4,          // 再生しながら読む時の倍速（ヘッドレス Chrome では 4 倍で 1080p の取りこぼしがほぼ無い）
    poseHiResH: 900,
    emitTracks: false,        // true で結果に tracks（フレームごとの選手位置）を付ける（ボール追跡などの外の処理用。アプリでは使わない）
    poseMotionQuietQ: 0.3,       // 「止まっている」= 姿勢の動きの下位この割合（音声がある時）
    poseMotionQuietQNoAudio: 0.5, // 音声が無い時（奥のサーブの手がかりが姿勢の動きしか無いので、ゆるめる）
    poseMotionRise: 1.2,
    poseMotionPreSec: 2,
    poseMotionPostSec: 2,
    poseMotionStarts: true,   // 姿勢から作った動き量でもポイントの開始を探す
    rally: false,             // 展開（クロス等）を計算するか。true で人物検出も動かす（遅い）
    matchDetEvery: 2,         // analyzeMatch: 人物検出を姿勢推定の何枚に 1 回かけるか（2 = 0.5 秒ごと。4 にすると速いが展開の判定が減る）
    swingSpeed: 1.2,          // 0.25 秒で手首が胴の長さ × これ以上動いたらスイング
    swingJoinSec: 0.6,        // これ以内のスイングは 1 回
    dfMaxMove: 0.2,           // ダブルフォルトは、2nd サーブの後に手前の選手がほとんど走らない時だけ（0.25 秒の横移動が胴の長さ × これ未満）
    dfWindowSec: 7,           // 2nd サーブの後この秒数、スイングも強い音も無ければダブルフォルト
    roleGap: 0.25,            // 手前の 2 人の前後の差がコート半面の奥行きのこれ以上なら前衛／後衛を決める     // 姿勢のサーブのこれだけ前〜
    poseRallySec: 15           // 最後のサーブのこれだけ後までにある v0.3 の候補は同じポイントとみなす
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
        serveAt: r2(hits[0].t),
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
      hits: hits.length, bursts: bursts.length, faultGapSec: r2(pts.faultGapSec), params: p, hitList: hits,
      // 映像と合わせる時のための、ゆるい条件で拾った衝撃音の候補（強さは後で動画ごとの順位で切る）
      candList: (function () {
        var c = pickHits(env, merge(p, { thresholdDb: 3, attackDb: 4, decayDb: 4, relFloorDb: 999 }));
        if (timeMap) c.forEach(function (h) { h.t = timeMap(h.t); });
        return c;
      })()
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

  /**
   * 映像の動き量の列 [{t, motion}]（等間隔）から「サーブ＝ポイントの開始」を探す。
   * 実際の試合動画では、サーブの直前は選手が構えて止まり（静か）、打った直後に一斉に動き出す。
   * 「直前 motionPreSec が全体の下位 motionQuietQ 以下」かつ「直後 motionPostSec が直前の motionRise 倍以上」の時刻を、
   * 強い順に motionMinGapSec 以上離して選ぶ。戻り値 [{t, score}]（時刻順）
   */
  function motionStarts(motion, p) {
    var n = motion.length;
    if (n < 4) return [];
    var dt = (motion[n - 1].t - motion[0].t) / (n - 1) || 0.5;
    var pre = Math.max(1, Math.round(p.motionPreSec / dt)), post = Math.max(1, Math.round(p.motionPostSec / dt));
    var v = motion.map(function (m) { return m.motion; });
    var cs = [0];
    for (var i = 0; i < n; i++) cs.push(cs[i] + v[i]);
    function avg(a, b) { a = Math.max(0, a); b = Math.min(n, b); return b > a ? (cs[b] - cs[a]) / (b - a) : 0; }
    var lo = quantile(v, p.motionQuietQ) + 1e-9;
    var c = [];
    for (i = pre; i < n - post; i++) {
      var a = avg(i - pre, i), b = avg(i, i + post);
      if (a <= lo && b >= p.motionRise * (a + 1e-6)) c.push({ i: i, t: motion[i].t, score: b / (a + 1e-6) });
    }
    c.sort(function (x, y) { return y.score - x.score; });
    var take = [];
    c.forEach(function (x) { if (take.every(function (y) { return Math.abs(y.t - x.t) >= p.motionMinGapSec; })) take.push(x); });
    take.sort(function (x, y) { return x.t - y.t; });
    // 選ばれたのが 2nd サーブの方だった場合: 3〜9 秒前にも「静か→動き出し」があれば、そちらを開始（1st）にする
    take.forEach(function (x) {
      var earlier = c.filter(function (y) { return x.t - y.t >= p.motionFaultWin[0] && x.t - y.t <= p.motionFaultWin[1] && y.score >= p.motionFaultRise; });
      if (earlier.length) {
        var e = earlier.sort(function (u, w) { return w.score - u.score; })[0];
        x.i = e.i; x.t = e.t; x.score = Math.max(x.score, e.score); x.forceSecond = true;
      }
    });
    take.forEach(function (x) {
      // 1st フォルトの目印: 少し後にもう一度「静か→動き出し」（2nd サーブ）
      var second = !!x.forceSecond;
      var lo2 = lo, w0 = x.i + Math.round(p.motionFaultWin[0] / dt), w1 = x.i + Math.round(p.motionFaultWin[1] / dt);
      for (var j = w0; j <= Math.min(n - post, w1); j++) {
        var a2 = avg(j - pre, j), b2 = avg(j, j + post);
        if (second) break;
        if (a2 <= lo2 && b2 >= p.motionFaultRise * (a2 + 1e-6)) { second = true; break; }
      }
      x.second = second;
    });
    return take.map(function (x) { return { t: x.t, score: Math.round(x.score * 100) / 100, second: x.second }; });
  }

  /**
   * 映像の開始候補 + 音声の打球音 → ポイント列。
   * start = 開始候補 − 1 秒、end = 次の開始の 1 秒前（最長 motionMaxPointSec）。hits = その間の打球音。
   * serveIn = 開始の少し後にもう一度サーブの動きがあれば false、無ければ true（確からしさは低め）。
   */
  function pointsFromMotion(motion, hits, p) {
    var st = motionStarts(motion, p);
    var pts = st.map(function (s, k) {
      var nx = st[k + 1] ? st[k + 1].t - 1 : Infinity;
      var start = Math.max(0, s.t - 1), end = Math.min(nx, s.t + p.motionMaxPointSec);
      var hs = (hits || []).filter(function (h) { return h.t >= start && h.t < end; });
      return {
        start: r2(start), end: r2(end), serveAt: r2(s.t),
        hits: hs.map(function (h) { return r2(h.t); }),
        serveIn: !s.second,
        conf: r2(clamp(0.35 + 0.1 * Math.min(3, s.score - 1) + (hs.length ? 0.1 : 0), 0, 0.8))
      };
    });
    return pts;
  }

  /**
   * 映像の動き量と音声の衝撃音候補を合わせてポイントにする（v0.3・動画の既定）。
   * - 音声: その動画の衝撃音の上位 (1-fuseHitPercentile) だけ残し、v0.1 と同じ組み立て（間隔でまとまり → 1打だけ＋すぐ次 = フォルト）
   * - 映像: motionStarts（止まる→動き出す、少し後にもう一度 = フォルト）
   * - 両方の開始候補を時刻順に並べ、fuseMergeSec 以内は同じサーブとみなす。最小間隔 fuseMinGapSec で、両方の根拠がある候補を優先して残す
   * - serveIn: どちらかが false なら false、どちらかが true なら true
   */
  function fusePoints(motion, cands, p) {
    var hs = (cands || []).slice();
    var cut = hs.length ? quantile(hs.map(function (h) { return h.db; }), p.fuseHitPercentile) : Infinity;
    var strong = hs.filter(function (h) { return h.db >= cut; });
    var pa = merge(p, { rallyGapSec: p.fuseRallyGapSec, faultGapSec: p.fuseFaultGapSec, autoFaultGap: false });
    var ap = strong.length ? buildPoints(groupBursts(strong, pa), pa) : [];
    var all = ap.map(function (q) { return { t: q.serveAt - p.fuseAudioLeadSec, a: q.serveIn, m: undefined, src: 'a' }; });
    var pm = merge(p, { motionMinGapSec: p.fuseMinGapSec });
    (motion && motion.length ? motionStarts(motion, pm) : []).forEach(function (s) {
      all.push({ t: s.t, a: undefined, m: !s.second, src: 'm' });
    });
    all.sort(function (x, y) { return x.t - y.t; });
    var g = [];
    all.forEach(function (c) {
      var l = g[g.length - 1];
      if (l && c.t - l.t0 <= p.fuseMergeSec) {
        if (c.src === 'm') { l.tm = c.t; l.m = c.m; } else { l.ta = c.t; l.a = c.a; }
        l.src += c.src;
      } else {
        g.push({ t0: c.t, tm: c.src === 'm' ? c.t : null, ta: c.src === 'a' ? c.t : null, m: c.m, a: c.a, src: c.src });
      }
    });
    g.forEach(function (x) { x.both = x.tm != null && x.ta != null; x.t = x.tm != null ? x.tm : x.ta; });
    var order = g.slice().sort(function (x, y) { return (y.both ? 1 : 0) - (x.both ? 1 : 0) || x.t - y.t; });
    var take = [];
    order.forEach(function (x) { if (take.every(function (y) { return Math.abs(y.t - x.t) >= p.fuseMinGapSec; })) take.push(x); });
    take.sort(function (x, y) { return x.t - y.t; });
    return take.map(function (x, k) {
      var nx = take[k + 1] ? take[k + 1].t - 1 : Infinity;
      var start = Math.max(0, x.t - 1), end = Math.min(nx, x.t + p.motionMaxPointSec);
      var serveIn = x.a === false || x.m === false ? false : (x.a === true || x.m === true ? true : null);
      var h = strong.filter(function (q) { return q.t >= start && q.t < end; });
      return {
        start: r2(start), end: r2(end), serveAt: r2(x.t),
        hits: h.map(function (q) { return r2(q.t); }),
        serveIn: serveIn,
        conf: x.both ? 0.7 : 0.45,
        by: x.both ? 'audio+motion' : (x.tm != null ? 'motion' : 'audio')
      };
    });
  }

  /** 2枚の縮小グレースケール画像の平均絶対差（0..255） */
  function frameDiff(a, b) {
    var s = 0;
    for (var i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]);
    return s / a.length;
  }

  // ===================== ブラウザ部分（音声の取り出し・映像） =====================

  function now() { return typeof performance !== 'undefined' ? performance.now() : Date.now(); }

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
      return { buffer: buf, sampleRate: buf.sampleRate, duration: buf.duration };
    });
  }

  /**
   * AudioBuffer → hop ごとの高域エネルギー。モノラルへの混ぜ合わせを 64k サンプルずつ行い、
   * 全体のモノラル配列（19分で約 70MB）を作らない。
   */
  function hopEnergyFromBuffer(buf, p) {
    var sr = buf.sampleRate, hop = Math.max(1, Math.round(p.hopSec * sr));
    var n = buf.numberOfChannels, L = buf.length, CH = 65536, tmp = new Float32Array(CH), st = null;
    var chans = [];
    for (var c = 0; c < n; c++) chans.push(buf.getChannelData(c));
    for (var o = 0; o < L; o += CH) {
      var m = Math.min(CH, L - o), x = n === 1 ? chans[0].subarray(o, o + m) : tmp.subarray(0, m);
      if (n > 1) {
        for (var i = 0; i < m; i++) { var v = 0; for (c = 0; c < n; c++) v += chans[c][o + i]; x[i] = v / n; }
      }
      st = highpassEnergy(x, sr, p.hpHz, hop, st);
    }
    return { out: st ? st.out : [], hop: hop, sr: sr };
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
    var isVideo = /^video\//.test(file.type || '') || /\.(mp4|mov|m4v|webm)$/i.test(file.name || '');
    var useVideo = p.useVideo === 'auto' ? isVideo : !!p.useVideo;
    var usePose = useVideo && (p.usePose === 'auto' ? true : !!p.usePose);
    var share = useVideo ? 0.4 : 1; // 進み具合: 音声 40%・映像 60%
    var audioProg = onProgress;
    onProgress = function (x) { audioProg(x * share); };
    var t0 = now();
    var limit = p.maxDecodeBytes || (isMobile() ? 400e6 : 1200e6);
    var tooBig = file.size > limit;
    var A = tooBig ? Promise.reject(new Error('too big')) : decodeWhole(file, p.sampleRate, onProgress).then(function (a) {
      // 解析はメインスレッドで数秒（30分でも）。UI が描画できるよう一拍置く
      return new Promise(function (r) { setTimeout(r, 0); }).then(function () {
        var pp = merge(DEFAULTS, opts), he = hopEnergyFromBuffer(a.buffer, pp);
        pp.hopSec = he.hop / he.sr;
        var pts = pointsFromHopEnergy(he.out, he.hop, pp);
        pts.meta.method = 'decode'; pts.meta.duration = a.duration; pts.meta.audioMs = Math.round(now() - t0);
        return pts;
      });
    });
    var useB = opts.method === 'stream';
    var run = useB ? streamViaMediaElement(file, p, onProgress).then(function (pts) { pts.meta.method = 'stream'; return pts; })
      : A.catch(function (err) {
        if (typeof document === 'undefined' || opts.noStream) throw err;
        return streamViaMediaElement(file, p, onProgress).then(function (pts) {
          pts.meta.method = 'stream'; pts.meta.decodeError = tooBig ? 'file too big' : String(err && err.message || err);
          return pts;
        });
      });
    function motionPath(pts) {
      return analyzeMotion(file, { intervalSec: p.motionIntervalSec, roi: p.motionRoi, rate: p.motionRate, onProgress: function (x) { audioProg(share + (1 - share) * x); } })
        .then(function (m) {
          var r = fusePoints(m, pts.meta.candList, p);
          var meta = pts.meta; meta.method += '+motion'; meta.motionSamples = m.length; meta.audioPoints = pts.length;
          meta.totalMs = Math.round(now() - t0); meta.motionMs = meta.totalMs - (meta.audioMs || 0);
          Object.defineProperty(r, 'meta', { enumerable: false, value: meta });
          audioProg(1); return r;
        })
        .catch(function (e) { pts.meta.motionError = String(e && e.message || e); audioProg(1); return pts; });
    }
    return run.then(function (pts) {
      if (!useVideo) { audioProg(1); return pts; }
      if (!usePose) return motionPath(pts);
      // v0.4: 姿勢推定（CDN からモデルを読む）。読めない・失敗したら v0.3（動き量＋音声）に戻る
      var tp = now();
      return analyzePoses(file, [[0, Infinity]], { step: p.poseStep, onProgress: function (x) { audioProg(share + (1 - share) * x); } })
        .then(function (res) {
          var base = fusePoints([], pts.meta.candList, p);
          var serves = servesFromPoses(res.frames, p);
          var r = mergePosePoints(base, pointsFromPoses(serves, p), p);
          var meta = pts.meta; meta.method += '+pose'; meta.poseFrames = res.frames.length; meta.poseServes = serves.length;
          meta.poseMs = Math.round(now() - tp); meta.totalMs = Math.round(now() - t0); meta.model = res.model;
          Object.defineProperty(r, 'meta', { enumerable: false, value: meta });
          audioProg(1); return r;
        })
        .catch(function (e) {
          pts.meta.poseError = String(e && e.message || e);
          return motionPath(pts);
        });
    });
  }

  /**
   * 映像の動き量: intervalSec ごとに 64x36 に縮小したグレー画像の、前の時刻との差（roi の範囲だけ）。
   * 音を消して速く再生しながら（既定 8 倍速）requestVideoFrameCallback で拾う。使えない端末では 1 枚ずつシークする（遅い）。
   * ベースライン後方の固定カメラでは、サーブ直前に止まり・打つと一斉に動き出すのが一番はっきりした手がかりになる。
   * 戻り値 [{t, motion}]（t は等間隔に並べ直したもの）
   */
  function analyzeMotion(file, opts) {
    opts = opts || {};
    var step = opts.intervalSec || 0.5, W = 64, H = 36;
    var roi = opts.roi || DEFAULTS.motionRoi, y0 = Math.floor(roi[0] * H), y1 = Math.ceil(roi[1] * H);
    var onProgress = opts.onProgress || function () {};
    var rate = opts.rate || 8;
    return new Promise(function (resolve, reject) {
      var v = document.createElement('video');
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.setAttribute('playsinline', '');
      var url = URL.createObjectURL(file); v.src = url;
      var cv = document.createElement('canvas'); cv.width = W; cv.height = H;
      var g = cv.getContext('2d', { willReadFrequently: true });
      var raw = [], prev = null, prevT = -1, finished = false;
      function grab(t) {
        g.drawImage(v, 0, 0, W, H);
        var d = g.getImageData(0, y0, W, y1 - y0).data, gray = new Uint8Array(W * (y1 - y0));
        for (var i = 0; i < gray.length; i++) gray[i] = (d[i * 4] * 3 + d[i * 4 + 1] * 6 + d[i * 4 + 2]) / 10;
        if (prev) {
          // 間隔が空いた時はその分で割って、step あたりの量にそろえる
          var k = Math.max(1, (t - prevT) / step);
          raw.push({ t: t, motion: frameDiff(prev, gray) / k });
        }
        prev = gray; prevT = t;
      }
      function finish() {
        if (finished) return; finished = true;
        try { v.pause(); } catch (e) {}
        URL.revokeObjectURL(url);
        resolve(resample(raw, step, v.duration));
      }
      v.onerror = function () { URL.revokeObjectURL(url); reject(new Error('映像を読めません')); };
      v.onloadeddata = function () {
        var dur = v.duration;
        if (typeof v.requestVideoFrameCallback === 'function' && !opts.seek) {
          var onFrame = function (now, md) {
            var t = md && md.mediaTime != null ? md.mediaTime : v.currentTime;
            if (t - prevT >= step - 1e-3 || prevT < 0) grab(t);
            onProgress(clamp(t / dur, 0, 1));
            if (!finished) v.requestVideoFrameCallback(onFrame);
          };
          v.requestVideoFrameCallback(onFrame);
          v.onended = finish;
          v.playbackRate = rate;
          v.play().catch(function (e) { URL.revokeObjectURL(url); reject(new Error('映像を再生できません: ' + e.message)); });
          return;
        }
        var t = 0;
        v.onseeked = function () {
          grab(t); onProgress(clamp(t / dur, 0, 1)); t += step;
          if (t > dur) finish(); else v.currentTime = t;
        };
        v.currentTime = 0;
      };
    });
  }

  // ===================== 姿勢推定（v0.4 試作） =====================
  // MediaPipe Tasks Vision の PoseLandmarker（Apache-2.0）を CDN から読み込む。動画・フレームは外に送らない（モデルを受け取るだけ）。
  var POSE_CDN = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14';
  var POSE_MODEL = 'https://storage.googleapis.com/mediapipe-models/pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task';
  // 残す関節（MediaPipe の番号）: 鼻, 左右の肩, 左右の肘, 左右の手首, 左右の腰, 左右の足首
  var KP = { nose: 0, ls: 11, rs: 12, le: 13, re: 14, lw: 15, rw: 16, lh: 23, rh: 24, la: 27, ra: 28 };
  var posePromise = null, detPromise = null;
  var DET_MODEL = 'https://storage.googleapis.com/mediapipe-models/object_detector/efficientdet_lite0/float16/1/efficientdet_lite0.tflite';

  /** 人物検出（MediaPipe ObjectDetector・EfficientDet-Lite0・COCO。Apache-2.0）。小さく写る奥の選手の位置を取るため */
  function loadDetector(opts) {
    opts = opts || {};
    if (detPromise) return detPromise;
    var cdn = opts.cdn || POSE_CDN, model = opts.detModel || DET_MODEL;
    detPromise = import(cdn + '/vision_bundle.mjs').then(function (mp) {
      return mp.FilesetResolver.forVisionTasks(cdn + '/wasm').then(function (fs) {
        function make(delegate) {
          return mp.ObjectDetector.createFromOptions(fs, {
            baseOptions: { modelAssetPath: model, delegate: delegate }, runningMode: 'IMAGE',
            scoreThreshold: 0.25, maxResults: 12, categoryAllowlist: ['person']
          });
        }
        return make(opts.delegate || 'GPU').catch(function () { return make('CPU'); });
      });
    });
    detPromise.catch(function () { detPromise = null; });
    return detPromise;
  }

  function loadPoseModel(opts) {
    opts = opts || {};
    if (posePromise) return posePromise;
    var cdn = opts.cdn || POSE_CDN, model = opts.model || POSE_MODEL;
    posePromise = import(cdn + '/vision_bundle.mjs').then(function (mp) {
      return mp.FilesetResolver.forVisionTasks(cdn + '/wasm').then(function (fs) {
        function make(delegate) {
          return mp.PoseLandmarker.createFromOptions(fs, {
            baseOptions: { modelAssetPath: model, delegate: delegate },
            runningMode: 'IMAGE', numPoses: opts.numPoses || 4,
            minPoseDetectionConfidence: 0.3, minPosePresenceConfidence: 0.3, minTrackingConfidence: 0.3
          });
        }
        return make(opts.delegate || 'GPU').catch(function () { return make('CPU'); });
      });
    });
    posePromise.catch(function () { posePromise = null; }); // 失敗したら次回また試す
    return posePromise;
  }

  /**
   * 指定した時間帯 windows=[[t0,t1],...] を step 秒ごとにシークし、各フレームの人の姿勢を取る。
   * 小さく写る選手のため、画面を重なりのある複数の枠（tiles: [x0,y0,x1,y1] の割合）に分けて推定し、重複を除く。
   * 戻り値: { frames: [{t, persons: [{kp: {nose:[x,y,vis],...}}]}], model }
   */
  function analyzePoses(file, windows, opts) {
    opts = opts || {};
    var step = opts.step || 0.25, onProgress = opts.onProgress || function () {};
    var tiles = opts.tiles ? (typeof opts.tiles === 'string' ? JSON.parse(opts.tiles) : opts.tiles)
      : [[0, 0.25, 0.55, 1], [0.45, 0.25, 1, 1]];
    var maxSide = opts.maxSide || 640;
    var detTiles = opts.detTiles ? (typeof opts.detTiles === 'string' ? JSON.parse(opts.detTiles) : opts.detTiles) : null;
    var withDet = opts.people ? loadDetector(opts) : Promise.resolve(null);
    return Promise.all([loadPoseModel(opts), withDet]).then(function (mods) {
      var lm = mods[0], det = mods[1];
      return new Promise(function (resolve, reject) {
        var v = document.createElement('video');
        v.muted = true; v.playsInline = true; v.preload = 'auto';
        var url = URL.createObjectURL(file); v.src = url;
        var cv = document.createElement('canvas'), g = cv.getContext('2d');
        var times = [], frames = [], k = 0, seekMode = 'seek', seekTimer = null;
        v.onerror = function () { URL.revokeObjectURL(url); reject(new Error('映像を読めません')); };
        v.onloadeddata = function () {
          var W = v.videoWidth, H = v.videoHeight;
          windows.forEach(function (w) {
            var end = Math.min(w[1], v.duration);
            for (var t = Math.max(0, w[0]); t <= end + 1e-6; t += step) times.push(Math.round(t * 100) / 100);
          });
          times.sort(function (a, b) { return a - b; });
          times = times.filter(function (t, i) { return i === 0 || t > times[i - 1]; });
          function next() {
            if (k >= times.length || times[k] > v.duration) {
              URL.revokeObjectURL(url);
              frames.sort(function (a, b) { return a.t - b.t; });
              var res = { frames: frames, model: 'MediaPipe PoseLandmarker lite', mode: seekMode };
              var cov = coverage(frames, windows, step, v.duration);
              res.coverage = cov;
              if (cov < (opts.minCoverage2 || 0.3)) {
                var err = new Error('映像のフレームを十分に読めませんでした（予定の ' + Math.round(cov * 100) + '%）。画面を表示したまま、もう一度解析してください');
                err.fatal = true; err.coverage = cov; reject(err); return;
              }
              resolve(res); return;
            }
            // シークの応答（seeked）が seekTimeoutSec 秒来なければ、その時刻は飛ばして次へ（止まったままにしない）
            clearTimeout(seekTimer);
            var kNow = k;
            seekTimer = setTimeout(function () { if (k === kNow) { k++; next(); } }, (opts.seekTimeoutSec || 10) * 1000);
            v.currentTime = times[k];
          }
          var grab = function (tNow, idx) {
            var persons = [];
            tiles.forEach(function (tl) {
              var sx = tl[0] * W, sy = tl[1] * H, sw = (tl[2] - tl[0]) * W, sh = (tl[3] - tl[1]) * H;
              var sc = Math.min(opts.maxScale || 1.5, maxSide / Math.max(sw, sh));
              cv.width = Math.round(sw * sc); cv.height = Math.round(sh * sc);
              g.drawImage(v, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
              var res = lm.detect(cv);
              (res.landmarks || []).forEach(function (L) {
                var kp = {}, vis = 0;
                for (var name in KP) {
                  var q = L[KP[name]];
                  kp[name] = [Math.round((tl[0] + q.x * (tl[2] - tl[0])) * 1000) / 1000, Math.round((tl[1] + q.y * (tl[3] - tl[1])) * 1000) / 1000, Math.round((q.visibility || 0) * 100) / 100];
                  vis += kp[name][2];
                }
                persons.push({ kp: kp, vis: vis });
              });
            });
            var fr = { t: tNow, persons: dedupePersons(persons) };
            if (det && idx % (opts.detEvery || 1) === 0) {
              // 奥の選手用: 画面の帯を細かい枠に分け、拡大して人物の箱を取る（足元 = 箱の下端）
              var people = [];
              (detTiles || [[0, 0.2, 0.35, 0.6], [0.3, 0.2, 0.7, 0.6], [0.65, 0.2, 1, 0.6]]).forEach(function (tl) {
                var sx = tl[0] * W, sy = tl[1] * H, sw = (tl[2] - tl[0]) * W, sh = (tl[3] - tl[1]) * H;
                var sc = Math.min(opts.detMaxScale || 3, 640 / Math.max(sw, sh));
                cv.width = Math.round(sw * sc); cv.height = Math.round(sh * sc);
                g.drawImage(v, sx, sy, sw, sh, 0, 0, cv.width, cv.height);
                (det.detect(cv).detections || []).forEach(function (d) {
                  var b = d.boundingBox, sc2 = d.categories && d.categories[0] ? d.categories[0].score : 0;
                  var x = tl[0] + (b.originX + b.width / 2) / cv.width * (tl[2] - tl[0]);
                  var y = tl[1] + (b.originY + b.height) / cv.height * (tl[3] - tl[1]);
                  var h = b.height / cv.height * (tl[3] - tl[1]);
                  people.push({ x: Math.round(x * 1000) / 1000, y: Math.round(y * 1000) / 1000, h: Math.round(h * 1000) / 1000, s: Math.round(sc2 * 100) / 100 });
                });
              });
              // 枠の重なりの重複を除く
              people.sort(function (a, b) { return b.s - a.s; });
              fr.people = people.filter(function (p, i) { return people.slice(0, i).every(function (q) { return Math.abs(q.x - p.x) > 0.02 || Math.abs(q.y - p.y) > 0.03; }); });
            }
            frames.push(fr);
          };
          // 'auto': 高さ poseHiResH 以上（1080p など）はシークが重いので再生しながら拾う
          if (opts.play === 'auto') opts.play = H >= (opts.hiResH || 900) ? (opts.playRate || 4) : false;
          if (opts.play && typeof v.requestVideoFrameCallback === 'function') {
            // 再生しながら拾う（1080p などでシークが重い時。音は消して rate 倍速）。
            // 推定が間に合わないフレームは飛ばし、step 秒ごとに最初に来たフレームを使う（時刻は実際のフレームの時刻）。
            // 画面が非表示（タブの切り替え・画面オフ）になるとフレームが来なくなるので、その間は一時停止し、表示に戻ったら続きから再生する。
            // 終わった時に取れたフレームが予定の minCoverage 未満なら、抜けた時刻をシークで取り直す。
            var tEnd = Math.min(v.duration, windows.reduce(function (m, w) { return Math.max(m, w[1]); }, 0));
            var nextT = Math.max(0, windows.reduce(function (m, w) { return Math.min(m, w[0]); }, Infinity)), idx = 0, done = false;
            var hiddenPaused = false, lastFrameAt = now(), lastX = 0, rvfcPending = false, rate = opts.play === true ? 4 : +opts.play;
            var report = function (x, info) { lastX = x; onProgress(x, info); };
            var cleanupPlay = function () {
              if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVis);
              clearInterval(watch);
            };
            var toSeek = function (why) {
              // 抜けた時刻（予定の格子のうち、近くにフレームが無いもの）をシークで取り直す
              cleanupPlay();
              try { v.pause(); } catch (e) {}
              times = missingTimes(frames, windows, step, v.duration);
              k = 0; seekMode = frames.length ? 'play+seek' : 'seek';
              if (why) report(lastX, { paused: false, refill: true, reason: why, missing: times.length });
              v.onseeked = function () { grab(times[k], k); k++; onProgress(clamp(lastX + (1 - lastX) * k / Math.max(1, times.length), 0, 1), { refill: true }); next(); };
              next();
            };
            var finishPlay = function () {
              if (done) return; done = true;
              var cov = coverage(frames, windows, step, v.duration);
              if (cov < (opts.minCoverage || 0.6)) { toSeek('frames'); return; }
              cleanupPlay();
              try { v.pause(); } catch (e) {}
              URL.revokeObjectURL(url);
              resolve({ frames: frames, model: 'MediaPipe PoseLandmarker lite', mode: 'play', coverage: cov });
            };
            var onFrame = function (nowMs, md) {
              rvfcPending = false;
              if (done) return;
              lastFrameAt = now();
              var t = md && md.mediaTime != null ? md.mediaTime : v.currentTime;
              if (t >= nextT - 1e-3) {
                var inWin = windows.some(function (w) { return t >= w[0] - 1e-3 && t <= w[1] + 1e-3; });
                if (inWin) { grab(Math.round(t * 100) / 100, idx++); }
                nextT = Math.floor(t / step + 1e-6) * step + step;
                report(clamp(t / tEnd, 0, 1));
              }
              if (t >= tEnd - 0.05) { finishPlay(); return; }
              rvfcPending = true; v.requestVideoFrameCallback(onFrame);
            };
            var isHidden = function () { return typeof document !== 'undefined' && document.visibilityState === 'hidden'; };
            var onVis = function () {
              if (done) return;
              if (isHidden()) {
                if (!hiddenPaused) { hiddenPaused = true; try { v.pause(); } catch (e) {} report(lastX, { paused: true, reason: 'hidden' }); }
              } else if (hiddenPaused) {
                hiddenPaused = false; lastFrameAt = now(); report(lastX, { paused: false });
                if (!rvfcPending) { rvfcPending = true; v.requestVideoFrameCallback(onFrame); }
                v.playbackRate = rate;
                v.play().catch(function () { toSeek('play'); });
              }
            };
            // 見張り: 表示中なのにフレームが stallSec 秒来ない（端末が再生を止めた等）→ 残りはシークで
            var watch = setInterval(function () {
              if (done || hiddenPaused) return;
              if (now() - lastFrameAt > (opts.stallSec || 8) * 1000) { done = true; toSeek('stall'); }
            }, 1000);
            if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVis);
            v.onended = finishPlay;
            v.currentTime = nextT;
            v.playbackRate = rate;
            rvfcPending = true; v.requestVideoFrameCallback(onFrame);
            if (isHidden()) { hiddenPaused = true; report(0, { paused: true, reason: 'hidden' }); return; }
            v.play().catch(function (e) { cleanupPlay(); URL.revokeObjectURL(url); reject(new Error('映像を再生できません: ' + e.message)); });
            return;
          }
          v.onseeked = function () { grab(times[k], k); k++; onProgress(k / times.length); next(); };
          next();
        };
      });
    });
  }

  /**
   * 姿勢の列 → サーブの候補（純粋関数）。
   * 1) 各フレーム・各人で「手首が頭（鼻）より上」かを見る（胴の長さで正規化: (鼻y − 手首y)/胴 ≥ poseArmUp）
   * 2) 近い時刻（poseJoinSec 以内）・近い位置（横 poseSameX 以内）の「腕が上」を 1 つの出来事にまとめる
   * 3) サーブらしさ: 出来事の直前 poseStillSec 秒、その人の腰があまり動いていない（構えて止まっている）
   * 4) 同じ位置の人のサーブが poseFaultWin 秒の間に 2 回 → 1 回目は 1st フォルト
   * 戻り値: [{t, x, y, still, second}]（t = 腕が上がった最初の時刻）
   */
  function servesFromPoses(frames, p) {
    p = merge(DEFAULTS, p);
    var ups = [], track = [];
    (frames || []).forEach(function (f) {
      (f.persons || []).forEach(function (ps) {
        var k = ps.kp, torso = Math.abs((k.ls[1] + k.rs[1]) / 2 - (k.lh[1] + k.rh[1]) / 2);
        if (!(torso > 0.005)) return;
        var hx = (k.lh[0] + k.rh[0]) / 2, hy = (k.lh[1] + k.rh[1]) / 2;
        track.push({ t: f.t, x: hx, y: hy, torso: torso });
        var best = -Infinity;
        ['lw', 'rw'].forEach(function (w) { if (k[w][2] >= p.poseMinVis) best = Math.max(best, (k.nose[1] - k[w][1]) / torso); });
        if (best >= p.poseArmUp) ups.push({ t: f.t, x: hx, y: hy, torso: torso, s: best });
      });
    });
    // 2) まとめる
    var ev = [];
    ups.forEach(function (u) {
      var e = null;
      for (var i = ev.length - 1; i >= 0 && u.t - ev[i].t1 <= p.poseJoinSec; i--) if (Math.abs(ev[i].x - u.x) <= p.poseSameX) { e = ev[i]; break; }
      if (e) { e.t1 = u.t; e.n++; e.s = Math.max(e.s, u.s); } else ev.push({ t: u.t, t1: u.t, x: u.x, y: u.y, torso: u.torso, n: 1, s: u.s });
    });
    // 3) 直前に止まっていたか（同じ人 = 近い位置の腰の動き）
    ev.forEach(function (e) {
      var prev = track.filter(function (q) { return q.t < e.t && q.t >= e.t - p.poseStillSec && Math.abs(q.x - e.x) <= p.poseSameX * 1.5; });
      if (prev.length < 2) { e.still = null; return; }
      var xs = prev.map(function (q) { return q.x; }), ys = prev.map(function (q) { return q.y; });
      var move = (Math.max.apply(null, xs) - Math.min.apply(null, xs) + Math.max.apply(null, ys) - Math.min.apply(null, ys)) / e.torso;
      e.move = Math.round(move * 100) / 100;
      e.still = move <= p.poseStillMove;
    });
    // トス: サーブでは打つ腕と反対の手（トスの手）も肩より上に上がる。レシーブの振り抜きでは片腕だけ
    var byT = {};
    (frames || []).forEach(function (f) { byT[Math.round(f.t * 100)] = f; });
    ev.forEach(function (e) {
      var best = -9;
      for (var dt = -1; dt <= 1.0001; dt += 0.25) {
        var f = byT[Math.round((e.t + dt) * 100)];
        if (!f) continue;
        (f.persons || []).forEach(function (ps) {
          var k = ps.kp, x = (k.lh[0] + k.rh[0]) / 2;
          if (Math.abs(x - e.x) > p.poseSameX * 1.3) return;
          var torso = Math.abs((k.ls[1] + k.rs[1]) / 2 - (k.lh[1] + k.rh[1]) / 2), sh = (k.ls[1] + k.rs[1]) / 2;
          if (!(torso > 0.005)) return;
          best = Math.max(best, Math.min((sh - k.lw[1]) / torso, (sh - k.rw[1]) / torso));
        });
      }
      e.toss = Math.round(best * 100) / 100;
    });
    var serves = ev.filter(function (e) { return e.still !== false; });
    // 4) フォルト: 同じ位置の人の次のサーブが poseFaultWin 内
    serves.forEach(function (e, i) {
      e.second = false;
      for (var j = i + 1; j < serves.length; j++) {
        var d = serves[j].t - e.t;
        if (d > p.poseFaultWin[1]) break;
        if (d >= p.poseFaultWin[0] && Math.abs(serves[j].x - e.x) <= p.poseFaultSameX) { e.second = true; serves[j].isSecond = true; break; }
      }
    });
    return serves.map(function (e) {
      return { t: e.t, x: Math.round(e.x * 1000) / 1000, y: Math.round(e.y * 1000) / 1000, n: e.n, s: Math.round(e.s * 100) / 100, move: e.move, still: e.still, toss: e.toss, second: e.second, isSecond: !!e.isSecond };
    });
  }

  /**
   * サーブの候補（servesFromPoses）→ 手前のペアのサーブで始まるポイント（純粋関数）。
   * - 止まっていて（still）、腕が上が poseMinFrames 枚以上続いたものだけ
   * - 腰の高さ（y）の最頻値 ± poseBand の帯だけ（手前のベースラインに立っている人。動画ごとに自動で決まる）
   * - 同じ人のサーブが poseFaultWin 秒以内に続いたら、1 つのポイント（1st フォルト → 2nd）
   */
  function pointsFromPoses(serves, p) {
    p = merge(DEFAULTS, p);
    var c = (serves || []).filter(function (e) { return e.still === true && e.n >= p.poseMinFrames; });
    if (!c.length) return [];
    // 腰の高さの最頻値（0.01 刻みのヒストグラムを ±poseBand でならす）
    // 一番人数の多い高さではなく、「十分な数がある中で一番下（カメラに近い）」高さを選ぶ。
    // サーブはベースラインの後ろで打つので、ネット近くの前衛の腕上げ（ボレー・スマッシュ）より必ず下に来る
    var counts = c.map(function (e) { return c.filter(function (f) { return Math.abs(f.y - e.y) <= p.poseBand; }).length; });
    var maxN = Math.max.apply(null, counts), best = null;
    c.forEach(function (e, i) { if (counts[i] >= Math.max(3, maxN * p.poseBandMinFrac) && (best === null || e.y > best)) best = e.y; });
    // その高さの帯で一番人数の多い所に寄せる
    var near0 = c.filter(function (f) { return Math.abs(f.y - best) <= p.poseBand; });
    var bestN = -1, b2 = best;
    near0.forEach(function (e) { var n = c.filter(function (f) { return Math.abs(f.y - e.y) <= p.poseBand; }).length; if (n > bestN) { bestN = n; b2 = e.y; } });
    best = b2;
    var ys = c.filter(function (f) { return Math.abs(f.y - best) <= p.poseBand; }).map(function (f) { return f.y; });
    var mode = median(ys);
    c = c.filter(function (e) { return Math.abs(e.y - mode) <= p.poseBand; });
    var pts = [];
    for (var i = 0; i < c.length; i++) {
      var e = c[i], pt = { serves: [e.t], x: e.x, toss: e.toss };
      // 3 秒以内の別の人（ペアの相方の腕上げ等）は無視
      while (c[i + 1] && c[i + 1].t - e.t < p.poseFaultWin[0]) i++;
      var nx = c[i + 1];
      if (nx && nx.t - e.t <= p.poseFaultWin[1] && Math.abs(nx.x - e.x) <= p.poseFaultSameX) { pt.serves.push(nx.t); pt.toss = Math.max(pt.toss, nx.toss); i++; }
      pts.push(pt);
    }
    return pts.map(function (q) {
      return { serveAt: q.serves[0], serves: q.serves, serveIn: q.serves.length === 1, x: q.x, toss: q.toss, baseY: Math.round(mode * 1000) / 1000 };
    });
  }

  /**
   * v0.3 のポイント（fusePoints）に姿勢のポイントを重ねる（v0.4 試作）。
   * 姿勢のポイント（手前のペアのサーブ）はそのまま使い、serveAt・serveIn を姿勢から出す（by に 'pose' を付ける）。
   * 姿勢のポイントから posePointMergeSec 以上離れた v0.3 のポイント（奥のペアのサーブ等）は残し、serveIn は null。
   */
  function mergePosePoints(base, posePts, p) {
    p = merge(DEFAULTS, p);
    var out = [];
    posePts.forEach(function (q) {
      out.push({ serveAt: q.serveAt, serveIn: q.serveIn, serves: q.serves, toss: q.toss, conf: 0.75, by: 'pose', hits: [] });
    });
    (base || []).forEach(function (b) {
      // 姿勢のサーブの少し前〜ラリーが続く間（poseRallySec）に入る v0.3 の候補は、同じポイントの中とみなして捨てる
      var near = posePts.some(function (q) {
        var last = q.serves[q.serves.length - 1];
        return b.serveAt >= q.serveAt - p.posePointMergeSec && b.serveAt <= last + p.poseRallySec;
      });
      if (!near) out.push({ serveAt: b.serveAt, serveIn: null, conf: Math.min(b.conf, 0.45), by: b.by || 'v0.3', hits: b.hits || [] });
    });
    out.sort(function (a, b) { return a.serveAt - b.serveAt; });
    out.forEach(function (q, k) {
      var nx = out[k + 1] ? out[k + 1].serveAt - 1 : Infinity;
      q.start = r2(Math.max(0, q.serveAt - 1)); q.end = r2(Math.min(nx, q.serveAt + p.motionMaxPointSec));
      q.serveAt = r2(q.serveAt);
    });
    return out;
  }

  // ===================== 自動スタッツ（試作） =====================
  // コートの形: 画面上の 4 隅（割合）とネットの高さ。{ nearL:[x,y], nearR, farL, farR, netY }
  // 4 隅はアプリで 1 回タップしてもらう想定。無ければ COURT_GUESS（ベースライン後方・中央から撮った時の目安）を使う
  var COURT_GUESS = { nearL: [0.07, 0.78], nearR: [0.91, 0.78], farL: [0.3, 0.48], farR: [0.65, 0.48], netY: 0.56 };
  function lerp(a, b, u) { return a + (b - a) * u; }
  function courtAt(court, y) {
    // 縦位置 y での左右の端と中央線の x（手前ベースライン〜奥ベースラインを直線でつなぐ近似）
    var yn = (court.nearL[1] + court.nearR[1]) / 2, yf = (court.farL[1] + court.farR[1]) / 2;
    var u = clamp((yn - y) / (yn - yf), -0.2, 1.2);
    var l = lerp(court.nearL[0], court.farL[0], u), r = lerp(court.nearR[0], court.farR[0], u);
    return { l: l, r: r, c: (l + r) / 2, w: r - l };
  }
  var RALLY = { RL: 'クロス展開', LR: '逆クロス展開', RR: '右ストレート展開', LL: '左ストレート展開' };

  /**
   * 1 ポイントの間の両後衛の左右 → 展開（純粋関数）。
   * frames: analyzePoses の結果（persons = 姿勢、people = 人物の箱 {x, y(足元), h}）。t0〜t1 の間だけ見る。
   * - 手前の後衛: 姿勢の人のうち、足首がネットより手前で一番下（カメラに近い）人。左右は中央線との差（コート幅 × rallyMargin 以上）
   * - 奥の後衛: 人物の箱のうち、奥のコート内（ネットと奥ベースラインの間、左右の線の内側）で一番奥の人。
   *   ポイントの間ほとんど動かない箱（審判・ボールパーソン・観客）は除く
   * - 両方の左右が分かったフレームの多数決。定義（カメラは手前ベースライン後方。左右は画面の左右）:
   *   クロス展開 = 手前の後衛が右・奥の後衛が左（右利きのフォア側どうしの対角）、逆クロス展開 = 手前が左・奥が右、
   *   右ストレート展開 = 両方右、左ストレート展開 = 両方左
   * 戻り値: { rally, conf, nearSide, farSide, frames } （分からなければ rally: null）
   */
  function rallyFromTracks(frames, t0, t1, court, p) {
    p = merge(DEFAULTS, p); court = court || COURT_GUESS;
    var fs = (frames || []).filter(function (f) { return f.t >= t0 && f.t <= t1; });
    var yf = (court.farL[1] + court.farR[1]) / 2;
    // 動かない箱を除くため、時間帯全体での出現位置を数える
    var allFar = [];
    fs.forEach(function (f) { (f.people || []).forEach(function (q) { allFar.push(q); }); });
    function isStatic(q) {
      var n = allFar.filter(function (o) { return Math.abs(o.x - q.x) < 0.012 && Math.abs(o.y - q.y) < 0.012; }).length;
      return fs.length >= 4 && n >= fs.length * p.rallyStaticFrac;
    }
    var votes = { RL: 0, LR: 0, RR: 0, LL: 0 }, used = 0, ns = { L: 0, R: 0 }, fsd = { L: 0, R: 0 };
    fs.forEach(function (f) {
      var near = null;
      (f.persons || []).forEach(function (ps) {
        var k = ps.kp, ay = Math.max(k.la[1], k.ra[1]), x = (k.lh[0] + k.rh[0]) / 2, ca = courtAt(court, ay);
        if (ay < court.netY + 0.02 || x < ca.l - 0.1 * ca.w || x > ca.r + 0.1 * ca.w) return;
        if (!near || ay > near.y) near = { x: x, y: ay };
      });
      var far = null;
      (f.people || []).forEach(function (q) {
        if (q.y < yf - p.rallyFarBack || q.y > court.netY - 0.005) return;
        var ca = courtAt(court, q.y);
        if (q.x < ca.l - 0.05 * ca.w || q.x > ca.r + 0.05 * ca.w) return;
        if (isStatic(q)) return;
        if (!far || q.y < far.y) far = q;
      });
      var side = function (pt) {
        if (!pt) return null;
        var ca = courtAt(court, pt.y), d = (pt.x - ca.c) / ca.w;
        return d > p.rallyMargin ? 'R' : d < -p.rallyMargin ? 'L' : null;
      };
      var a = side(near), b = side(far);
      if (a) ns[a]++;
      if (b) fsd[b]++;
      if (a && b) { votes[a + b]++; used++; }
    });
    if (used < p.rallyMinFrames) return { rally: null, conf: 0, frames: used, nearSide: null, farSide: null };
    var best = Object.keys(votes).sort(function (x, y) { return votes[y] - votes[x]; })[0];
    return {
      rally: RALLY[best], conf: Math.round(votes[best] / used * 100) / 100, frames: used,
      nearSide: ns.R >= ns.L ? 'R' : 'L', farSide: fsd.R >= fsd.L ? 'R' : 'L'
    };
  }

  /**
   * 手前の選手のスイング（純粋関数）: 0.25 秒ごとの姿勢で、手首が胴の長さ × swingSpeed 以上動いた瞬間（の山）を 1 回と数える。
   * 戻り値: [{t, x}]（x = その人の腰の横位置）
   */
  function swingsFromPoses(frames, t0, t1, p) {
    p = merge(DEFAULTS, p);
    var fs = (frames || []).filter(function (f) { return f.t >= t0 && f.t <= t1; });
    var ev = [];
    for (var i = 1; i < fs.length; i++) {
      if (fs[i].t - fs[i - 1].t > 0.6) continue;
      fs[i].persons.forEach(function (ps) {
        var k = ps.kp, hx = (k.lh[0] + k.rh[0]) / 2, torso = Math.abs((k.ls[1] + k.rs[1]) / 2 - (k.lh[1] + k.rh[1]) / 2);
        if (!(torso > 0.005) || Math.max(k.la[1], k.ra[1]) < (p.court || COURT_GUESS).netY) return;
        var prev = null;
        fs[i - 1].persons.forEach(function (q) { var qx = (q.kp.lh[0] + q.kp.rh[0]) / 2; if (Math.abs(qx - hx) < 0.06 && (!prev || Math.abs(qx - hx) < prev.d)) prev = { q: q, d: Math.abs(qx - hx) }; });
        if (!prev) return;
        var sp = 0;
        ['lw', 'rw'].forEach(function (w) {
          if (k[w][2] < p.poseMinVis || prev.q.kp[w][2] < p.poseMinVis) return;
          sp = Math.max(sp, Math.hypot(k[w][0] - prev.q.kp[w][0] - (hx - (prev.q.kp.lh[0] + prev.q.kp.rh[0]) / 2), (k[w][1] - prev.q.kp[w][1])) / torso);
        });
        if (sp >= p.swingSpeed) ev.push({ t: fs[i].t, x: hx, s: sp });
      });
    }
    var out = [];
    ev.forEach(function (e) {
      var l = out[out.length - 1];
      if (l && e.t - l.t <= p.swingJoinSec && Math.abs(e.x - l.x) < 0.08) { if (e.s > l.s) { l.s = e.s; } } else out.push({ t: e.t, x: Math.round(e.x * 1000) / 1000, s: e.s });
    });
    return out.map(function (e) { return { t: e.t, x: e.x }; });
  }

  /**
   * 手前・奥の 2 人ずつの位置 → 前衛／後衛（純粋関数）。ネットに近い（手前は足元が上、奥は足元が下）方が前衛。
   * 2 人の差がコートの奥行きの roleGap 未満なら両方 null（平行陣・判別できない）。
   */
  function rolesFromFrames(frames, t0, t1, court, p) {
    p = merge(DEFAULTS, p); court = court || COURT_GUESS;
    var yn = (court.nearL[1] + court.nearR[1]) / 2, depth = yn - court.netY;
    var near = [];
    (frames || []).forEach(function (f) {
      if (f.t < t0 || f.t > t1) return;
      f.persons.forEach(function (ps) {
        var k = ps.kp, ay = Math.max(k.la[1], k.ra[1]);
        if (ay > court.netY + 0.01) near.push({ x: (k.lh[0] + k.rh[0]) / 2, y: ay });
      });
    });
    if (near.length < 4) return null;
    // 横位置で 2 人に分ける（中央線の左右）
    var c = courtAt(court, yn).c;
    var L = near.filter(function (q) { return q.x < c; }), R = near.filter(function (q) { return q.x >= c; });
    var res = [];
    [['L', L], ['R', R]].forEach(function (g) {
      if (g[1].length < 2) return;
      res.push({ side: g[0], y: median(g[1].map(function (q) { return q.y; })), n: g[1].length });
    });
    if (res.length === 2) {
      var front = res[0].y < res[1].y ? res[0] : res[1], back = front === res[0] ? res[1] : res[0];
      var gap = (back.y - front.y) / depth;
      front.role = gap >= p.roleGap ? '前衛' : null; back.role = gap >= p.roleGap ? '後衛' : null;
    } else if (res.length === 1) {
      res[0].role = (yn - res[0].y) / depth > 0.6 ? '前衛' : '後衛';
    }
    return res.map(function (r) { return { side: r.side, role: r.role }; });
  }

  /**
   * フレームごとの選手位置（ボール追跡など外の処理用。emitTracks: true の時だけ）。純粋関数。
   * 戻り値: [{ t, near: [{ foot:[x,y], hip:[x,y], kp:{名前:[x,y,見えている度合い]} }], other: [...同じ形（ネットより奥・コート外）], far: [{ foot:[x,y], h }] }]
   *   座標はすべて画面の幅・高さに対する割合（0〜1）。near = 足元がネットの線より手前の人（手前側で足元が下＝カメラに近い順に最大 2 人）。
   *   far = 人物検出の箱（rally: true の時だけ。足元 = 箱の下端、h = 箱の高さ）。
   */
  function tracksFromFrames(frames, court) {
    court = court || COURT_GUESS;
    return (frames || []).map(function (f) {
      var ps = (f.persons || []).map(function (q) {
        var k = q.kp, la = k.la, ra = k.ra;
        var foot = [Math.round((la[0] + ra[0]) / 2 * 1000) / 1000, Math.max(la[1], ra[1])];
        return { foot: foot, hip: [Math.round((k.lh[0] + k.rh[0]) / 2 * 1000) / 1000, Math.round((k.lh[1] + k.rh[1]) / 2 * 1000) / 1000], kp: k };
      });
      var near = ps.filter(function (q) { return q.foot[1] > court.netY; }).sort(function (a, b) { return b.foot[1] - a.foot[1]; });
      var other = near.slice(2).concat(ps.filter(function (q) { return q.foot[1] <= court.netY; }));
      var tr = { t: f.t, near: near.slice(0, 2), other: other };
      if (f.people) tr.far = f.people.map(function (q) { return { foot: [q.x, q.y], h: q.h }; });
      return tr;
    });
  }

  /**
   * 姿勢の列 → 動き量の列（純粋関数）。各フレームの人の腰が前のフレームからどれだけ動いたか（胴の長さ単位）の合計を、
   * step 秒の格子に並べ直す。映像を 2 回読まずに motionStarts（止まる→動き出す）を使うため。
   */
  function motionFromPoses(frames, step) {
    step = step || 0.5;
    var raw = [];
    for (var i = 1; i < (frames || []).length; i++) {
      var a = frames[i - 1], b = frames[i], dt = b.t - a.t;
      if (!(dt > 0) || dt > 1.5) continue;
      var sum = 0;
      b.persons.forEach(function (ps) {
        var k = ps.kp, x = (k.lh[0] + k.rh[0]) / 2, y = (k.lh[1] + k.rh[1]) / 2, torso = Math.abs((k.ls[1] + k.rs[1]) / 2 - y);
        if (!(torso > 0.005)) return;
        var d = Infinity;
        a.persons.forEach(function (o) { d = Math.min(d, Math.hypot((o.kp.lh[0] + o.kp.rh[0]) / 2 - x, (o.kp.lh[1] + o.kp.rh[1]) / 2 - y)); });
        if (d < 0.08) sum += d / torso / dt * 0.25; // 0.25 秒あたりにそろえる
      });
      raw.push({ t: b.t, motion: sum });
    }
    return raw.length ? resample(raw, step, raw[raw.length - 1].t) : [];
  }

  /** 手前の選手の 0.25 秒あたりの最大の横移動（胴の長さ単位）。サーブの 1〜6 秒後（ラリーなら走る・踏み込む） */
  function nearMoveAfter(frames, t, court, p) {
    var fr = (frames || []).filter(function (f) { return f.t >= t + 0.75 && f.t <= t + 6; }), best = 0;
    for (var i = 1; i < fr.length; i++) {
      if (fr[i].t - fr[i - 1].t > 0.6) continue;
      fr[i].persons.forEach(function (ps) {
        var k = ps.kp;
        if (Math.max(k.la[1], k.ra[1]) < court.netY) return;
        var x = (k.lh[0] + k.rh[0]) / 2, torso = Math.abs((k.ls[1] + k.rs[1]) / 2 - (k.lh[1] + k.rh[1]) / 2);
        if (!(torso > 0.005)) return;
        var d = Infinity;
        fr[i - 1].persons.forEach(function (o) { d = Math.min(d, Math.abs((o.kp.lh[0] + o.kp.rh[0]) / 2 - x)); });
        if (d <= 0.06) best = Math.max(best, d / torso);
      });
    }
    return best;
  }

  /**
   * 1 試合ぶんのデータ（純粋関数）→ analyzeMatch の結果。
   * data = { duration, candList（音声の衝撃音候補）, frames（姿勢＋人物）, court }
   */
  function matchFromData(data, p) {
    p = merge(DEFAULTS, p);
    var court = data.court || COURT_GUESS, frames = data.frames || [];
    var pc = merge(p, { court: court });
    // 区切りの候補: 音声の強い衝撃音 ＋ 手前の選手の「止まる→動き出す」（音声の無い動画でも奥のサーブのポイントを拾うため）
    // 姿勢の動きは映像の動き量より静かな所が多いので、判定条件は別に持つ（poseMotion*）
    var noAudio = !(data.candList && data.candList.length);
    var pm = merge(p, { motionQuietQ: noAudio ? p.poseMotionQuietQNoAudio : p.poseMotionQuietQ, motionRise: p.poseMotionRise, motionPreSec: p.poseMotionPreSec, motionPostSec: p.poseMotionPostSec });
    var base = fusePoints(p.poseMotionStarts ? motionFromPoses(frames, 0.5) : [], data.candList || [], pm);
    var serves = servesFromPoses(frames, p);
    var pts = mergePosePoints(base, pointsFromPoses(serves, p), p);
    var strong = (data.candList || []).slice();
    var cut = strong.length ? quantile(strong.map(function (h) { return h.db; }), p.fuseHitPercentile) : Infinity;
    strong = strong.filter(function (h) { return h.db >= cut; });
    var swingTotals = {};
    var out = pts.map(function (q) {
      var isNear = q.by === 'pose';
      var lastServe = q.serves ? q.serves[q.serves.length - 1] : q.serveAt;
      var t1 = q.end;
      var sw = swingsFromPoses(frames, lastServe + 0.75, t1, pc);
      var hits = strong.filter(function (h) { return h.t > lastServe + 0.75 && h.t < t1; });
      // ラリーの打球数: サーブ 1 ＋ 手前のスイング × 2（奥の打球は聞こえない・見えないので、手前と交互に打つと仮定）
      var rallyShots = isNear || sw.length ? 1 + Math.max(sw.length * 2 - (isNear ? 1 : 0), 0) : null;
      // ダブルフォルト: 1st フォルトの後、2nd サーブから dfWindow 秒の間に手前のスイングも強い音も無い
      var df = null;
      if (isNear && q.serveIn === false) {
        var w1 = lastServe + p.dfWindowSec;
        var swDf = sw.filter(function (e) { return e.t <= w1; }).length, hDf = hits.filter(function (h) { return h.t <= w1; }).length;
        df = swDf === 0 && hDf === 0 && nearMoveAfter(frames, lastServe, court, p) < p.dfMaxMove;
      } else if (isNear && q.serveIn === true) df = false;
      // 展開は既定では計算しない（Owner 判断で取りやめ。rally: true の時だけ）
      var rr = p.rally ? rallyFromTracks(frames, lastServe + 1.5, Math.max(lastServe + 2, t1 - 1.5), court, p) : { rally: null, conf: 0 };
      var roles = rolesFromFrames(frames, q.start, t1, court, p);
      (roles || []).forEach(function (r) { swingTotals[r.side] = swingTotals[r.side] || { swings: 0, roles: {} }; if (r.role) swingTotals[r.side].roles[r.role] = (swingTotals[r.side].roles[r.role] || 0) + 1; });
      sw.forEach(function (e) {
        var side = e.x < courtAt(court, (court.nearL[1] + court.nearR[1]) / 2).c ? 'L' : 'R';
        swingTotals[side] = swingTotals[side] || { swings: 0, roles: {} }; swingTotals[side].swings++;
      });
      return {
        start: q.start, end: q.end, serveAt: q.serveAt,
        server: isNear ? 'near' : (q.by === 'audio' || q.by === 'v0.3' ? 'far' : null),
        firstIn: isNear ? q.serveIn : null,
        df: df,
        rallyShots: df ? 0 : rallyShots,
        rally: df || rr.conf < p.rallyMinConf ? null : rr.rally,
        conf: Math.round((isNear ? 0.75 : 0.4) * 100) / 100,
        detail: { by: q.by, serves: q.serves || [q.serveAt], toss: q.toss, swings: sw.length, rallyConf: rr.conf, roles: roles }
      };
    });
    var near = Object.keys(swingTotals).sort().map(function (side, i) {
      var r = swingTotals[side].roles, role = null;
      if ((r['前衛'] || 0) + (r['後衛'] || 0) > 0) role = (r['前衛'] || 0) > (r['後衛'] || 0) ? '前衛' : '後衛';
      return { id: 'N' + (i + 1), side: side, role: role, swings: swingTotals[side].swings };
    });
    // サーブ側: 手前のサーブ姿勢の有無を並べてならす（奥のサーブは見えないので、姿勢が無い = 奥）
    // 手前のサーブの証拠 = サーブ姿勢があり、トスの手も上がっている（レシーブの振り抜きと区別）
    // トスの基準は動画ごとに変える: 姿勢のポイントのトスの高さの下位 poseTossQ をしきい値にする（固定値 poseTossMin より厳しくはしない）
    var tosses = out.filter(function (q) { return q.detail.by === 'pose' && q.detail.toss != null; }).map(function (q) { return q.detail.toss; });
    var tossCut = tosses.length >= 8 ? Math.min(p.poseTossMin, quantile(tosses, p.poseTossQ)) : p.poseTossMin;
    var sm = smoothServers(out.map(function (q) { return { nearEvidence: q.detail.by === 'pose' && !(q.detail.toss < tossCut) }; }), p);
    out.forEach(function (q, i) {
      q.server = sm[i];
      if (q.server === 'far') { q.firstIn = null; q.df = null; }
    });
    var result = { duration: data.duration || null, points: out, players: { near: near, far: [] } };
    if (p.emitTracks) result.tracks = tracksFromFrames(frames, court);
    return result;
  }

  // ===================== サーブ側（near / far）の推定 =====================
  /**
   * 勝者が分からない時（純粋関数）: 手前のサーブ姿勢があったポイント = 'near'、無かった = 'far' を並べ、
   * serverMinRun 本未満の短い途切れが前後とも同じ側に挟まれていれば、前後に合わせる（サーブ側は 2 ゲーム＝8 本以上続くため）。
   * points: [{nearEvidence: true|false}] → ['near'|'far', ...]
   */
  function smoothServers(points, p) {
    p = merge(DEFAULTS, p);
    var s = points.map(function (q) { return q.nearEvidence ? 'near' : 'far'; });
    var runs = [];
    s.forEach(function (v, i) { if (runs.length && runs[runs.length - 1].v === v) runs[runs.length - 1].n++; else runs.push({ v: v, i: i, n: 1 }); });
    for (var k = 1; k + 1 < runs.length; k++) {
      var r = runs[k];
      if (r.n < p.serverMinRun && runs[k - 1].v === runs[k + 1].v && runs[k - 1].n >= p.serverMinRun - 1 && runs[k + 1].n >= p.serverMinRun - 1) {
        for (var j = r.i; j < r.i + r.n; j++) s[j] = runs[k - 1].v;
      }
    }
    return s;
  }

  /**
   * 勝者が分かる時（純粋関数）: スコアを数えてゲームの区切りを決め、ソフトテニスの規則でサーブ側を決め直す。
   * - 1 ゲーム 4 点先取（3-3 からは 2 点差）。ゲームごとにサーブのペアが交代。奇数ゲームの後にチェンジサイド
   * - ファイナルゲーム（ゲーム数が matchGames-1 で並んだ時）: 7 点先取（6-6 からは 2 点差）、2 本ごとにサーブ交代、6 本ごとにチェンジサイド
   * winners: ポイントごとに勝った側 'near' | 'far' | null（その時点で手前／奥にいたペア。ボール追跡などから）
   * firstServer: 最初のゲームのサーブ側（'near'|'far'）。省略時は、手前のサーブ姿勢の証拠（nearEvidence）と最もよく合う方を選ぶ
   * 戻り値: [{ server, game, finalGame, score: 'A-B', games: 'A-B', serverPair: 'A'|'B', nearPair: 'A'|'B' }]
   *   （A = 最初にサーブしたペア）。winner が null のポイントでスコアが分からなくなったら、以降は score: null
   */
  function serversFromWinners(points, winners, p, firstServer) {
    p = merge(DEFAULTS, p);
    function run(first) {
      var out = [], gA = 0, gB = 0, a = 0, b = 0, nearPair = first === 'near' ? 'A' : 'B', game = 1, known = true;
      var finalAt = Math.floor(p.matchGames / 2); // 9 ゲームなら 4-4 でファイナル
      for (var i = 0; i < points.length; i++) {
        var isFinal = gA === finalAt && gB === finalAt;
        var nPts = a + b, serverPair;
        if (!isFinal) serverPair = game % 2 === 1 ? 'A' : 'B';
        else {
          // ファイナル: 最初は (game) の順番どおりのペアから 2 本ずつ
          var firstPair = game % 2 === 1 ? 'A' : 'B';
          serverPair = Math.floor(nPts / 2) % 2 === 0 ? firstPair : (firstPair === 'A' ? 'B' : 'A');
        }
        var server = serverPair === nearPair ? 'near' : 'far';
        out.push({ server: server, game: game, finalGame: isFinal, score: known ? a + '-' + b : null, games: gA + '-' + gB, serverPair: serverPair, nearPair: nearPair });
        var w = winners ? winners[i] : null;
        if (w !== 'near' && w !== 'far') { known = false; continue; }
        var wp = w === 'near' ? nearPair : (nearPair === 'A' ? 'B' : 'A');
        if (wp === 'A') a++; else b++;
        var target = isFinal ? 7 : 4, done = (a >= target || b >= target) && Math.abs(a - b) >= 2;
        if (isFinal && (a + b) % 6 === 0) nearPair = nearPair === 'A' ? 'B' : 'A';
        if (done) {
          if (a > b) gA++; else gB++;
          if (!isFinal && game % 2 === 1) nearPair = nearPair === 'A' ? 'B' : 'A';
          game++; a = 0; b = 0; known = true;
        }
      }
      return out;
    }
    if (firstServer) return run(firstServer);
    var best = null;
    ['near', 'far'].forEach(function (f) {
      var r = run(f), sc = 0;
      r.forEach(function (q, i) { if (points[i].nearEvidence != null) sc += (q.server === 'near') === !!points[i].nearEvidence ? 1 : 0; });
      if (!best || sc > best.sc) best = { sc: sc, r: r };
    });
    return best.r;
  }

  /**
   * analyzeMatch の結果に勝者を入れて、サーブ側・ゲーム・スコアを決め直す（アプリ・ボール追跡の結果から呼ぶ）。
   * winners: points と同じ長さの 'near'|'far'|null。戻り値は新しい結果（元は変えない）。
   */
  function applyWinners(match, winners, opts) {
    var p = merge(DEFAULTS, opts);
    var pts = match.points.map(function (q) { return { nearEvidence: q.detail ? q.detail.by === 'pose' : q.server === 'near' }; });
    var sv = serversFromWinners(pts, winners, p);
    var out = Object.assign({}, match);
    out.points = match.points.map(function (q, i) {
      var r = Object.assign({}, q, { server: sv[i].server, game: sv[i].game, finalGame: sv[i].finalGame, score: sv[i].score, games: sv[i].games, winner: winners[i] || null });
      if (r.server === 'far') { r.firstIn = null; r.df = null; }
      return r;
    });
    return out;
  }

  /** 予定の格子（windows を step 秒ごと）のうち、近く（step × 0.75 以内）にフレームがある割合 */
  function coverage(frames, windows, step, dur) {
    var miss = missingTimes(frames, windows, step, dur), total = gridTimes(windows, step, dur).length;
    return total ? Math.round((1 - miss.length / total) * 1000) / 1000 : 1;
  }
  function gridTimes(windows, step, dur) {
    var ts = [];
    windows.forEach(function (w) { for (var t = Math.max(0, w[0]); t <= Math.min(w[1], dur) + 1e-6; t += step) ts.push(Math.round(t * 100) / 100); });
    return ts;
  }
  /** 予定の格子のうち、近くにフレームが無い時刻（純粋関数） */
  function missingTimes(frames, windows, step, dur) {
    var got = frames.map(function (f) { return f.t; }).sort(function (a, b) { return a - b; }), j = 0;
    return gridTimes(windows, step, dur).filter(function (t) {
      while (j < got.length && got[j] < t - step * 0.75) j++;
      return !(j < got.length && Math.abs(got[j] - t) <= step * 0.75);
    });
  }

  /** 枠の重なりで同じ人が 2 回出たら、見えている度合いの高い方を残す */
  function dedupePersons(ps) {
    ps.sort(function (a, b) { return b.vis - a.vis; });
    var out = [];
    ps.forEach(function (p) {
      var c = hipCenter(p.kp);
      if (out.every(function (o) { var d = hipCenter(o.kp); return Math.hypot(c[0] - d[0], c[1] - d[1]) > 0.03; })) out.push(p);
    });
    return out.map(function (p) { return { kp: p.kp }; });
  }
  function hipCenter(kp) { return [(kp.lh[0] + kp.rh[0]) / 2, (kp.lh[1] + kp.rh[1]) / 2]; }

  /**
   * 動画に音声トラックがあるか（true / false / null=分からない）。音を消して 0.6 秒だけ再生し、
   * Chrome の webkitAudioDecodedByteCount・Firefox の mozHasAudio・Safari の audioTracks を見る。
   */
  function hasAudioTrack(file) {
    if (typeof document === 'undefined') return Promise.resolve(null);
    return new Promise(function (resolve) {
      var v = document.createElement('video'), url = URL.createObjectURL(file), done = false;
      v.muted = true; v.playsInline = true; v.preload = 'auto'; v.src = url;
      function fin(x) { if (done) return; done = true; try { v.pause(); } catch (e) {} URL.revokeObjectURL(url); resolve(x); }
      v.onerror = function () { fin(null); };
      v.onloadedmetadata = function () {
        if (typeof v.mozHasAudio === 'boolean') return fin(v.mozHasAudio);
        if (v.audioTracks && typeof v.audioTracks.length === 'number') return fin(v.audioTracks.length > 0);
        if (typeof v.webkitAudioDecodedByteCount !== 'number') return fin(null);
        v.play().then(function () {
          setTimeout(function () { fin(v.webkitAudioDecodedByteCount > 0 ? true : (v.webkitVideoDecodedByteCount > 0 ? false : null)); }, 600);
        }).catch(function () { fin(null); });
      };
      setTimeout(function () { fin(null); }, 5000);
    });
  }

  /**
   * 動画 → 自動スタッツ（アプリの「自動スタッツ」画面用）。
   * opts: { onProgress(0..1), court: {nearL,nearR,farL,farR,netY}（画面の割合。無ければ目安）, ...DEFAULTS }
   * 戻り値: { duration, meta:{version, poseError?, ...}, points:[{start,end,serveAt,server,firstIn,df,rallyShots,rally,conf}], players:{near,far} }
   * 分からない項目は null。姿勢推定（CDN）が使えない時は v0.3 の区切りだけ返し、ほかは null。
   */
  function analyzeMatch(file, opts) {
    opts = opts || {};
    var onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : function () {};
    var p = merge(DEFAULTS, opts), t0 = now();
    // 音声: 一括デコードだけ試す。音声の無い動画・大きすぎる動画では、再生しながらの取り込み（遅い）はせず、音声なしで進める
    // 音声トラックが無いと分かれば、ファイル全体をメモリに読む一括デコードもしない（1080p の大きな動画で数百 MB の節約）
    var audio = hasAudioTrack(file).then(function (has) {
      if (has === false) throw new Error('音声トラックがありません');
      return detectPoints(file, Object.assign({}, opts, { useVideo: false, noStream: true, onProgress: function (x) { onProgress(0.1 * x); } }));
    }).catch(function (e) { var r = []; r.meta = { candList: [], audioError: String(e && e.message || e) }; return r; });
    return audio.then(function (ap) {
      var meta = { version: '0.7.0-match', audioMs: Math.round(now() - t0), duration: ap.meta.duration || null };
      if (ap.meta.audioError) meta.audioError = ap.meta.audioError;
      // 人物検出（奥の選手の位置）は展開のためだけなので、rally: true の時だけ
      return analyzePoses(file, [[0, Infinity]], { step: p.poseStep, people: !!p.rally, detEvery: p.matchDetEvery, play: p.posePlay, playRate: p.posePlayRate, hiResH: p.poseHiResH, onProgress: function (x, info) { onProgress(0.1 + 0.9 * x, info); } })
        .then(function (res) {
          if (!meta.duration && res.frames.length) meta.duration = res.frames[res.frames.length - 1].t;
          var r = matchFromData({ duration: meta.duration, candList: ap.meta.candList, frames: res.frames, court: opts.court }, p);
          if (!r.points.length && meta.duration > 120) meta.warning = 'ポイントが 1 つも見つかりませんでした（フレームは予定の ' + Math.round((res.coverage == null ? 1 : res.coverage) * 100) + '% 取れています。手前の選手が写っているか確かめてください）';
          meta.poseFrames = res.frames.length; meta.poseMode = res.mode || 'seek'; meta.poseCoverage = res.coverage; meta.model = res.model + (p.rally ? ' + EfficientDet-Lite0' : '');
          meta.totalMs = Math.round(now() - t0); meta.courtGiven = !!opts.court;
          r.meta = meta; onProgress(1); return r;
        })
        .catch(function (e) {
          if (e && e.fatal) throw e; // フレームを読めなかった: 0 件を返さず、理由つきのエラーにする
          meta.poseError = String(e && e.message || e);
          // v0.3（動き量＋音声）で区切りだけ出す
          return detectPoints(file, Object.assign({}, opts, { usePose: false, onProgress: function (x) { onProgress(0.1 + 0.9 * x); } })).then(function (pts) {
            meta.totalMs = Math.round(now() - t0);
            return {
              duration: meta.duration, meta: meta, players: { near: [], far: [] },
              points: pts.map(function (q) { return { start: q.start, end: q.end, serveAt: q.serveAt, server: null, firstIn: null, df: null, rallyShots: null, rally: null, conf: Math.min(q.conf, 0.4) }; })
            };
          });
        });
    });
  }

  /** 不等間隔の [{t, motion}] を step 間隔に並べ直す（各区間の平均。空いた所は直前の値） */
  function resample(raw, step, dur) {
    var n = Math.floor((dur || (raw.length ? raw[raw.length - 1].t : 0)) / step);
    var out = [], j = 0, last = 0;
    for (var i = 1; i <= n; i++) {
      var t = i * step, s = 0, c = 0;
      while (j < raw.length && raw[j].t <= t + 1e-6) { s += raw[j].motion; c++; j++; }
      if (c) last = s / c;
      out.push({ t: r2(t), motion: Math.round(last * 100) / 100 });
    }
    return out;
  }

  return {
    version: '0.4.0',
    DEFAULTS: DEFAULTS,
    detectPoints: detectPoints,
    detectPointsFromSamples: detectPointsFromSamples,
    analyzeMotion: analyzeMotion,
    refineWithMotion: refineWithMotion,
    pointsFromMotion: pointsFromMotion,
    fusePoints: fusePoints,
    loadPoseModel: loadPoseModel,
    loadDetector: loadDetector,
    analyzePoses: analyzePoses,
    servesFromPoses: servesFromPoses,
    rallyFromTracks: rallyFromTracks,
    swingsFromPoses: swingsFromPoses,
    rolesFromFrames: rolesFromFrames,
    matchFromData: matchFromData,
    missingTimes: missingTimes,
    coverage: coverage,
    motionFromPoses: motionFromPoses,
    tracksFromFrames: tracksFromFrames,
    smoothServers: smoothServers,
    serversFromWinners: serversFromWinners,
    applyWinners: applyWinners,
    analyzeMatch: analyzeMatch,
    COURT_GUESS: COURT_GUESS,
    pointsFromPoses: pointsFromPoses,
    mergePosePoints: mergePosePoints,
    core: {
      motionStarts: motionStarts, resample: resample,
      hopEnergyFromBuffer: hopEnergyFromBuffer,
      highpassEnergy: highpassEnergy, onsetEnvelope: onsetEnvelope, pickHits: pickHits,
      groupBursts: groupBursts, estimateFaultGap: estimateFaultGap, buildPoints: buildPoints,
      pointsFromHopEnergy: pointsFromHopEnergy, frameDiff: frameDiff, merge: merge
    }
  };
});
