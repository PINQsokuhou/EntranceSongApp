// ============================================================
// 登場曲アプリ 連携 Apps Script 完全版
//  1. 試合終了時の記録受信（日付シート作成 + 全試合経過/月間へ追記）
//  2. メンバー・楽曲の同期 (?action=roster / ?action=song&id=)
//  3. 野球速報サイト（WebアプリURLをブラウザで開くと試合一覧・スコアが見える）
//  4. 試合中のリアルタイム速報（アプリが1打席ごとに送信 → LIVEシート）
// 貼り付け後は「デプロイ → デプロイを管理 → 新バージョンで更新」を忘れずに。
// ============================================================

// よく手で実行するので、エディタの関数一覧の先頭に出るよう一番上に置いている
/**
 * サイトを静的に書き出す。
 * 引数なし … 古くなったページ・まだ作っていないページを、時間の許すかぎり書き出す
 *            （普段は5分おきのトリガーが同じことをするので、手で実行しなくてよい）
 * onlyGames … 試合シート名の配列。その試合と試合一覧だけを書く（試合の保存直後に使う）
 */
function publishSite(onlyGames) {
  if (!(onlyGames && onlyGames.length)) return runPublishLocked_();
  if (!ghToken()) return "GITHUB_TOKEN が未設定です。プロジェクトの設定 → スクリプト プロパティ に登録してください。";
  const u = siteUrl();
  if (!u || u.indexOf("/exec") < 0) {
    return "公開URLが未取得のため中止しました。一度サイトを開いてから再実行してください。";
  }
  const started = Date.now();
  const targets = [
    { q: "", label: "試合一覧", make: function () { return renderIndex(); } },
    { q: "season=", label: "試合一覧", make: function () { return renderIndex(); } }
  ];
  onlyGames.forEach(function (n) {
    targets.push({ q: "view=game&sheet=" + encodeURIComponent(n), label: "試合 " + n,
                   make: function () { return renderGame(n); } });
  });
  const r = withRenderMemo_(function () { return renderChunk_(targets, 0, started); });
  const shas = commitBatched_(r.files, "試合を書き出し");
  const msg = "書き出しました: " + r.files.length + " ページ / コミット " + (shas.join(", ") || "-") +
    (r.failed.length ? "\n作れなかったページ:\n  " + r.failed.join("\n  ") : "");
  Logger.log(msg);
  return msg;
}

const ALL_GAMES = "全試合経過";   // 全試合を積み上げるシート名
const ROSTER_SHEET = "楽曲登録";  // メンバー・楽曲の一元管理シート（タブ名）
// 楽曲登録を別ファイルに置く場合、そのスプレッドシートIDを入れる（"" なら同じファイル内）
const ROSTER_SS_ID = "1_7pMPpgLpNvroqfYcMRODo3t8S_OHVzP69nqMAzLbig";
const LIVE_SHEET = "LIVE";        // 試合中のリアルタイム記録（速報枠1のシート名）
// 同時に速報を出せる試合数。枠1は "LIVE"、枠2以降は "LIVE2" "LIVE3" … のシートを使う
const LIVE_SLOTS = 3;
// ページのキャッシュ保持時間（秒）。試合を保存すると関係するキャッシュは消えるので長めでよい
const CACHE_TTL = 21600; // 6時間（CacheService の上限）
const TS_SHEET = "タイムスタンプ"; // YouTube用タイムスタンプの本文を試合ごとに保存（複数端末で閲覧用）
// 新しい月の「N月間成績」を作るときに複製するテンプレシート名。
// A1に経過シート名を入れると全数式が追従する作りのシートを指定する。
const SEISEKI_TEMPLATE = "シーズン通算成績";

// ★新シーズンを始めるとき★
// 今シーズンのスプレッドシートを「ファイル → コピーを作成」でコピーし、
// そのコピーのURLを【スクリプトプロパティ】の NEW_SEASON_URL に入れてから
// prepareNewSeasonDryRun → prepareNewSeason を実行する。
//   プロジェクトの設定 → スクリプト プロパティ → プロパティを追加
//   名前: NEW_SEASON_URL / 値: コピーしたスプレッドシートのURL
// （コピーの中身を空にする。詳しい手順は prepareNewSeason_ のコメントを参照）
// 済んだらプロパティごと削除しておくこと。
//
// ここに直接書かないこと。自動デプロイ係（gas/自動デプロイ.gs）を動かしていると、
// エディタで書いた値はGitHubの内容で上書きされて消える。
const NEW_SEASON_URL = "";

// 実際の取得口。スクリプトプロパティを優先し、無ければ上の定数を使う
function newSeasonUrl() {
  return PropertiesService.getScriptProperties().getProperty("NEW_SEASON_URL") || NEW_SEASON_URL;
}

// サイトの表示バージョン（デプロイ反映確認用。ページ最下部に表示される）
const SITE_VER = "site v131";

// サイトパスワード（空ならパスワードなし）
const SITE_PASSWORD = "pingpong";

// アプリ配布: APK を Drive にアップして共有リンク（またはファイルID）をここに貼ると、
// 試合一覧ページに「アプリをダウンロード」ボタンが出る。空なら非表示。
const APK_URL = "";
// 配布中のアプリのバージョン（app/build.gradle.kts の versionName と合わせる）。カードに表示するだけ
const APK_VER = "3.7";

// 率系ランキング（打率・防御率など）の規定ライン
//
// 各シーズンは打者も投手も規定を設けず、全員を載せる（サークルの正式な規定は、下の
// 決まりに沿ってページに書き出すだけにして、順位の絞り込みには使わない）。
// 全シーズン通算だけは、1打席だけの選手が打率10割、1アウトだけの投手が防御率0.00で
// 上位に並ぶのを防ぐため最低限を設ける。
const CAREER_MIN_PA = 10; // 全シーズン通算の打者: 10打席以上
const CAREER_MIN_OUTS = 15; // 全シーズン通算の投手: 5回（15アウト）以上

// サークルの決まり: 活動日×3.1 が規定打席、活動日×1 が規定投球回。
// 試合数ではなく「活動日」なので、同じ日に2試合あっても1日と数える。
const PA_PER_DAY = 3.1;
const IP_PER_DAY = 1;

// ---- 戦評の自動生成（Gemini API）----
// 使い方: Apps Script の プロジェクトの設定 → スクリプト プロパティ に
// GEMINI_API_KEY = （aistudio.google.com で取得したAPIキー） を追加する。
// キーが未設定なら戦評セクションは表示されないだけで、他の機能に影響はない。
const REVIEW_SHEET = "戦評";
const GEMINI_MODEL = "gemini-2.5-flash";

const HEADER = [
  "日付","球場","回","表裏","アウト数","塁況","得点・先","得点・後",
  "打者","打左右","投手","投左右","打席中球数","カウント","結果",
  "打球方向","打球性質","バット種類","塁打数","失策数",
  "次の回","次の表裏","次のアウト数","次の塁況","次の得点・先","次の得点・後",
  "得点","打点"
];
const PBLOCK_HEADER = ["出場者","投手名","失点","自責点","先発","勝","敗","ホールド","セーブ"];
const PBLOCK_COL = 30; // AD列

// ---------------- エントリポイント ----------------

function doGet(e) {
  const p = (e && e.parameter) ? e.parameter : {};
  rememberSiteUrl(); // Webアクセス時だけ正しい /exec が取れるので控えておく
  if (p.action === "roster") return json(getRoster());
  if (p.action === "song") return json(getSong(p.id));
  // 試合一覧（書き出したページ）が、試合中の枠だけを聞き直しに来る
  if (p.action === "live") return json({ ok: true, html: rawHtml(highlightNames_(liveCardsHtml_(siteUrl()).html)) });
  // HR集ツール（PC）が、シーズンのホームラン一覧をテロップ用に読みに来る
  if (p.action === "hrlist") return json(withRenderMemo_(function () { return hrList_(p.season); }));

  // スコアブック記録ページ（ブラウザ版・試合前セットアップ〜1球速報〜試合終了保存）
  // renderRecord() は完全なHTMLを自前で組み立てて返すため、page()やraw=1のURL置換は経由しない
  // （ページ内のfetch送信先として絶対URLが必要なため）
  if (p.view === "record") return htmlOut(renderRecord());

  // シーズン選択（?season=ID）。登録済みで現行以外のIDのときだけアーカイブ表示に切り替える
  if (p.season && playableSeasons().some(function (s) { return s.id === p.season && !s.current; })) {
    _seasonId = p.season;
  }
  // 成績・選手ページは期間セレクタ（"s:<ID>"）でもシーズンを切り替える
  if ((p.view === "stats" || p.view === "player") && p.period) applyPeriodSeason(p.period);

  const cache = CacheService.getScriptCache();
  const sk = "S" + String(activeSeasonId()).slice(-10) + ":"; // シーズン別キャッシュ接頭辞
  let h;
  // 試合ページ（ライブは毎回最新、終了試合はキャッシュ）
  if (p.view === "game") {
    // 終了した試合の内容はもう変わらないので長めにキャッシュする（ライブは毎回最新）
    h = isLiveSheet(p.sheet) ? renderGame(p.sheet)
      : cached(cache, sk + "g:" + p.sheet, 1800, function () { return renderGame(p.sheet); });
  } else if (p.view === "stats") {
    // 個人成績（種目・期間ごとにキャッシュ）。試合を保存したときに消えるので長めで良い
    const key = sk + "s:" + (p.type || "") + ":" + (p.period || "") + ":" + (p.stat || "");
    h = cached(cache, key, CACHE_TTL, function () {
      return renderStats(p.type || "bat", p.stat || "", p.period || "");
    });
  } else if (p.view === "music") {
    h = cached(cache, sk + "music", CACHE_TTL, function () { return renderMusic(); });
  } else if (p.view === "player") {
    // 選手個人ページ（選手名・期間ごとにキャッシュ）
    h = cached(cache, sk + "pl:" + (p.name || "") + ":" + (p.period || ""), CACHE_TTL,
      function () { return renderPlayer(p.name, p.period); });
  } else if (p.view === "ts") {
    if (p.save) {
      // 動画リンクとずれの登録（キャッシュしない）。ずれは足し込まず、登録した値で置き換える
      var off = ((parseInt(p.mm, 10) || 0) * 60 + (parseInt(p.ss, 10) || 0)) * (p.sign === "minus" ? -1 : 1);
      var yurl = String(p.yt || "").trim();
      var bad = yurl && !youtubeIdOf_(yurl);
      if (!bad) saveTsLink_(p.sheet, yurl, off);
      try { cache.remove(sk + "ts:" + p.sheet); } catch (e) {}
      h = renderTs(p.sheet, bad ? "YouTube の動画URLとして読み取れませんでした。登録していません。" : "登録しました。");
    } else {
      // 開いたときだけ専用シートを1行読む
      h = cached(cache, sk + "ts:" + p.sheet, 1800, function () { return renderTs(p.sheet); });
    }
  } else {
    // 試合一覧（全シートを読むので特にキャッシュが効く）
    // ライブ中は速報を止めないよう短く、それ以外は長く持たせる
    const idxTtl = anyLive() ? 30 : CACHE_TTL;
    h = cached(cache, sk + "index", idxTtl, function () { return renderIndex(); });
  }

  // raw=1: 静的ホスティングのラッパーページ（site/index.html）から fetch で読む用。
  // Cookieが送られないためGoogleの多重ログイン問題を回避できる。
  // 自身のexec URLを取り除き、リンクをラッパー相対（?view=...）に変換して素のHTMLを返す
  if (p.raw === "1") return ContentService.createTextOutput(rawHtml(h));
  return htmlOut(h);
}

// 公開URL（/exec）と、万一混ざった開発URL（/dev）の両方を取り除いて相対リンクにする。
// 静的書き出し（publishSite）でも同じ形のHTMLを使う。
function rawHtml(h) {
  let out = h;
  let dev = "";
  try { dev = ScriptApp.getService().getUrl() || ""; } catch (e) {}
  [siteUrl(), dev].forEach(function (u) { if (u) out = out.split(u).join(""); });
  return out;
}

// ---- 公開URLの記憶 ----
// ScriptApp.getService().getUrl() は実行の仕方で戻り値が変わる。
//   Webアクセス中 … https://.../exec（公開URL・正しい）
//   トリガーやエディタ実行 … https://.../dev（編集権限がある人しか開けない）
// 先読みで作ったページに /dev が焼き付くとリンクが開けなくなるため、
// Webアクセス時の /exec を控えておき、ページ生成では常にそれを使う。
function rememberSiteUrl() {
  try {
    const u = ScriptApp.getService().getUrl();
    if (u && u.indexOf("/exec") >= 0) {
      const props = PropertiesService.getScriptProperties();
      if (props.getProperty("SITE_EXEC_URL") !== u) props.setProperty("SITE_EXEC_URL", u);
    }
  } catch (e) {}
}
function siteUrl() {
  try {
    const saved = PropertiesService.getScriptProperties().getProperty("SITE_EXEC_URL");
    if (saved) return saved;
  } catch (e) {}
  try { return ScriptApp.getService().getUrl() || ""; } catch (e) { return ""; }
}

// キャッシュにあれば返し、無ければ生成して保存（100KB未満のみ保存）。
// CacheService には「まとめて消す」機能が無いので、保存したキーの一覧を控えておく。
function cached(cache, key, ttl, build) {
  let h = cache.get(key);
  if (h) return h;
  h = build();
  if (h && h.length < 100000) {
    try { cache.put(key, h, ttl); rememberCacheKey(cache, key); } catch (e) {}
  }
  return h;
}

const CACHE_INDEX_KEY = "__keys__";
function rememberCacheKey(cache, key) {
  try {
    const raw = cache.get(CACHE_INDEX_KEY);
    let keys = raw ? JSON.parse(raw) : [];
    if (keys.indexOf(key) >= 0) return;
    keys.push(key);
    if (keys.length > 400) keys = keys.slice(-400); // 増えすぎたら古いものから捨てる
    cache.put(CACHE_INDEX_KEY, JSON.stringify(keys), CACHE_TTL);
  } catch (e) {}
}

// 試合の保存やデータ修正のあとに、作り置きしたページを全部捨てる
function invalidatePageCaches() {
  const cache = CacheService.getScriptCache();
  try {
    const raw = cache.get(CACHE_INDEX_KEY);
    const keys = raw ? JSON.parse(raw) : [];
    if (keys.length) cache.removeAll(keys);
    cache.remove(CACHE_INDEX_KEY);
  } catch (e) {}
  // 接頭辞なしで保存している古いキーも念のため消す
  try { cache.removeAll(["index", "music", "seasonList2", "aliasData", "knownNames"]); } catch (e) {}
}

function doPost(e) {
  try {
    const d = JSON.parse(e.postData.contents);
    if (d.action === "liveStart") return json(liveStart(d));
    if (d.action === "livePA") return json(livePA(d));
    if (d.action === "liveUndo") return json(liveUndo(d));
    if (d.action === "liveEnd") return json(liveEnd(d));
    if (d.action === "liveState") return json(liveSetState(d));
    if (d.action === "saveTs") return json(saveTsText(d.sheet, d.text));
    return json(saveGame(d)); // 試合終了時の本保存
  } catch (err) {
    return json({ ok: false, error: String(err) });
  }
}

// google.script.run から呼べるディスパッチ関数（record ページ用）
function recordAction(d) {
  if (d.action === "liveStart") return liveStart(d);
  if (d.action === "livePA") return livePA(d);
  if (d.action === "liveUndo") return liveUndo(d);
  if (d.action === "liveEnd") return liveEnd(d);
  if (d.action === "liveState") return liveSetState(d);
  if (d.action === "saveTs") return saveTsText(d.sheet, d.text);
  return saveGame(d);
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
function htmlOut(s) {
  // GASはHTMLをiframeで包むため、viewportは addMetaTag で外側ページに設定する必要がある
  return HtmlService.createHtmlOutput(s)
    .setTitle("ピンポン野球 速報")
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}
// ---------------- シーズン管理（複数スプレッドシート対応） ----------------
// ロースター（楽曲登録）のスプレッドシートに「シーズン」シートを作り、1行ずつ追記していく:
//   A: シーズン名   B: スプレッドシートURL   C: 現行（TRUE/○ のとき今シーズン）
// 新シーズンは1行足して現行にするだけ。GAS・サイト・アプリのURLは変わらない。
const SEASON_SHEET = "シーズン";
var _seasonId = "";   // リクエストで選択中のシーズンID（"" = 現行）
var _bookCache = {};  // id -> Spreadsheet（同一リクエスト内の再オープンを防ぐ）

function boundBook() { return SpreadsheetApp.getActiveSpreadsheet(); }
function rosterBook() {
  try { return ROSTER_SS_ID ? SpreadsheetApp.openById(ROSTER_SS_ID) : boundBook(); }
  catch (e) { return boundBook(); }
}

// シーズン一覧 [{label,id,current}]。登録が無ければ現行（=バインド先）のみ。10分キャッシュ
function seasonList() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get("seasonList2");
  if (hit) { try { return JSON.parse(hit); } catch (e) {} }
  let out = [];
  try {
    const sh = rosterBook().getSheetByName(SEASON_SHEET);
    if (sh && sh.getLastRow() >= 2) {
      const v = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues();
      v.forEach(function (r) {
        const label = String(r[0] || "").trim();
        const url = String(r[1] || "").trim();
        if (!label || !url) return;
        const id = fileId(url) || url;
        const c = r[2];
        const cur = c === true || /^(true|○|◯|現行|current)$/i.test(String(c).trim());
        // D列に成績シート名があれば「成績のみシーズン」。試合データが無く、通算にだけ加算する
        const statsSheet = String(r[3] || "").trim();
        out.push({ label: label, id: id, current: cur, statsSheet: statsSheet });
      });
    }
  } catch (e) { out = []; }
  if (out.length === 0) out = [{ label: "今シーズン", id: boundBook().getId(), current: true, statsSheet: "" }];
  else if (!out.some(function (s) { return s.current; })) {
    const firstNormal = out.filter(function (s) { return !s.statsSheet; })[0];
    (firstNormal || out[0]).current = true;
  }
  try { cache.put("seasonList2", JSON.stringify(out), 600); } catch (e) {}
  return out;
}
// 試合データを持つシーズン（試合一覧・シーズン切り替えに出すもの）
function playableSeasons() {
  return seasonList().filter(function (s) { return !s.statsSheet; });
}
function currentSeasonId() {
  const c = seasonList().filter(function (s) { return s.current; })[0];
  return c ? c.id : boundBook().getId();
}
function activeSeasonId() { return _seasonId || currentSeasonId(); }
function seasonQ() { return _seasonId ? "&season=" + encodeURIComponent(_seasonId) : ""; }
function seasonParam() { return _seasonId ? "season=" + encodeURIComponent(_seasonId) : ""; }
// フォームに入れる隠しフィールド（選択シーズンを維持）
function seasonHidden() { return _seasonId ? '<input type="hidden" name="season" value="' + esc(_seasonId) + '">' : ""; }

function bookById(id) {
  if (_bookCache[id]) return _bookCache[id];
  let b;
  try { b = SpreadsheetApp.openById(id); } catch (e) { b = boundBook(); }
  _bookCache[id] = b;
  return b;
}
// すべての読み書きの入口。選択中シーズン（既定=現行）のスプレッドシートを返す
function ss() { return bookById(activeSeasonId()); }

// ---------------- 選手名の正規化（表記ゆれ・フルネームの統一） ----------------
// 別名はロースター（楽曲登録）のスプレッドシートの「選手別名」シートで管理する:
//   A: 正式名   B: 別名（この名前を見つけたら正式名に読み替える）
// 例) 冨髙 / 冨高、谷遼 / 谷。行を足すだけで今後の表記ゆれにも対応できる。
// シートの列は見出し名で探す: 正式名 / フルネーム / 別名
const ALIAS_SHEET = "選手別名";
var _aliasData = null;  // { alias: {別名->正式名}, full: {正式名->フルネーム} }
var _knownNames = null; // 正式名の集合（名簿のA列）

function aliasData() {
  if (_aliasData) return _aliasData;
  const cache = CacheService.getScriptCache();
  const hit = cache.get("aliasData");
  if (hit) { try { _aliasData = JSON.parse(hit); return _aliasData; } catch (e) {} }
  const alias = {}, full = {}, retired = {};
  try {
    const sh = rosterBook().getSheetByName(ALIAS_SHEET);
    if (sh && sh.getLastRow() >= 2) {
      const v = sh.getDataRange().getValues();
      const hdr = (v[0] || []).map(function (x) { return stripSpace(x); });
      function col(label, fallback) {
        for (let i = 0; i < hdr.length; i++) if (hdr[i].indexOf(label) === 0) return i;
        return fallback;
      }
      const cOff = col("正式名", 0);
      const cFull = col("フルネーム", -1);
      const cAlias = col("別名", cFull >= 0 ? 2 : 1);
      const cRetired = col("退団", -1);
      for (let r = 1; r < v.length; r++) {
        const official = stripSpace(v[r][cOff]);
        if (!official) continue;
        if (cFull >= 0) {
          // フルネームは表示専用。「橋本 大輝」の区切りを残すため前後だけ整える
          const f = String(v[r][cFull] == null ? "" : v[r][cFull]).replace(/[\s　]+/g, " ").trim();
          if (f) full[official] = f;
        }
        if (cAlias >= 0) {
          // 別名は「,」「、」区切りで複数書ける
          stripSpace(v[r][cAlias]).split(/[,、]/).forEach(function (a) {
            if (a && a !== official) alias[a] = official;
          });
        }
        if (cRetired >= 0) {
          const rv = v[r][cRetired];
          if (rv === true || /^(true|○|◯|退団|1|yes)$/i.test(stripSpace(rv))) retired[official] = 1;
        }
      }
    }
  } catch (e) {}
  _aliasData = { alias: alias, full: full, retired: retired };
  try { cache.put("aliasData", JSON.stringify(_aliasData), 600); } catch (e) {}
  return _aliasData;
}
function aliasMap() { return aliasData().alias; }

// 退団したか（選手別名シートの「退団」列で管理）
function isRetired(name) {
  const r = aliasData().retired || {};
  return !!r[stripSpace(name)];
}

// カタカナ→ひらがなに揃える（あいうえお順に並べるため）
function toHiragana(s) {
  return String(s == null ? "" : s).replace(/[ァ-ヶ]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0x60);
  });
}

// 名簿（楽曲登録シート）の在籍メンバーを、フリガナのあいうえお順で返す
// [{ name: 正式名, kana: フリガナ, display: 表示名 }]
function rosterMembersSorted(includeRetired) {
  const sh = rosterBook().getSheetByName(ROSTER_SHEET);
  const out = [];
  if (!sh || sh.getLastRow() < 2) return out;
  const v = sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues();
  v.forEach(function (r) {
    const name = stripSpace(r[0]);
    if (!name || /^https?:/i.test(name)) return;       // 名前が無い行＝URL行
    if (!includeRetired && isRetired(name)) return;    // 退団者は除く
    out.push({ name: name, kana: toHiragana(stripSpace(r[1])), display: displayName(name) });
  });
  out.sort(function (a, b) {
    const ka = a.kana || toHiragana(a.name), kb = b.kana || toHiragana(b.name);
    if (ka === kb) return a.name < b.name ? -1 : 1;
    return ka < kb ? -1 : 1;
  });
  return out;
}

// 画面表示用の名前（フルネームが登録されていればそれを使う）
function displayName(name) {
  const n = stripSpace(name);
  if (!n) return "";
  return aliasData().full[n] || n;
}

// 名簿（楽曲登録シート）のA列 = 正式名の一覧
function knownNames() {
  if (_knownNames) return _knownNames;
  const cache = CacheService.getScriptCache();
  const hit = cache.get("knownNames");
  if (hit) { try { _knownNames = JSON.parse(hit); return _knownNames; } catch (e) {} }
  const k = {};
  try {
    const sh = rosterBook().getSheetByName(ROSTER_SHEET);
    if (sh && sh.getLastRow() >= 2) {
      const v = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
      v.forEach(function (r) { const n = stripSpace(r[0]); if (n) k[n] = 1; });
    }
  } catch (e) {}
  // 別名シートの「正式名」も正式名として扱う。
  // これで「原田奏」のような別人のフルネームが「原田」に丸められるのを防げる
  try {
    const f = aliasData().full;
    Object.keys(f).forEach(function (n) { k[n] = 1; });
    const sh2 = rosterBook().getSheetByName(ALIAS_SHEET);
    if (sh2 && sh2.getLastRow() >= 2) {
      const v2 = sh2.getRange(2, 1, sh2.getLastRow() - 1, 1).getValues();
      v2.forEach(function (r) { const n = stripSpace(r[0]); if (n) k[n] = 1; });
    }
  } catch (e) {}
  _knownNames = k;
  try { cache.put("knownNames", JSON.stringify(k), 600); } catch (e) {}
  return k;
}

function stripSpace(s) {
  return String(s == null ? "" : s).replace(/[\s　]+/g, "").trim();
}

// 選手名の正規化。空白除去 → 別名表 → フルネームなら既知の苗字に丸める
function normName(raw) {
  const s = stripSpace(raw);
  if (!s) return "";
  const A = aliasMap();
  if (A[s]) return A[s];
  const K = knownNames();
  if (K[s]) return s; // すでに正式名
  // 「橋本大輝」のようなフルネームは、名簿にある苗字（2文字以上）に丸める
  if (s.length >= 3) {
    let best = "";
    for (const k in K) {
      if (k.length >= 2 && s.indexOf(k) === 0 && k.length > best.length) best = k;
    }
    if (best) return best;
  }
  return s;
}

// 一度だけ実行: ロースターのスプレッドシートに「選手別名」シートを作り、判明分を埋める。
// 空欄のフルネームは後から手で埋めればOK（サイトはフルネームがあればそちらを表示する）。
function setupAliasSheet() {
  const book = rosterBook();
  let sh = book.getSheetByName(ALIAS_SHEET);
  if (!sh) sh = book.insertSheet(ALIAS_SHEET);
  sh.clear();
  sh.getRange(1, 1, 1, 4).setValues([
    ["正式名", "フルネーム（苗字 名前）", "別名（カンマ区切り）", "退団（TRUEでフォームの候補から外す）"]
  ]);

  // 自己紹介PDF（2026）と過去のスプレッドシートから判明しているフルネーム・表記ゆれ
  const seed = [
    // ---- 現役メンバー（自己紹介2026より） ----
    ["上坂", "上坂 知弘", ""],
    ["上野", "上野 悠仁", "上野悠仁"],
    ["中根", "中根 拓海", ""],
    ["中山", "中山 和輝", ""],
    ["仙田", "仙田 晴真", ""],
    ["俣野", "俣野 亜知", ""],
    ["冨髙", "冨髙 晃生", "冨高"],
    ["原田", "原田 幸紀", ""],
    ["吉田", "吉田 実紘", ""],
    ["堀江", "堀江 祥吾", "堀江祥吾"],
    ["大嶋", "大嶋 寿弥", ""],
    ["大庭", "大庭 稜平", ""],
    ["山村", "山村 隆太", "山村隆太"],
    ["川勝", "川勝 太智", ""],
    ["布目", "布目 大貴", ""],
    ["新井", "新井 望斗", ""],
    ["杉江", "杉江 海飛", ""],
    ["林", "林 康平", ""],
    ["梅谷", "梅谷 修平", ""],
    ["橋本", "橋本 大輝", "橋本大輝"],
    ["湯浅", "湯浅 遼", ""],
    ["玉木", "玉木 翔大", ""],
    ["田中", "田中 蓮", ""],
    ["石田", "石田 晃己", ""],
    ["藤田", "藤田 裕輝", "藤田裕輝"],
    ["藤田拓", "藤田 拓登", "藤田拓登"],
    // 「谷」は2026年以降＝谷遼。谷彬は別人なので必ず別行にしておく
    ["谷遼", "谷 遼", "谷"],
    ["谷彬", "谷 彬", "", true],
    ["野平", "野平 悠太朗", ""],
    ["金田", "金田 康希", ""],
    ["鵜飼", "鵜飼 泰佑", ""],
    ["練石", "錬石 悠太郎", "錬石"],
    ["清水川", "清水川 摩紘", "清水川摩紘"],
    ["西村", "西村 匡矢", "西村匡矢"],
    // ---- 過去メンバー（2022〜2023）。第4要素 true = 退団（フォームの候補に出さない）----
    ["中村", "中村 颯冴", "中村颯冴", true],
    ["伊藤", "伊藤 諒", "伊藤諒", true],
    ["八木", "八木 俊介", "八木俊介", true],
    ["兼坂", "兼坂 太陽", "兼坂太陽", true],
    ["加藤", "加藤 弘之", "加藤弘之", true],
    ["小林", "小林 晃一良", "小林晃一良", true],
    ["山本", "山本 将人", "山本将人", true],
    ["川人", "川人 祐太", "川人祐太", true],
    ["幡谷", "幡谷 健斗", "幡谷健斗", true],
    ["栁田", "栁田 遥仁", "栁田遥仁", true],
    // 2022年の「原田奏」は現在の「原田幸紀」とは別人。同姓で混ざらないよう別行にする
    ["原田奏", "原田 奏", "", true],
    ["井上哲", "井上 哲", "", true],
    ["山崎真治", "山崎 真治", "", true],
    ["澤江優太朗", "澤江 優太朗", "", true],
    ["石堀朝陽", "石堀 朝陽", "", true],
    ["石山和暉", "石山 和暉", "", true],
    ["石黒遥大", "石黒 遥大", "", true],
    ["秋吉悠希", "秋吉 悠希", "", true],
    ["ﾊﾞﾙﾃﾞｽﾌﾗﾝｼｽｺ", "ﾊﾞﾙﾃﾞｽ ﾌﾗﾝｼｽｺ", "", true],
    // 2024〜2025に在籍。フルネーム不明・現在は未在籍と思われる
    ["大寺", "", "", true],
    ["南部", "", "", true],
    ["大野", "", "", true],
    ["中澤", "", "", true],
    ["鈴木", "", "", true]
  ];
  // 名簿にいるがフルネームが分からない人は、正式名だけ入れて空欄で用意しておく
  const have = {};
  seed.forEach(function (r) { have[r[0]] = 1; });
  const K = knownNames();
  Object.keys(K).sort().forEach(function (n) {
    if (!have[n]) seed.push([n, "", "", ""]);
  });
  // 4列に揃える
  const rows4 = seed.map(function (r) {
    return [r[0], r[1] || "", r[2] || "", r[3] === true ? true : ""];
  });

  sh.getRange(2, 1, rows4.length, 4).setValues(rows4);
  sh.setFrozenRows(1);
  try { CacheService.getScriptCache().removeAll(["aliasData", "knownNames"]); } catch (e) {}
  return "「" + ALIAS_SHEET + "」シートを用意しました（" + rows4.length + "行）。\n" +
    "・フルネーム欄が空の人は「苗字 名前」の形（半角スペース区切り）で埋めてください。\n" +
    "・退団した人はD列に TRUE を入れると、フォームの名前候補から外れます。";
}

// ---------------- 新シーズンの用意 ----------------
// 今シーズンのスプレッドシートをコピーしたあと、この関数で中身を空にする。
// 消すもの: 日付シート（1試合1枚）/ 月別の経過 / 月間成績 / LIVE / 戦評・タイムスタンプの中身
// 残すもの: 全試合経過（見出しだけ）/ シーズン通算成績 / 左右登録 など
//
// 使い方:
//   1) 今シーズンのスプシを「ファイル → コピーを作成」でコピー
//   2) スクリプトプロパティ NEW_SEASON_URL にコピーのURLを入れる
//   3) prepareNewSeasonDryRun を実行 → 何を消すかログで確認
//   4) 問題なければ prepareNewSeason を実行
//   5) 「シーズン」シートに行を足して、新シーズンの C列 を TRUE にする

function prepareNewSeasonDryRun() { return prepareNewSeason_(true); }
function prepareNewSeason() { return prepareNewSeason_(false); }

function prepareNewSeason_(dryRun) {
  const id = fileId(newSeasonUrl());
  if (!id) return "スクリプトプロパティに NEW_SEASON_URL を追加してから実行してください\n" +
    "（プロジェクトの設定 → スクリプト プロパティ → プロパティを追加 / 値はコピーしたスプレッドシートのURL）";
  const cur = currentSeasonId();
  if (id === cur) {
    return "中止しました: 指定されたのは今の現行シーズンのスプレッドシートです。\n" +
      "コピーを作って、そのURLを指定してください（元のデータが消えるのを防ぐため）。";
  }
  let book;
  try { book = SpreadsheetApp.openById(id); }
  catch (e) { return "そのスプレッドシートを開けません: " + e; }

  const del = [], clear = [], keep = [];
  book.getSheets().forEach(function (sh) {
    const n = sh.getName();
    if (/^\d{4}-\d{2}-\d{2}/.test(n) || /^\d{8}$/.test(n)) del.push(n);            // 日付シート
    else if (n !== ALL_GAMES && n.indexOf("試合経過") >= 0) del.push(n);            // 月別の経過
    else if (n !== SEISEKI_TEMPLATE && /成績$/.test(n)) del.push(n);                // 月間成績
    else if (liveSlotOfSheet(n) > 0) del.push(n);                                   // LIVE / LIVE2 …
    else if (n === ALL_GAMES || n === REVIEW_SHEET || n === TS_SHEET) clear.push(n); // 中身だけ消す
    else keep.push(n);                                                              // そのまま残す
  });

  const lines = [];
  lines.push((dryRun ? "【確認のみ・まだ変更していません】" : "【実行しました】") + " 対象: " + book.getName());
  lines.push("");
  lines.push("■ シートごと消す（" + del.length + "枚）");
  lines.push("　" + (del.join(", ") || "なし"));
  lines.push("");
  lines.push("■ 中身だけ消して見出しは残す（" + clear.length + "枚）");
  lines.push("　" + (clear.join(", ") || "なし"));
  lines.push("");
  lines.push("■ そのまま残す（" + keep.length + "枚）");
  lines.push("　" + (keep.join(", ") || "なし"));

  if (!dryRun) {
    del.forEach(function (n) {
      const sh = book.getSheetByName(n);
      if (sh) book.deleteSheet(sh);
    });
    clear.forEach(function (n) {
      const sh = book.getSheetByName(n);
      if (!sh) return;
      if (sh.getLastRow() >= 2) sh.deleteRows(2, sh.getLastRow() - 1);
    });
    // 全試合経過の見出しを入れ直す（空だとレイアウト判定が効かなくなる）
    const all = book.getSheetByName(ALL_GAMES);
    if (all) {
      all.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
      all.getRange(1, PBLOCK_COL, 1, PBLOCK_HEADER.length).setValues([PBLOCK_HEADER]);
    }
    const rv = book.getSheetByName(REVIEW_SHEET);
    if (rv) rv.getRange(1, 1, 1, 1).setNumberFormat("@");
    const ts = book.getSheetByName(TS_SHEET);
    if (ts) {
      ts.getRange(1, 1, 1, 3).setValues([["試合シート名", "本文", "更新日時"]]);
      ts.getRange(1, 1, 1, 1).setNumberFormat("@");
    }
    SpreadsheetApp.flush();
    lines.push("");
    lines.push("全試合経過の見出しを入れ直しました。");
    lines.push("");
    lines.push("▼ 次にやること");
    lines.push("1. 「シーズン」シート（楽曲登録のスプシ）を開く");
    lines.push("2. 今の現行シーズンの行の C列 を空にする");
    lines.push("3. 新しい行を足して A=シーズン名 / B=このURL / C=TRUE");
    lines.push("   " + book.getUrl());
    lines.push("4. GASで clearSiteCache → publishReset → publishSite を実行");
  } else {
    lines.push("");
    lines.push("問題なければ prepareNewSeason を実行してください。");
  }
  const msg = lines.join("\n");
  Logger.log(msg);
  return msg;
}

// 一度だけ実行: ロースターのスプレッドシートに「シーズン」シートを作り、現行シーズンを1行入れる
function setupSeasonSheet() {
  const book = rosterBook();
  let sh = book.getSheetByName(SEASON_SHEET);
  if (!sh) sh = book.insertSheet(SEASON_SHEET);
  if (sh.getLastRow() < 1) {
    // D列（成績シート名）を入れた行は「成績のみの年度」＝通算にだけ加算し、試合一覧には出さない
    sh.getRange(1, 1, 1, 4).setValues([["シーズン名", "スプレッドシートURL", "現行", "成績シート名（成績のみの年度）"]]);
  }
  if (sh.getLastRow() < 2) {
    const url = "https://docs.google.com/spreadsheets/d/" + boundBook().getId() + "/edit";
    sh.getRange(2, 1, 1, 4).setValues([["今シーズン", url, true, ""]]);
  }
  try { CacheService.getScriptCache().remove("seasonList2"); } catch (e) {}
  return "「" + SEASON_SHEET + "」シートを用意しました。行を足してシーズンを増やせます。";
}

// ---------------- 1) 試合終了時の本保存 ----------------

function saveGame(d) {
  // 複数の端末が同時刻に試合終了を送ってくることがある。
  // シート名の採番と「全試合経過」への追記が同時に走ると上書き・重複が起きるため直列化する。
  const lock = LockService.getScriptLock();
  try { lock.waitLock(120000); } catch (e) {
    return { ok: false, error: "他の端末が保存中です。少し待ってからもう一度お試しください。" };
  }
  try {
    return saveGameLocked(d);
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function saveGameLocked(d) {
  const book = ss();
  // 試合日ごとの新シート（重複したら -2, -3 …）
  let name = d.date, i = 2;
  while (book.getSheetByName(name)) { name = d.date + "-" + i; i++; }
  // #3 新しい試合シートは一番右（末尾）に作る
  const sheet = book.insertSheet(name, book.getNumSheets());
  sheet.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
  sheet.getRange(1, PBLOCK_COL, 1, PBLOCK_HEADER.length).setValues([PBLOCK_HEADER]);
  writeGame(sheet, 2, d);

  const allSheet = book.getSheetByName(ALL_GAMES);
  appendGame(allSheet, d);

  // #1 該当月の「N月試合経過」へ追記。無ければ経過シート＋「N月間成績」を自動作成
  const month = parseInt(d.date.split("-")[1], 10);
  const monthly = ensureMonthlySheets(book, month);
  if (monthly) appendGame(monthly, d);

  // YouTube用タイムスタンプ本文（ブラウザ版スコアブックが送ってくる）を保存
  if (d.ytText) { try { saveTsText(name, d.ytText); } catch (e) {} }

  SpreadsheetApp.flush();
  // 試合が増えたので、関係するページのキャッシュを消して次の表示で作り直させる
  invalidatePageCaches();
  // 静的ファイル（試合一覧＋この試合）も更新しておく。失敗しても保存は成功扱いにする
  try { if (ghToken()) publishSite([name]); } catch (e) { Logger.log("静的書き出しに失敗: " + e); }
  // 成績と選手ページも中身が変わったが、ここで全部書き出すと記録操作が止まる。
  // 「古くなった」印だけ付けて、あとは publishPending のトリガーに任せる。
  // 変わるのは今シーズン通算・この試合の月・全シーズン通算だけ（他の月や過去シーズンは不変）
  markDirty_(["cur", monthly ? "month:" + monthly.getName() : "", "career"]);
  return { ok: true, sheet: name, allGames: !!allSheet, monthly: monthly ? monthly.getName() : null };
}

// ---- YouTube用タイムスタンプ本文の保存/取得（試合ごと・複数端末で閲覧するため） ----
// 専用シート「タイムスタンプ」に [試合シート名, 本文, 更新日時] を1試合1行で持つ。
// このシートは ?view=ts を開いたときだけ読むので、試合一覧など他ページの速度には影響しない。
/**
 * シートの左から cols 列を全部読む。まとめて書き出している間だけ、読んだものを覚えておく。
 * 戦評・タイムスタンプは長い文章が入っていて、試合ページを1枚作るたびに丸ごと読み直すと
 * 遅かった（過去シーズンの試合ページが1枚5〜6秒かかっていた）。書き込んだら forgetSheetMemo_ で捨てる
 */
function sheetValuesMemo_(name, cols) {
  const book = ss();
  const k = "v:" + book.getId() + "/" + name;
  if (_rowsMemo && _rowsMemo[k]) return _rowsMemo[k];
  const sh = book.getSheetByName(name);
  if (!sh) return null;
  const n = sh.getLastRow();
  const v = n < 1 ? [] : sh.getRange(1, 1, n, Math.min(cols, sh.getMaxColumns())).getValues();
  if (_rowsMemo) _rowsMemo[k] = v;
  return v;
}
function forgetSheetMemo_(name) {
  if (_rowsMemo) delete _rowsMemo["v:" + ss().getId() + "/" + name];
}

function getTsText(name) { return getTsInfo_(name).text; }
/**
 * タイムスタンプの行をまとめて返す。{ text: 本文, url: YouTubeの動画URL, off: ずれ（秒） }
 * 本文は記録したときの時刻のまま持ち、表示や動画リンクのときに off だけずらす。
 */
function getTsInfo_(name) {
  const v = sheetValuesMemo_(TS_SHEET, 5);
  if (v && v.length >= 2) {
    for (let r = 1; r < v.length; r++) {
      // 日付として数値化された古い行も読めるように、キーを揃えてから比べる
      if (tsKeyOf(v[r][0]) === String(name)) {
        return { text: String(v[r][1] || ""), url: String(v[r][3] || "").trim(), off: Math.round(+v[r][4] || 0) };
      }
    }
  }
  return { text: "", url: "", off: 0 };
}

/** タイムスタンプシートの行番号（無ければ作る） */
function tsRowOf_(name) {
  const book = ss();
  let sh = book.getSheetByName(TS_SHEET);
  if (!sh) {
    sh = book.insertSheet(TS_SHEET, book.getNumSheets());
    sh.getRange(1, 1, 1, 5).setValues([["試合シート名", "本文", "更新日時", "YouTube", "ずれ（秒）"]]);
  }
  const last = sh.getLastRow();
  const keys = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
  for (let r = 0; r < keys.length; r++) {
    if (tsKeyOf(keys[r][0]) === String(name)) return { sh: sh, row: r + 2 };
  }
  // シート名（2026-08-20 など）は、そのまま書くと日付と見なされ数値になってしまう。
  // 書式を「書式なしテキスト」にしてから入れることで文字列のまま保つ。
  sh.getRange(last + 1, 1).setNumberFormat("@").setValue(String(name));
  return { sh: sh, row: last + 1 };
}

/** YouTube の動画IDを取り出す（watch?v= / youtu.be / live / shorts / embed）。取れなければ "" */
function youtubeIdOf_(url) {
  const m = String(url || "").match(/(?:[?&]v=|youtu\.be\/|\/live\/|\/shorts\/|\/embed\/)([A-Za-z0-9_-]{11})/);
  return m ? m[1] : "";
}

/** 動画リンクとずれを登録し、試合ページを書き出し直す */
function saveTsLink_(name, url, off) {
  const at = tsRowOf_(name);
  if (!String(at.sh.getRange(1, 4).getValue())) at.sh.getRange(1, 4, 1, 2).setValues([["YouTube", "ずれ（秒）"]]);
  at.sh.getRange(at.row, 4, 1, 2).setValues([[url, off]]);
  forgetSheetMemo_(TS_SHEET);
  try { CacheService.getScriptCache().remove("ts:" + name); } catch (e) {}
  publishGamePage_(name);
}

/** 試合ページ1枚だけ作り直す（キャッシュを捨て、書き出し済みのページも差し替える） */
function publishGamePage_(name) {
  const sk = "S" + String(activeSeasonId()).slice(-10) + ":";
  try { CacheService.getScriptCache().remove(sk + "g:" + name); } catch (e) {}
  if (!ghToken()) return;
  try {
    const q = "view=game&sheet=" + encodeURIComponent(name) + seasonQ();
    ghCommit_([{ path: "p/" + queryKey_(q) + ".html", content: rawHtml(renderGame(name)) }],
      "試合ページを書き出し: " + name + " (" + SITE_VER + ")");
  } catch (e) { Logger.log("試合ページの書き出しに失敗: " + e); }
}

/** 本文の「各選手の打席」から、打席ごとの時刻（秒）を読む。{ "表": {選手: [秒…]}, "裏": {…} } */
function tsPaTimes_(text) {
  const out = { "表": {}, "裏": {} };
  let inPa = false, tb = "", who = "";
  String(text || "").split(/\r?\n/).forEach(function (line) {
    const s = line.trim();
    if (s === "各選手の打席") { inPa = true; return; }
    if (!inPa) return;
    if (s === "先攻チーム") { tb = "表"; return; }
    if (s === "後攻チーム") { tb = "裏"; return; }
    if (!tb) return;
    const t = s.match(/^(?:(\d+):)?(\d{1,2}):(\d{2})\s+第\d+打席/);
    if (t && who) {
      (out[tb][who] = out[tb][who] || []).push((+t[1] || 0) * 3600 + (+t[2]) * 60 + (+t[3]));
      return;
    }
    const n = s.match(/^\d+\.(.+)$/);
    if (n) who = normName(n[1]);
  });
  return out;
}
function saveTsText(name, text) {
  const book = ss();
  let sh = book.getSheetByName(TS_SHEET);
  if (!sh) {
    sh = book.insertSheet(TS_SHEET, book.getNumSheets());
    sh.getRange(1, 1, 1, 3).setValues([["試合シート名", "本文", "更新日時"]]);
  }
  const last = sh.getLastRow();
  const keys = last >= 2 ? sh.getRange(2, 1, last - 1, 1).getValues() : [];
  let row = -1;
  for (let r = 0; r < keys.length; r++) {
    if (tsKeyOf(keys[r][0]) === String(name)) { row = r + 2; break; }
  }
  if (row < 0) row = last + 1;
  // シート名（2026-08-20 など）は、そのまま書くと日付と見なされ数値になってしまう。
  // 書式を「書式なしテキスト」にしてから入れることで文字列のまま保つ。
  const nameCell = sh.getRange(row, 1);
  nameCell.setNumberFormat("@").setValue(String(name));
  sh.getRange(row, 2, 1, 2).setValues([[text, new Date()]]);
  forgetSheetMemo_(TS_SHEET);
  try { CacheService.getScriptCache().remove("ts:" + name); } catch (e) {}
  return { ok: true };
}

// タイムスタンプシートのA列を試合シート名に戻す。
// 過去に日付として数値化されてしまった行（例: 46254）も YYYY-MM-DD に読み替える。
function tsKeyOf(v) {
  if (v instanceof Date) return Utilities.formatDate(v, "Asia/Tokyo", "yyyy-MM-dd");
  const s = String(v == null ? "" : v).trim();
  if (/^\d{5}(\.0+)?$/.test(s)) { // Excel/Sheets のシリアル値
    const base = new Date(1899, 11, 30);
    const d = new Date(base.getTime() + parseInt(s, 10) * 86400000);
    return Utilities.formatDate(d, "Asia/Tokyo", "yyyy-MM-dd");
  }
  return s;
}

// 過去に日付として数値化されてしまったタイムスタンプシートのA列を、文字列の試合シート名に直す。
// 1回実行すれば直り、以後は書き込み時に文字列で保たれる。
function repairTimestampSheet() {
  const sh = ss().getSheetByName(TS_SHEET);
  if (!sh || sh.getLastRow() < 2) return "「" + TS_SHEET + "」シートにデータがありません";
  const last = sh.getLastRow();
  const range = sh.getRange(2, 1, last - 1, 1);
  const v = range.getValues();
  const fixed = [];
  const out = [];
  for (let i = 0; i < v.length; i++) {
    const before = v[i][0];
    const key = tsKeyOf(before);
    out.push([key]);
    if (String(before) !== key) fixed.push(String(before) + " → " + key);
  }
  range.setNumberFormat("@").setValues(out);
  try { CacheService.getScriptCache().removeAll(["index"]); } catch (e) {}
  const msg = fixed.length
    ? "修正しました（" + fixed.length + "件）:\n  " + fixed.join("\n  ")
    : "修正が必要な行はありませんでした";
  Logger.log(msg);
  return msg;
}

// その月の月間経過シートを返す。無ければ「N月試合経過」＋「N月間成績」を新規作成
function ensureMonthlySheets(book, month) {
  // 既存の範囲シート（"4-5月月間試合経過" 等）がこの月を含むならそれを使う（後方互換）
  const ranged = findMonthlySheet(book, month);
  if (ranged) return ranged;
  const name = month + "月試合経過";
  let sh = book.getSheetByName(name);
  if (sh) return sh;
  // 新規作成: 経過シート（ヘッダー付き）
  sh = book.insertSheet(name, book.getNumSheets());
  sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
  sh.getRange(1, PBLOCK_COL, 1, PBLOCK_HEADER.length).setValues([PBLOCK_HEADER]);
  // 成績シートをテンプレ複製で作成（A1に経過シート名を入れると全数式が追従する）
  createMonthlySeiseki(book, month, name);
  return sh;
}

function createMonthlySeiseki(book, month, keikaName) {
  const seisekiName = month + "月間成績";
  if (book.getSheetByName(seisekiName)) return;
  const tmpl = book.getSheetByName(SEISEKI_TEMPLATE);
  if (!tmpl) return; // テンプレが無ければ成績シートはスキップ（経過シートだけ作る）
  const copy = tmpl.copyTo(book);
  copy.setName(seisekiName);
  copy.getRange("A1").setValue(keikaName); // 全数式 INDIRECT($A$1) がこの経過シートを参照
}

function num(v) {
  return (v !== "" && /^-?\d+(\.\d+)?$/.test(v)) ? Number(v) : v;
}

function appendGame(sheet, d) {
  if (!sheet) return;
  writeGame(sheet, sheet.getLastRow() + 1, d);
}

function writeGame(sheet, startRow, d) {
  if (d.playRows.length > 0) {
    const rows = d.playRows.map(r => r.map(num));
    sheet.getRange(startRow, 1, rows.length, HEADER.length).setValues(rows);
  }
  const n = Math.max(d.roster.length, d.pitchers.length, d.starters.length,
    d.holds.length, d.saves.length, 1);
  const block = [];
  for (let r = 0; r < n; r++) {
    block.push([
      d.roster[r] || "",
      d.pitchers[r] ? d.pitchers[r].name : "",
      d.pitchers[r] ? d.pitchers[r].runs : "",
      d.pitchers[r] ? d.pitchers[r].earned : "",
      d.starters[r] || "",
      r === 0 ? (d.win || "") : "",
      r === 0 ? (d.loss || "") : "",
      d.holds[r] || "",
      d.saves[r] || ""
    ]);
  }
  sheet.getRange(startRow, PBLOCK_COL, n, PBLOCK_HEADER.length).setValues(block);
}

function findMonthlySheet(book, month) {
  const re = /^(\d+)(?:-(\d+))?月月間試合経過$/;
  const sheets = book.getSheets();
  for (let i = 0; i < sheets.length; i++) {
    const m = sheets[i].getName().match(re);
    if (!m) continue;
    const lo = parseInt(m[1], 10);
    const hi = m[2] ? parseInt(m[2], 10) : lo;
    if (month >= lo && month <= hi) return sheets[i];
  }
  return null;
}

// ---------------- 2) メンバー・楽曲の同期 ----------------

function getRoster() {
  try {
    const book = ROSTER_SS_ID ? SpreadsheetApp.openById(ROSTER_SS_ID) : ss();
    const sh = book.getSheetByName(ROSTER_SHEET);
    if (!sh) return { ok: false, error: ROSTER_SHEET + " シートがありません", members: [] };
    const v = sh.getDataRange().getValues();
    const members = [];
    for (let r = 1; r < v.length; r++) {
      const name = (v[r][0] || "").toString().trim();
      if (!name) continue; // 名前が無い行はURL行（下段）なのでスキップ
      // 直下の行に名前が無ければ、それがこのメンバーのURL行
      const urlRow = (r + 1 < v.length && !(v[r + 1][0] || "").toString().trim()) ? v[r + 1] : null;
      function song(c) {
        const title = (v[r][c] || "").toString().trim();
        let id = urlRow ? fileId(urlRow[c]) : "";
        // 旧形式・貼り間違い対応: 上段のセルがURLならそこからIDを取る
        if (!id && /^https?:/.test(title)) id = fileId(title);
        if (!id) return null;
        return { id: id, name: /^https?:/.test(title) ? "" : title };
      }
      const bat = [];
      for (let c = 4; c <= 9; c++) { const s = song(c); if (s) bat.push(s); }
      const pit = [];
      for (let c = 10; c <= 12; c++) { const s = song(c); if (s) pit.push(s); }
      const na = song(13);
      const fab = song(14);
      const ch = song(15);
      const lch = song(16);
      const m = {
        name: name,
        furigana: (v[r][1] || "").toString().trim(),
        bat: (v[r][2] || "右").toString().trim(),
        throw: (v[r][3] || "右").toString().trim(),
        battingSongs: bat,
        pitchingSongs: pit
      };
      if (na) m.nameAnnounce = na;
      if (fab) m.firstAtBatSong = fab;
      if (ch) m.chanceSong = ch;
      if (lch) m.losingChanceSong = lch;
      members.push(m);
    }
    // システムアナウンス: S2=自動スタート, T2:AE2=先攻1〜12回, AF2:AQ2=後攻1〜12回, AS2:BG2=1番〜15番, BH2:BK2=投手交代
    const announcements = {};
    try {
      var asId = fileId(sh.getRange("S2").getValue());
      if (asId) announcements.autoStart = { id: asId, name: "" };
      var firstRow = sh.getRange("T2:AE2").getValues()[0];
      for (var i = 0; i < 12; i++) {
        var id = fileId(firstRow[i]);
        if (id) announcements["changeFirst" + (i + 1)] = { id: id, name: "" };
      }
      var secondRow = sh.getRange("AF2:AQ2").getValues()[0];
      for (var i = 0; i < 12; i++) {
        var id = fileId(secondRow[i]);
        if (id) announcements["changeSecond" + (i + 1)] = { id: id, name: "" };
      }
      var orderRow = sh.getRange("AS2:BG2").getValues()[0];
      for (var i = 0; i < 15; i++) {
        var id = fileId(orderRow[i]);
        if (id) announcements["order" + (i + 1)] = { id: id, name: "" };
      }
      // BH2:BK2 = 投手交代アナウンス（先攻前半/後半、後攻前半/後半）
      var pcRow = sh.getRange("BH2:BK2").getValues()[0];
      var pcKeys = ["pitchChangeFirst1","pitchChangeFirst2","pitchChangeSecond1","pitchChangeSecond2"];
      for (var i = 0; i < 4; i++) {
        var id = fileId(pcRow[i]);
        if (id) announcements[pcKeys[i]] = { id: id, name: "" };
      }
    } catch (e) { /* 列が無い場合は無視 */ }
    return { ok: true, members: members, announcements: announcements };
  } catch (err) {
    return { ok: false, error: String(err), members: [] };
  }
}

function getSong(id) {
  try {
    const f = DriveApp.getFileById(id);
    const b = f.getBlob();
    // mime を返さないと、受け取った側が種類を決められない。
    // Safari は blob の中身と種類が食い違うと再生を拒む（NotSupportedError）ので、
    // mp3 と決めつけず実際の種類をそのまま渡す（wav のアナウンスが鳴らなかった）
    return { ok: true, name: f.getName(), mime: b.getContentType(),
             dataBase64: Utilities.base64Encode(b.getBytes()) };
  } catch (err) {
    return { ok: false, error: String(err) };
  }
}

function fileId(v) {
  if (!v) return "";
  const m = v.toString().match(/[-\w]{25,}/);
  return m ? m[0] : "";
}

// ---------------- 4) リアルタイム速報の受信 ----------------

// 速報は「枠」を最大 LIVE_SLOTS 個持ち、別々の試合を同時に中継できる。
// 枠1だけは従来と同じ名前（シート LIVE / プロパティ liveMeta・liveState）にしてあるので、
// 枠を送ってこない旧クライアント（Androidアプリ）はそのまま枠1で動く。
function liveSheetName(slot) { return slot >= 2 ? LIVE_SHEET + slot : LIVE_SHEET; }
function liveMetaKey(slot) { return slot >= 2 ? "liveMeta" + slot : "liveMeta"; }
function liveStateKey(slot) { return slot >= 2 ? "liveState" + slot : "liveState"; }

// シート名 → 枠番号（速報シートでなければ 0）
function liveSlotOfSheet(name) {
  const s = String(name || "");
  if (s === LIVE_SHEET) return 1;
  const m = s.match(/^LIVE(\d+)$/);
  const n = m ? parseInt(m[1], 10) : 0;
  return (n >= 2 && n <= LIVE_SLOTS) ? n : 0;
}
function isLiveSheet(name) { return liveSlotOfSheet(name) > 0; }

// リクエストの枠番号。指定が無い旧クライアントは枠1として扱う
function slotOf(d) {
  const n = parseInt((d && d.slot) || 0, 10);
  return (n >= 1 && n <= LIVE_SLOTS) ? n : 1;
}

function liveSheet(slot) {
  const book = ss();
  const name = liveSheetName(slot || 1);
  return book.getSheetByName(name) || book.insertSheet(name);
}

// 試合開始時の枠の割り当て。
//   数字（1〜LIVE_SLOTS） … その枠を使う（再読込後に同じ試合を続ける場合）
//   "auto"               … 空いている一番小さい枠を渡す
//   指定なし              … 従来通り枠1
// 同時に2台が開始したとき同じ枠を配ってしまわないよう LockService で直列化する。
function assignLiveSlot(d) {
  const want = d ? d.slot : null;
  const n = parseInt(want, 10);
  if (n >= 1 && n <= LIVE_SLOTS) return n;
  if (String(want) !== "auto") return 1;
  const lock = LockService.getScriptLock();
  try { lock.waitLock(15000); } catch (e) {}
  try {
    const props = PropertiesService.getScriptProperties();
    for (let i = 1; i <= LIVE_SLOTS; i++) {
      if (props.getProperty(liveMetaKey(i))) continue;
      // 先に印を付けて他の端末に同じ枠を渡さないようにする（中身は liveStart が上書きする）
      props.setProperty(liveMetaKey(i), JSON.stringify({ date: "", stadium: "", slot: i }));
      return i;
    }
    return LIVE_SLOTS; // 全部埋まっていたら最後の枠を使い回す
  } finally {
    try { lock.releaseLock(); } catch (e) {}
  }
}

function liveStart(d) {
  const slot = assignLiveSlot(d);
  const sh = liveSheet(slot);
  sh.clear();
  sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
  PropertiesService.getScriptProperties().setProperty(
    liveMetaKey(slot), JSON.stringify({ date: d.date || "", stadium: d.stadium || "", slot: slot })
  );
  try { CacheService.getScriptCache().remove("index"); } catch (e) {}
  return { ok: true, slot: slot, sheet: liveSheetName(slot) };
}

function livePA(d) {
  const sh = liveSheet(slotOf(d));
  sh.getRange(sh.getLastRow() + 1, 1, 1, HEADER.length).setValues([d.row.map(num)]);
  return { ok: true };
}

function liveUndo(d) {
  const sh = liveSheet(slotOf(d));
  if (sh.getLastRow() >= 2) sh.deleteRow(sh.getLastRow());
  return { ok: true };
}

function liveEnd(d) {
  const slot = slotOf(d);
  // 未使用の枠を掃除するときにシートを作ってしまわないよう、あるときだけ消す
  const sh = ss().getSheetByName(liveSheetName(slot));
  if (sh) sh.clear();
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(liveMetaKey(slot));
  props.deleteProperty(liveStateKey(slot));
  try { CacheService.getScriptCache().remove("index"); } catch (e) {}
  return { ok: true };
}

function liveMeta(slot) {
  const s = PropertiesService.getScriptProperties().getProperty(liveMetaKey(slot || 1));
  return s ? JSON.parse(s) : null;
}

// どこか1枠でも試合中かどうか（試合一覧のキャッシュ時間の判定に使う）
function anyLive() {
  const props = PropertiesService.getScriptProperties();
  for (let i = 1; i <= LIVE_SLOTS; i++) if (props.getProperty(liveMetaKey(i))) return true;
  return false;
}

// 1球速報: 現在状況（現打者・カウント・投球経過）を保存
function liveSetState(d) {
  PropertiesService.getScriptProperties().setProperty(liveStateKey(slotOf(d)), JSON.stringify(d));
  return { ok: true };
}

function liveState(slot) {
  const s = PropertiesService.getScriptProperties().getProperty(liveStateKey(slot || 1));
  return s ? JSON.parse(s) : null;
}

// 速報枠を全部空にする（記録側の終了送信が届かず「試合中」が残ってしまったとき用）
function clearAllLive() {
  for (let i = 1; i <= LIVE_SLOTS; i++) liveEnd({ slot: i });
  invalidatePageCaches();
  return "速報枠を全部クリアしました";
}

// ---------------- 3) 速報サイト ----------------

function esc(s) {
  return String(s == null ? "" : s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// シート名の一覧は1リクエスト中に何度も要るので、ブックごとに覚えておく
var _sheetNameCache = {};
function sheetNamesOf(book) {
  const b = book || ss();
  const id = b.getId();
  if (!_sheetNameCache[id]) _sheetNameCache[id] = b.getSheets().map(function (s) { return s.getName(); });
  return _sheetNameCache[id];
}
function gameSheetNames() {
  return sheetNamesOf().filter(function (n) { return /^\d{4}-\d{2}-\d{2}/.test(n); });
}

// 全試合経過は数千行あるので、1回の実行の中では読み直さない。
// 試合ページを何十枚もまとめて書き出すとき（publishSite）に効く。
// シーズンごとに分けて持つ（1回の実行で過去シーズンのページも作るため、混ざらないように）
var _allRowsMemo = {};
function allGameRows() {
  const k = activeSeasonId();
  if (!_allRowsMemo[k]) _allRowsMemo[k] = rowsOf(ALL_GAMES);
  return _allRowsMemo[k];
}

// まとめて書き出している間だけ、読んだシートを覚えておく（選手ページ50枚が毎回
// 全試合経過を読み直すと遅い）。普段は覚えない。保存や速報で書き込んだ直後に
// 古い中身を返してしまわないよう、書き出し（renderChunk_）の間に限っている
var _rowsMemo = null;
function rowsOf(name, book) {
  const b = book || ss();
  if (!_rowsMemo) return rowsOfRaw_(name, b);
  const k = b.getId() + "/" + name;
  return _rowsMemo[k] || (_rowsMemo[k] = rowsOfRaw_(name, b));
}
function rowsOfRaw_(name, book) {
  const sh = (book || ss()).getSheetByName(name);
  if (!sh || sh.getLastRow() < 2) return [];
  // 打席記録は A〜AB(28列)だけ。getDataRange() だと右側の投手成績ブロック(AD列〜)まで
  // 読んでしまい、全試合経過のような大きいシートで無駄に遅くなる
  const L = layoutOf(book || ss());
  const cols = Math.min(28, Math.max(1, sh.getMaxColumns()));
  const v = sh.getRange(1, 1, sh.getLastRow(), cols).getValues();
  const rows = [];
  for (let r = 1; r < v.length; r++) {
    if (!v[r][0] && v[r][0] !== 0) continue;
    if (String(v[r][L.batter] || "") === "") continue; // 打者名が無い行は打席行でない
    rows.push(rowObj(v[r], L));
  }
  return rows;
}

// 試合一覧カード用の要約（球場・チーム名・スコア）をまとめて返す。
// 終了した試合の内容は変わらないので ScriptProperties に永続保存し、
// 一覧を開くたびに全試合シート（数十枚）を読み直さないようにする。
// これが無いとシート1枚ごとにスプレッドシートへ問い合わせが飛び、一覧の表示に十数秒かかる。
// 保存はシーズンごとに「1プロパティ」にまとめる。試合ごとに作るとプロパティが数十個に増え、
// スクリプトプロパティ画面が50個超で読み取り専用になってしまうため。
function gameSummaryKey() { return "gs1:" + String(activeSeasonId()).slice(-16); }

function gameSummaries(names) {
  const props = PropertiesService.getScriptProperties();
  const key = gameSummaryKey();
  let store = {};
  try {
    const raw = props.getProperty(key);
    if (raw) store = JSON.parse(raw) || {};
  } catch (e) { store = {}; }

  const map = {};
  let dirty = false;
  const book = ss();
  names.forEach(function (n, i) {
    // 直近3試合だけはシートの行数を見て、中身が入れ替わっていたら作り直す。
    // （試験の試合を消して同じ名前で本番を保存すると、名前が同じまま中身が変わるため）
    // 古い試合まで毎回確認すると一覧が遅くなるので、確認は新しいものに限る。
    let lr = null;
    if (i < 3) {
      try { const sh = book.getSheetByName(n); lr = sh ? sh.getLastRow() : null; } catch (e) {}
    }
    const cached = store[n];
    if (cached && (lr === null || cached.lr === lr)) { map[n] = cached; return; }
    const rows = rowsOf(n);
    if (rows.length === 0) return;
    const l = lineScore(rows), tn = teamNames(rows);
    const o = { st: rows[0].stadium, f: tn.f, s: tn.s, a: l.scoreF, b: l.scoreS };
    if (lr !== null) o.lr = lr; // 行数の指紋（入れ替わり検知用）
    map[n] = o;
    store[n] = o;
    dirty = true;
  });
  if (dirty) {
    // 1プロパティ9KBの上限があるので、超えるようなら保存を諦める（表示は普通にできる）
    try {
      const json = JSON.stringify(store);
      if (json.length < 8500) props.setProperty(key, json);
    } catch (e) {}
  }
  return map;
}

// よく見るページを先に作ってキャッシュに入れておく。
// 時間主導のトリガー（例: 30分ごと）で回すと、利用者はほぼ待たずに開ける。
function warmCache() {
  // 公開URL（/exec）が分かっていないと、リンクに開発URLが焼き付いて開けなくなる。
  // 一度も誰もサイトを開いていないときは何もしない（次に誰かが開けば記録される）。
  const u = siteUrl();
  if (!u || u.indexOf("/exec") < 0) {
    const m = "公開URLが未取得のため先読みを中止しました。一度サイトを開いてから再実行してください。";
    Logger.log(m);
    return m;
  }
  const cache = CacheService.getScriptCache();
  const sk = "S" + String(currentSeasonId()).slice(-10) + ":";
  const done = [];
  function put(key, build) {
    try {
      const h = build();
      if (h && h.length < 100000) { cache.put(key, h, CACHE_TTL); rememberCacheKey(cache, key); done.push(key); }
    } catch (e) { done.push(key + "(失敗)"); }
  }
  put(sk + "index", function () { return renderIndex(); });
  put(sk + "music", function () { return renderMusic(); });
  // 成績は既定の表示（打者・全期間・打率／投手・全期間・勝利）だけ温めておく
  put(sk + "s:::", function () { return renderStats("bat", "", ""); });
  put(sk + "s:pit::", function () { return renderStats("pit", "", ""); });
  const msg = "先読みしました: " + done.join(", ");
  Logger.log(msg);
  return msg;
}

// 一度だけ実行: 30分ごとにページを先読みするトリガーを登録する
function installWarmTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "warmCache") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("warmCache").timeBased().everyMinutes(30).create();
  return "30分ごとの先読みトリガーを登録しました";
}
function uninstallWarmTrigger() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "warmCache") { ScriptApp.deleteTrigger(t); n++; }
  });
  return "先読みトリガーを " + n + " 件削除しました";
}

// スプレッドシートを手で修正したあとに1回実行する。
// 試合要約の永続キャッシュと一覧キャッシュを捨てて、次の表示で作り直させる。
function clearSiteCache() {
  const props = PropertiesService.getScriptProperties();
  let all = {};
  try { all = props.getProperties(); } catch (e) {}
  let n = 0;
  Object.keys(all).forEach(function (k) {
    // 旧方式（試合ごと）と新方式（シーズンごと）の両方を掃除する
    if (k.indexOf("gs:") === 0 || k.indexOf("gs1:") === 0) {
      try { props.deleteProperty(k); n++; } catch (e) {}
    }
  });
  invalidatePageCaches(); // 作り置きしたページを全部捨てる
  const msg = "試合要約 " + n + " 件とページキャッシュ・シーズン一覧・名前対応表を削除しました";
  Logger.log(msg);
  return msg;
}

// スクリプトプロパティ画面が「50個超で読み取り専用」になったときの掃除用。
// 試合要約のキャッシュだけ消し、設定（APIキーなど）は残す。
function cleanupProperties() {
  const props = PropertiesService.getScriptProperties();
  let all = {};
  try { all = props.getProperties(); } catch (e) {}
  const before = Object.keys(all).length;
  let n = 0;
  Object.keys(all).forEach(function (k) {
    if (k.indexOf("gs:") === 0 || k.indexOf("gs1:") === 0) {
      try { props.deleteProperty(k); n++; } catch (e) {}
    }
  });
  const after = before - n;
  const msg = "キャッシュ " + n + " 件を削除しました（プロパティ " + before + " → " + after + " 個）。\n" +
    "残っているもの: " + Object.keys(props.getProperties()).join(", ");
  Logger.log(msg);
  return msg;
}

// Spotifyのキーを画面から追加できないときに使う。
// ↓の "" の中にコピーしてから1回実行し、実行後は値を "" に戻しておくこと。
function setSpotifyKeys() {
  const CLIENT_ID = "";
  const CLIENT_SECRET = "";
  if (!CLIENT_ID || !CLIENT_SECRET) {
    return "この関数の CLIENT_ID と CLIENT_SECRET に値を貼ってから実行してください";
  }
  PropertiesService.getScriptProperties().setProperties({
    SPOTIFY_CLIENT_ID: CLIENT_ID.trim(),
    SPOTIFY_CLIENT_SECRET: CLIENT_SECRET.trim()
  }, false);
  try { CacheService.getScriptCache().remove("spotifyToken"); } catch (e) {}
  return "Spotifyのキーを保存しました。関数内の値は空に戻しておいてください。";
}

// 全試合経過の列レイアウト（0始まりの列番号）。過去シーズンは球場・打左右・投左右・バット種類が無く左にズレる
const LAYOUT_NEW = { stadium:1, inning:2, tb:3, outs:4, bases:5, sf:6, ss:7, batter:8, pitcher:10,
  pitches:12, count:13, result:14, dir:15, btype:16, tbases:18, errs:19, nInning:20, nTb:21, nOuts:22, nBases:23,
  nSf:24, nSs:25, runs:26, rbi:27, pblockName:30 };
const LAYOUT_OLD = { stadium:-1, inning:1, tb:2, outs:3, bases:4, sf:5, ss:6, batter:7, pitcher:8,
  pitches:9, count:10, result:11, dir:12, btype:13, tbases:14, errs:15, nInning:16, nTb:17, nOuts:18, nBases:19,
  nSf:20, nSs:21, runs:22, rbi:23, pblockName:26 };
var _layoutCache = {};
// スプレッドシートの形式を「全試合経過」B1見出しで判別（球場=新, 回=旧）。ブック単位でキャッシュ
function layoutOf(book) {
  const bk = book || ss();
  const id = bk.getId();
  if (_layoutCache[id]) return _layoutCache[id];
  let L = LAYOUT_NEW;
  try {
    const sh = bk.getSheetByName(ALL_GAMES);
    const b1 = sh ? String(sh.getRange(1, 2).getValue()).trim() : "";
    if (b1 === "回") L = LAYOUT_OLD;
    else if (b1 === "球場") L = LAYOUT_NEW;
    // 見出しが空のシーズンは成績シートの種類で推定（旧テンプレ=「全指標」／新テンプレ=「シーズン通算成績」）
    else if (bk.getSheetByName("全指標") && !bk.getSheetByName("シーズン通算成績")) L = LAYOUT_OLD;
  } catch (e) {}
  _layoutCache[id] = L;
  return L;
}

// 最後の1球の前のカウント（"ボール-ストライク"）。"2-1" などは日付と見なされて
// Date で入っていることがあるので、月-日 をボール-ストライクに戻す
function countOf_(v) {
  if (v instanceof Date) return (v.getMonth() + 1) + "-" + v.getDate();
  const s = String(v == null ? "" : v).replace(/^'/, "").trim();
  return /^\d-\d$/.test(s) ? s : "";
}
function rowObj(a, L) {
  L = L || LAYOUT_NEW;
  function s(i) { return i >= 0 ? String(a[i] || "") : ""; }
  function n(i) { return i >= 0 ? (+a[i] || 0) : 0; }
  return {
    date: String(a[0]), stadium: s(L.stadium),
    inning: n(L.inning), tb: s(L.tb), outs: n(L.outs), bases: s(L.bases),
    // 選手名はシーズンごとの表記ゆれ（冨高/冨髙、フルネーム等）を正規化して揃える
    batter: normName(s(L.batter)), pitcher: normName(s(L.pitcher)),
    pitches: n(L.pitches), count: countOf_(L.count >= 0 ? a[L.count] : ""), result: s(L.result),
    // 打球方向（0=投 1=左 2=左中 3=中 4=右中 5=右 6=邪）と打球性質（ゴロ/ライナー/フライ）。
    // 全シーズン通算の打球率に使う。方向は 0 があり得るので数値にせず文字のまま持つ
    dir: L.dir >= 0 ? String(a[L.dir] === undefined || a[L.dir] === null ? "" : a[L.dir]).replace(/\.0$/, "") : "",
    btype: s(L.btype),
    tbases: n(L.tbases), errs: n(L.errs),
    nInning: n(L.nInning), nTb: s(L.nTb), nOuts: n(L.nOuts), nBases: s(L.nBases),
    nSf: n(L.nSf), nSs: n(L.nSs),
    runs: n(L.runs), rbi: n(L.rbi)
  };
}

// 出場者・投手成績ブロック（AD〜AL）を読む
function pblockOf(name) {
  const sh = ss().getSheetByName(name);
  if (!sh) return null;
  const PB = layoutOf(ss()).pblockName; // 投手名の列（新=30 / 旧=26）
  const v = sh.getDataRange().getValues();
  const out = { pitchers: {}, starters: [], win: "", loss: "", holds: [], saves: [] };
  for (let r = 1; r < v.length; r++) {
    if (v[r].length < PB + 8) continue;
    const pn = normName(v[r][PB]);            // 投手名
    if (pn) out.pitchers[pn] = { runs: +v[r][PB + 1] || 0, er: +v[r][PB + 2] || 0 };
    const st = normName(v[r][PB + 3]);        // 先発
    if (st) out.starters.push(st);
    if (r === 1) {
      out.win = normName(v[r][PB + 4]);       // 勝
      out.loss = normName(v[r][PB + 5]);      // 敗
    }
    const h = normName(v[r][PB + 6]);
    if (h) out.holds.push(h);
    const sv = normName(v[r][PB + 7]);
    if (sv) out.saves.push(sv);
  }
  return out;
}

// シーズン通算の勝敗・H・S を全試合経過の投手成績欄（AI〜AL列）から集計。
// uptoDate を渡すと、その日付が最後に現れる行まで（=その試合終了時点）で打ち切る
function seasonPitcherRecords(uptoDate) {
  const rec = {}; // name -> {w,l,h,s}
  const sh = ss().getSheetByName(ALL_GAMES);
  if (!sh) return rec;
  const v = sh.getDataRange().getValues();
  let end = v.length;
  if (uptoDate) {
    let last = -1;
    for (let r = 1; r < v.length; r++) {
      if (String(v[r][0]) === String(uptoDate)) last = r;
    }
    if (last >= 0) end = last + 1;
  }
  function add(name, key) {
    const n = normName(name);
    if (!n) return;
    if (!rec[n]) rec[n] = { w: 0, l: 0, h: 0, s: 0 };
    rec[n][key]++;
  }
  const PB = layoutOf(ss()).pblockName;
  for (let r = 1; r < end; r++) {
    if (v[r].length < PB + 8) continue;
    add(v[r][PB + 4], "w"); // 勝
    add(v[r][PB + 5], "l"); // 敗
    add(v[r][PB + 6], "h"); // ホールド
    add(v[r][PB + 7], "s"); // セーブ
  }
  return rec;
}

// 「5勝3敗4H6S」形式（Hは0のとき省略）
function recStr(rec, name) {
  const r = rec[name];
  if (!r) return "";
  return "（" + r.w + "勝" + r.l + "敗" + (r.h > 0 ? r.h + "H" : "") + r.s + "S）";
}

// ---------------- 登場曲紹介ページ ----------------

function renderMusic() {
  const url = siteUrl();
  let book, sh;
  try {
    book = ROSTER_SS_ID ? SpreadsheetApp.openById(ROSTER_SS_ID) : ss();
    sh = book.getSheetByName(ROSTER_SHEET);
  } catch (e) {
    return page("登場曲", '<p>スプレッドシートを開けませんでした。</p><p style="color:#999;font-size:.8em">ID: ' + esc(ROSTER_SS_ID) + '<br>エラー: ' + esc(String(e)) + '</p>', false);
  }
  if (!sh) {
    var names = book.getSheets().map(function(s){ return s.getName(); });
    return page("登場曲", '<p>「' + esc(ROSTER_SHEET) + '」シートが見つかりません。</p><p style="color:#999;font-size:.8em">存在するシート: ' + esc(names.join(", ")) + '</p>', false);
  }
  const v = sh.getDataRange().getValues();

  let body = '<div class="top"><a href="' + url + '?' + seasonParam() + '">← 一覧へ</a></div>' +
    '<h1>🎵 登場曲紹介</h1>';

  const members = [];
  for (let r = 1; r < v.length; r++) {
    const name = (v[r][0] || "").toString().trim();
    if (!name) continue;
    const furigana = (v[r][1] || "").toString().trim();
    const bat = [];
    const batSpotify = [];
    for (let c = 4; c <= 9; c++) {
      const t = (v[r][c] || "").toString().trim();
      if (t && !/^https?:/.test(t)) bat.push(t);
      // Spotify URL: BL〜BQ列 (64〜69、0-indexed 63〜68)
      const sp = (v[r][63 + (c - 4)] || "").toString().trim();
      batSpotify.push(sp);
    }
    const pit = [];
    const pitSpotify = [];
    for (let c = 10; c <= 12; c++) {
      const t = (v[r][c] || "").toString().trim();
      if (t && !/^https?:/.test(t)) pit.push(t);
      // Spotify URL: BR〜BT列 (70〜72、0-indexed 69〜71)
      const sp = (v[r][69 + (c - 10)] || "").toString().trim();
      pitSpotify.push(sp);
    }
    // 状況別楽曲: O=14(1打席目), P=15(チャンス), Q=16(負けチャンス)
    var sitLabels = ["1打席目専用曲", "チャンス曲", "負け/引き分けチャンス曲"];
    var sit = [];
    var sitSpotify = [];
    for (var s = 0; s < 3; s++) {
      var st = (v[r][14 + s] || "").toString().trim();
      if (st && !/^https?:/.test(st)) sit.push({ label: sitLabels[s], title: st });
      else sit.push(null);
      // Spotify URL: BU〜BW列 (73〜75、0-indexed 72〜74)
      var ssp = (v[r][72 + s] || "").toString().trim();
      sitSpotify.push(ssp);
    }
    var hasSit = sit.some(function (x) { return x !== null; });
    if (bat.length > 0 || pit.length > 0 || hasSit) {
      members.push({ name: name, furigana: furigana, bat: bat, batSpotify: batSpotify, pit: pit, pitSpotify: pitSpotify, sit: sit, sitSpotify: sitSpotify });
    }
  }

  if (members.length === 0) {
    body += '<p class="sub">楽曲登録シートに曲名が登録されていません。</p>';
    return page("登場曲", body, false);
  }

  members.forEach(function (m) {
    body += '<div class="mc">' +
      '<div class="mn">' + esc(m.name) +
      (m.furigana ? '<span class="furi">' + esc(m.furigana) + '</span>' : '') +
      '</div>';
    // 「アーティスト/曲名」を分ける
    function split(t) {
      var parts = String(t).split("/");
      return parts.length > 1
        ? { artist: parts[0].trim(), title: parts.slice(1).join("/").trim() }
        : { artist: "", title: String(t) };
    }
    if (m.bat.length > 0) {
      body += '<div class="ml">打席曲</div>';
      m.bat.forEach(function (t, i) {
        var s = split(t);
        // 複数曲登録時は選曲ルール（N曲中i曲目 → Nn+i打席で使用）をバッジで表示
        var cyc = m.bat.length > 1 ? '<span class="sl">' + m.bat.length + 'n+' + (i + 1) + '打席</span>' : '';
        body += songRowHtml(cyc, s.title, s.artist, m.batSpotify[i] || "");
      });
    }
    if (m.pit.length > 0) {
      body += '<div class="ml">投手曲</div>';
      m.pit.forEach(function (t, i) {
        var s = split(t);
        body += songRowHtml("", s.title, s.artist, m.pitSpotify[i] || "");
      });
    }
    var hasSit = m.sit.some(function (x) { return x !== null; });
    if (hasSit) {
      body += '<div class="ml">状況別</div>';
      m.sit.forEach(function (s, i) {
        if (!s) return;
        var sp = split(s.title);
        body += songRowHtml('<span class="sl">' + esc(s.label) + '</span>',
          sp.title, sp.artist, m.sitSpotify[i] || "");
      });
    }
    body += '</div>';
  });

  body += musicLazyScript();
  return page("登場曲紹介", body, false);
}

function spotifyTrackId(url) {
  if (!url) return "";
  // https://open.spotify.com/track/XXXX?si=... or spotify:track:XXXX or just XXXX
  var m = url.match(/track[\/:]([a-zA-Z0-9]+)/);
  if (m) return m[1];
  if (/^[a-zA-Z0-9]{22}$/.test(url.trim())) return url.trim();
  return "";
}

// https://youtu.be/ID / https://www.youtube.com/watch?v=ID / /embed/ID / /shorts/ID
function youtubeVideoId(url) {
  if (!url) return "";
  var s = String(url).trim();
  var m = s.match(/(?:youtu\.be\/|youtube(?:-nocookie)?\.com\/(?:watch\?(?:.*&)?v=|embed\/|shorts\/|live\/))([A-Za-z0-9_-]{11})/);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{11}$/.test(s)) return s;
  return "";
}

// 楽曲リンクの埋め込み。同じ列にSpotifyでもYouTubeでも貼れる。
// Spotifyは検索APIが所有者のPremium必須になって自動入力が止まったので、
// これからはYouTubeを使う。既に手で貼ってあるSpotifyリンクはそのまま動く。
function musicEmbedHtml(url) {
  var tid = spotifyTrackId(url);
  if (tid) {
    return '<iframe style="border-radius:12px" data-src="https://open.spotify.com/embed/track/' +
      tid + '?utm_source=generator&theme=0" width="100%" height="152" frameborder="0" ' +
      'allow="autoplay;clipboard-write;encrypted-media;fullscreen;picture-in-picture" loading="lazy"></iframe>';
  }
  var vid = youtubeVideoId(url);
  if (vid) {
    // 16:9を保つため、高さは幅から決める（端末幅に依らず崩れない）
    return '<div style="position:relative;width:100%;padding-bottom:56.25%">' +
      '<iframe style="position:absolute;top:0;left:0;width:100%;height:100%;border:0;border-radius:12px" ' +
      'data-src="https://www.youtube.com/embed/' + vid + '" ' +
      'allow="accelerometer;clipboard-write;encrypted-media;gyroscope;picture-in-picture" ' +
      'allowfullscreen loading="lazy"></iframe></div>';
  }
  return "";
}

// 1曲ぶんの行。曲名の一覧を主役にして、プレイヤーは開いたときだけ読み込む。
//   埋め込める曲          → 行をタップすると下にプレイヤーが開く
//   YouTube Musicのみの曲 → 行の右端に外部リンクのタグを出す（埋め込みできないため）
//   リンクが無い曲        → 曲名だけの行
function songRowHtml(badge, title, artist, url) {
  // 曲名とアーティスト名はひとまとまりにして、右端のボタンと分ける
  // （長い曲名が折り返したときにアーティスト名が右へ飛ばされないように）
  const head = (badge || "") + '<span class="ti"><span class="tt">' + esc(title) + '</span>' +
    (artist ? '<span class="ar">' + esc(artist) + '</span>' : '') + '</span>';
  const u = String(url || "");
  if (/music\.youtube\.com/.test(u)) {
    const isSearch = /\/search/.test(u);
    return '<div class="mt">' + head + '<a class="ytm" href="' + esc(u) +
      '" target="_blank" rel="noopener">♪ ' + (isSearch ? '探す' : 'YouTube Music') + '</a></div>';
  }
  const emb = musicEmbedHtml(u);
  if (!emb) return '<div class="mt">' + head + '</div>';
  return '<details class="sg"><summary class="mt">' + head + '<span class="pl">▶ 再生</span></summary>' +
    '<div class="emb">' + emb + '</div></details>';
}

// 開いたときに初めて iframe を読み込む（閉じている曲は通信しない）
function musicLazyScript() {
  return '<script>document.addEventListener("toggle",function(e){' +
    'var d=e.target;if(d.tagName!=="DETAILS"||!d.open)return;' +
    'var f=d.querySelector("iframe[data-src]");' +
    'if(f){f.src=f.getAttribute("data-src");f.removeAttribute("data-src");}' +
    '},true);</script>';
}

// ---------------- Spotifyリンクの自動入力 ----------------
// 使い方:
//  1) https://developer.spotify.com/dashboard でアプリを作り Client ID / Client Secret を取得
//  2) Apps Script の「プロジェクトの設定 → スクリプト プロパティ」に次を追加
//       SPOTIFY_CLIENT_ID     = （Client ID）
//       SPOTIFY_CLIENT_SECRET = （Client Secret）
//  3) エディタで fillSpotifyLinksDryRun を実行 → ログで結果を確認
//  4) 問題なければ fillSpotifyLinks を実行 → 空欄のセルにURLを書き込む
// 既に入っているセルは上書きしない（手で直したものを壊さないため）。

// 曲名セルの列 → Spotify URL列 の対応（0始まり。renderMusic と同じ並び）
function spotifyColPairs() {
  const pairs = [];
  for (let c = 4; c <= 9; c++) pairs.push({ title: c, url: 63 + (c - 4), label: "打席曲" + (c - 3) });
  for (let c = 10; c <= 12; c++) pairs.push({ title: c, url: 69 + (c - 10), label: "投手曲" + (c - 9) });
  const sitLabels = ["1打席目専用曲", "チャンス曲", "負け/引き分けチャンス曲"];
  for (let s = 0; s < 3; s++) pairs.push({ title: 14 + s, url: 72 + s, label: sitLabels[s] });
  return pairs;
}

function spotifyToken() {
  const cache = CacheService.getScriptCache();
  const hit = cache.get("spotifyToken");
  if (hit) return hit;
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("SPOTIFY_CLIENT_ID");
  const secret = props.getProperty("SPOTIFY_CLIENT_SECRET");
  if (!id || !secret) {
    throw new Error("スクリプトプロパティに SPOTIFY_CLIENT_ID と SPOTIFY_CLIENT_SECRET を設定してください");
  }
  const res = UrlFetchApp.fetch("https://accounts.spotify.com/api/token", {
    method: "post",
    payload: { grant_type: "client_credentials" },
    headers: { Authorization: "Basic " + Utilities.base64Encode(id + ":" + secret) },
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const body = JSON.parse(res.getContentText() || "{}");
  if (code !== 200 || !body.access_token) {
    throw new Error("Spotify認証に失敗しました (HTTP " + code + "): " + res.getContentText().slice(0, 200));
  }
  try { cache.put("spotifyToken", body.access_token, 3000); } catch (e) {}
  return body.access_token;
}

// 「アーティスト/曲名」を分解する（renderMusic と同じ規則）
function splitSongTitle(t) {
  const s = String(t || "").trim();
  const i = s.indexOf("/");
  if (i < 0) return { artist: "", title: s };
  return { artist: s.slice(0, i).trim(), title: s.slice(i + 1).trim() };
}

// 半角カタカナ → 全角カタカナ（濁点・半濁点もまとめる）
const HANKAKU_KANA = {
  "ｱ":"ア","ｲ":"イ","ｳ":"ウ","ｴ":"エ","ｵ":"オ","ｶ":"カ","ｷ":"キ","ｸ":"ク","ｹ":"ケ","ｺ":"コ",
  "ｻ":"サ","ｼ":"シ","ｽ":"ス","ｾ":"セ","ｿ":"ソ","ﾀ":"タ","ﾁ":"チ","ﾂ":"ツ","ﾃ":"テ","ﾄ":"ト",
  "ﾅ":"ナ","ﾆ":"ニ","ﾇ":"ヌ","ﾈ":"ネ","ﾉ":"ノ","ﾊ":"ハ","ﾋ":"ヒ","ﾌ":"フ","ﾍ":"ヘ","ﾎ":"ホ",
  "ﾏ":"マ","ﾐ":"ミ","ﾑ":"ム","ﾒ":"メ","ﾓ":"モ","ﾔ":"ヤ","ﾕ":"ユ","ﾖ":"ヨ",
  "ﾗ":"ラ","ﾘ":"リ","ﾙ":"ル","ﾚ":"レ","ﾛ":"ロ","ﾜ":"ワ","ｦ":"ヲ","ﾝ":"ン",
  "ｧ":"ァ","ｨ":"ィ","ｩ":"ゥ","ｪ":"ェ","ｫ":"ォ","ｯ":"ッ","ｬ":"ャ","ｭ":"ュ","ｮ":"ョ","ｰ":"ー"
};
function hankakuKanaToZenkaku(s) {
  let t = String(s == null ? "" : s);
  // 濁点・半濁点つきを先に1文字へ寄せる
  t = t.replace(/([ｶ-ﾄﾊ-ﾎｳ])ﾞ/g, function (m, c) {
    const z = HANKAKU_KANA[c] || c;
    return String.fromCharCode(z.charCodeAt(0) + 1);
  });
  t = t.replace(/([ﾊ-ﾎ])ﾟ/g, function (m, c) {
    const z = HANKAKU_KANA[c] || c;
    return String.fromCharCode(z.charCodeAt(0) + 2);
  });
  return t.replace(/[ｦ-ﾟ]/g, function (c) { return HANKAKU_KANA[c] || c; });
}

// 照合用に文字を揃える: 全角→半角、半角カナ→全角、カタカナ→ひらがな、記号や括弧書きを除去
function normForMatch(s) {
  let t = hankakuKanaToZenkaku(s);
  t = t.replace(/[Ａ-Ｚａ-ｚ０-９！-～]/g, function (c) {
    return String.fromCharCode(c.charCodeAt(0) - 0xFEE0);
  });
  t = t.replace(/[（(\[【].*?[）)\]】]/g, " ");        // (TV size) などの補足を落とす
  t = t.replace(/[-−–—~〜～_,.'"`!?！？・:：;；&＆|｜/／\\]/g, " ");
  t = t.replace(/[「」『』｢｣《》〈〉、。，．]/g, " ");   // 読点・句点なども無視する
  t = toHiragana(t).toLowerCase();
  return t.replace(/\s+/g, "").trim();
}

// 2文字ずつの重なり具合で似ている度合いを出す（0〜1）。日本語でもそこそこ効く
function similarity(a, b) {
  const x = normForMatch(a), y = normForMatch(b);
  if (!x || !y) return 0;
  if (x === y) return 1;
  if (x.indexOf(y) >= 0 || y.indexOf(x) >= 0) return 0.9;
  if (x.length < 2 || y.length < 2) return 0;
  const grams = {};
  let total = 0, hit = 0;
  for (let i = 0; i < x.length - 1; i++) {
    const g = x.substr(i, 2);
    grams[g] = (grams[g] || 0) + 1;
  }
  for (let i = 0; i < y.length - 1; i++) {
    const g = y.substr(i, 2);
    total++;
    if (grams[g] > 0) { grams[g]--; hit++; }
  }
  const denom = (x.length - 1) + total;
  return denom ? (2 * hit) / denom : 0;
}

// 曲が見つからなかったときに、Spotifyでの表記候補をGeminiに挙げてもらう。
// 英語⇔カタカナのどちらの向きにも対応（フォームが英語でSpotifyがカタカナ、逆もあるため）。
// 戻り値: [{artist, title}, ...] 最大3件 / 使えないときは []
function guessSpotifyTitles(artist, title) {
  const key = geminiKey();
  if (!key) return [];

  const cache = CacheService.getScriptCache();
  const ck = "sp2:" + Utilities.base64EncodeWebSafe(artist + "|" + title).slice(0, 180);
  const hit = cache.get(ck);
  if (hit) { try { return JSON.parse(hit) || []; } catch (e) {} }

  const prompt =
    "Spotifyで曲を検索したいのですが、次の表記では見つかりませんでした。\n" +
    "アーティスト: " + (artist || "(不明)") + "\n" +
    "曲名: " + title + "\n\n" +
    "Spotifyに登録されていそうな表記の候補を、可能性の高い順に最大3つ挙げてください。\n" +
    "・カタカナ表記なら英語などの原題も\n" +
    "・英語表記ならカタカナ表記も\n" +
    "・正式名称、副題つき、英題／邦題の違いなども考慮してください\n\n" +
    "出力は1行に1候補、「アーティスト||曲名」の形式のみ。\n" +
    "説明・番号・記号は一切付けないでください。分からなければ「不明」とだけ書いてください。";
  let res;
  try {
    res = UrlFetchApp.fetch(
      "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL +
      ":generateContent?key=" + key,
      {
        method: "post",
        contentType: "application/json",
        payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
        muteHttpExceptions: true
      }
    );
  } catch (e) { return []; }
  if (res.getResponseCode() !== 200) return [];
  let text = "";
  try {
    text = JSON.parse(res.getContentText()).candidates[0].content.parts[0].text.trim();
  } catch (e) { return []; }
  if (!text || text === "不明") return [];

  const out = [];
  text.split(/\r?\n/).forEach(function (line) {
    const s = line.replace(/^[\s\-*・0-9.)）]+/, "").trim();
    if (!s || s === "不明" || s.indexOf("||") < 0) return;
    const p = s.split("||");
    const cand = { artist: (p[0] || "").trim(), title: (p[1] || "").trim() };
    if (!cand.title) return;
    // 元と同じものは省く
    if (normForMatch(cand.title) === normForMatch(title) &&
        normForMatch(cand.artist) === normForMatch(artist)) return;
    out.push(cand);
  });
  const trimmed = out.slice(0, 3);
  try { cache.put(ck, JSON.stringify(trimmed), 21600); } catch (e) {}
  return trimmed;
}

// 検索して最有力の1曲を返す { url, name, artist, score } / 見つからなければ null
// 完全一致でなくても拾えるよう、条件を変えて何通りか検索し、似ている度合いで選ぶ。
function spotifySearchTrack(token, artist, title) {
  const seen = {};
  const candidates = [];
  let lastErr = ""; // 検索APIが失敗した理由（握りつぶすと原因が分からなくなる）

  function query(q, useMarket) {
    if (!q || !q.trim()) return;
    const url = "https://api.spotify.com/v1/search?type=track&limit=10" +
      (useMarket ? "&market=JP" : "") + "&q=" + encodeURIComponent(q);
    let res;
    try {
      res = UrlFetchApp.fetch(url, {
        headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true
      });
    } catch (e) { lastErr = "通信エラー: " + e; return; }
    if (res.getResponseCode() !== 200) {
      lastErr = "HTTP " + res.getResponseCode() + " " + (res.getContentText() || "").slice(0, 150);
      return;
    }
    let j = {};
    try { j = JSON.parse(res.getContentText() || "{}"); } catch (e) { lastErr = "応答の解析に失敗"; return; }
    const items = (j.tracks && j.tracks.items) ? j.tracks.items : [];
    items.forEach(function (it) {
      if (!it || !it.id || seen[it.id]) return;
      seen[it.id] = 1;
      candidates.push(it);
    });
  }

  const t = String(title || "").trim();
  const a = String(artist || "").trim();
  // 括弧書きなどを落とした簡略版でも試す
  const tPlain = t.replace(/[（(\[【].*?[）)\]】]/g, " ").replace(/\s+/g, " ").trim();

  // 上から順に試し、十分な候補が集まったら打ち切る
  const attempts = [
    [a ? 'track:"' + t + '" artist:"' + a + '"' : "", true],
    [a ? (t + " " + a) : t, true],
    [a ? (t + " " + a) : t, false],
    [tPlain !== t ? (a ? tPlain + " " + a : tPlain) : "", false],
    [t, false],
    [tPlain !== t ? tPlain : "", false]
  ];
  for (let i = 0; i < attempts.length; i++) {
    if (candidates.length >= 10) break;
    query(attempts[i][0], attempts[i][1]);
  }

  // 候補の中から、曲名の近さを重く・アーティストの近さを軽く見て一番良いものを選ぶ
  function pickBest(qTitle, qArtist) {
    let b = null, bs = -1;
    candidates.forEach(function (it) {
      const ts = similarity(qTitle, it.name);
      let as = 0;
      if (qArtist) {
        (it.artists || []).forEach(function (x) {
          const s = similarity(qArtist, x.name);
          if (s > as) as = s;
        });
      }
      const score = qArtist ? (ts * 0.7 + as * 0.3) : ts;
      if (score > bs) { bs = score; b = it; }
    });
    return { item: b, score: bs };
  }

  let picked = candidates.length ? pickBest(t, a) : { item: null, score: -1 };

  // ここまでで見つからない／似ていない場合だけ、Geminiに別表記の候補を出してもらう。
  // 英語→カタカナ、カタカナ→英語のどちらの向きにも対応する。
  if (picked.score < 0.6) {
    const alts = guessSpotifyTitles(a, t);
    alts.forEach(function (alt) {
      if (picked.score >= 0.85) return; // 十分良いものが見つかったら以降は試さない
      const altPlain = alt.title.replace(/[（(\[【].*?[）)\]】]/g, " ").replace(/\s+/g, " ").trim();
      [[alt.artist ? (alt.title + " " + alt.artist) : alt.title, false],
       [alt.artist ? 'track:"' + alt.title + '" artist:"' + alt.artist + '"' : "", false],
       [altPlain !== alt.title ? altPlain : "", false]
      ].forEach(function (q) { query(q[0], q[1]); });
      // 元の表記との近さも見て、良くなった場合だけ採用する
      const byAlt = pickBest(alt.title, alt.artist);
      if (byAlt.item && byAlt.score > picked.score) {
        picked = byAlt;
        picked.via = "別表記で検索: " + (alt.artist ? alt.artist + " / " : "") + alt.title;
      }
    });
  }
  // APIがエラーを返していたなら「見つからない」ではなく障害として知らせる
  if (!picked.item) {
    if (lastErr) throw new Error("Spotify検索エラー: " + lastErr);
    return null;
  }

  const best = picked.item;
  return {
    url: "https://open.spotify.com/track/" + best.id,
    name: best.name,
    artist: (best.artists || []).map(function (x) { return x.name; }).join(", "),
    score: Math.round(picked.score * 100) / 100,
    via: picked.via || ""
  };
}

// 本体。dryRun=true なら書き込まずログだけ出す
function fillSpotifyLinksCore(dryRun) {
  const book = rosterBook();
  const sh = book.getSheetByName(ROSTER_SHEET);
  if (!sh) return "「" + ROSTER_SHEET + "」シートが見つかりません";
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return "データがありません";

  const width = Math.max(75, sh.getMaxColumns());
  const v = sh.getRange(1, 1, lastRow, width).getValues();
  const pairs = spotifyColPairs();
  const token = spotifyToken();

  const log = [];
  let filled = 0, skipped = 0, notFound = 0;
  const writes = []; // {row, col, url}

  for (let r = 1; r < v.length; r++) {
    const name = stripSpace(v[r][0]);
    if (!name) continue; // 名前が無い行はURL行なので飛ばす
    pairs.forEach(function (p) {
      const raw = String(v[r][p.title] || "").trim();
      if (!raw || /^https?:/.test(raw)) return;          // 曲名が無い
      if (String(v[r][p.url] || "").trim()) { skipped++; return; } // 既に入っている
      const sp = splitSongTitle(raw);
      let hit = null;
      try { hit = spotifySearchTrack(token, sp.artist, sp.title); } catch (e) { hit = null; }
      Utilities.sleep(120); // 連続リクエストを少し空ける
      if (!hit) {
        notFound++;
        log.push("× 見つからず  " + name + " " + p.label + " : " + raw);
        return;
      }
      filled++;
      // 似ている度合いが低いものは目印を付けて、あとで見直せるようにする
      const mark = (hit.score != null && hit.score < 0.6) ? "△ 要確認" : "○";
      log.push(mark + " " + name + " " + p.label + " : " + raw + "  →  " +
        hit.artist + " / " + hit.name + "（一致度 " + (hit.score != null ? hit.score : "-") + "）" +
        (hit.via ? "  ※" + hit.via : ""));
      writes.push({ row: r + 1, col: p.url + 1, url: hit.url, hit: hit });
    });
  }

  if (!dryRun) {
    writes.forEach(function (w) {
      const cell = sh.getRange(w.row, w.col);
      cell.setValue(w.url);
      const h = w.hit;
      cell.setNote((h.score != null && h.score < 0.6 ? "【要確認】" : "") +
        "自動取得: " + h.artist + " / " + h.name +
        (h.score != null ? "（一致度 " + h.score + "）" : ""));
    });
    try { CacheService.getScriptCache().remove("music"); } catch (e) {}
  }

  const head = (dryRun ? "【確認のみ・書き込みなし】" : "【書き込み完了】") +
    " 対象 " + filled + " 件 / 見つからず " + notFound + " 件 / 既存のためスキップ " + skipped + " 件";
  Logger.log(head + "\n" + log.join("\n"));
  return head;
}

// Spotify連携の状態を確かめる。キー未設定・認証失敗・検索失敗を切り分けて表示する。
function testSpotifySearch() {
  const props = PropertiesService.getScriptProperties();
  const id = props.getProperty("SPOTIFY_CLIENT_ID");
  const secret = props.getProperty("SPOTIFY_CLIENT_SECRET");
  const out = [];
  out.push("SPOTIFY_CLIENT_ID: " + (id ? "設定あり（" + id.length + "文字）" : "★未設定★"));
  out.push("SPOTIFY_CLIENT_SECRET: " + (secret ? "設定あり（" + secret.length + "文字）" : "★未設定★"));
  if (!id || !secret) {
    out.push("");
    out.push("→ キーが未設定です。setSpotifyKeys に値を入れて実行するか、");
    out.push("   cleanupProperties を実行してからスクリプトプロパティに追加してください。");
    const m0 = out.join("\n"); Logger.log(m0); return m0;
  }
  let token = "";
  try {
    token = spotifyToken();
    out.push("認証: 成功（トークン取得OK）");
  } catch (e) {
    out.push("認証: ★失敗★ " + String(e).slice(0, 200));
    const m1 = out.join("\n"); Logger.log(m1); return m1;
  }
  out.push("");
  out.push("--- 検索テスト ---");
  [["back number", "怪盗"], ["Mr.Children", "HANABI"], ["", "暴れん坊将軍メインテーマ"]].forEach(function (c) {
    let r = null, err = "";
    try { r = spotifySearchTrack(token, c[0], c[1]); } catch (e) { err = String(e).slice(0, 120); }
    const q = (c[0] ? c[0] + "/" : "") + c[1];
    out.push("  " + q + " → " +
      (r ? (r.artist + " / " + r.name + "（一致度 " + r.score + "）" + (r.via ? " ※" + r.via : ""))
         : ("見つからず" + (err ? " エラー: " + err : ""))));
  });
  const msg = out.join("\n");
  Logger.log(msg);
  return msg;
}

// 検索APIの生の応答を確認する（認証は通るのに見つからないときの原因究明用）
function testSpotifyRaw() {
  const out = [];
  let token = "";
  try { token = spotifyToken(); } catch (e) { return "認証で失敗: " + e; }
  out.push("トークン先頭: " + token.slice(0, 12) + "…（" + token.length + "文字）");
  out.push("");

  [["怪盗 back number", true], ["怪盗 back number", false], ["HANABI", false]].forEach(function (c) {
    const url = "https://api.spotify.com/v1/search?type=track&limit=5" +
      (c[1] ? "&market=JP" : "") + "&q=" + encodeURIComponent(c[0]);
    out.push("--- q=" + c[0] + (c[1] ? " (market=JP)" : "") + " ---");
    let res;
    try {
      res = UrlFetchApp.fetch(url, {
        headers: { Authorization: "Bearer " + token }, muteHttpExceptions: true
      });
    } catch (e) { out.push("  通信で例外: " + e); return; }
    const code = res.getResponseCode();
    const body = res.getContentText() || "";
    out.push("  HTTP " + code);
    if (code !== 200) {
      out.push("  応答: " + body.slice(0, 400));
      return;
    }
    let j = {};
    try { j = JSON.parse(body); } catch (e) { out.push("  JSON解析に失敗: " + body.slice(0, 200)); return; }
    const items = (j.tracks && j.tracks.items) ? j.tracks.items : null;
    if (!items) { out.push("  tracks.items がありません。応答: " + body.slice(0, 300)); return; }
    out.push("  件数: " + items.length);
    items.slice(0, 3).forEach(function (it) {
      out.push("    " + (it.artists || []).map(function (a) { return a.name; }).join(", ") + " / " + it.name);
    });
  });
  const msg = out.join("\n");
  Logger.log(msg);
  return msg;
}

// 書き込まずに結果だけ確認する
function fillSpotifyLinksDryRun() { return fillSpotifyLinksCore(true); }
// 空欄のセルにSpotifyのURLを書き込む
function fillSpotifyLinks() { return fillSpotifyLinksCore(false); }

// ---------------- YouTubeリンクの自動入力 ----------------
// Spotifyの検索APIは所有者のPremium契約が必要になって使えなくなったため、
// 代わりにYouTubeから探して同じ列に入れる。サイト側は両方を埋め込める。
// 使い方:
//   1) Google Cloud Console で「YouTube Data API v3」を有効化し、APIキーを作る
//   2) プロジェクトの設定 → スクリプト プロパティ に YOUTUBE_API_KEY を追加
//   3) fillYoutubeLinksDryRun を実行 → ログで結果を確認
//   4) 問題なければ fillYoutubeLinks を実行 → 空欄のセルにURLを書き込む
// 無料枠は1日10,000ユニットで、検索1回が100ユニット＝1日100回まで。
// 1回の実行では YT_MAX_SEARCH 回までにして、足りない分は翌日以降に回す。
// （音楽カテゴリで見つからず探し直した曲は検索2回ぶん使う）
const YT_MAX_SEARCH = 90;

function youtubeKey() {
  return PropertiesService.getScriptProperties().getProperty("YOUTUBE_API_KEY") || "";
}

// キーを画面から追加できないときに使う。下の "" に貼って1回実行し、実行後は "" に戻すこと。
function setYoutubeKey() {
  const KEY = "";
  if (!KEY) return "この関数の KEY に値を貼ってから実行してください";
  PropertiesService.getScriptProperties().setProperty("YOUTUBE_API_KEY", KEY.trim());
  return "YOUTUBE_API_KEY を保存しました（この関数の KEY は \"\" に戻してください）";
}

// 検索を何回呼んだか（無料枠の消費は検索1回=100ユニット。上限判定に使う）
var _ytSearchCalls = 0;

function ytSearch_(q, useMusicCategory, embeddableOnly) {
  const url = "https://www.googleapis.com/youtube/v3/search" +
    "?part=snippet&type=video&maxResults=8" +
    (embeddableOnly ? "&videoEmbeddable=true" : "") +    // 埋め込みできない動画を除くかどうか
    (useMusicCategory ? "&videoCategoryId=10" : "") +    // 音楽カテゴリ
    "&regionCode=JP&relevanceLanguage=ja" +
    "&q=" + encodeURIComponent(q) +
    "&key=" + encodeURIComponent(youtubeKey());
  _ytSearchCalls++;
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const code = res.getResponseCode();
  const body = JSON.parse(res.getContentText() || "{}");
  if (code !== 200) {
    const reason = (((body.error || {}).errors || [])[0] || {}).reason || "";
    if (reason === "quotaExceeded" || reason === "dailyLimitExceeded") throw new Error("QUOTA");
    throw new Error("YouTube検索に失敗 (HTTP " + code + "): " + res.getContentText().slice(0, 200));
  }
  return body.items || [];
}

/** 候補が日本で普通に再生・埋め込みできるかを確認する（videos.list は1回1ユニットと安い）
 *  返り値: { id: 理由文字列 or "" }  ""なら問題なし */
function ytCheck_(ids) {
  const out = {};
  if (!ids.length) return out;
  const url = "https://www.googleapis.com/youtube/v3/videos" +
    "?part=status,contentDetails&id=" + encodeURIComponent(ids.join(",")) +
    "&key=" + encodeURIComponent(youtubeKey());
  const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  if (res.getResponseCode() !== 200) return out;   // 確認できないときは素通しする
  const body = JSON.parse(res.getContentText() || "{}");
  (body.items || []).forEach(function (it) {
    const st = it.status || {}, cd = it.contentDetails || {};
    const rr = cd.regionRestriction || {};
    let why = "";
    if (st.embeddable === false) why = "埋め込み不可";
    else if (st.privacyStatus && st.privacyStatus !== "public") why = "限定公開";
    else if ((cd.contentRating || {}).ytRating === "ytAgeRestricted") why = "年齢制限（埋め込み再生不可）";
    else if (rr.blocked && rr.blocked.indexOf("JP") >= 0) why = "日本で視聴不可";
    else if (rr.allowed && rr.allowed.indexOf("JP") < 0) why = "日本で視聴不可";
    out[it.id] = why;
  });
  // 応答に含まれない＝削除済みなど
  ids.forEach(function (id) { if (!(id in out)) out[id] = "動画が存在しません"; });
  return out;
}

// 候補を曲名・アーティスト名との近さで並べる。公式らしさも少しだけ加点する
function ytRank_(items, artist, title, via) {
  const wantTitle = normForMatch(title);
  const wantArtist = normForMatch(artist || "");
  return items.map(function (it) {
    const sn = it.snippet || {};
    const vt = normForMatch(sn.title || "");
    const ch = normForMatch(sn.channelTitle || "");
    let sc = similarity(wantTitle, vt);
    if (wantTitle && vt.indexOf(wantTitle) >= 0) sc = Math.max(sc, 0.85); // 「曲名 / アーティスト【MV】」など
    if (wantArtist && (vt.indexOf(wantArtist) >= 0 || ch.indexOf(wantArtist) >= 0)) sc += 0.12;
    if (/official|mv|music ?video|トピック|topic/i.test(sn.title + " " + sn.channelTitle)) sc += 0.05;
    return {
      id: it.id.videoId,
      url: "https://www.youtube.com/watch?v=" + it.id.videoId,
      title: sn.title || "", channel: sn.channelTitle || "",
      score: Math.round(Math.min(1, sc) * 100) / 100, via: via || ""
    };
  }).sort(function (a, b) { return b.score - a.score; });
}

/** YouTubeで曲を探す。必ず何らかのリンクを返す（最後の手段はYouTube Musicの検索リンク）
 *   kind:"embed"  … サイトに動画を埋め込める
 *   kind:"music"  … 音源はあるが埋め込めない（MV未公開・年齢制限・地域制限など）→ YouTube Musicのリンク
 *   kind:"search" … 候補が見つからない → YouTube Musicの検索リンク
 *  探し方:
 *   1) 音楽カテゴリ＋埋め込み可
 *   2) 1で0件ならカテゴリ指定を外す（アニメ・ゲーム・特撮の曲は音楽カテゴリに入っていない）
 *   3) それでも0件なら埋め込み可の条件も外す（＝MVが無く音源だけの曲を拾う）
 */
function youtubeSearchVideo(artist, title) {
  if (!youtubeKey()) throw new Error("スクリプトプロパティに YOUTUBE_API_KEY を設定してください");
  const q = ((artist ? artist + " " : "") + title).trim();
  if (!q) return null;
  const musicSearchUrl = "https://music.youtube.com/search?q=" + encodeURIComponent(q);

  let cands = ytRank_(ytSearch_(q, true, true), artist, title, "");
  if (!cands.length) cands = ytRank_(ytSearch_(q, false, true), artist, title, "音楽カテゴリ外");

  if (cands.length) {
    // 上位から、日本で普通に再生できるものを選ぶ
    const checks = ytCheck_(cands.slice(0, 5).map(function (c) { return c.id; }));
    for (let i = 0; i < cands.length; i++) {
      const why = checks[cands[i].id];
      if (why === undefined || why === "") {
        const c = cands[i];
        c.kind = "embed";
        if (i > 0) c.via = (c.via ? c.via + " / " : "") + "上位は再生不可のため次点";
        return c;
      }
      cands[i].skipReason = why;
    }
    // 全部だめ＝埋め込めないので、YouTube Musicのリンクにする
    const top = cands[0];
    return { kind: "music", url: "https://music.youtube.com/watch?v=" + top.id,
             title: top.title, channel: top.channel, score: top.score,
             via: top.skipReason + "のため YouTube Music" };
  }

  // 埋め込み可の条件を外して探し直す（MVが無く、音源だけがある曲）
  const any = ytRank_(ytSearch_(q, false, false), artist, title, "");
  if (any.length) {
    const top = any[0];
    return { kind: "music", url: "https://music.youtube.com/watch?v=" + top.id,
             title: top.title, channel: top.channel, score: top.score,
             via: "MV未公開のため YouTube Music" };
  }
  return { kind: "search", url: musicSearchUrl, title: q, channel: "", score: 0,
           via: "候補なし・YouTube Musicの検索リンク" };
}

function fillYoutubeLinksCore(dryRun, replaceSpotify) {
  const book = rosterBook();
  const sh = book.getSheetByName(ROSTER_SHEET);
  if (!sh) return "「" + ROSTER_SHEET + "」シートが見つかりません";
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return "データがありません";
  if (!youtubeKey()) return "YOUTUBE_API_KEY が未設定です。プロジェクトの設定 → スクリプト プロパティ に追加してください。";

  const width = Math.max(75, sh.getMaxColumns());
  const v = sh.getRange(1, 1, lastRow, width).getValues();
  const pairs = spotifyColPairs(); // 列の対応はSpotifyのときと同じ

  const log = [], manual = [];
  let filled = 0, skipped = 0, notFound = 0, embedded = 0, musicLink = 0;
  let quota = false, capped = false;
  const writes = [];
  _ytSearchCalls = 0;

  for (let r = 1; r < v.length && !quota && !capped; r++) {
    const name = stripSpace(v[r][0]);
    if (!name) continue; // 名前が無い行はURL行なので飛ばす
    for (let k = 0; k < pairs.length; k++) {
      const p = pairs[k];
      const raw = String(v[r][p.title] || "").trim();
      if (!raw || /^https?:/.test(raw)) continue;                 // 曲名が無い
      const cur = String(v[r][p.url] || "").trim();
      if (cur && youtubeVideoId(cur)) { skipped++; continue; }    // 既にYouTubeが入っている
      if (cur && !replaceSpotify) { skipped++; continue; }        // Spotifyが入っている（置換モードでなければ触らない）
      if (_ytSearchCalls >= YT_MAX_SEARCH) { capped = true; break; }

      const sp = splitSongTitle(raw);
      const where = name + " " + p.label + " : " + raw;
      let hit = null;
      try {
        hit = youtubeSearchVideo(sp.artist, sp.title);
      } catch (e) {
        if (String(e).indexOf("QUOTA") >= 0) { quota = true; break; }
        hit = null;
      }
      Utilities.sleep(120);

      if (!hit) {
        notFound++;
        log.push("× 見つからず  " + where);
        manual.push(where + "  … 候補なし");
        continue;
      }
      // kind: embed=動画を埋め込める / music=YouTube Musicのリンク / search=検索リンク
      const mark = hit.kind === "embed" ? (hit.score < 0.6 ? "△ 要確認" : "○")
                 : hit.kind === "music" ? "♪ YouTube Music" : "？ 検索リンク";
      if (hit.kind === "embed") embedded++; else musicLink++;
      if (hit.kind === "search") manual.push(where + "  … 候補なし（検索リンクを入れました）");
      filled++;
      log.push(mark + " " + where + "  →  " + hit.title +
        (hit.channel ? "（" + hit.channel + " / 一致度 " + hit.score + "）" : "") +
        (hit.via ? "  ※" + hit.via : "") + (cur ? "  ※Spotifyから置換" : ""));
      writes.push({ row: r + 1, col: p.url + 1, url: hit.url });
    }
  }

  if (!dryRun) {
    writes.forEach(function (w) { sh.getRange(w.row, w.col).setValue(w.url); });
    if (writes.length) { SpreadsheetApp.flush(); invalidatePageCaches(); }
  }

  const head = (dryRun ? "【確認のみ・書き込んでいません】" : "【書き込みました】") +
    " 入った " + filled + " 件（動画を埋め込める " + embedded + " 件 / YouTube Musicのリンク " + musicLink + " 件）" +
    " / 入らなかった " + notFound + " 件 / 既にあり " + skipped + " 件" +
    "（検索 " + _ytSearchCalls + " 回＝" + (_ytSearchCalls * 100) + "ユニット消費）";
  const tail = quota ? "\n\n※ 本日の無料枠を使い切りました。明日また実行すると続きから進みます。"
    : capped ? "\n\n※ 1回あたりの上限に達しました。もう一度実行すると続きから進みます。" : "";
  const hand = manual.length
    ? "\n\n―― 見直したほうがよいもの（" + manual.length + "件）――\n" + manual.join("\n")
    : "";
  const msg = head + tail + hand + "\n\n―― 全件 ――\n" + log.join("\n");
  Logger.log(msg);
  return msg;
}

// 空欄のセルだけを対象に、結果を確認する（書き込まない）
function fillYoutubeLinksDryRun() { return fillYoutubeLinksCore(true, false); }
// 空欄のセルにYouTubeのURLを書き込む
function fillYoutubeLinks() { return fillYoutubeLinksCore(false, false); }
// 既に入っているSpotifyのURLも含めて、すべてYouTubeに置き換える（まず DryRun で確認すること）
function fillYoutubeLinksReplaceDryRun() { return fillYoutubeLinksCore(true, true); }
function fillYoutubeLinksReplace() { return fillYoutubeLinksCore(false, true); }

// ---------------- 曲名を書き換えたら YouTube リンクを自動更新 ----------------
// 一度だけ installSongLinkAutoUpdate() を実行するとトリガーが登録され、
// 以後は楽曲登録シートの曲名セルを編集するたびに、対応するURLが入れ替わる。
// （UrlFetchApp を使うため、簡易トリガーではなくインストール型トリガーが必要）

function installSongLinkAutoUpdate() {
  const bookId = rosterBook().getId();
  // 同じハンドラの古いトリガーは消してから作り直す（二重登録の防止）
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "onEditRoster") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("onEditRoster").forSpreadsheet(bookId).onEdit().create();
  return "曲名の編集でYouTubeリンクを自動更新するトリガーを登録しました（対象: " + ROSTER_SHEET + " シート）";
}

function uninstallSongLinkAutoUpdate() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "onEditRoster") { ScriptApp.deleteTrigger(t); n++; }
  });
  return "自動更新トリガーを " + n + " 件削除しました";
}
// 旧名（既にトリガーを登録済みの場合はそのまま動くので、付け替えは不要）
function installSpotifyAutoUpdate() { return installSongLinkAutoUpdate(); }
function uninstallSpotifyAutoUpdate() { return uninstallSongLinkAutoUpdate(); }

// ---------------- フォーム送信 → 楽曲登録シートへ自動反映 ----------------
// フォームの回答スプレッドシートID（回答が溜まるシート）
const FORM_SS_ID = "1cIP5pOwvZtQm015aWpNjtOipvoE7gDH3Ki7-ID6EVkw";
// 登場曲アンケートのフォームID
const SONG_FORM_ID = "1muu9_rZU1zZof2iHFPQ0zBj3OOEBDLjiwC9BTXF6bjg";

// 「使う場面」の選択肢（この文字列がそのまま列判定に使われる）
const SCENE_CHOICES = [
  "打席曲1", "打席曲2", "打席曲3", "打席曲4", "打席曲5", "打席曲6",
  "投手曲1", "投手曲2", "投手曲3",
  "1打席目専用曲", "チャンス曲", "負け/引き分けチャンス曲"
];

// 事前チェック: スクリプトを動かすアカウントが、必要なファイルすべてに触れるか確認する。
// フォームとスプレッドシートのオーナーが違う場合は、ここで足りない権限が分かる。
function checkAccess() {
  const me = Session.getEffectiveUser().getEmail();
  const out = ["スクリプトを実行しているアカウント: " + (me || "(取得できません)"), ""];
  function tryIt(label, fn) {
    try {
      const r = fn();
      out.push("○ " + label + " : " + r);
    } catch (e) {
      out.push("× " + label + " : " + String(e).slice(0, 160));
    }
  }
  tryIt("試合記録スプレッドシート（バインド先）", function () {
    return boundBook().getName();
  });
  tryIt("名簿スプレッドシート（ROSTER_SS_ID）", function () {
    const b = rosterBook();
    return b.getName() + " / 「" + ROSTER_SHEET + "」シート " +
      (b.getSheetByName(ROSTER_SHEET) ? "あり" : "なし");
  });
  tryIt("フォーム（書き込み可能か）", function () {
    const f = FormApp.openById(SONG_FORM_ID);
    return f.getTitle() + " / 質問数 " + f.getItems().length;
  });
  tryIt("回答スプレッドシート（FORM_SS_ID）", function () {
    const s = SpreadsheetApp.openById(FORM_SS_ID);
    return s.getName() + " / 回答 " + Math.max(0, s.getSheets()[0].getLastRow() - 1) + " 件";
  });
  tryIt("メール送信", function () {
    return "残り送信可能数 " + MailApp.getRemainingDailyQuota() + " 通（通知先: " +
      (NOTIFY_EMAIL || me) + "）";
  });
  const msg = out.join("\n");
  Logger.log(msg);
  return msg;
}

// 新しいメンバーを名簿（楽曲登録シート）に追加する。
// 1人につき2行（上段=曲名、下段=URL行）という構造を崩さずに末尾へ足す。
// 下の NEW_MEMBERS を書き換えて実行する。[名前, フリガナ, 打, 投]
function addRosterMembers() {
  const NEW_MEMBERS = [
    ["中山", "なかやま", "右", "右"]
  ];

  const sh = rosterBook().getSheetByName(ROSTER_SHEET);
  if (!sh) return "「" + ROSTER_SHEET + "」シートが見つかりません";
  const width = 17; // A〜Q（名前〜負け/引き分けチャンス曲）
  const last = sh.getLastRow();
  const existing = {};
  if (last >= 2) {
    sh.getRange(2, 1, last - 1, 1).getValues().forEach(function (r) {
      const n = stripSpace(r[0]);
      if (n && !/^https?:/i.test(n)) existing[n] = 1;
    });
  }

  const rows = [];
  const added = [], skipped = [];
  NEW_MEMBERS.forEach(function (m) {
    const name = stripSpace(m[0]);
    if (!name) return;
    if (existing[name]) { skipped.push(name); return; }
    const titleRow = [name, stripSpace(m[1]), m[2] || "右", m[3] || "右"];
    while (titleRow.length < width) titleRow.push("");
    const urlRow = ["", "", "", "URL→"];
    while (urlRow.length < width) urlRow.push("");
    rows.push(titleRow, urlRow);
    added.push(name);
  });

  if (rows.length) {
    const start = sh.getLastRow() + 1;
    sh.getRange(start, 1, rows.length, width).setValues(rows);
    // URL行（下段）は薄い青で塗って見分けやすくする
    for (let i = 0; i < rows.length / 2; i++) {
      sh.getRange(start + 1 + i * 2, 4, 1, 14).setBackground("#e8f0fe");
    }
    try { CacheService.getScriptCache().removeAll(["knownNames", "music"]); } catch (e) {}
  }
  const msg = "追加: " + (added.join("、") || "なし") +
    (skipped.length ? "\n既にいたのでスキップ: " + skipped.join("、") : "") +
    "\n※ 曲名は空のままです。フォームからの登録か手入力で埋めてください。";
  Logger.log(msg);
  return msg;
}

// フォームに載る名前を、作り直す前に確認する
function previewFormNames() {
  const list = rosterMembersSorted(false);
  const retired = rosterMembersSorted(true).filter(function (m) { return isRetired(m.name); });
  const msg = "フォームに載る名前（" + list.length + "人・フリガナ順）:\n" +
    list.map(function (m, i) { return "  " + (i + 1) + ". " + m.display + "（" + (m.kana || "フリガナ未登録") + "）"; }).join("\n") +
    (retired.length ? "\n\n退団として除外（" + retired.length + "人）: " +
      retired.map(function (m) { return m.display; }).join("、") : "") +
    "\n\n※ ここに出ない人は「" + ROSTER_SHEET + "」シートに行が無い人です。" +
    "\n　 曲の登録先が無いので、先に名簿へ追加してください。";
  Logger.log(msg);
  return msg;
}

// 一度実行すると、登場曲フォームを自動反映しやすい形に作り直す。
// 名前はプルダウン（名簿から自動生成）、アーティスト名を独立させ、使う場面を選択式にする。
// 既存の回答は消えないが、質問が変わるので回答シートには新しい列が追加される。
function rebuildSongForm() {
  const form = FormApp.openById(SONG_FORM_ID);

  // 名前の選択肢: 名簿の在籍メンバーのみ・フリガナのあいうえお順・フルネーム表示
  const members = [];
  rosterMembersSorted(false).forEach(function (m) {
    if (members.indexOf(m.display) < 0) members.push(m.display);
  });
  if (!members.length) throw new Error("名簿（" + ROSTER_SHEET + "シート）から名前を取得できませんでした");

  // 既存の質問を消してから作り直す
  const items = form.getItems();
  for (let i = items.length - 1; i >= 0; i--) form.deleteItem(items[i]);

  form.setTitle("登場曲アンケート")
    .setDescription("1曲につき1回ずつ送信してください。\n" +
      "送信すると自動で登録され、担当者に通知が届きます。");

  // 「その他」で自由記述もできるようにするため、プルダウンではなくラジオ形式にする
  // （Googleフォームの仕様上、その他を付けられるのはラジオ／チェックボックスのみ）
  form.addMultipleChoiceItem().setTitle("名前").setRequired(true)
    .setHelpText("一覧に無い場合は「その他」に入力してください")
    .setChoiceValues(members)
    .showOtherOption(true);

  form.addTextItem().setTitle("曲名").setRequired(true)
    .setHelpText("曲のタイトルだけを入れてください（例: HANABI）");

  form.addTextItem().setTitle("アーティスト名").setRequired(true)
    .setHelpText("例: Mr.Children　※Spotifyの自動検索に使います");

  form.addListItem().setTitle("使う場面").setRequired(true)
    .setHelpText("どの枠で流すかを選んでください")
    .setChoiceValues(SCENE_CHOICES);

  form.addTextItem().setTitle("使いたい箇所")
    .setHelpText("例: ラスサビの冒頭から、MVの1:00〜　※音源を切り出すときの目安にします");

  form.addParagraphTextItem().setTitle("備考");

  return "フォームを作り直しました（名前の選択肢 " + members.length + "人）。\n" +
    "編集URL: " + form.getEditUrl() + "\n回答URL: " + form.getPublishedUrl();
}
// 通知メールの宛先。空にするとスクリプトを動かすアカウント宛になる
const NOTIFY_EMAIL = "hanabidn515@gmail.com";

// 「使う場面」の回答 → 楽曲登録シートの列（0始まり）
function sceneToColumn(scene) {
  const s = stripSpace(scene);
  if (!s) return -1;
  let m = s.match(/^打席曲([1-6１-６])/);
  if (m) return 4 + "123456".indexOf(toHalf(m[1]));
  m = s.match(/^投手曲([1-3１-３])/);
  if (m) return 10 + "123".indexOf(toHalf(m[1]));
  if (s.indexOf("名前アナウンス") >= 0) return 13;
  if (s.indexOf("1打席目") >= 0 || s.indexOf("１打席目") >= 0) return 14;
  if (s.indexOf("負け") >= 0 || s.indexOf("引き分け") >= 0) return 16; // 「負け…チャンス曲」を先に判定
  if (s.indexOf("チャンス") >= 0) return 15;
  return -1;
}
function toHalf(c) {
  const i = "１２３４５６".indexOf(c);
  return i >= 0 ? "123456".charAt(i) : c;
}
function columnLabelOf(col) {
  if (col >= 4 && col <= 9) return "打席曲" + (col - 3);
  if (col >= 10 && col <= 12) return "投手曲" + (col - 9);
  if (col === 13) return "名前アナウンス";
  if (col === 14) return "1打席目専用曲";
  if (col === 15) return "チャンス曲";
  if (col === 16) return "負け/引き分けチャンス曲";
  return "列" + col;
}

// 一度だけ実行: フォーム送信時に自動反映するトリガーを登録する
function installFormTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "onRosterFormSubmit") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("onRosterFormSubmit").forSpreadsheet(FORM_SS_ID).onFormSubmit().create();
  return "フォーム送信時の自動反映トリガーを登録しました";
}
function uninstallFormTrigger() {
  let n = 0;
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "onRosterFormSubmit") { ScriptApp.deleteTrigger(t); n++; }
  });
  return "フォーム送信トリガーを " + n + " 件削除しました";
}

// 質問名（見出し）から回答を引く。フォームを作り直して列がずれても影響を受けない
function pickNamed(named, keywords) {
  // フォームを作り直すと回答シートに古い列が残り、同じ見出しが複数できる。
  // 一致したものの中から「値が入っているもの」を選び、複数あれば新しい列（後ろ）を優先する。
  let found = "";
  for (const k in named) {
    const kk = stripSpace(k);
    let match = false;
    for (let i = 0; i < keywords.length; i++) {
      if (kk.indexOf(keywords[i]) >= 0) { match = true; break; }
    }
    if (!match) continue;
    const v = named[k];
    const s = String((Array.isArray(v) ? v.join(" ") : v) == null ? "" : (Array.isArray(v) ? v.join(" ") : v)).trim();
    if (s) found = s;
  }
  return found;
}

// シートの見出し＋値から引く（namedValues が使えないとき用）
function makeHeaderGetter(headers, values) {
  return function (keywords) {
    // 同じ見出しが複数あるときは、値が入っているものを選び、
    // 複数あれば新しい列（右側）を優先する（作り直しで古い列が左に残るため）
    let found = "";
    for (let i = 0; i < headers.length; i++) {
      const h = stripSpace(headers[i]);
      let match = false;
      for (let k = 0; k < keywords.length; k++) {
        if (h.indexOf(keywords[k]) >= 0) { match = true; break; }
      }
      if (!match) continue;
      const v = String(values[i] == null ? "" : values[i]).trim();
      if (v) found = v;
    }
    return found;
  };
}

// 直近の回答1件で動作を試す（トリガーを待たずに確認できる）
function testLatestFormResponse() {
  const sh = SpreadsheetApp.openById(FORM_SS_ID).getSheets()[0];
  const last = sh.getLastRow();
  if (last < 2) return "回答がありません";
  const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
  const values = sh.getRange(last, 1, 1, sh.getLastColumn()).getValues()[0];
  return applyFormResponse(makeHeaderGetter(headers, values), true);
}

function onRosterFormSubmit(e) {
  try {
    let get;
    if (e && e.namedValues) {
      get = function (keywords) { return pickNamed(e.namedValues, keywords); };
    } else {
      const sh = SpreadsheetApp.openById(FORM_SS_ID).getSheets()[0];
      const headers = sh.getRange(1, 1, 1, sh.getLastColumn()).getValues()[0];
      const values = (e && e.values) ? e.values
        : sh.getRange(sh.getLastRow(), 1, 1, sh.getLastColumn()).getValues()[0];
      get = makeHeaderGetter(headers, values);
    }
    applyFormResponse(get, false);
  } catch (err) {
    Logger.log("onRosterFormSubmit エラー: " + err);
    try {
      MailApp.sendEmail(NOTIFY_EMAIL || Session.getEffectiveUser().getEmail(),
        "【登場曲フォーム】自動反映でエラー", String(err));
    } catch (e2) {}
  }
}

// 回答1件を楽曲登録シートへ反映し、結果をメール通知する
function applyFormResponse(get, dryRun) {
  const rawName = get(["名前", "フルネーム"]);
  const song = get(["曲名"]);
  const artist = get(["アーティスト"]);
  const scene = get(["場面", "使う枠"]);
  const part = get(["箇所"]);
  const note = get(["備考"]);

  const name = normName(rawName);
  const lines = [];
  lines.push("回答者: " + rawName + (name !== stripSpace(rawName) ? "（→ " + name + " として処理）" : ""));
  lines.push("曲: " + (artist ? artist + " / " : "") + song);
  lines.push("使う場面: " + (scene || "（未指定）"));
  if (part) lines.push("使いたい箇所: " + part);
  if (note) lines.push("備考: " + note);
  lines.push("");

  const book = rosterBook();
  const sh = book.getSheetByName(ROSTER_SHEET);
  if (!sh) return notifyForm("反映できませんでした", lines.concat(["「" + ROSTER_SHEET + "」シートが見つかりません"]), dryRun);

  // 名前の行を探す（名前がある行＝曲名行）
  const lastRow = sh.getLastRow();
  const names = sh.getRange(1, 1, lastRow, 1).getValues();
  let row = -1;
  for (let r = 1; r < names.length; r++) {
    if (normName(names[r][0]) === name && name) { row = r + 1; break; }
  }
  if (row < 0) {
    return notifyForm("要対応: 名簿に見つかりません", lines.concat([
      "楽曲登録シートに「" + name + "」の行がありません。",
      "名簿に追加するか、選手別名シートに別名を登録してください。"]), dryRun);
  }

  // 使う場面 → 列
  let col = sceneToColumn(scene);
  let autoAssigned = false;
  if (col < 0) {
    // 未指定なら、空いている打席曲の枠を自動で割り当てる
    const cur = sh.getRange(row, 1, 1, 17).getValues()[0];
    for (let c = 4; c <= 9; c++) {
      if (!String(cur[c] || "").trim()) { col = c; autoAssigned = true; break; }
    }
  }
  if (col < 0) {
    return notifyForm("要対応: 枠を決められません", lines.concat([
      "「使う場面」が未指定で、打席曲1〜6も全て埋まっています。手動で枠を決めてください。"]), dryRun);
  }

  const label = columnLabelOf(col);
  const titleCell = artist ? (artist + "/" + song) : song;
  lines.push("反映先: " + name + " の「" + label + "」" +
    (autoAssigned ? "（未指定のため空き枠を自動割当）" : ""));

  // YouTube検索（キー未設定・通信失敗と「本当に見つからない」を区別する）
  let hit = null, ytErr = "";
  try { hit = youtubeSearchVideo(artist, song); }
  catch (err) {
    const s = String(err && err.message ? err.message : err);
    ytErr = (s.indexOf("QUOTA") >= 0) ? "本日の無料枠を使い切りました" : s.slice(0, 200);
  }
  const failMsg = ytErr
    ? "YouTube連携でエラー: " + ytErr + "（publishStatus / YOUTUBE_API_KEY を確認してください）"
    : "YouTubeで見つかりませんでした: " + titleCell;

  if (!dryRun) {
    sh.getRange(row, col + 1).setValue(titleCell);
    if (col !== 13) { // 名前アナウンスにはリンク欄が無い
      const pair = spotifyColPairs().filter(function (p) { return p.title === col; })[0];
      if (pair) {
        const urlCell = sh.getRange(row, pair.url + 1);
        if (hit) {
          urlCell.setValue(hit.url);
          urlCell.setNote((hit.kind === "embed" && hit.score < 0.6 ? "【要確認】" : "") +
            "自動取得: " + hit.title + (hit.channel ? "（" + hit.channel + "）" : "") +
            (hit.kind === "embed" ? "（一致度 " + hit.score + "）" : "") +
            (hit.via ? "\n" + hit.via : ""));
        }
        // エラーのときは既存のリンクを消さない（手で貼ったものを守る）
        else if (!ytErr) { urlCell.clearContent(); urlCell.setNote(failMsg); }
        else { urlCell.setNote(failMsg); }
      }
    }
    try { CacheService.getScriptCache().remove("music"); } catch (err) {}
    invalidatePageCaches();
    // 書き出し済みのページも更新しないと、サイトの表示は変わらない
    try { Logger.log(publishMusic()); } catch (err) { Logger.log("登場曲ページの書き出し: " + err); }
  }

  lines.push("リンク: " + (hit
    ? (hit.kind === "embed" ? "動画を埋め込めます　" :
       hit.kind === "music" ? "YouTube Music（MV未公開などのため）　" : "YouTube Musicの検索リンク　") +
      hit.title + "  " + hit.url
    : failMsg + "（手動で貼ってください）"));
  lines.push("");
  lines.push("▼ あなたの作業");
  lines.push("音源をDriveに置き、そのURLを次のセルに貼ってください:");
  lines.push("　シート「" + ROSTER_SHEET + "」の " + (row + 1) + " 行目 / " + colLetter(col) + " 列（" + label + "のURL行）");
  lines.push(book.getUrl());

  return notifyForm("反映しました: " + name + " " + label, lines, dryRun);
}

// 0始まりの列番号 → A1形式の列名
function colLetter(col) {
  let s = "", i = col + 1;
  while (i > 0) { const r = (i - 1) % 26; s = String.fromCharCode(65 + r) + s; i = Math.floor((i - 1) / 26); }
  return s;
}

function notifyForm(subject, lines, dryRun) {
  const body = lines.join("\n");
  Logger.log("[" + subject + "]\n" + body);
  if (!dryRun) {
    try {
      MailApp.sendEmail(NOTIFY_EMAIL || Session.getEffectiveUser().getEmail(),
        "【登場曲】" + subject, body);
    } catch (e) { Logger.log("メール送信に失敗: " + e); }
  }
  return subject + "\n" + body;
}

function onEditRoster(e) {
  try {
    if (!e || !e.range) return;
    const sh = e.range.getSheet();
    if (sh.getName() !== ROSTER_SHEET) return;

    // 編集された範囲のうち、曲名列にあたるセルだけを拾う
    const pairs = spotifyColPairs();
    const byTitleCol = {};
    pairs.forEach(function (p) { byTitleCol[p.title + 1] = p; }); // 1始まりの列番号で引く

    const r0 = e.range.getRow(), c0 = e.range.getColumn();
    const nRow = e.range.getNumRows(), nCol = e.range.getNumColumns();
    const targets = [];
    for (let dc = 0; dc < nCol; dc++) {
      const p = byTitleCol[c0 + dc];
      if (!p) continue;
      for (let dr = 0; dr < nRow; dr++) targets.push({ row: r0 + dr, pair: p });
    }
    if (!targets.length) return;

    let touched = false;
    targets.forEach(function (t) {
      // 名前がある行だけが曲名行（下のURL行は対象外）
      const name = stripSpace(sh.getRange(t.row, 1).getValue());
      if (!name) return;
      const raw = String(sh.getRange(t.row, t.pair.title + 1).getValue() || "").trim();
      const urlCell = sh.getRange(t.row, t.pair.url + 1);

      if (!raw || /^https?:/.test(raw)) { // 曲名が消えた → リンクも消す
        urlCell.clearContent();
        urlCell.clearNote();
        touched = true;
        return;
      }
      const sp = splitSongTitle(raw);
      let hit = null, hitErr = "";
      try { hit = youtubeSearchVideo(sp.artist, sp.title); }
      catch (err) {
        const s = String(err && err.message ? err.message : err);
        hitErr = (s.indexOf("QUOTA") >= 0) ? "本日の無料枠を使い切りました" : s.slice(0, 200);
      }
      if (hit) {
        urlCell.setValue(hit.url);
        urlCell.setNote((hit.kind === "embed" && hit.score < 0.6 ? "【要確認】" : "") +
          "自動取得: " + hit.title + (hit.channel ? "（" + hit.channel + "）" : "") +
          (hit.kind === "embed" ? "（一致度 " + hit.score + "）" : "") +
          (hit.via ? "\n" + hit.via : ""));
      } else if (hitErr) {
        // 連携エラーのときは既存リンクを消さない（手で貼ったものを守る）
        urlCell.setNote("YouTube連携でエラー: " + hitErr + "（YOUTUBE_API_KEY を確認してください）");
      } else {
        urlCell.clearContent();
        urlCell.setNote("YouTubeで見つかりませんでした: " + raw);
      }
      touched = true;
    });

    // 登場曲ページのキャッシュを消し、書き出し済みのページも更新する
    // （キャッシュを消すだけではサイトの表示は変わらない）
    if (touched) {
      try { CacheService.getScriptCache().remove("music"); } catch (err) {}
      invalidatePageCaches();
      try { Logger.log(publishMusic()); } catch (err) { Logger.log("登場曲ページの書き出し: " + err); }
    }
  } catch (err) {
    Logger.log("onEditRoster エラー: " + err);
  }
}

// ---------------- 楽曲登録シートのひな型作成 ----------------
// エディタでこの関数（createRosterTemplate）を選んで実行すると、
// メンバー31名入りの「楽曲登録」シートを自動作成する。
//  - ROSTER_SS_ID が設定済み → そのスプレッドシート内に「楽曲登録」タブを作る
//  - 未設定 → 新しいスプレッドシートを作成し、実行ログに URL と ID を表示する
// あとは各曲のセルに、共有Driveに置いた mp3 の共有リンクを貼るだけ。

// [名前, フリガナ, 打, 投, 打席曲タイトル(最大6), 投手曲タイトル(最大3)]
// タイトルは楽曲募集フォームの回答から「最新の登録」を反映済み（URLは各自で貼る）
const ROSTER_MEMBERS = [
  ["上野", "うえの", "右", "右", ["Ed Sheeran/Shape of You"], []],
  ["清水川", "しみずかわ", "右", "右",
    ["スピッツ/えにし", "Mr.Children/足音〜Be Strong"],
    ["サカナクション/ナイトフィッシングイズグッド"]],
  ["西村", "にしむら", "右", "右",
    ["globe/compass", "L'Arc〜en〜Ciel/Driver's High"],
    ["LINDBERG/every little thing every precious thing"]],
  ["橋本", "はしもと", "右", "右",
    ["浜崎あゆみ/SEASONS", "浜崎あゆみ/M", "浜崎あゆみ/mimosa", "浜崎あゆみ/grateful days"],
    ["浜崎あゆみ/because of you"]],
  ["山村", "やまむら", "右", "右",
    ["ONE OK ROCK/C.h.a.o.s.m.y.t.h.", "スキマスイッチ/全力少年", "EXILE/together", "サザンオールスターズ/彩〜Aja〜"],
    ["nobodyknows+/ココロオドル", "あいみょん/ハルノヒ"]],
  ["藤田", "ふじた", "右", "右", ["Mrs. GREEN APPLE/Magic"], []],
  ["堀江", "ほりえ", "右", "右", [], []],
  ["新井", "あらい", "右", "右",
    ["ラッツ&スター/め組のひと", "雨宮天/PARADOX", "ティーンビーチムービー/サーフ・アップ", "フィル・コリンズ/You'll Be in My Heart"],
    ["アンドレア・ボチェッリ他/Funiculi Funicula（先発）", "東京ディズニーシー/ザ・シティ・オブ・ドリームス（中継ぎ）", "フィル・コリンズ/Strangers Like Me（セーブ）"]],
  ["上坂", "うえさか", "右", "右", ["ジョン・ケージ/4分33秒（無音希望）"], ["Fantastic Youth/雲外憧憬"]],
  ["鵜飼", "うかい", "右", "右", ["El Mio Tu si suena（ビシエド登場曲）", "暴れん坊将軍メインテーマ"], []],
  ["川勝", "かわかつ", "左", "右", [], []],
  ["仙田", "せんだ", "右", "右",
    ["HONEBONE/夜をこえて", "SMAP/オリジナルスマイル", "ハジ→/春色。", "GReeeeN/キセキ"],
    ["鬼滅の刃/炎の呼吸 壱ノ型 不知火・弐ノ型 昇り炎天"]],
  ["田中", "たなか", "右", "右", ["幸祜/始まりの銃声"], []],
  ["冨髙", "とみたか", "左", "右", ["Ed Sheeran/Shape of You"], []],
  ["布目", "ぬのめ", "右", "右", ["Mr.Children/HANABI"], []],
  ["吉田", "よしだ", "右", "右", ["Mrs. GREEN APPLE/ライラック"], []],
  ["石田", "いしだ", "右", "右", [], []],
  ["梅谷", "うめたに", "右", "右", ["大原ゆい子/ハイステッパー"], ["ドヴォルザーク/交響曲第9番「新世界より」第4楽章"]],
  ["大嶋", "おおしま", "左", "右", ["桑田佳祐/白い恋人達"], []],
  ["金田", "かねだ", "右", "右", ["Lia/時を刻む唄"], []],
  ["谷", "たに", "右", "右", ["miwa/ヒカリへ"], []],
  ["玉木", "たまき", "左", "左",
    ["One Direction/Live While We're Young", "Jonas Blue/Rise"],
    ["Panic! At The Disco/High Hopes", "Aqua Timez/虹"]],
  ["中根", "なかね", "左", "右", ["", "FUNKY MONKEY BABYS/あとひとつ"], []],
  ["野平", "のひら", "両", "右", ["SPYAIR/オレンジ"], []],
  ["原田", "はらだ", "右", "右", ["ゆず/イロトリドリ"], ["BUMP OF CHICKEN/ray", "Avicii/The Nights"]],
  ["大庭", "おおば", "右", "右", [], []],
  ["杉江", "すぎえ", "左", "右", ["幾田りら/ハミング", "ヨルシカ/あぶく"], []],
  ["練石", "ねりいし", "右", "右", [], []],
  ["林", "はやし", "右", "右", [], []],
  ["俣野", "またの", "右", "右", [], []],
  ["湯浅", "ゆあさ", "右", "右", [], []]
];

function createRosterTemplate() {
  let book;
  let created = false;
  if (ROSTER_SS_ID) {
    book = SpreadsheetApp.openById(ROSTER_SS_ID);
  } else {
    book = SpreadsheetApp.create("登場曲リスト（楽曲登録）");
    created = true;
  }
  let sh = book.getSheetByName(ROSTER_SHEET);
  if (sh && sh.getLastRow() > 1) {
    Logger.log("中断: 「" + ROSTER_SHEET + "」シートに既にデータがあるため上書きしません。");
    Logger.log("ファイル: " + book.getUrl());
    return;
  }
  if (!sh) sh = book.insertSheet(ROSTER_SHEET);
  sh.clear();
  const header = ["名前", "フリガナ", "打", "投",
    "打席曲1", "打席曲2", "打席曲3", "打席曲4", "打席曲5", "打席曲6",
    "投手曲1", "投手曲2", "投手曲3", "名前アナウンス",
    "1打席目専用曲", "チャンス曲", "負け/引き分けチャンス曲"];
  sh.getRange(1, 1, 1, header.length).setValues([header])
    .setFontWeight("bold").setBackground("#fff2cc");

  // 1人につき2行: 上段 = アーティスト名/曲名（表示用）、下段 = mp3のDrive共有リンク
  const rows = [];
  ROSTER_MEMBERS.forEach(m => {
    const bat = m[4] || [], pit = m[5] || [];
    const titleRow = [m[0], m[1], m[2], m[3]];
    for (let i = 0; i < 6; i++) titleRow.push(bat[i] || "");
    for (let i = 0; i < 3; i++) titleRow.push(pit[i] || "");
    titleRow.push("", "", "", "");
    const urlRow = ["", "", "", "URL→", "", "", "", "", "", "", "", "", "", "", "", "", ""];
    rows.push(titleRow, urlRow);
  });
  sh.getRange(2, 1, rows.length, header.length).setValues(rows);

  // URL行（下段）は薄い青で塗って見分けやすくする
  for (let i = 0; i < ROSTER_MEMBERS.length; i++) {
    sh.getRange(3 + i * 2, 4, 1, 14).setBackground("#e8f0fe");
  }

  sh.setFrozenRows(1);
  sh.setFrozenColumns(1);
  sh.setColumnWidth(1, 90);
  sh.setColumnWidth(2, 110);
  sh.setColumnWidth(3, 40);
  sh.setColumnWidth(4, 60);
  for (let c = 5; c <= 17; c++) sh.setColumnWidth(c, 230);
  sh.getRange("E1").setNote(
    "1人につき2行:\n・上段（白）= アーティスト名/曲名（表示・管理用）\n" +
    "・下段（青）= mp3のDrive共有リンクを貼る\n\n" +
    "貼り方: mp3を共有Driveにアップロード → 右クリック「リンクをコピー」→ 下段のセルに貼り付け" +
    "（ファイルIDだけでも可）。\nURLが空のスロットは未登録として扱われます。\n" +
    "打席曲は1〜6曲まで自由、投手曲は最大3曲。"
  );
  sh.getRange("O1").setNote(
    "状況別楽曲:\n" +
    "・1打席目専用曲: 初打席のみ再生（2打席目以降は通常ローテ）\n" +
    "・チャンス曲: 得点圏（二塁 or 三塁に走者）で再生\n" +
    "・負け/引き分けチャンス曲: 負け or 引き分け時のチャンスで再生\n\n" +
    "設定しなければ通常の打席曲ローテーションが使われます。\n" +
    "優先度: 1打席目 > 負け/引き分けチャンス > チャンス > 通常ローテ"
  );
  // システムアナウンス欄: S=自動スタート, T〜AE=先攻1〜12回, AF〜AQ=後攻1〜12回, AS〜BG=打順1〜15番
  sh.getRange("S1").setValue("自動スタート").setFontWeight("bold").setBackground("#d9ead3");
  sh.getRange("S2").setBackground("#e8f0fe");
  for (let i = 0; i < 12; i++) {
    sh.getRange(1, 20 + i).setValue("先攻" + (i + 1) + "回").setFontWeight("bold").setBackground("#cfe2f3");
    sh.getRange(2, 20 + i).setBackground("#e8f0fe");
  }
  for (let i = 0; i < 12; i++) {
    sh.getRange(1, 32 + i).setValue("後攻" + (i + 1) + "回").setFontWeight("bold").setBackground("#d9d2e9");
    sh.getRange(2, 32 + i).setBackground("#e8f0fe");
  }
  sh.setColumnWidth(44, 20);
  for (let i = 0; i < 15; i++) {
    sh.getRange(1, 45 + i).setValue((i + 1) + "番").setFontWeight("bold").setBackground("#fce5cd");
    sh.getRange(2, 45 + i).setBackground("#e8f0fe");
  }
  // 投手交代アナウンス: BH〜BK(60〜63)
  var pcLabels = ["先攻投手交代前半","先攻投手交代後半","後攻投手交代前半","後攻投手交代後半"];
  for (let i = 0; i < 4; i++) {
    sh.getRange(1, 60 + i).setValue(pcLabels[i]).setFontWeight("bold").setBackground("#ea9999");
    sh.getRange(2, 60 + i).setBackground("#e8f0fe");
  }
  sh.getRange("S1").setNote(
    "システムアナウンス音声:\n" +
    "・自動スタート(S列): 2アウト・フルカウント・一塁走者あり で自動再生\n" +
    "・先攻1〜12回(T〜AE列): チェンジ時「○回の表/裏、○○チームの攻撃は」\n" +
    "・後攻1〜12回(AF〜AQ列): 同上\n" +
    "・打順1〜15番(AS〜BG列): 「○番」の音声\n" +
    "・投手交代(BH〜BK列): 前半=「○○チーム ピッチャーの交代を…」後半=「に代わりまして ピッチャー」\n\n" +
    "再生順序: 回アナウンス → 打順番号 → 名前 → 入場曲\n" +
    "投手交代: 入場曲3秒後に 前半 → 退く投手名 → 後半 → 新投手名\n" +
    "2行目にDrive共有リンクを貼ってください。未設定の項目はスキップされます。"
  );
  // Spotify URL: BL〜BT (64〜72) = 打席曲1〜6 + 投手曲1〜3
  var spLabels = ["打席曲1 Spotify","打席曲2 Spotify","打席曲3 Spotify",
    "打席曲4 Spotify","打席曲5 Spotify","打席曲6 Spotify",
    "投手曲1 Spotify","投手曲2 Spotify","投手曲3 Spotify",
    "1打席目専用 Spotify","チャンス曲 Spotify","負けチャンス Spotify"];
  for (let i = 0; i < 12; i++) {
    sh.getRange(1, 64 + i).setValue(spLabels[i]).setFontWeight("bold").setBackground("#1db954");
    sh.setColumnWidth(64 + i, 180);
  }
  sh.getRange(1, 64).setNote(
    "Spotify 登場曲紹介ページ用:\n" +
    "各曲のSpotifyリンクを貼ると、速報サイトの登場曲ページに\n" +
    "試聴プレーヤーが埋め込まれます。\n\n" +
    "貼り方: Spotifyで曲を検索 → 共有 → リンクをコピー → セルに貼り付け\n" +
    "（トラックIDだけでも可）"
  );
  sh.setColumnWidth(19, 200);
  for (let c = 20; c <= 43; c++) sh.setColumnWidth(c, 120);
  for (let c = 45; c <= 59; c++) sh.setColumnWidth(c, 120);
  for (let c = 60; c <= 63; c++) sh.setColumnWidth(c, 160);
  if (created) {
    Logger.log("★ 新しいスプレッドシートを作成しました");
    Logger.log("URL: " + book.getUrl());
    Logger.log("ID: " + book.getId());
    Logger.log("→ コード上部の ROSTER_SS_ID にこのIDを設定して、新バージョンでデプロイしてください");
  } else {
    Logger.log("既存ファイル内に「" + ROSTER_SHEET + "」シートを作成しました: " + book.getUrl());
  }
}

// ---------------- 静的書き出し（GitHub Pages） ----------------
// 表示のたびにGASでHTMLを作ると、どんなにキャッシュしても1.5秒前後かかる（GASの起動コスト）。
// 内容が変わるのは「試合を保存したとき」と「スプシを直したとき」だけなので、
// そのタイミングで完成したHTMLをGitHubへ書き出し、サイトはCDNから読むようにする。
//   置き場所: リポジトリの site/data/ 配下（site/index.html と同じ階層なので相対パスで引ける）
//     site/data/index.html         … 試合一覧
//     site/data/g/<シート名>.html   … 各試合の詳細
// 速報(LIVE)と、書き出していないページは今までどおりGASが返す。
const GH_REPO = "PINQsokuhou/EntranceSongApp";
const GH_BRANCH = "main";
const GH_DIR = "site/data";

function ghToken() {
  return PropertiesService.getScriptProperties().getProperty("GITHUB_TOKEN") || "";
}

// トークンを画面から登録できないときに使う。下の "" に貼って1回実行し、実行後は "" に戻すこと。
function setGithubToken() {
  const TOKEN = "";
  if (!TOKEN) return "この関数の TOKEN に値を貼ってから実行してください";
  PropertiesService.getScriptProperties().setProperty("GITHUB_TOKEN", TOKEN);
  return "GITHUB_TOKEN を保存しました（この関数の TOKEN は \"\" に戻してください）";
}

function gh_(method, path, payload) {
  const res = UrlFetchApp.fetch("https://api.github.com/repos/" + GH_REPO + path, {
    method: method,
    contentType: "application/json",
    headers: {
      Authorization: "Bearer " + ghToken(),
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28"
    },
    payload: payload ? JSON.stringify(payload) : undefined,
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  if (code < 200 || code >= 300) {
    throw new Error("GitHub " + method + " " + path + " → HTTP " + code + " " + res.getContentText().slice(0, 300));
  }
  return JSON.parse(res.getContentText());
}

/** files = [{path:"index.html", content:"<html>…"}] をまとめて1コミットで反映する */
function ghCommit_(files, message) {
  if (!files.length) return "書き出すファイルがありません";
  // 1コミットで済ませる（ファイルごとにAPIを叩くと数が多いとき時間切れになる）
  const ref = gh_("GET", "/git/ref/heads/" + GH_BRANCH);
  const head = ref.object.sha;
  const commit = gh_("GET", "/git/commits/" + head);
  const tree = gh_("POST", "/git/trees", {
    base_tree: commit.tree.sha,
    tree: files.map(function (f) {
      return { path: GH_DIR + "/" + f.path, mode: "100644", type: "blob", content: f.content };
    })
  });
  const newCommit = gh_("POST", "/git/commits", { message: message, tree: tree.sha, parents: [head] });
  gh_("PATCH", "/git/refs/heads/" + GH_BRANCH, { sha: newCommit.sha });
  return newCommit.sha.slice(0, 7);
}

// ---- ページのURL（クエリ文字列）→ 書き出し先のファイル名 ----
// ブラウザ側（site/index.html）と同じ規則で、クエリを並べ替えてから短い名前にする。
// こうしておけば、ラッパーは「その名前のファイルがあるか」を見るだけで済み、
// どのページを書き出したかを知らなくてよい（無ければGASへ回す）。
// 符号化の違い（フォーム送信は空白を + に、encodeURIComponent は %20 にする等）を
// 吸収するため、いったん復号してから同じ方式で符号化し直す。
function canonQuery_(qs) {
  function dec(x) {
    try { return decodeURIComponent(String(x).replace(/\+/g, "%20")); } catch (e) { return String(x); }
  }
  const parts = String(qs || "").replace(/^\?/, "").split("&")
    .filter(function (p) { return p && p.indexOf("raw=") !== 0; })
    .map(function (p) {
      const i = p.indexOf("=");
      const k = i < 0 ? p : p.slice(0, i);
      const v = i < 0 ? "" : p.slice(i + 1);
      return encodeURIComponent(dec(k)) + "=" + encodeURIComponent(dec(v));
    });
  parts.sort();
  return parts.join("&");
}
function queryKey_(qs) {
  const s = canonQuery_(qs);
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = (((h * 33) ^ s.charCodeAt(i)) >>> 0);
  return s.length.toString(36) + "_" + h.toString(36);
}

/**
 * 成績シートに行がある選手名（＝選手ページがある人）。ss() のシーズンで数える。
 * 打者の欄だけでなく投手の欄も見る（投げただけの人の選手ページも要るため）
 */
function playerNamesForPublish_() {
  const src = seisekiRankSource(seisekiSheetFor(ALL_GAMES));
  if (!src) return [];
  const out = [], seen = {};
  const cols = [0];
  if (src.split > 0) cols.push(src.split);
  for (let r = 1; r < src.values.length; r++) {
    cols.forEach(function (c) {
      const nm = normName(src.values[r][c]);
      if (!nm || seen[nm]) return;
      // 「平均」「合計」など集計行は選手ページを持たない
      if (/^(平均|合計|計|total)$/i.test(nm)) return;
      seen[nm] = 1; out.push(nm);
    });
  }
  return out;
}

/** 一時的に別シーズンを選んだ状態にして fn を実行する（ss() や選手リンクがそのシーズンを向く） */
function withSeason_(id, fn) {
  const prev = _seasonId;
  _seasonId = id || "";
  try { return fn(); } finally { _seasonId = prev; }
}

/**
 * まとめて書き出す間だけ、シートの読み直しを省く。
 * 保存や速報で書き込んだ直後に古い中身を返さないよう、書き出しの間に限って覚える
 */
function withRenderMemo_(fn) {
  if (_rowsMemo) return fn();   // すでに内側
  _rowsMemo = {}; _periodOptsMemo = null;
  try { return fn(); } finally { _rowsMemo = null; _periodOptsMemo = null; }
}

/**
 * targets を from から順に作り、時間内に作れたぶんを返す。
 * 各ページは tg.season のシーズンを選んだ状態で作る（無ければ今シーズン）。
 */
function renderChunk_(targets, from, started) {
  const files = [], failed = [], times = [];
  let i = from, partial = false;
  _noGenerateReview = true; // まとめ書き出し中はGeminiを呼ばない（_reviewBudget の分だけ例外）
  try {
    for (; i < targets.length; i++) {
      if (Date.now() - started > PUB_BUDGET_MS) { partial = true; break; }
      const tg = targets[i], t1 = Date.now();
      try {
        const html = rawHtml(withSeason_(tg.season || "", tg.make));
        // 中身が同じでURLだけ違うページ（also）は、作るのは1回で、置き場所を増やす
        [tg.q].concat(tg.also || []).forEach(function (q) {
          files.push({ path: "p/" + queryKey_(q) + ".html", content: html });
        });
      } catch (e) {
        failed.push(tg.label + "（" + e + "）");
      }
      times.push([tg.label, Date.now() - t1]);
    }
  } finally {
    _noGenerateReview = false;
  }
  return { files: files, failed: failed, next: i, partial: partial, times: times };
}

/**
 * 1回のコミットに入れる中身を抑えて、何回かに分けて書く。
 * 成績ページは全種目を1ページに入れたぶん大きいので、まとめすぎると送りきれない
 */
function commitBatched_(files, label, note) {
  const LIMIT = 2 * 1024 * 1024;   // バイト（日本語はUTF-8で1文字3バイトとして見積もる）
  const shas = [];
  let batch = [], size = 0;
  function flush() {
    if (!batch.length) return;
    shas.push(ghCommit_(batch, label + ": " + batch.length + " ページ (" + SITE_VER + ")" + (note ? "\n\n" + note : "")));
    batch = []; size = 0;
  }
  files.forEach(function (f) {
    const n = f.content.length * 3;
    if (batch.length && size + n > LIMIT) flush();
    batch.push(f); size += n;
  });
  flush();
  return shas;
}

// ================= 静的書き出し（ジョブ） =================
//
// サイトの全ページを「いつ作り直す必要があるか」でジョブに分けて管理する。
// ラッパーは書き出し済みのページがあればGASに問い合わせないので、作り直さないと
// 表示は変わらない。逆に、変わらないページを毎回作り直すと書き出しが追いつかない。
//
//   cur          今シーズン通算（試合一覧・登場曲・成績・全員の選手ページ）… 試合のたびに
//   month:<名>   今シーズンの月間（成績・全員の選手ページ）… その月に試合をしたら
//   career       全シーズン通算（成績・全員の選手ページ）… 試合のたびに
//   games        今シーズンの試合ページ … 1試合ずつは保存時に書くので、ここは初回と作り直し用
//   season:<ID>  過去シーズン（試合一覧・成績・試合・選手）… もう変わらないので一度だけ
//   so:<ID>      成績のみの年度 … 一度だけ
//
// 終わったジョブは pubDone に PUB_VER と一緒に控え、以後は作り直さない。
// 試合を保存すると cur / その月 / career に「古くなった」印（時刻）を付ける。
// 印は書き出し中に付け直されることがあるので、作り始めたときの時刻と同じときだけ消す
// （書き出し中に次の試合が保存されても、その試合を取りこぼさない）。
const PUB_VER = "14";              // ページの見た目を変えたら上げる。全ページを作り直す
const PUB_DONE_KEY = "pubDone";    // { ジョブ名: PUB_VER }
const PUB_DIRTY_KEY = "pubDirty";  // { ジョブ名: 印を付けた時刻 }
const PUB_CUR_KEY = "pubCur";      // 途中まで進んだジョブ "名前#件数#印の時刻"
const PUB_GEN_KEY = "pubGen";      // publishAllSoon を呼んだ回数（書き出し中に呼ばれたかの見分け用）
const PUB_PAST_PLAYERS_KEY = "pubPastPlayers";   // 過去シーズンの選手名（変わらないので控える）
const PUB_REVIEW_KEY = "pubReviewTries";         // 戦評を作ろうとした回数 { 試合: 回数 }
const PUB_BUDGET_MS = 3.5 * 60 * 1000;           // 1回の実行で書き出しに使う時間（上限は6分）

function readJsonProp_(key, dflt) {
  try {
    const v = JSON.parse(PropertiesService.getScriptProperties().getProperty(key) || "null");
    return (v && typeof v === "object") ? v : dflt;
  } catch (e) { return dflt; }   // 古い形式（"1" など）は無かったことにする
}

/** 試合を保存したときなどに「このジョブは作り直しが要る」と記録する */
function markDirty_(keys) {
  const props = PropertiesService.getScriptProperties();
  const d = readJsonProp_(PUB_DIRTY_KEY, {});
  const now = String(Date.now());
  keys.forEach(function (k) { if (k) d[k] = now; });
  props.setProperty(PUB_DIRTY_KEY, JSON.stringify(d));
}

/** 今シーズンの月間の経過シート名（新しい月から） */
function currentMonthSheets_() {
  return sheetNamesOf(bookById(currentSeasonId())).filter(function (n) {
    return /^\d+(?:-\d+)?月(?:月間)?試合経過$/.test(n);
  }).reverse();
}

/** 過去シーズンの選手名。もう変わらないので、シーズン構成が同じ間は控えたものを使う */
function pastPlayerNames_() {
  const props = PropertiesService.getScriptProperties();
  const past = seasonList().filter(function (s) { return !s.current; });
  const sig = past.map(function (s) { return s.id; }).join(",");
  const saved = readJsonProp_(PUB_PAST_PLAYERS_KEY, null);
  if (saved && saved.sig === sig && saved.names) return saved.names;
  const seen = {}, names = [];
  function add(nm) {
    nm = normName(nm);
    if (!nm || seen[nm] || /^(平均|合計|計|total)$/i.test(nm)) return;
    seen[nm] = 1; names.push(nm);
  }
  past.forEach(function (s) {
    if (s.statsSheet) {
      const d = statsOnlyDataOf(s.id);
      Object.keys(d.bat).concat(Object.keys(d.pit)).forEach(add);
    } else {
      withSeason_(s.id, playerNamesForPublish_).forEach(add);
    }
  });
  props.setProperty(PUB_PAST_PLAYERS_KEY, JSON.stringify({ sig: sig, names: names }));
  return names;
}

/**
 * 選手ページは、どの選手のページからでも期間を選べる。だから期間ごとのページは、
 * 今シーズンと過去シーズンを合わせた全員ぶん要る
 */
var _everyoneMemo = null;
function everyone_() {
  if (_everyoneMemo) return _everyoneMemo;
  const seen = {}, out = [];
  withSeason_("", playerNamesForPublish_).concat(pastPlayerNames_()).forEach(function (nm) {
    if (!seen[nm]) { seen[nm] = 1; out.push(nm); }
  });
  return (_everyoneMemo = out);
}

/** 書き出しのジョブ一覧。targets は必要になったときだけ作る（過去シーズンを開くのは重い） */
function pubJobs_() {
  const jobs = [];
  const seasons = seasonList();
  const multi = seasons.length >= 2;   // 全シーズン通算・過去シーズンが選べるのは2シーズン以上のとき
  // also は「中身が同じでURLだけ違う」ページ。1回作って両方に置く
  function T(q, label, make, season, also) { return { q: q, label: label, make: make, season: season || "", also: also }; }
  function pl(nm, extra) { return "view=player&name=" + encodeURIComponent(nm) + extra; }
  function statsPages(t, pq, period, season, label, batAlso) {
    ["bat", "pit"].forEach(function (ty) {
      t.push(T("view=stats&type=" + ty + pq, label + " 成績 " + ty,
        function () { return renderStats(ty, "", period); }, season, ty === "bat" ? batAlso : null));
    });
  }

  jobs.push({ key: "cur", label: "今シーズン通算", targets: function () {
    const t = [
      // 試合一覧のシーズン選択で今シーズンを選んだときの形（season=）も同じ中身
      T("", "試合一覧", function () { return renderIndex(); }, "", ["season="]),
      T("view=music", "登場曲", function () { return renderMusic(); })
    ];
    // 一覧からの素の ?view=stats は、打者・今シーズン通算と同じ中身
    statsPages(t, "&period=", "", "", "今シーズン", ["view=stats"]);
    // 成績表や試合ページの選手名から来る形と、選手ページで期間を選び直した形（同じ中身）
    everyone_().forEach(function (nm) {
      t.push(T(pl(nm, ""), "選手 " + nm, function () { return renderPlayer(nm, ""); }, "", [pl(nm, "&period=")]));
    });
    return t;
  }});

  currentMonthSheets_().forEach(function (m) {
    jobs.push({ key: "month:" + m, label: m, targets: function () {
      const pq = "&period=" + encodeURIComponent(m), t = [];
      statsPages(t, pq, m, "", m);
      everyone_().forEach(function (nm) {
        t.push(T(pl(nm, pq), m + " 選手 " + nm, function () { return renderPlayer(nm, m); }));
      });
      return t;
    }});
  });

  if (multi) {
    jobs.push({ key: "career", label: "全シーズン通算", targets: function () {
      const pq = "&period=" + encodeURIComponent(CAREER_PERIOD), t = [];
      statsPages(t, pq, CAREER_PERIOD, "", "通算");
      everyone_().forEach(function (nm) {
        t.push(T(pl(nm, pq), "通算 選手 " + nm, function () { return renderPlayer(nm, CAREER_PERIOD); }));
      });
      return t;
    }});
  }

  jobs.push({ key: "games", label: "今シーズンの試合", targets: function () {
    return gameSheetNames().map(function (n) {
      return T("view=game&sheet=" + encodeURIComponent(n), "試合 " + n, function () { return renderGame(n); });
    });
  }});

  if (multi) {
    seasons.forEach(function (s) {
      if (s.current) return;
      if (s.statsSheet) {
        // 成績のみの年度: 成績表と、選手ページでこの年度を選んだ形だけ
        jobs.push({ key: "so:" + s.id, label: s.label, targets: function () {
          const P = "so:" + s.id, pq = "&period=" + encodeURIComponent(P), t = [];
          statsPages(t, pq, P, "", s.label);
          everyone_().forEach(function (nm) {
            t.push(T(pl(nm, pq), s.label + " 選手 " + nm, function () { return renderPlayer(nm, P); }));
          });
          return t;
        }});
        return;
      }
      jobs.push({ key: "season:" + s.id, label: s.label, targets: function () {
        const sid = s.id, P = "s:" + sid;
        const sq = "&season=" + encodeURIComponent(sid), pq = "&period=" + encodeURIComponent(P);
        const t = [
          T("season=" + encodeURIComponent(sid), s.label + " 試合一覧", function () { return renderIndex(); }, sid),
          T("view=music" + sq, s.label + " 登場曲", function () { return renderMusic(); }, sid)
        ];
        // 一覧からの ?view=stats&season=ID は、打者・このシーズンと同じ中身
        statsPages(t, pq, P, sid, s.label, ["view=stats" + sq]);
        withSeason_(sid, gameSheetNames).forEach(function (n) {
          t.push(T("view=game&sheet=" + encodeURIComponent(n) + sq, s.label + " 試合 " + n,
            function () { return renderGame(n); }, sid));
        });
        // 誰かの選手ページで、期間にこのシーズンを選んだ形。そのシーズンに出ていた人は、
        // 成績表・試合ページの選手名から来る形（?season=ID）も同じ中身
        const inSeason = {};
        withSeason_(sid, playerNamesForPublish_).forEach(function (nm) { inSeason[nm] = 1; });
        everyone_().forEach(function (nm) {
          t.push(T(pl(nm, pq), s.label + " 選手 " + nm, function () { return renderPlayer(nm, P); }, sid,
            inSeason[nm] ? [pl(nm, sq)] : null));
        });
        return t;
      }});
    });
  }
  return jobs;
}

/**
 * 戦評がまだ無い試合（新しい順に2試合まで）。書き出し中は戦評を作らない決まりなので、
 * ここで少しずつ作らせる。作れなかった試合は3回で諦める（Geminiの不調で毎回呼ばない）
 */
function reviewTargets_() {
  if (!geminiKey()) return [];
  const have = {};
  const sh = ss().getSheetByName(REVIEW_SHEET);
  if (sh && sh.getLastRow() >= 1) {
    sh.getRange(1, 1, sh.getLastRow(), 2).getValues().forEach(function (r) {
      if (String(r[1] || "")) have[tsKeyOf(r[0])] = 1;
    });
  }
  const tries = readJsonProp_(PUB_REVIEW_KEY, {});
  return gameSheetNames().filter(function (n) { return !have[n] && (tries[n] || 0) < 3; })
    .slice(-2).map(function (n) {
      return { q: "view=game&sheet=" + encodeURIComponent(n), label: "戦評 " + n, review: n,
               make: function () { return renderGame(n); } };
    });
}

/** 書き出しの本体。古くなったジョブを優先して、時間の許すかぎり進める */
function runPublishJobs_() {
  if (!ghToken()) return "GITHUB_TOKEN が未設定です。プロジェクトの設定 → スクリプト プロパティ に登録してください。";
  // トリガー実行だと getUrl() が /dev を返す。その状態で書き出すとリンクが全部 /dev になる
  const u = siteUrl();
  if (!u || u.indexOf("/exec") < 0) {
    return "公開URLが未取得のため中止しました。一度サイトを開いてから再実行してください。";
  }
  const props = PropertiesService.getScriptProperties();
  const started = Date.now();
  // 以前の仕組みの控え（全体の進み具合）は使わない
  props.deleteProperty("pubIdx");

  return withRenderMemo_(function () {
    // 書き出しの途中で publishAllSoon（全部作り直し）が呼ばれたかを、終わったときに見分ける
    const gen = String(props.getProperty(PUB_GEN_KEY) || "");
    const done = readJsonProp_(PUB_DONE_KEY, {});
    const dirty = readJsonProp_(PUB_DIRTY_KEY, {});
    const cur = String(props.getProperty(PUB_CUR_KEY) || "").split("#");
    // 古くなったものを先に（試合直後は今シーズン通算・その月・全シーズン通算）。
    // その次に、まだ一度も作っていないもの（過去シーズンなど）
    const need = pubJobs_().filter(function (j) { return done[j.key] !== PUB_VER || dirty[j.key]; });
    need.sort(function (a, b) { return (dirty[a.key] ? 0 : 1) - (dirty[b.key] ? 0 : 1); });

    const files = [], failed = [], finished = [], log = [], times = [];
    const prepMs = Date.now() - started;
    let partialAt = null;
    for (let k = 0; k < need.length; k++) {
      const j = need[k], stamp = dirty[j.key] || "";
      const tj = Date.now();
      const targets = j.targets();
      const listMs = Date.now() - tj;
      // 前回の途中から。ただし途中で印が付け直されていたら（＝中身が変わった）最初から
      let from = (cur[0] === j.key && (cur[2] || "") === stamp) ? (parseInt(cur[1], 10) || 0) : 0;
      if (from >= targets.length) from = 0;
      const r = renderChunk_(targets, from, started);
      files.push.apply(files, r.files);
      failed.push.apply(failed, r.failed);
      times.push.apply(times, r.times);
      log.push(j.label + " " + r.next + "/" + targets.length + "（一覧作り " + Math.round(listMs / 1000) + "秒）");
      if (r.partial) { partialAt = j.key + "#" + r.next + "#" + stamp; break; }
      finished.push({ key: j.key, stamp: stamp });
    }

    // 時間が残っていれば戦評を少し作る
    let reviewed = [];
    if (!partialAt) {
      const rv = reviewTargets_();
      if (rv.length) {
        _reviewBudget = rv.length;
        try {
          const r = renderChunk_(rv, 0, started);
          files.push.apply(files, r.files);
          reviewed = rv.slice(0, r.next).map(function (x) { return x.review; });
        } finally { _reviewBudget = 0; }
      }
    }

    if (!files.length && !finished.length && !reviewed.length) return "書き出すものはありません";
    // どこに時間がかかったかをコミットに残す（GitHubの履歴を見るだけで遅い所が分かるように）
    const renderMs = times.reduce(function (a, x) { return a + x[1]; }, 0);
    const slow = times.slice().sort(function (a, b) { return b[1] - a[1]; }).slice(0, 3)
      .map(function (x) { return x[0] + " " + (x[1] / 1000).toFixed(1) + "秒"; });
    const note = "所要: 準備 " + Math.round(prepMs / 1000) + "秒 / ページ作成 " + times.length + "回 " +
      Math.round(renderMs / 1000) + "秒（平均 " + (times.length ? (renderMs / times.length / 1000).toFixed(1) : "-") +
      "秒）/ 全体 " + Math.round((Date.now() - started) / 1000) + "秒\n" + log.join("\n") +
      (slow.length ? "\n遅い順: " + slow.join(", ") : "");
    const shas = commitBatched_(files, "サイト静的書き出し", note);

    // 書き出している間に「全部作り直し」の指示が来ていたら、今回の分は済みにしない。
    // 始めに読んだ「済み」をそのまま書き戻すと、指示（済みを空にする）が消えて、
    // 指示より前のデータで作ったページが済みのまま残ってしまう（球数の修正で実際に起きた）
    if (String(props.getProperty(PUB_GEN_KEY) || "") !== gen) {
      Logger.log("書き出しの途中で全部作り直しの指示が来たので、今回の分は済みにしません");
      return "書き出しました（途中で全部作り直しの指示が来たので、次回から最初に戻ります）: " + files.length + " ページ";
    }
    // 書き込めてから「済み」にする（途中で失敗したら次回やり直す）
    finished.forEach(function (f) { done[f.key] = PUB_VER; });
    props.setProperty(PUB_DONE_KEY, JSON.stringify(done));
    if (finished.length) {
      // 書き出している間に次の試合が保存されて印が付け直されていたら、その印は残す
      const lock = LockService.getScriptLock();
      lock.waitLock(10000);
      try {
        const fresh = readJsonProp_(PUB_DIRTY_KEY, {});
        finished.forEach(function (f) { if (fresh[f.key] === f.stamp) delete fresh[f.key]; });
        props.setProperty(PUB_DIRTY_KEY, JSON.stringify(fresh));
      } finally { lock.releaseLock(); }
    }
    if (partialAt) props.setProperty(PUB_CUR_KEY, partialAt);
    else props.deleteProperty(PUB_CUR_KEY);
    if (reviewed.length) {
      const tries = readJsonProp_(PUB_REVIEW_KEY, {});
      reviewed.forEach(function (n) { tries[n] = (tries[n] || 0) + 1; });
      props.setProperty(PUB_REVIEW_KEY, JSON.stringify(tries));
    }

    const secs = Math.round((Date.now() - started) / 1000);
    const msg = "書き出しました: " + files.length + " ページ / コミット " + (shas.join(", ") || "-") +
      "（" + secs + "秒）\n" + log.join("\n") +
      (reviewed.length ? "\n戦評を作成: " + reviewed.join(", ") : "") +
      (partialAt ? "\n\n※ 時間切れ。続きは次回（5分以内）に進みます" : "\n\n書き出すものはすべて終わりました") +
      (failed.length ? "\n\n作れなかったページ:\n  " + failed.join("\n  ") : "");
    Logger.log(msg);
    return msg;
  });
}

/** 書き出しは同時に1つだけ（トリガーと手動実行が重ならないように） */
function runPublishLocked_() {
  // ensureReview が使うのはスクリプトロックなので、ここでは別のロックを使う
  const lock = LockService.getUserLock();
  if (!lock.tryLock(5000)) return "前回の書き出しがまだ動いています";
  try { return runPublishJobs_(); } finally { lock.releaseLock(); }
}

/** トリガーから呼ばれる。古くなったページ・まだ作っていないページがあれば進める */
function publishPending() {
  return runPublishLocked_();
}

/** 数分おきの自動書き出しを仕掛ける（1回実行すればよい） */
function installPublishTrigger() {
  removePublishTrigger();
  ScriptApp.newTrigger("publishPending").timeBased().everyMinutes(5).create();
  return "5分おきに、古くなったページを書き出し直します";
}

/** 自動書き出しを止める */
function removePublishTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    if (t.getHandlerFunction() === "publishPending") ScriptApp.deleteTrigger(t);
  });
  return "自動書き出しを止めました";
}

/**
 * スプレッドシートを直接いじったあとに実行する。
 * 次の自動書き出しから、全ページ（過去シーズンも含む）を作り直させる
 */
function publishAllSoon() {
  const props = PropertiesService.getScriptProperties();
  // 動いている最中の書き出しに「済みにするな」と伝える（呼ぶたびに1つ増える番号）
  props.setProperty(PUB_GEN_KEY, String((parseInt(props.getProperty(PUB_GEN_KEY), 10) || 0) + 1));
  props.deleteProperty(PUB_DONE_KEY);
  props.deleteProperty(PUB_CUR_KEY);
  props.deleteProperty(PUB_PAST_PLAYERS_KEY);
  return "次の自動書き出し（5分以内）から全ページを作り直します。全部終わるまで数回ぶんかかります";
}

/** 以前の名前。publishAllSoon と同じ */
function publishReset() { return publishAllSoon(); }

/** 何がどれだけ残っているかを見る（書き出さない） */
function publishDryRun() {
  const done = readJsonProp_(PUB_DONE_KEY, {});
  const dirty = readJsonProp_(PUB_DIRTY_KEY, {});
  let total = 0;
  const lines = withRenderMemo_(function () {
    return pubJobs_().map(function (j) {
      const n = j.targets().length;
      total += n;
      const st = dirty[j.key] ? "古くなった" : (done[j.key] === PUB_VER ? "済み" : "未作成");
      return "  " + j.label + ": " + n + " ページ（" + st + "）";
    });
  });
  const msg = "書き出し対象: 全 " + total + " ページ\n" + lines.join("\n");
  Logger.log(msg);
  return msg;
}

/** 1試合だけ（＋試合一覧）を書き出す。試合保存後や修正後に使う。 */
function publishGame(sheetName) {
  const name = String(sheetName || "").trim();
  if (!name) {
    // エディタのプルダウンから実行したときは最新日の試合を対象にする
    const ns = gameSheetNames().sort();
    if (!ns.length) return "試合シートがありません";
    const latest = ns[ns.length - 1].slice(0, 10);
    return publishSite(ns.filter(function (n) { return n.indexOf(latest) === 0; }));
  }
  return publishSite([name]);
}

/**
 * 登場曲ページだけを書き出し直す。
 *
 * ラッパーは書き出し済みのページがあればGASに問い合わせないので、
 * キャッシュを消すだけではサイトの表示は変わらない。楽曲登録シートが
 * 変わったら、このページを書き出し直す必要がある。
 * （フォーム送信と曲名編集から呼ばれる。手で実行してもよい）
 */
function publishMusic() {
  if (!ghToken()) return "GITHUB_TOKEN が未設定です";
  // トリガー実行だと getUrl() が /dev を返す。その状態で書き出すと
  // ページ内のリンクが全部 /dev になってしまうので、確かめてから進む
  const u = siteUrl();
  if (!u || u.indexOf("/exec") < 0) {
    return "公開URLが未取得のため中止しました。一度サイトを開いてから再実行してください。";
  }
  try {
    ghCommit_([{ path: "p/" + queryKey_("view=music") + ".html", content: rawHtml(renderMusic()) }],
      "登場曲ページを書き出し (" + SITE_VER + ")");
    return "登場曲ページを更新しました";
  } catch (e) {
    return "登場曲ページの書き出しに失敗しました: " + e;
  }
}

/** 設定の確認。トークンで実際にGitHubへ接続して、書き込めるかまで見る */
function publishStatus() {
  const lines = [];
  lines.push("リポジトリ: " + GH_REPO + " / ブランチ: " + GH_BRANCH);
  lines.push("書き出し先: " + GH_DIR + "/");
  lines.push("試合シート数: " + gameSheetNames().length);

  const u = siteUrl();
  lines.push("公開URL: " + (u && u.indexOf("/exec") >= 0 ? u : "✗ 未取得（一度サイトを開いてください）"));

  if (!ghToken()) {
    lines.push("GITHUB_TOKEN: ✗ 未設定");
    lines.push("　→ プロジェクトの設定 → スクリプト プロパティ に GITHUB_TOKEN を追加してください");
  } else {
    try {
      const repo = gh_("GET", "");                        // リポジトリ情報＝読めるか
      const perm = (repo.permissions || {});
      lines.push("GITHUB_TOKEN: ✓ 接続できました（" + repo.full_name + "）");
      lines.push("書き込み権限: " + (perm.push ? "✓ あり" : "✗ なし → トークンの Contents を Read and write にしてください"));
      gh_("GET", "/git/ref/heads/" + GH_BRANCH);          // ブランチが存在するか
      lines.push("ブランチ " + GH_BRANCH + ": ✓ 確認できました");
      lines.push(perm.push ? "\n準備OKです。publishSite を実行してください。"
                           : "\n権限が足りません。トークンを作り直してください。");
    } catch (e) {
      const s = String(e);
      lines.push("GITHUB_TOKEN: ✗ 接続できません");
      lines.push("　" + s.slice(0, 200));
      if (s.indexOf("401") >= 0) lines.push("　→ トークンが違うか期限切れです。作り直して登録し直してください。");
      else if (s.indexOf("403") >= 0) lines.push("　→ 権限不足です。Contents: Read and write を付けてください。");
      else if (s.indexOf("404") >= 0) lines.push("　→ そのリポジトリにアクセスできません。トークンの対象リポジトリを確認してください。");
    }
  }
  const msg = lines.join("\n");
  Logger.log(msg);
  return msg;
}

// ---------------- 戦評（Gemini API） ----------------

function geminiKey() {
  return PropertiesService.getScriptProperties().getProperty("GEMINI_API_KEY") || "";
}

/** 保存済みの戦評を取得（シート名で引く）
 * A列の "2026-09-13" は日付に自動変換されていることがあるので、tsKeyOf で文字列に揃えて比べる。
 * 同じ試合の行が複数あるときは一番新しい（下の）行を使う。 */
function getReview(sheetName) {
  const v = sheetValuesMemo_(REVIEW_SHEET, 2);
  if (!v || !v.length) return "";
  let found = "";
  for (let r = 0; r < v.length; r++) {
    if (tsKeyOf(v[r][0]) === String(sheetName)) found = String(v[r][1] || "");
  }
  return found;
}

function saveReview(sheetName, text) {
  const sh = ss().getSheetByName(REVIEW_SHEET) || ss().insertSheet(REVIEW_SHEET);
  // appendRow だと "2026-09-13" が日付に変換されて二度と照合できなくなるため、
  // A列を文字列書式にしてから書く（タイムスタンプシートと同じ対策）
  const r = sh.getLastRow() + 1;
  sh.getRange(r, 1).setNumberFormat("@");
  sh.getRange(r, 1, 1, 3).setValues([[String(sheetName), text, new Date()]]);
  forgetSheetMemo_(REVIEW_SHEET);
}

// 戦評シートの整理（1回実行）:
//  ・日付に変換されてしまったA列を文字列のシート名に直す
//  ・同じ試合の行が複数あれば、一番新しい1行だけ残す
// 過去、A列が日付になった試合は照合に失敗して開くたびに再生成されていた（＝行が増え続けていた）。
function repairReviewSheet() {
  const sh = ss().getSheetByName(REVIEW_SHEET);
  if (!sh || sh.getLastRow() < 1) return "戦評シートがありません";
  const v = sh.getDataRange().getValues();
  const keep = {};   // key → [row values]（後の行で上書き＝最新を残す）
  const order = [];
  v.forEach(function (row) {
    const key = tsKeyOf(row[0]);
    if (!key) return;
    if (!(key in keep)) order.push(key);
    keep[key] = [key, row[1], row[2]];
  });
  const out = order.map(function (k) { return keep[k]; });
  const removed = v.length - out.length;
  sh.clearContents();
  if (out.length) {
    sh.getRange(1, 1, out.length, 1).setNumberFormat("@");
    sh.getRange(1, 1, out.length, 3).setValues(out);
  }
  invalidatePageCaches();
  const msg = "戦評シートを整理しました: " + v.length + " 行 → " + out.length + " 行（重複 " + removed + " 行を削除、A列を文字列に統一）";
  Logger.log(msg);
  return msg;
}

// 試験の試合を消して同じ名前で本番を保存した、などでシートの中身が入れ替わったときに、
// その試合に紐づく作り置き（一覧カードのキャッシュ・戦評・ページキャッシュ）を捨てて作り直させる。
//   例: refreshGame("2026-09-13-2")
// エディタのプルダウンから実行すると引数なしで呼ばれるので、そのときは
// 「一番新しい日付の試合すべて」を対象にする（試験→本番の入れ替えは同じ日に起きるため）。
function refreshGame(sheetName) {
  const name = String(sheetName || "").trim();
  if (!name) {
    const names = gameSheetNames().sort();
    if (!names.length) return "試合シートがありません";
    const latest = names[names.length - 1].slice(0, 10); // "2026-09-13"
    const targets = names.filter(function (n) { return n.indexOf(latest) === 0; });
    const out = targets.map(function (n) { return refreshGame(n); });
    const msg = "最新日 " + latest + " の " + targets.length + " 試合を作り直します:\n" + out.join("\n");
    Logger.log(msg);
    return msg;
  }
  const notes = [];
  // 1) 一覧カードのキャッシュ（スクリプトプロパティ）
  try {
    const props = PropertiesService.getScriptProperties();
    const key = gameSummaryKey();
    const store = JSON.parse(props.getProperty(key) || "{}");
    if (store[name]) { delete store[name]; props.setProperty(key, JSON.stringify(store)); notes.push("一覧カードのキャッシュを削除"); }
  } catch (e) {}
  // 2) 戦評
  const sh = ss().getSheetByName(REVIEW_SHEET);
  if (sh && sh.getLastRow() >= 1) {
    const v = sh.getRange(1, 1, sh.getLastRow(), 1).getValues();
    let n = 0;
    for (let r = v.length - 1; r >= 0; r--) {
      if (tsKeyOf(v[r][0]) === name) { sh.deleteRow(r + 1); n++; }
    }
    if (n) notes.push("戦評 " + n + " 行を削除（次に開いたとき作り直します）");
  }
  // 3) ページのキャッシュ
  invalidatePageCaches();
  notes.push("ページキャッシュを削除");
  const msg = name + ": " + notes.join(" / ");
  Logger.log(msg);
  return msg;
}

// 静的書き出し中は true。既にある戦評は使うが、無い試合のために新しく生成はしない
// （65試合ぶんまとめて書き出すときにGeminiを何十回も呼ばないため）
var _noGenerateReview = false;
// まとめ書き出し中に、新しく作ってよい戦評の数。
// 書き出しは一度にGeminiを何十回も呼ばないよう生成を止めているが、サイトが
// 静的配信になってからは、止めたままだと戦評が作られる機会が二度と来ない。
// publishPending が毎回少しだけ許可して、新しい試合から順に埋めていく
var _reviewBudget = 0;

/** 戦評を返す。未生成なら生成して保存（1試合につき1回だけAPIを呼ぶ） */
function ensureReview(sheetName, rows, pb) {
  let t = getReview(sheetName);
  if (t) return t;
  if (!geminiKey() || rows.length === 0) return "";
  if (_noGenerateReview) {
    if (_reviewBudget <= 0) return "";
    _reviewBudget--;   // 実際に作りにいくときだけ減らす
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(2000)) return ""; // 同時アクセスで二重生成しない
  try {
    t = getReview(sheetName);
    if (t) return t;
    t = generateReview(rows, pb);
    if (t) saveReview(sheetName, t);
    return t;
  } catch (e) {
    return "";
  } finally {
    lock.releaseLock();
  }
}

function generateReview(rows, pb) {
  const l = lineScore(rows);
  const scenes = rows.filter(r => r.runs > 0).map(r =>
    r.inning + "回" + r.tb + " " + r.batter + "の" + r.result + "で" + r.runs + "点（先攻" +
    r.nSf + "-" + r.nSs + "後攻）").join("\n");
  const hrs = rows.filter(r => r.result === "4塁打").map(r =>
    r.batter + "（" + r.inning + "回" + r.tb + "・" + r.runs + "点）").join("、");
  const prompt =
    "あなたはスポーツ新聞の記者です。以下はピンポン野球（卓球ボールを使うサークル内の野球、紅白戦）の試合データです。" +
    "プロ野球のニュースサイトに載るような戦評を、日本語で200字前後・1段落で書いてください。" +
    "チーム名は「先攻」「後攻」。データにある事実だけを使い、憶測や誇張はしない。選手名は敬称なし。\n\n" +
    "最終スコア: 先攻 " + l.scoreF + " - " + l.scoreS + " 後攻\n" +
    "イニング別得点 先攻: " + l.fi.join(",") + " / 後攻: " + l.se.join(",") + "\n" +
    (scenes ? "得点経過:\n" + scenes + "\n" : "") +
    (hrs ? "本塁打: " + hrs + "\n" : "") +
    (pb && pb.win ? "勝利投手: " + pb.win + "\n" : "") +
    (pb && pb.loss ? "敗戦投手: " + pb.loss + "\n" : "") +
    (pb && pb.saves.length ? "セーブ: " + pb.saves.join("、") + "\n" : "") +
    (pb && pb.holds.length ? "ホールド: " + pb.holds.join("、") + "\n" : "") +
    (pb && pb.starters.length ? "先発投手: " + pb.starters.join("、") + "\n" : "");
  const res = UrlFetchApp.fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL +
    ":generateContent?key=" + geminiKey(),
    {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] }),
      muteHttpExceptions: true
    }
  );
  if (res.getResponseCode() !== 200) return "";
  try {
    const data = JSON.parse(res.getContentText());
    return data.candidates[0].content.parts[0].text.trim();
  } catch (e) {
    return "";
  }
}

/** 設定確認用: エディタでこの関数を実行すると承認ダイアログが出て、キーの状態がログに出る */
function testGemini() {
  Logger.log(geminiKey() ? "APIキー: 設定済み" : "APIキー: 未設定（スクリプト プロパティに GEMINI_API_KEY を追加）");
  if (!geminiKey()) return;
  const res = UrlFetchApp.fetch(
    "https://generativelanguage.googleapis.com/v1beta/models/" + GEMINI_MODEL + "?key=" + geminiKey(),
    { muteHttpExceptions: true }
  );
  Logger.log("HTTP " + res.getResponseCode() + (res.getResponseCode() === 200 ? " → 接続OK" : " → " + res.getContentText().slice(0, 200)));
}

// ---- 犠飛の記録もれを直す（一度きりの修復用）----
// 記録アプリから「犠牲」ボタンが無くなったあと、犠飛が「フライ」のまま記録されていた。
// 結果が「フライ」だと打数に数えられてしまうので（成績シートの打数の数式もサイトも、
// 結果が「犠飛」かどうかで打数から除いている）、該当行の結果を「犠飛」に書き換える。
//   対象: 結果=フライ かつ 得点>0（＝フライアウトで走者が生還した打席）
//   対象外: 結果=ゴロ で得点が入った打席（内野ゴロの間の得点。これは打数に数える）
// 使い方: まず fixSacFliesDryRun() で対象を確認 → 問題なければ fixSacFlies() を実行。
function fixSacFliesDryRun() { return sacFlyFix_(false); }
function fixSacFlies() { return sacFlyFix_(true); }

function sacFlyFix_(apply) {
  // 全シーズンのスプレッドシートを見る（以前は今シーズンだけだった）
  const seasons = playableSeasons();
  const books = seasons.length ? seasons.map(function (s) { return { label: s.label, book: bookById(s.id) }; })
    : [{ label: "今シーズン", book: ss() }];
  const logs = [];
  let total = 0;
  books.forEach(function (b) {
  const book = b.book;
  const L = layoutOf(book);
  const need = Math.max(L.result, L.runs, L.batter) + 1;
  book.getSheets().forEach(function (sh) {
    const name = sh.getName();
    // 打席記録のシートだけを見る（日付シート または 「〜経過」シート）
    if (!/^\d{4}-?\d{2}-?\d{2}/.test(name) && name.indexOf("経過") < 0) return;
    const last = sh.getLastRow();
    if (last < 2 || sh.getMaxColumns() < need) return;
    const v = sh.getRange(1, 1, last, need).getValues();
    const hits = [];
    for (let r = 1; r < v.length; r++) {
      if (String(v[r][L.batter] || "") === "") continue;
      if (String(v[r][L.result] || "").trim() !== "フライ") continue;
      if ((Number(v[r][L.runs]) || 0) <= 0) continue;
      hits.push(r + 1); // シート上の行番号（1始まり）
      logs.push("  " + b.label + " / " + name + " 行" + (r + 1) + "  " + ymd(v[r][0]) + " " +
        v[r][L.batter] + "（得点" + v[r][L.runs] + "）");
    }
    if (apply) {
      hits.forEach(function (rn) { sh.getRange(rn, L.result + 1).setValue("犠飛"); });
    }
    total += hits.length;
  });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches(); // 成績の作り置きを捨てて次の表示で作り直させる
    publishAllSoon();       // 書き出し済みの試合ページ・成績も作り直す
  }
  const msg = (apply ? "「犠飛」に書き換えました: " : "書き換え対象（まだ変更していません）: ") +
    total + " か所\n" + logs.join("\n") +
    (apply ? "" : "\n\n問題なければ fixSacFlies() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 球数の数えもれを直す（一度きりの修復用）----
// 記録アプリは「ボール・ストライク・ファール」のボタンを押した数を球数にしていたため、
// 打球・死球・エラーなどで終わった打席は最後の1球が入っていなかった（初球を打つと0球）。
// 四球と三振は最後の1球もボタンで押すので正しい。
// 時期によって数え方が違い、最後の1球を数えていた時期の試合もある。そこで試合ごとに、
// 「打球などで終わった打席に球数0がある試合」だけを、打球などの打席ぶん +1 する。
// 結果が空・数字などふつうでない打席は対象にしない。
// 初球を打つ打席は2〜3割あるので、数えていなかった試合には必ず0が出る。
// 直した試合は0がなくなるので、もう一度実行しても二重には足さない（途中で止まっても再実行でよい）。
// 対象: 全シーズンのスプレッドシートの、日付シート・全試合経過・月間の経過シート
// 使い方: まず fixPitchCountsDryRun() で対象を確認 → 問題なければ fixPitchCounts() を実行。
function fixPitchCountsDryRun() { return pitchCountFix_(false); }
function fixPitchCounts() { return pitchCountFix_(true); }

/**
 * 最後の1球を数えもらしていた結果か（打球・死球・エラー・打撃妨害など）。
 * 四球・三振は最後の1球もボタンで押すので含めない。結果が空や数字など、
 * ふつうでない書き方の打席も含めない（2025年4〜5月に結果が空・数字の試合がある）
 */
function isUncountedLastPitch_(res) {
  return /^[1-4]塁打$/.test(res) ||
    /^(ゴロ|フライ|ライナー|併殺|犠飛|犠打|スクイズ|スク失敗|失策|エラー|死球|妨害)$/.test(res);
}

function pitchCountFix_(apply) {
  const started = Date.now();
  const out = [];
  let total = 0, stopped = "";
  const seasons = playableSeasons();
  const books = seasons.length ? seasons.map(function (s) { return { label: s.label, book: bookById(s.id) }; })
    : [{ label: "今シーズン", book: ss() }];
  books.some(function (b) {
    const L = layoutOf(b.book);
    const need = Math.max(L.result, L.pitches, L.batter, L.inning) + 1;
    // シーズンごとにまとめて出す（1行ずつ出すとログが長すぎて切れる）
    const dateSheets = [], other = [], skipped = [];
    let dateRows = 0, allRows = -1;
    const hit = b.book.getSheets().some(function (sh) {
      if (Date.now() - started > 5 * 60 * 1000) { stopped = b.label + " " + sh.getName(); return true; }
      const name = sh.getName();
      // 打席記録のシートだけを見る（日付シート または 「〜経過」シート）
      const isDate = /^\d{4}-?\d{2}-?\d{2}/.test(name);
      if (!isDate && name.indexOf("経過") < 0) return false;
      const last = sh.getLastRow();
      if (last < 2 || sh.getMaxColumns() < need) return false;
      const v = sh.getRange(1, 1, last, need).getValues();
      // 試合ごとに分ける（日付が変わる・回が戻る＝次の試合）
      const groups = [];
      let cur = null, prev = null;
      for (let r = 1; r < v.length; r++) {
        if (String(v[r][L.batter] || "") === "") continue;
        const d = String(v[r][0]), inn = Number(v[r][L.inning]) || 0;
        if (!prev || d !== prev.d || inn < prev.inn) { cur = []; groups.push(cur); }
        cur.push(r);
        prev = { d: d, inn: inn };
      }
      const col = v.map(function (row) { return [row[L.pitches]]; });
      let changed = 0, gamesHere = 0;
      groups.forEach(function (g) {
        const target = g.filter(function (r) { return isUncountedLastPitch_(String(v[r][L.result] || "").trim()); });
        const hasZero = target.some(function (r) { return (Number(v[r][L.pitches]) || 0) === 0; });
        if (!hasZero) return;
        target.forEach(function (r) { col[r][0] = (Number(v[r][L.pitches]) || 0) + 1; });
        changed += target.length;
        gamesHere++;
      });
      if (!changed) { if (name === ALL_GAMES) allRows = 0; return false; }
      const rng = sh.getRange(2, L.pitches + 1, last - 1, 1);
      // 数式の入った列は書き換えない（値だけの列のはず。念のため）
      if (rng.getFormulas().some(function (f) { return f[0]; })) { skipped.push(name); return false; }
      total += changed;
      if (isDate) { dateSheets.push(name); dateRows += changed; }
      else {
        other.push(name + " " + gamesHere + "試合 " + changed + "打席");
        if (name === ALL_GAMES) allRows = changed;
      }
      if (apply) rng.setValues(col.slice(1));
      return false;
    });
    if (dateSheets.length || other.length || skipped.length) {
      out.push("■ " + b.label + ": " + dateSheets.length + " 試合 " + dateRows + " 打席");
      if (dateSheets.length) out.push("  試合: " + dateSheets.sort().join(", "));
      if (other.length) out.push("  経過シート: " + other.join(" / "));
      // 全試合経過と日付シートは同じ打席の写しなので、数が合うはず
      if (allRows >= 0 && allRows !== dateRows) {
        out.push("  ※ 全試合経過（" + allRows + "打席）と日付シート（" + dateRows + "打席）の数が違います");
      }
      if (skipped.length) out.push("  ※ 球数の列に数式があるので書き換えないシート: " + skipped.join(", "));
    }
    return hit;
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();   // 試合ページ・成績（投球数）を作り直す
  }
  const msg = (apply ? "球数を +1 しました" : "直す対象（まだ変更していません）") +
    "（日付シート・全試合経過・月間の経過シートの合計 " + total + " か所）\n" + out.join("\n") +
    (stopped ? "\n\n※ 時間切れで「" + stopped + "」の手前で止めました。" +
      (apply ? "もう一度実行すると続きから進みます（直した試合は飛ばします）" : "一覧はここまでです") : "") +
    (apply ? "" : "\n\n問題なければ fixPitchCounts() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 過去の試合のホールドを今の決め方で付け直す（一度きりの修復用）----
// 今の決め方（記録アプリ 3.6 と同じ）:
//  - 救援投手（先発は対象外）で、勝ち・セーブ・負けが付いていない
//  - 登板したときにリードしていて、3点差以内／同点の走者が塁上・打席・次打者にいる／
//    その登板で3イニング以上投げた、のどれか
//  - その登板でアウトを1つ以上取り、投げている間リードを守った（同点・逆転されていない）
//  - 同点で登板した場合は、アウトを1つ以上取って点を与えずに降板すれば付く
//  - 負けたチーム・引き分けの試合の投手にも付く。再登板は登板ごとに見て、どれか1回で満たせばよい
// 勝ち・負け・セーブは記録されているものをそのまま使い、ホールドの列だけを書き換える。
// 対象: HOLD_FIX_FROM 以降の試合の、日付シート・全試合経過・月間の経過シート（右側の投手成績の欄）
// 使い方: まず fixHoldsDryRun() で変わる試合を確認 → 問題なければ fixHolds() を実行。
// 直すのはアプリ期（今の記録アプリで記録した 2026年7月以降）の試合だけ。
// それより前は記録した人の判断でホールドを付けていたので、そのまま残す。
const HOLD_FIX_FROM = "2026-07-01";
function fixHoldsDryRun() { return holdFix_(false); }
function fixHolds() { return holdFix_(true); }

/** 塁況（"一二塁" "満塁" など）から走者の数 */
function runnersOfLabel_(label) {
  const s = String(label || "");
  if (s.indexOf("満") >= 0) return 3;
  return (s.match(/[一二三]/g) || []).length;
}

/** 1試合ぶんの行（打席の行）から、今の決め方でのホールド投手を出す */
function holdsOfGame_(v, rows, L, exclude) {
  const lastOf = {}, starter = {}, stints = [];
  rows.forEach(function (r) {
    const p = normName(v[r][L.pitcher]);
    if (!p) return;
    const tb = String(v[r][L.tb]).trim();
    const team = tb === "表" ? "後攻" : "先攻";           // 表は後攻チームが守る
    if (!starter[team]) starter[team] = p;
    let st = stints.length ? lastOf[team] : null;
    if (!st || st.p !== p) {                                 // 投手が替わったら新しい登板
      const sf = Number(v[r][L.sf]) || 0, ss = Number(v[r][L.ss]) || 0;
      st = { p: p, team: team, lead: team === "先攻" ? sf - ss : ss - sf,
             runners: runnersOfLabel_(v[r][L.bases]), outs: 0, kept: true, runs: 0 };
      stints.push(st);
      lastOf[team] = st;
    }
    const ro = { tb: tb, inning: Number(v[r][L.inning]) || 0, outs: Number(v[r][L.outs]) || 0,
                 nTb: String(v[r][L.nTb]).trim(), nInning: Number(v[r][L.nInning]) || 0, nOuts: Number(v[r][L.nOuts]) || 0 };
    st.outs += outsAddedOf(ro);
    st.runs += Number(v[r][L.runs]) || 0;
    const nsf = Number(v[r][L.nSf]) || 0, nss = Number(v[r][L.nSs]) || 0;
    if ((team === "先攻" ? nsf - nss : nss - nsf) <= 0) st.kept = false;
  });
  const out = [];
  stints.forEach(function (st) {
    if (st.p === starter[st.team] || exclude[st.p] || out.indexOf(st.p) >= 0) return;
    if (st.outs < 1) return;
    if (st.lead === 0) { if (st.runs === 0) out.push(st.p); return; }   // 同点で登板して無失点
    if (st.lead < 1 || !st.kept) return;
    if (st.lead <= 3 || st.lead <= st.runners + 2 || st.outs >= 9) out.push(st.p);
  });
  return out;
}

function holdFix_(apply) {
  const started = Date.now();
  const out = [];
  let changedGames = 0, stopped = "";
  const seasons = playableSeasons();
  const books = seasons.length ? seasons.map(function (s) { return { label: s.label, book: bookById(s.id) }; })
    : [{ label: "今シーズン", book: ss() }];
  books.some(function (b) {
    const L = layoutOf(b.book), PB = L.pblockName;
    const need = Math.max(PB + 8, L.nSs + 1);
    const lines = [];
    let plus = 0, minus = 0, games = 0;
    const hit = b.book.getSheets().some(function (sh) {
      if (Date.now() - started > 5 * 60 * 1000) { stopped = b.label + " " + sh.getName(); return true; }
      const name = sh.getName();
      const isDate = /^\d{4}-?\d{2}-?\d{2}/.test(name);
      if (!isDate && name.indexOf("経過") < 0) return false;
      const last = sh.getLastRow();
      if (last < 2 || sh.getMaxColumns() < need) return false;
      const v = sh.getRange(1, 1, last, need).getValues();
      // 試合ごとに分ける（日付が変わる・回が戻る＝次の試合）。投手成績の欄は試合の先頭の行から下に並ぶ
      const groups = [];
      let cur = null, prev = null;
      for (let r = 1; r < v.length; r++) {
        if (String(v[r][L.batter] || "") === "") continue;
        const d = String(v[r][0]), inn = Number(v[r][L.inning]) || 0;
        if (!prev || d !== prev.d || inn < prev.inn) { cur = { start: r, rows: [] }; groups.push(cur); }
        cur.rows.push(r);
        prev = { d: d, inn: inn };
      }
      const col = v.map(function (row) { return [row[PB + 6]]; });
      let touched = false;
      groups.forEach(function (g, gi) {
        const end = gi + 1 < groups.length ? groups[gi + 1].start : v.length;   // この試合の行の範囲 [start, end)
        if (ymd(v[g.start][0]) < HOLD_FIX_FROM) return;   // アプリ期より前の試合は変えない
        const old = [], saves = [];
        for (let r = g.start; r < end; r++) {
          const h = normName(v[r][PB + 6]); if (h) old.push(h);
          const s = normName(v[r][PB + 7]); if (s) saves.push(s);
        }
        const exclude = {};
        [normName(v[g.start][PB + 4]), normName(v[g.start][PB + 5])].concat(saves)
          .forEach(function (n) { if (n) exclude[n] = 1; });
        const neu = holdsOfGame_(v, g.rows, L, exclude);
        if (neu.length > end - g.start) return;   // 書く場所が足りない（打席の行より多い）ことは無いはずだが念のため
        const same = old.length === neu.length && old.every(function (n, i) { return n === neu[i]; });
        if (same) return;
        for (let r = g.start; r < end; r++) col[r][0] = "";
        neu.forEach(function (n, i) { col[g.start + i][0] = n; });
        touched = true;
        if (isDate) {
          games++;
          const add = neu.filter(function (n) { return old.indexOf(n) < 0; });
          const del = old.filter(function (n) { return neu.indexOf(n) < 0; });
          plus += add.length; minus += del.length;
          lines.push("  " + name + (add.length ? " ＋" + add.join("・") : "") + (del.length ? " －" + del.join("・") : ""));
        }
      });
      if (touched && apply) sh.getRange(2, PB + 7, last - 1, 1).setValues(col.slice(1));
      return false;
    });
    if (games) {
      out.push("■ " + b.label + ": " + games + " 試合（ホールド ＋" + plus + " / －" + minus + "）");
      out.push.apply(out, lines.sort());
    }
    changedGames += games;
    return hit;
  });
  if (apply && changedGames) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();   // 試合ページ・成績（ホールド数）を作り直す
  }
  const msg = (apply ? "ホールドを付け直しました" : "ホールドが変わる試合（まだ変更していません）") +
    ": " + changedGames + " 試合（" + HOLD_FIX_FROM + " 以降の試合だけ。日付シートで数えています。全試合経過・月間の経過シートも同じように直します）\n" +
    out.join("\n") +
    (stopped ? "\n\n※ 時間切れで「" + stopped + "」の手前で止めました。" +
      (apply ? "もう一度実行すると続きから進みます（直した試合は変わらないので飛ばします）" : "一覧はここまでです") : "") +
    (apply ? "" : "\n\n問題なければ fixHolds() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- シーズン通算の成績シートに選手の行を足す（一度きりの修復用）----
// 成績シートは選手ごとに1行で、行の数式がA列（打者）・投手名の列の名前で全試合経過を数えている。
// 名簿に後から加わった選手は行が無く、サイトの個人成績にも出なかった（2026春夏の藤田拓）。
// 一番下の選手の行の上に1行入れ、その行の数式を写して名前だけ入れ替える
// （一番下の選手の行より上に入れるので、合計・平均の行の範囲にも自動で入る）。
// 使い方: まず addPlayerRowsDryRun() で入れる場所を確認 → 問題なければ addPlayerRows() を実行。
// 入れる選手とシーズン（[名簿の正式名, シーズン一覧の名前]。今のシーズンは「今シーズン」）。
// 追加済み: 藤田拓（2026春夏・今シーズン）、中澤（2025秋冬）
// 追加済み（予定）: 鈴木・小林（2025春夏）
const ADD_PLAYERS = [["中村", "2024春夏"], ["井上", "2024春夏"], ["小林", "2024春夏"], ["布目", "2024春夏"],
  ["廣川", "2024春夏"], ["矢島", "2024春夏"], ["谷彬", "2024春夏"]];
function addPlayerRowsDryRun() { return addPlayerRows_(false); }
function addPlayerRows() { return addPlayerRows_(true); }

function addPlayerRows_(apply) {
  const out = [];
  let added = 0;
  ADD_PLAYERS.forEach(function (pair) {
    const ADD_PLAYER_NAME = pair[0], label = pair[1];
    const want = normName(ADD_PLAYER_NAME);
    const s = seasonList().filter(function (x) { return x.label === label && !x.statsSheet; })[0];
    if (!s) {
      out.push("■ " + ADD_PLAYER_NAME + "・" + label + ": シーズン一覧に見つかりません（" +
        playableSeasons().map(function (x) { return x.label; }).join("・") + "）");
      return;
    }
    withSeason_(s.id, function () {
      const book = ss();
      const sh = seisekiSheetFor(ALL_GAMES);
      if (!sh) { out.push("■ " + ADD_PLAYER_NAME + "・" + label + ": シーズン通算の成績シートが見つかりません"); return; }
      const v = sh.getDataRange().getValues();
      const split = seisekiSplitCol(v);   // 投手名の列（無ければ -1）
      const isSum = function (x) { return /^(平均|合計|計|total)$/i.test(String(x || "").trim()); };
      // すでに行があれば何もしない
      for (let r = 1; r < v.length; r++) {
        if (normName(v[r][0]) === want || (split >= 0 && normName(v[r][split]) === want)) {
          out.push("■ " + ADD_PLAYER_NAME + "・" + label + ": " + sh.getName() + " の " + (r + 1) + " 行目にもうあります（" + v[r][0] + "）");
          return;
        }
      }
      // 全試合経過で使われている書き方（数式は名前の文字で数えるので、それに合わせる）
      const L = layoutOf(book);
      const games = book.getSheetByName(ALL_GAMES);
      const spell = {}, asPitcher = {};
      if (games && games.getLastRow() >= 2) {
        games.getRange(2, 1, games.getLastRow() - 1, Math.max(L.batter, L.pitcher) + 1).getValues().forEach(function (row) {
          [L.batter, L.pitcher].forEach(function (c) {
            const raw = String(row[c] || "").trim();
            if (raw && normName(raw) === want) {
              spell[raw] = (spell[raw] || 0) + 1;
              if (c === L.pitcher) asPitcher[raw] = 1;
            }
          });
        });
      }
      const spells = Object.keys(spell).sort(function (a, b) { return spell[b] - spell[a]; });
      const name = spells[0] || ADD_PLAYER_NAME;
      // 一番下の選手の行（打者のA列）と、投手の列の一番下
      let last = -1, lastP = -1;
      for (let r = 1; r < v.length; r++) {
        if (String(v[r][0] || "").trim() && !isSum(v[r][0])) last = r;
        if (split >= 0 && String(v[r][split] || "").trim() && !isSum(v[r][split])) lastP = r;
      }
      if (last < 1) { out.push("■ " + ADD_PLAYER_NAME + "・" + label + ": 選手の行が見つかりません"); return; }
      const row1 = last + 1;   // シート上の行番号（1始まり）。ここに入れ、元の行は1つ下へ
      const pitched = !!asPitcher[name];
      out.push("■ " + ADD_PLAYER_NAME + "・" + label + "（" + sh.getName() + "）: " + row1 + " 行目に「" + name + "」の行を入れ、" +
        "今その行にいる「" + v[last][0] + "」の行の数式を写します" +
        "（全試合経過での書き方: " + (spells.length ? spells.map(function (x) { return x + " " + spell[x] + "打席・登板"; }).join(" / ") : "まだ出場なし") +
        (pitched ? "" : "。投手としてはまだ出ていないが、ほかの選手と同じく投手の欄にも名前を入れます") + "）");
      if (spells.length > 1) out.push("  ※ 書き方が複数あります。数式が数えるのは「" + name + "」だけです");
      if (split >= 0 && lastP !== last) {
        out.push("  ※ 打者と投手で一番下の選手の行が違います（打者 " + (last + 1) + " 行目 / 投手 " + (lastP + 1) + " 行目）。" +
          "合計・平均の範囲がずれるおそれがあるので、このシーズンは入れません");
        return;
      }
      if (!apply) return;
      sh.insertRowBefore(row1);
      const width = sh.getLastColumn();
      sh.getRange(row1 + 1, 1, 1, width).copyTo(sh.getRange(row1, 1, 1, width));   // 数式ごと写す（行番号はずれて合う）
      sh.getRange(row1, 1).setValue(name);
      if (split >= 0) {
        const pc = sh.getRange(row1, split + 1);
        // 投手の欄にも名前を入れる（空けると数式が空欄を数えて合計がずれる）。名前が数式（=A5 など）なら触らない
        if (!pc.getFormula()) pc.setValue(name);
      }
      added++;
    });
  });
  if (apply && added) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();   // 成績ページ・選手ページを作り直す
  }
  const msg = (apply ? "行を足しました: " + added + " シーズン\n" : "行を足す場所（まだ変更していません）\n") +
    out.join("\n") + (apply ? "" : "\n\n問題なければ addPlayerRows() を実行してください。");
  Logger.log(msg);
  return msg;
}

/**
 * シーズンの記録の突き合わせ（書き換えはしない）。AUDIT_SEASON のシーズンについて
 *  1. 全試合経過を試合ごとに分け、日付シート（試合ページの元）と1試合ずつ照らし合わせる
 *     （日付シートが無い試合・二重に入っている試合・打席数が違う試合・全試合経過に無い日付シート）
 *  2. 成績シートの打席と、全試合経過から数えた打席を選手ごとに比べる
 *  3. 全試合経過に出てくるのに成績シートに行が無い選手
 * を出す。成績シートと試合ページの打席数が合わない原因を探すために使う。
 */
// 調べるシーズン（シーズン一覧の名前。いくつでも並べられる）
const AUDIT_SEASONS = ["2026春夏"];
function seasonAuditReport() {
  const msg = AUDIT_SEASONS.map(seasonAudit_).join("\n\n");
  Logger.log(msg);
  return msg;
}
function seasonAudit_(AUDIT_SEASON) {
  const s = seasonList().filter(function (x) { return x.label === AUDIT_SEASON && !x.statsSheet; })[0];
  if (!s) return "シーズン一覧に「" + AUDIT_SEASON + "」がありません（" + playableSeasons().map(function (x) { return x.label; }).join("・") + "）";
  return withSeason_(s.id, function () {
    const out = ["■ " + AUDIT_SEASON + " の突き合わせ"];
    const sig = function (rows) {   // 試合の見分け: 最初の3打席の 回・表裏・打者・投手
      return rows.slice(0, 3).map(function (r) { return r.inning + r.tb + r.batter + "/" + r.pitcher; }).join(" ");
    };
    // 日付シート
    const sheets = gameSheetNames().map(function (n) {
      const rows = rowsOf(n);
      return { name: n, date: n.slice(0, 10), n: rows.length, sig: sig(rows), used: 0 };
    });
    // 全試合経過を試合ごとに分ける（日付が変わる・回が戻る＝次の試合）
    const all = rowsOf(ALL_GAMES), games = [];
    let cur = null, prev = null;
    // 日付の欄は「2025-10-13-1」（試合番号つき）や「20251104」（ハイフンなし）のこともあるので YYYY-MM-DD にそろえる
    const dayOf = function (v) {
      const t = String(v || "").trim();
      let m = t.match(/^(\d{4})-(\d{2})-(\d{2})/);
      if (m) return m[1] + "-" + m[2] + "-" + m[3];
      m = t.match(/^(\d{4})(\d{2})(\d{2})$/);
      if (m) return m[1] + "-" + m[2] + "-" + m[3];
      return ymd(v);
    };
    all.forEach(function (r) {
      const d = dayOf(r.date);
      if (!prev || d !== prev.d || r.inning < prev.inn) { cur = { date: d, rows: [] }; games.push(cur); }
      cur.rows.push(r);
      prev = { d: d, inn: r.inning };
    });
    out.push("全試合経過: " + games.length + " 試合・" + all.length + " 打席 ／ 日付シート: " + sheets.length + " 枚・" +
      sheets.reduce(function (a, x) { return a + x.n; }, 0) + " 打席");
    const issues = [];
    games.forEach(function (g) {
      const gs = sig(g.rows);
      const same = sheets.filter(function (x) { return x.date === g.date && x.sig === gs; });
      const hit = same.filter(function (x) { return x.n === g.rows.length; })[0];
      if (hit) {
        hit.used++;
        if (hit.used > 1) issues.push("  二重: " + g.date + "（" + g.rows.length + "打席）が全試合経過に" + hit.used + "回目 → " + hit.name);
      } else if (same.length) {
        issues.push("  打席数が違う: " + g.date + " 全試合経過 " + g.rows.length + "打席 / " + same[0].name + " " + same[0].n + "打席");
        same[0].used++;
      } else {
        issues.push("  日付シートが無い: " + g.date + "（" + g.rows.length + "打席・先頭 " + (g.rows[0] ? g.rows[0].batter : "") + "）");
      }
    });
    sheets.forEach(function (x) { if (!x.used) issues.push("  全試合経過に無い: " + x.name + "（" + x.n + "打席）"); });
    out.push("1. 試合の突き合わせ: " + (issues.length ? issues.length + " 件" : "ずれなし"));
    out.push.apply(out, issues);

    // 列の並びが違う試合（球場・打左右・投左右・バットの列が無い古い形で書かれた行）。
    // そのまま読むと投手の欄にカウント（1-0 など）が入り、結果が空に見える
    const oddRow = function (r) { return /^\d-\d$/.test(String(r.pitcher)) || /^\d-\d$/.test(String(r.batter)); };
    const odd = [];
    games.forEach(function (g) {
      const k = g.rows.filter(oddRow).length;
      if (k) odd.push("  全試合経過 " + g.date + "（" + g.rows.length + "打席中 " + k + "）");
    });
    gameSheetNames().forEach(function (n) {
      const rows = rowsOf(n), k = rows.filter(oddRow).length;
      if (k) odd.push("  日付シート " + n + "（" + rows.length + "打席中 " + k + "）");
    });
    out.push("1b. 列の並びが違う（古い形の）試合: " + (odd.length ? odd.length + " 件（このシーズンの列の形は" + (layoutOf(ss()) === LAYOUT_OLD ? "旧" : "新") + "）" : "なし"));
    out.push.apply(out, odd);

    // 2. 成績シートの打席と、全試合経過から数えた打席
    const pa = {};
    all.forEach(function (r) { if (r.batter) pa[r.batter] = (pa[r.batter] || 0) + 1; });
    const src = seisekiRankSource(seisekiSheetFor(ALL_GAMES));
    const diffs = [], inSheet = {};
    if (src) {
      const qc = qualColOf(src, true);
      for (let r = 1; r < src.values.length; r++) {
        const nm = normName(src.values[r][0]);
        if (!nm || /^(平均|合計|計|total)$/i.test(nm)) continue;
        inSheet[nm] = 1;
        const sv = qc >= 0 ? (statNum(src.values[r][qc]) || 0) : null;
        if (sv !== null && sv !== (pa[nm] || 0)) diffs.push(nm + " シート" + sv + "/経過" + (pa[nm] || 0));
      }
    }
    out.push("2. 成績シートの打席と全試合経過の打席: " + (src ? (diffs.length ? diffs.length + " 人違う → " + diffs.join(", ") : "全員一致") : "成績シートが見つかりません"));
    // 3. 成績シートに行が無い選手
    const missing = Object.keys(pa).filter(function (n) { return !inSheet[n]; });
    out.push("3. 成績シートに行が無い選手: " + (missing.length ? missing.map(function (n) { return n + "（" + pa[n] + "打席）"; }).join(", ") : "なし"));

    // 4. 投手: 全試合経過から数えた登坂（登板した試合数）と、成績シートの登坂・投手の行
    const app = {};
    games.forEach(function (g) {
      const seen = {};
      g.rows.forEach(function (r) { if (r.pitcher && !seen[r.pitcher]) { seen[r.pitcher] = 1; app[r.pitcher] = (app[r.pitcher] || 0) + 1; } });
    });
    const pdiff = [], pIn = {};
    if (src && src.split >= 0) {
      const ac = appearColOf_(src, false);
      for (let r = 1; r < src.values.length; r++) {
        const nm = normName(src.values[r][src.split]);
        if (!nm || /^(平均|合計|計|total)$/i.test(nm)) continue;
        pIn[nm] = 1;
        const sv = ac >= 0 ? (statNum(src.values[r][ac]) || 0) : null;
        if (sv !== null && sv !== (app[nm] || 0)) pdiff.push(nm + " シート" + sv + "/経過" + (app[nm] || 0));
      }
    }
    const pMissing = Object.keys(app).filter(function (n) { return !pIn[n]; });
    out.push("4. 投手の登坂（成績シート/全試合経過）: " + (src && src.split >= 0 ? (pdiff.length ? pdiff.length + " 人違う → " + pdiff.join(", ") : "全員一致") : "投手の欄が見つかりません") +
      " ／ 投手の行が無い: " + (pMissing.length ? pMissing.map(function (n) { return n + "（" + app[n] + "登坂）"; }).join(", ") : "なし"));

    // 5・6 は全試合経過をそのまま（名前をそろえずに）読んで、行番号つきで出す
    const book = ss(), L = layoutOf(book), sh = book.getSheetByName(ALL_GAMES);
    if (sh && sh.getLastRow() >= 2) {
      const raw = sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(sh.getMaxColumns(), L.pblockName + 8)).getValues();
      // 名前を見る列: 打者・投手と、投手成績の欄（出場者・投手名・先発・勝・敗・ホールド・セーブ）
      const nameCols = [L.batter, L.pitcher, L.pblockName - 1, L.pblockName, L.pblockName + 3, L.pblockName + 4,
        L.pblockName + 5, L.pblockName + 6, L.pblockName + 7].filter(function (c) { return c < raw[0].length; });
      // 5. 表記ゆれ: 同じ選手が違う書き方で入っている（成績シートの数式は書き方の文字で数えるので、少ない方が数えられない）
      const sp = {};
      raw.forEach(function (r, i) {
        nameCols.forEach(function (c) {
          if (typeof r[c] !== "string") return;
          // 前後の空白も別の書き方として数える（数式は「布目 」と「布目」を別の名前として扱う）
          const t =String(r[c] == null ? "" : r[c]).replace(/\s/g, function (w) { return w === " " ? "␣" : "□"; });
          if (!t.replace(/[␣□]/g, "")) return;
          const n = normName(String(r[c]));
          sp[n] = sp[n] || {};
          sp[n][t] = sp[n][t] || { k: 0, rows: [] };
          sp[n][t].k++;
          if (sp[n][t].rows.length < 3) sp[n][t].rows.push(i + 2);
        });
      });
      const yure = Object.keys(sp).filter(function (n) { return Object.keys(sp[n]).length > 1; }).map(function (n) {
        return n + "（" + Object.keys(sp[n]).map(function (t) { return "「" + t + "」" + sp[n][t].k + (sp[n][t].k <= 3 ? "：" + sp[n][t].rows.join("・") + "行目" : ""); }).join(" / ") + "）";
      });
      out.push("5. 全試合経過の表記ゆれ（␣=半角空白 □=全角空白など）: " + (yure.length ? yure.join(", ") : "なし"));
      // 6. 前後と日付が違う行（試合の途中に別の日付の行が紛れている）と、同じ日付の中で回が戻る行
      const day = function (v) { return ymd(v); };
      const odd = [];
      for (let i = 0; i < raw.length; i++) {
        if (String(raw[i][L.batter] || "") === "") continue;
        const d = day(raw[i][0]), dp = i > 0 ? day(raw[i - 1][0]) : null, dn = i + 1 < raw.length ? day(raw[i + 1][0]) : null;
        if (dp && dn && d !== dp && d !== dn && dp === dn) {
          odd.push((i + 2) + "行目 日付 " + d + "（前後は " + dp + "） " + raw[i][L.inning] + "回 打者 " + raw[i][L.batter]);
        }
      }
      out.push("6. 前後と日付が違う行: " + (odd.length ? odd.join(" / ") : "なし"));
      // 7. 打者がいるのに結果が空の行（成績シートの数式によっては打席に数えない）
      const res2 = sh.getRange(2, L.result + 1, raw.length, 1).getValues();
      const empty = [];
      raw.forEach(function (r, i) {
        if (String(r[L.batter] || "").trim() && !String(res2[i][0] == null ? "" : res2[i][0]).trim()) {
          empty.push((i + 2) + "行目 " + ymd(r[0]) + " " + r[L.inning] + "回 打者 " + r[L.batter]);
        }
      });
      out.push("7. 結果が空の行: " + (empty.length ? empty.length + " 行 → " + empty.slice(0, 15).join(" / ") + (empty.length > 15 ? " ほか" : "") : "なし"));

      // 8. 登坂が違う投手について、投げた試合ごとに「投手成績の欄（投手名の列）に名前があるか」を出す。
      //    成績シートの登坂がこの欄で数えているなら、名前の無い試合のぶん少なくなる
      const bad = pdiff.map(function (x) { return x.split(" ")[0]; });
      if (bad.length) {
        const PB = L.pblockName;
        const full = sh.getRange(2, 1, raw.length, Math.min(sh.getMaxColumns(), PB + 8)).getValues();
        const groups = [];
        let cur = null, prev = null;
        full.forEach(function (r, i) {
          if (String(r[L.batter] || "") === "") return;
          const d = ymd(r[0]), inn = Number(r[L.inning]) || 0;
          if (!prev || d !== prev.d || inn < prev.inn) { cur = { d: d, start: i, end: i, rows: [] }; groups.push(cur); }
          cur.rows.push(i); cur.end = i;
          prev = { d: d, inn: inn };
        });
        const lines = [];
        bad.forEach(function (p) {
          groups.forEach(function (g, gi) {
            const mine = g.rows.filter(function (i) { return normName(full[i][L.pitcher]) === p; });
            if (!mine.length) return;
            const stop = gi + 1 < groups.length ? groups[gi + 1].start : full.length;
            let listed = false;
            for (let i = g.start; i < stop; i++) if (normName(full[i][PB]) === p) listed = true;
            const outs = mine.reduce(function (a, i) {
              const r = full[i];
              return a + outsAddedOf({ tb: String(r[L.tb]).trim(), inning: Number(r[L.inning]) || 0, outs: Number(r[L.outs]) || 0,
                nTb: String(r[L.nTb]).trim(), nInning: Number(r[L.nInning]) || 0, nOuts: Number(r[L.nOuts]) || 0 });
            }, 0);
            lines.push("  " + p + " " + g.d + "（全試合経過 " + (g.start + 2) + "行目〜・対戦" + mine.length + "人・" + ipStr(outs) + "回）" +
              (listed ? "" : " ← 投手成績の欄に名前なし"));
          });
        });
        out.push("8. 登坂が違う投手の登板試合:");
        out.push.apply(out, lines);
      }
    }
    return out.join("\n");
  });
}

// ---- 古い列の並びで書かれた日付シートを、今の並びにそろえる（一度きりの修復用）----
// 2025年4〜5月の日付シートは、球場・打左右・投左右・バットの4列が無い古い並びで書かれていて、
// 試合ページで投手の欄にカウントが出たり、結果が「-」になったりしていた（全試合経過は正しい）。
// 足りない4列を正しい位置に入れ（右側の投手成績の欄も4列ずれて正しい位置に来る）、
// 入れた4列には全試合経過の同じ試合から値を写す。対象は今の並び（新）のシーズンの日付シートで、
// ほとんどの行の投手の欄にカウント（1-0 など）が入っているもの。
// 使い方: まず fixOldLayoutSheetsDryRun() で対象を確認 → 問題なければ fixOldLayoutSheets() を実行。
function fixOldLayoutSheetsDryRun() { return oldLayoutFix_(false); }
function fixOldLayoutSheets() { return oldLayoutFix_(true); }

function oldLayoutFix_(apply) {
  const out = [];
  let fixed = 0;
  const isCount = function (x) { return /^\d-\d$/.test(String(x == null ? "" : x).trim()); };
  playableSeasons().forEach(function (s) {
    withSeason_(s.id, function () {
      const book = ss();
      if (layoutOf(book) !== LAYOUT_NEW) return;   // シーズン全体が古い並びなら、そのままで正しく読める
      const N = LAYOUT_NEW, O = LAYOUT_OLD;
      // 全試合経過を試合ごとに分けておく（入れた4列の値を写すため）
      const all = book.getSheetByName(ALL_GAMES);
      const av = all && all.getLastRow() >= 2 ? all.getRange(2, 1, all.getLastRow() - 1, 28).getValues() : [];
      const games = [];
      let cur = null, prev = null;
      av.forEach(function (r) {
        if (String(r[N.batter] || "") === "") return;
        const d = String(r[0]), inn = Number(r[N.inning]) || 0;
        if (!prev || d !== prev.d || inn < prev.inn) { cur = []; games.push(cur); }
        cur.push(r);
        prev = { d: d, inn: inn };
      });
      const sigN = function (rows) { return rows.slice(0, 3).map(function (r) { return [r[N.inning], r[N.tb], normName(r[N.batter]), normName(r[N.pitcher])].join("/"); }).join(" "); };
      const sigO = function (rows) { return rows.slice(0, 3).map(function (r) { return [r[O.inning], r[O.tb], normName(r[O.batter]), normName(r[O.pitcher])].join("/"); }).join(" "); };
      gameSheetNames().forEach(function (name) {
        const sh = book.getSheetByName(name);
        if (!sh || sh.getLastRow() < 2) return;
        const v = sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(28, sh.getMaxColumns())).getValues()
          .filter(function (r) { return String(r[O.batter] || "") !== ""; });
        if (!v.length) return;
        const odd = v.filter(function (r) { return isCount(r[N.pitcher]); }).length;
        if (odd < v.length * 0.8) return;   // ほとんどの行がずれているシートだけ
        // 全試合経過の同じ試合（古い並びで読んだ最初の3打席と打席数が一致するもの）
        const g = games.filter(function (x) { return x.length === v.length && sigN(x) === sigO(v); })[0];
        out.push("  " + s.label + " / " + name + "（" + v.length + "打席）" +
          (g ? " … 全試合経過の同じ試合から 球場・打左右・投左右・バット を写します" : " … ※ 全試合経過に同じ試合が見つからないので、4列は空けたままにします"));
        if (!apply) return;
        // 古い並びの列: 打者=H(8) 投手=I(9) 性質=N(14)。左から入れると右がずれるので、その都度位置を計算する
        sh.insertColumnAfter(1);    // B: 球場
        sh.insertColumnAfter(9);    // J: 打左右（打者は I に移っている）
        sh.insertColumnAfter(11);   // L: 投左右（投手は K に移っている）
        sh.insertColumnAfter(17);   // R: バット種類（性質は Q に移っている）
        sh.getRange(1, 1, 1, HEADER.length).setValues([HEADER]);
        if (g) {
          const n = sh.getLastRow() - 1;
          const cur2 = sh.getRange(2, 1, n, 28).getValues();
          let k = 0;
          for (let i = 0; i < cur2.length && k < g.length; i++) {
            if (String(cur2[i][N.batter] || "") === "") continue;
            [N.stadium, 9, 11, 17].forEach(function (c) { cur2[i][c] = g[k][c]; });   // 球場・打左右・投左右・バット
            k++;
          }
          sh.getRange(2, 1, n, 28).setValues(cur2);
        }
        fixed++;
      });
    });
  });
  if (apply && fixed) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();   // 試合ページを作り直す
  }
  const msg = (apply ? "並びをそろえました: " + fixed + " 枚\n" : "古い並びの日付シート（まだ変更していません）: " + out.length + " 枚\n") +
    out.join("\n") + (apply ? "" : "\n\n問題なければ fixOldLayoutSheets() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 試合の途中に1行だけ紛れた別の日付を直す（一度きりの修復用）----
// 2024秋冬の全試合経過 1130行目は、前後が 2025-02-15 なのに 1行だけ 2025-02-16 になっていて、
// 試合が途中で分かれて数えられていた。前後の行が同じ日付で、その行だけ違うものを前後の日付に直す。
// 対象は AUDIT_SEASONS のシーズンの、全試合経過・月間の経過シート・日付シート。フィルタで隠れた行も直す。
// 使い方: まず fixStrayDatesDryRun() で直す行を確認 → 問題なければ fixStrayDates() を実行。
function fixStrayDatesDryRun() { return strayDateFix_(false); }
function fixStrayDates() { return strayDateFix_(true); }

function strayDateFix_(apply) {
  const out = [];
  let total = 0;
  AUDIT_SEASONS.forEach(function (label) {
    const s = seasonList().filter(function (x) { return x.label === label && !x.statsSheet; })[0];
    if (!s) { out.push("■ " + label + ": シーズン一覧に見つかりません"); return; }
    withSeason_(s.id, function () {
      const book = ss(), L = layoutOf(book);
      book.getSheets().forEach(function (sh) {
        const name = sh.getName();
        if (!/^\d{4}-?\d{2}-?\d{2}/.test(name) && name.indexOf("経過") < 0) return;
        const last = sh.getLastRow();
        if (last < 4) return;
        const v = sh.getRange(2, 1, last - 1, L.batter + 1).getValues();
        const day = function (x) { return ymd(x); };
        for (let i = 1; i + 1 < v.length; i++) {
          if (String(v[i][L.batter] || "") === "") continue;
          const d = day(v[i][0]), dp = day(v[i - 1][0]), dn = day(v[i + 1][0]);
          if (!d || !dp || d === dp || dp !== dn) continue;
          out.push("  " + label + " / " + name + " " + (i + 2) + "行目: " + d + " → " + dp + "（" + v[i][L.inning] + "回 打者 " + v[i][L.batter] + "）");
          total++;
          if (apply) sh.getRange(i + 2, 1).setValue(v[i - 1][0]);   // 前の行と同じ値（日付の型もそろう）
        }
      });
    });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();
  }
  const msg = (apply ? "日付を直しました: " : "直す行（まだ変更していません）: ") + total + " 行\n" + out.join("\n") +
    (apply ? "" : "\n\n問題なければ fixStrayDates() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 名前の前後の空白を取る（一度きりの修復用）----
// 2024秋冬の全試合経過 66行目は打者が「□布目」（前に全角空白など）になっていて、
// 成績シートの数式が「布目」と別の名前として数えず、打席が1つ少なかった。
// 打者・投手の欄と、右側の投手成績の欄（出場者・投手名・先発・勝・敗・ホールド・セーブ）の、
// 前後の空白（全角空白・改行なども）を取る。対象は AUDIT_SEASONS のシーズンの、全試合経過・経過シート・日付シート。
// 使い方: まず fixNameSpacesDryRun() で直す所を確認 → 問題なければ fixNameSpaces() を実行。
function fixNameSpacesDryRun() { return nameSpaceFix_(false); }
function fixNameSpaces() { return nameSpaceFix_(true); }

function nameSpaceFix_(apply) {
  const out = [];
  let total = 0;
  const show = function (t) { return String(t).replace(/\s/g, function (w) { return w === " " ? "␣" : "□"; }); };
  AUDIT_SEASONS.forEach(function (label) {
    const s = seasonList().filter(function (x) { return x.label === label && !x.statsSheet; })[0];
    if (!s) { out.push("■ " + label + ": シーズン一覧に見つかりません"); return; }
    withSeason_(s.id, function () {
      const book = ss(), L = layoutOf(book), PB = L.pblockName;
      // 名前が入る列（0始まり）: 打者・投手と、投手成績の欄の 出場者〜セーブ（勝敗の数は除く）
      const cols = [L.batter, L.pitcher, PB - 1, PB, PB + 3, PB + 4, PB + 5, PB + 6, PB + 7];
      book.getSheets().forEach(function (sh) {
        const name = sh.getName();
        if (!/^\d{4}-?\d{2}-?\d{2}/.test(name) && name.indexOf("経過") < 0) return;
        const last = sh.getLastRow(), width = Math.min(sh.getMaxColumns(), PB + 8);
        if (last < 2) return;
        const v = sh.getRange(2, 1, last - 1, width).getValues();
        cols.forEach(function (c) {
          if (c >= width) return;
          let changed = false;
          const col = v.map(function (r, i) {
            const x = r[c];
            if (typeof x !== "string") return [x];
            const t = x.replace(/^\s+|\s+$/g, "");
            if (t === x || !t) return [x];
            changed = true; total++;
            out.push("  " + label + " / " + name + " " + (i + 2) + "行目: 「" + show(x) + "」→「" + t + "」");
            return [t];
          });
          if (changed && apply) sh.getRange(2, c + 1, last - 1, 1).setValues(col);
        });
      });
    });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();
  }
  const msg = (apply ? "空白を取りました: " : "直す所（まだ変更していません）: ") + total + " か所（␣=半角空白 □=全角空白など）\n" +
    out.join("\n") + (apply ? "" : "\n\n問題なければ fixNameSpaces() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 名前の書き方の違いをそろえる（一度きりの修復用）----
// 2026春夏の 2026-07-06 の試合は、投手成績の欄で冨髙が「冨高」になっていて、
// 成績シートの数式が冨髙として数えず、登坂が1つ少なかった。
// NAME_VARIANT_FIXES の [直す前, 直した後] で、名前の欄の値がちょうど「直す前」のものを「直した後」に変える。
// 対象の列・シートは fixNameSpaces と同じ。
// 使い方: まず fixNameVariantsDryRun() で直す所を確認 → 問題なければ fixNameVariants() を実行。
const NAME_VARIANT_FIXES = [["冨高", "冨髙"]];
function fixNameVariantsDryRun() { return nameVariantFix_(false); }
function fixNameVariants() { return nameVariantFix_(true); }

function nameVariantFix_(apply) {
  const out = [];
  let total = 0;
  const to = {};
  NAME_VARIANT_FIXES.forEach(function (p) { to[p[0]] = p[1]; });
  AUDIT_SEASONS.forEach(function (label) {
    const s = seasonList().filter(function (x) { return x.label === label && !x.statsSheet; })[0];
    if (!s) { out.push("■ " + label + ": シーズン一覧に見つかりません"); return; }
    withSeason_(s.id, function () {
      const book = ss(), L = layoutOf(book), PB = L.pblockName;
      const cols = [L.batter, L.pitcher, PB - 1, PB, PB + 3, PB + 4, PB + 5, PB + 6, PB + 7];
      book.getSheets().forEach(function (sh) {
        const name = sh.getName();
        if (!/^\d{4}-?\d{2}-?\d{2}/.test(name) && name.indexOf("経過") < 0) return;
        const last = sh.getLastRow(), width = Math.min(sh.getMaxColumns(), PB + 8);
        if (last < 2) return;
        const v = sh.getRange(2, 1, last - 1, width).getValues();
        cols.forEach(function (c) {
          if (c >= width) return;
          let changed = false;
          const col = v.map(function (r, i) {
            const x = r[c];
            if (typeof x !== "string" || !to.hasOwnProperty(x.trim())) return [x];
            const t = to[x.trim()];
            changed = true; total++;
            out.push("  " + label + " / " + name + " " + (i + 2) + "行目: 「" + x + "」→「" + t + "」");
            return [t];
          });
          if (changed && apply) sh.getRange(2, c + 1, last - 1, 1).setValues(col);
        });
      });
    });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();
  }
  const msg = (apply ? "名前をそろえました: " : "直す所（まだ変更していません）: ") + total + " か所\n" +
    out.join("\n") + (apply ? "" : "\n\n問題なければ fixNameVariants() を実行してください。");
  Logger.log(msg);
  return msg;
}

// ---- 投げたのに投手成績の欄に名前が無い投手を足す（一度きりの修復用）----
// 成績シートの登坂・失点などは、各試合の右側の投手成績の欄（投手名の列）で数えている。
// 2026春夏の 9/17 の試合で、谷遼・野平が投げているのに欄に名前が無く、登坂が1つずつ少なかった。
// 試合の中の空いている行に [投手名, 失点, 自責点] を足す。失点・自責点は、その投手が投げている間に
// 入った点（前の投手が出した走者の生還も含む目安）なので、下見で確かめて必要なら手で直す。
// 対象は AUDIT_SEASONS のシーズンの、全試合経過・経過シート・日付シート。
// 使い方: まず addMissingPitchersDryRun() で確認 → 問題なければ addMissingPitchers() を実行。
function addMissingPitchersDryRun() { return missingPitcherFix_(false); }
function addMissingPitchers() { return missingPitcherFix_(true); }

function missingPitcherFix_(apply) {
  const out = [];
  let total = 0;
  AUDIT_SEASONS.forEach(function (label) {
    const s = seasonList().filter(function (x) { return x.label === label && !x.statsSheet; })[0];
    if (!s) { out.push("■ " + label + ": シーズン一覧に見つかりません"); return; }
    withSeason_(s.id, function () {
      const book = ss(), L = layoutOf(book), PB = L.pblockName;
      // 足す名前は、全試合経過の投手成績の欄で一番多い書き方に合わせる（「谷」ではなく「谷遼」など、成績シートが数える名前）
      const spell = {};
      const allSh = book.getSheetByName(ALL_GAMES);
      if (allSh && allSh.getLastRow() >= 2 && allSh.getMaxColumns() > PB) {
        allSh.getRange(2, PB + 1, allSh.getLastRow() - 1, 1).getValues().forEach(function (r) {
          const t = String(r[0] || "").trim();
          if (!t) return;
          const n = normName(t), m = spell[n] || (spell[n] = {});
          m[t] = (m[t] || 0) + 1;
        });
      }
      const spellOf = function (n, raw) {
        const m = spell[n];
        if (!m) return raw;
        return Object.keys(m).sort(function (a, b) { return m[b] - m[a]; })[0];
      };
      book.getSheets().forEach(function (sh) {
        const name = sh.getName();
        if (!/^\d{4}-?\d{2}-?\d{2}/.test(name) && name.indexOf("経過") < 0) return;
        const last = sh.getLastRow();
        if (last < 2 || sh.getMaxColumns() < PB + 3) return;
        const v = sh.getRange(2, 1, last - 1, PB + 3).getValues();
        const groups = [];
        let cur = null, prev = null;
        v.forEach(function (r, i) {
          if (String(r[L.batter] || "") === "") return;
          const d = ymd(r[0]), inn = Number(r[L.inning]) || 0;
          if (!prev || d !== prev.d || inn < prev.inn) { cur = { d: d, start: i, rows: [] }; groups.push(cur); }
          cur.rows.push(i);
          prev = { d: d, inn: inn };
        });
        groups.forEach(function (g, gi) {
          const stop = gi + 1 < groups.length ? groups[gi + 1].start : v.length;
          const listed = {};
          for (let i = g.start; i < stop; i++) { const n = normName(v[i][PB]); if (n) listed[n] = 1; }
          const pitched = [], runs = {};
          g.rows.forEach(function (i) {
            const raw = String(v[i][L.pitcher] || "").trim();
            if (!raw) return;
            const n = normName(raw);
            if (!runs[n]) { runs[n] = { raw: spellOf(n, raw), r: 0 }; pitched.push(n); }
            runs[n].r += Number(v[i][L.runs]) || 0;
          });
          pitched.filter(function (n) { return !listed[n]; }).forEach(function (n) {
            // 試合の範囲で、投手名・失点・自責点が空いている最初の行
            let at = -1;
            for (let i = g.start; i < stop; i++) {
              if (String(v[i][PB]) === "" && String(v[i][PB + 1]) === "" && String(v[i][PB + 2]) === "") { at = i; break; }
            }
            const r = runs[n].r;
            out.push("  " + label + " / " + name + " " + g.d + "（" + (g.start + 2) + "行目〜）: 「" + runs[n].raw + "」失点" + r + " 自責" + r +
              (at < 0 ? " ※ 空いている行が無いので足せません" : " を " + (at + 2) + "行目に足します"));
            if (at < 0) return;
            total++;
            v[at][PB] = runs[n].raw; v[at][PB + 1] = r; v[at][PB + 2] = r;   // 同じ試合で続けて足すときに空き行がずれるように
            if (apply) sh.getRange(at + 2, PB + 1, 1, 3).setValues([[runs[n].raw, r, r]]);
          });
        });
      });
    });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();
  }
  const msg = (apply ? "投手成績の欄に足しました: " : "足す投手（まだ変更していません）: ") + total + " か所\n" + out.join("\n") +
    (apply ? "" : "\n\n失点・自責点は「その投手が投げている間に入った点」の目安です。違っていたら実行後に手で直してください。" +
      "\n問題なければ addMissingPitchers() を実行してください。");
  Logger.log(msg);
  return msg;
}

/**
 * 記録の書き方の調査（書き換えはしない）。シーズンごとの全試合経過について、
 *  - 結果の欄に出てくる書き方と回数
 *  - 失策数の列が入っている行の結果
 *  - 「N塁打」なのに塁打数の列が N でない行
 *  - 結果に H・E などの英字が入った行（1H1E など）
 * をまとめて出す。nHnE などがシーズンによってどう書かれているかを確かめるために使う。
 */
function recordStyleReport() {
  const seasons = playableSeasons();
  const books = seasons.length ? seasons.map(function (s) { return { label: s.label, book: bookById(s.id) }; })
    : [{ label: "今シーズン", book: ss() }];
  const out = [];
  books.forEach(function (b) {
    const sh = b.book.getSheetByName(ALL_GAMES);
    if (!sh || sh.getLastRow() < 2) return;
    const L = layoutOf(b.book);
    const need = Math.max(L.result, L.tbases, L.errs, L.batter) + 1;
    const v = sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(need, sh.getMaxColumns())).getValues();
    const res = {}, withErr = {}, tbDiff = {}, latin = {};
    let n = 0;
    function inc(m, k) { m[k] = (m[k] || 0) + 1; }
    v.forEach(function (r) {
      if (String(r[L.batter] || "") === "") return;
      n++;
      const x = String(r[L.result] == null ? "" : r[L.result]).trim() || "（空）";
      const tb = String(r[L.tbases] == null ? "" : r[L.tbases]).trim();
      const er = Number(r[L.errs]) || 0;
      inc(res, x);
      if (er > 0) inc(withErr, x + " 失策" + er);
      const m = x.match(/^([1-4])塁打$/);
      if (m && tb !== m[1]) inc(tbDiff, x + "→塁打数" + (tb || "空"));
      if (/[A-Za-zＡ-Ｚａ-ｚ]/.test(x)) inc(latin, x);
    });
    function top(m, k) {
      return Object.keys(m).sort(function (a, c) { return m[c] - m[a]; }).slice(0, k)
        .map(function (s) { return s + ":" + m[s]; }).join(", ") || "なし";
    }
    out.push("■ " + b.label + "（" + n + " 打席・列の形=" + (L === LAYOUT_OLD ? "旧" : "新") + "）");
    out.push("  結果: " + top(res, 30));
    out.push("  失策数の列が入っている行: " + top(withErr, 15));
    out.push("  N塁打なのに塁打数が違う行: " + top(tbDiff, 10));
    out.push("  英字の入った結果: " + top(latin, 10));
  });
  const msg = out.join("\n");
  Logger.log(msg);
  return msg;
}

// 安打（「生犠打」はバントヒット）
function isHitResult(res) { return /塁打$/.test(res) || res === "生犠打"; }
// 三振（スリーバント失敗＝2ストライクからのバントのファールも三振に数える）
function isStrikeout_(res) { return res === "空三振" || res === "見三振" || res === "3犠打失敗"; }
function isAtBatResult(res) {
  return !(res === "四球" || res === "死球" || res === "妨害" ||
    res === "犠飛" || res === "犠打" || res === "スクイズ");
}
function outsAddedOf(r) {
  const ended = r.nTb !== r.tb || r.nInning !== r.inning;
  return ended ? Math.max(0, 3 - r.outs) : Math.max(0, r.nOuts - r.outs);
}

function lineScore(rows) {
  const maxIn = Math.max(1, rows.reduce((m, r) => Math.max(m, r.inning), 1));
  const fi = new Array(maxIn).fill(0), se = new Array(maxIn).fill(0);
  let hitsF = 0, hitsS = 0, errF = 0, errS = 0;
  rows.forEach(r => {
    const top = r.tb === "表";
    if (r.runs > 0) (top ? fi : se)[r.inning - 1] += r.runs;
    if (isHitResult(r.result)) top ? hitsF++ : hitsS++;
    if (r.errs > 0) { if (top) errS += r.errs; else errF += r.errs; } // 失策は守備側に付く
  });
  const last = rows[rows.length - 1];
  return {
    maxIn: maxIn, fi: fi, se: se,
    scoreF: last ? last.nSf : 0, scoreS: last ? last.nSs : 0,
    hitsF: hitsF, hitsS: hitsS, errF: errF, errS: errS
  };
}

// #5 先発投手の名を冠したチーム名 { f: 先攻名, s: 後攻名 }
function teamNames(rows) {
  var f = "", s = "";
  for (var i = 0; i < rows.length; i++) {
    var r = rows[i];
    if (!s && r.tb === "表" && r.pitcher) s = r.pitcher; // 後攻の先発 = 表で投げる投手
    if (!f && r.tb === "裏" && r.pitcher) f = r.pitcher; // 先攻の先発 = 裏で投げる投手
    if (f && s) break;
  }
  // チーム名は「チーム苗字」（正式名のまま。フルネームにはしない）
  return { f: f ? "チーム" + f : "先攻", s: s ? "チーム" + s : "後攻" };
}

// 1球速報カードのHTML（ライブ状況から生成）
function live1HTML(g) {
  if (!g || !g.batter) return "";
  function pips(cls, n, max) {
    var h = "";
    for (var i = 0; i < max; i++) h += '<span class="pip' + (i < n ? " " + cls : "") + '"></span>';
    return h;
  }
  var bs = String(g.bases || "000");
  var dia = '<div class="dia">' +
    '<i class="b2' + (bs.charAt(1) === "1" ? " on" : "") + '"></i>' +
    '<i class="b3' + (bs.charAt(2) === "1" ? " on" : "") + '"></i>' +
    '<i class="b1' + (bs.charAt(0) === "1" ? " on" : "") + '"></i></div>';
  var lr = function (s) { return s ? '<span class="lr">' + esc(s) + '</span>' : ""; };

  var head = '<div class="row">' +
    '<div class="who"><div class="lab">投手</div><div class="nm">' + esc(g.pitcher || "-") + lr(g.pitchSide) + '</div></div>' +
    '<div class="who" style="text-align:right"><div class="lab">打者' +
    (g.batNum ? ' 第' + g.batNum + '打席' : '') + '</div><div class="nm">' + esc(g.batter) + lr(g.batSide) + '</div></div></div>';

  var count = '<div class="count">' +
    '<div class="g"><span class="lb">B</span>' + pips("b", g.balls || 0, 3) + '</div>' +
    '<div class="g"><span class="lb">S</span>' + pips("s", g.strikes || 0, 2) + '</div>' +
    '<div class="g"><span class="lb">O</span>' + pips("o", g.outs || 0, 2) + '</div>' +
    dia + '</div>';

  var list = "";
  var arr = g.pitches || [];
  for (var i = 0; i < arr.length; i++) {
    var t = arr[i];
    var cls = t === "ボール" ? "b" : (t === "ストライク" ? "s" : "f");
    list += '<div class="p"><span class="n ' + cls + '">' + (i + 1) + '</span><span>' + esc(t) + '</span></div>';
  }
  var plist = list ? '<div class="plist">' + list + '</div>' : '';

  return '<div class="live1">' + head + count + plist + '</div>';
}

// #6 打順（初登場順）。top=true→先攻(表)、false→後攻(裏)
function battingOrder(rows, top) {
  var seen = [];
  rows.forEach(function (r) {
    if ((r.tb === "表") === top && r.batter && seen.indexOf(r.batter) < 0) seen.push(r.batter);
  });
  return seen;
}

// 打者集計 { name: {ab,h,rbi,hr,order} }
function batStats(rows, top) {
  const map = {};
  let order = 0;
  rows.filter(r => (r.tb === "表") === top).forEach(r => {
    if (!map[r.batter]) map[r.batter] = { pa: 0, ab: 0, h: 0, bb: 0, hbp: 0, rbi: 0, hr: 0, order: order++ };
    const b = map[r.batter];
    b.pa++;   // rowsOf が打者名のある行だけ拾うので、1行＝1打席
    if (isAtBatResult(r.result)) b.ab++;
    if (isHitResult(r.result)) b.h++;
    if (r.result === "四球") b.bb++;
    if (r.result === "死球") b.hbp++;
    if (r.result === "4塁打") b.hr++;
    b.rbi += r.rbi;
  });
  return map;
}

// 投手集計（先攻チームの投手 = 裏の行）
function pitStats(rows, top) {
  const map = {};
  let order = 0;
  rows.filter(r => (r.tb === "裏") === top).forEach(r => {
    if (!r.pitcher) return;
    if (!map[r.pitcher]) map[r.pitcher] = { outs: 0, np: 0, h: 0, k: 0, bb: 0, hbp: 0, runs: 0, order: order++ };
    const p = map[r.pitcher];
    p.outs += outsAddedOf(r);
    p.np += r.pitches;
    if (isHitResult(r.result)) p.h++;
    if (isStrikeout_(r.result)) p.k++;
    if (r.result === "四球") p.bb++;
    if (r.result === "死球") p.hbp++;
    p.runs += r.runs;
  });
  return map;
}

function ipStr(outs) {
  const i = Math.floor(outs / 3), r = outs % 3;
  return r === 0 ? String(i) : i + "." + r;
}
function avgStr(h, ab) {
  if (ab === 0) return "-";
  return (h / ab).toFixed(3).replace(/^0/, "");
}

// ---------------- 個人成績ランキング ----------------

/** 指定した経過シートの行から打者集計。rab/rh=得点圏（二塁or三塁走者あり）の打数/安打 */
function batAllFrom(rows) {
  const m = {};
  rows.forEach(r => {
    if (!r.batter) return;
    const b = m[r.batter] || (m[r.batter] = {
      pa: 0, ab: 0, h: 0, d2: 0, d3: 0, hr: 0, tb: 0, bb: 0, hbp: 0, sf: 0, so: 0, rbi: 0,
      rab: 0, rh: 0
    });
    const risp = /[二三]/.test(r.bases); // 塁況ラベルに二 or 三 → 得点圏
    b.pa++;
    if (isAtBatResult(r.result)) { b.ab++; if (risp) b.rab++; }
    if (isHitResult(r.result)) { b.h++; if (risp) b.rh++; }
    if (r.result === "2塁打") b.d2++;
    if (r.result === "3塁打") b.d3++;
    if (r.result === "4塁打") b.hr++;
    b.tb += r.tbases;
    if (r.result === "四球") b.bb++;
    if (r.result === "死球") b.hbp++;
    if (r.result === "犠飛") b.sf++;
    if (isStrikeout_(r.result)) b.so++;
    b.rbi += r.rbi;
  });
  return m;
}

/** 指定した経過シートの行＋そのシートの投手成績ブロックから投手集計 */
function pitAllFrom(rows, blockSheet, book) {
  const m = {};
  function ent(name) {
    return m[name] || (m[name] = {
      outs: 0, np: 0, ab: 0, h: 0, k: 0, bb: 0, hbp: 0, runs: 0, er: 0, w: 0, l: 0, hld: 0, sv: 0
    });
  }
  rows.forEach(r => {
    if (!r.pitcher) return;
    const p = ent(r.pitcher);
    p.outs += outsAddedOf(r);
    p.np += r.pitches;
    if (isAtBatResult(r.result)) p.ab++; // 被打率の分母（対戦打数）
    if (isHitResult(r.result)) p.h++;
    if (isStrikeout_(r.result)) p.k++;
    if (r.result === "四球") p.bb++;
    if (r.result === "死球") p.hbp++;
  });
  // 失点・自責・勝敗HSは投手成績ブロックから（投手名の列は新=30 / 旧=26）
  const bk = book || ss();
  const sh = bk.getSheetByName(blockSheet);
  if (sh) {
    const PB = layoutOf(bk).pblockName;
    const v = sh.getDataRange().getValues();
    for (let r = 1; r < v.length; r++) {
      if (v[r].length < PB + 8) continue;
      const pn = normName(v[r][PB]);
      if (pn) {
        const p = ent(pn);
        p.runs += +v[r][PB + 1] || 0;
        p.er += +v[r][PB + 2] || 0;
      }
      const w = normName(v[r][PB + 4]); if (w) ent(w).w++;
      const l = normName(v[r][PB + 5]); if (l) ent(l).l++;
      const h = normName(v[r][PB + 6]); if (h) ent(h).hld++;
      const s = normName(v[r][PB + 7]); if (s) ent(s).sv++;
    }
  }
  return m;
}

function f3(x) { return x.toFixed(3).replace(/^0/, ""); }  // .345
function f2(x) { return x.toFixed(2); }

// 基本 Runs Created: (安+四+死)×塁打 / (打数+四+死)
function rcOf(b) {
  const d = b.ab + b.bb + b.hbp;
  return d ? (b.h + b.bb + b.hbp) * b.tb / d : 0;
}

// 打者データ全員に WRC+（リーグ平均=100）を付与する
function attachWrcPlus(data) {
  let sumRc = 0, sumPa = 0;
  Object.keys(data).forEach(function (nm) { sumRc += rcOf(data[nm]); sumPa += data[nm].pa; });
  const lg = sumPa ? sumRc / sumPa : 0; // リーグの RC/打席
  Object.keys(data).forEach(function (nm) {
    const b = data[nm];
    b.wrcplus = (lg > 0 && b.pa > 0) ? (rcOf(b) / b.pa) / lg * 100 : null;
  });
}

// 打者ランキング種目（上から順にセレクタに並ぶ。rate=規定打席あり、asc=小さいほど上位）
const BAT_RANK = [
  { id: "avg", label: "打率", rate: true, val: b => b.ab ? b.h / b.ab : null, fmt: f3 },
  { id: "obp", label: "出塁率", rate: true, fmt: f3,
    val: b => (b.ab + b.bb + b.hbp + b.sf) ? (b.h + b.bb + b.hbp) / (b.ab + b.bb + b.hbp + b.sf) : null },
  { id: "hr", label: "本塁打", val: b => b.hr },
  { id: "rbi", label: "打点", val: b => b.rbi },
  { id: "ops", label: "OPS", rate: true, fmt: f3,
    val: b => {
      if (!b.ab || !(b.ab + b.bb + b.hbp + b.sf)) return null;
      return (b.h + b.bb + b.hbp) / (b.ab + b.bb + b.hbp + b.sf) + b.tb / b.ab;
    } },
  // 得点圏（二塁 or 三塁走者あり）の打率
  { id: "risp", label: "得点圏打率", rate: true, fmt: f3, val: b => b.rab ? b.rh / b.rab : null },
  // WRC+ = リーグ(サークル全体)平均を100とした得点創出。renderStatsで b.wrcplus を事前計算
  { id: "wrcplus", label: "WRC+", rate: true, fmt: x => Math.round(x), val: b => b.wrcplus },
  { id: "slg", label: "長打率", rate: true, val: b => b.ab ? b.tb / b.ab : null, fmt: f3 },
  { id: "hits", label: "安打", val: b => b.h },
  { id: "d2", label: "二塁打", val: b => b.d2 },
  { id: "d3", label: "三塁打", val: b => b.d3 },
  { id: "tb", label: "塁打", val: b => b.tb },
  { id: "bb", label: "四球", val: b => b.bb },
  { id: "so", label: "三振", val: b => b.so },
  { id: "pa", label: "打席", val: b => b.pa }
];

// 投手ランキング種目
const PIT_RANK = [
  { id: "w", label: "勝利", val: p => p.w },
  { id: "hld", label: "ホールド", val: p => p.hld },
  { id: "sv", label: "セーブ", val: p => p.sv },
  { id: "era", label: "防御率", rate: true, asc: true, fmt: f2,
    val: p => p.outs ? p.er * 9 / (p.outs / 3) : null },
  { id: "whip", label: "WHIP", rate: true, asc: true, fmt: f2,
    val: p => p.outs ? (p.h + p.bb) / (p.outs / 3) : null },
  { id: "kbb", label: "K/BB", rate: true,
    val: p => p.bb > 0 ? p.k / p.bb : (p.k > 0 ? Infinity : null),
    fmt: x => x === Infinity ? "∞" : f2(x) },
  // 被打率 = 被安打 / 対戦打数（小さいほど上位）
  { id: "oavg", label: "被打率", rate: true, asc: true, fmt: f3, val: p => p.ab ? p.h / p.ab : null },
  // 失点率 = 失点 × 9 / 投球回（小さいほど上位）
  { id: "ra", label: "失点率", rate: true, asc: true, fmt: f2, val: p => p.outs ? p.runs * 27 / p.outs : null },
  // K/9 = 奪三振 × 9 / 投球回
  { id: "k9", label: "K/9", rate: true, fmt: f2, val: p => p.outs ? p.k * 27 / p.outs : null },
  // BB/9 = 与四球 × 9 / 投球回（小さいほど上位）
  { id: "bb9", label: "BB/9", rate: true, asc: true, fmt: f2, val: p => p.outs ? p.bb * 27 / p.outs : null },
  { id: "k", label: "奪三振", val: p => p.k },
  { id: "ip", label: "投球回", val: p => p.outs / 3, fmt: x => ipStr(Math.round(x * 3)) },
  { id: "l", label: "敗戦", val: p => p.l },
  { id: "r", label: "失点", rate: true, asc: true, val: p => p.runs },
  { id: "er", label: "自責点", rate: true, asc: true, val: p => p.er }
];

// ---- 成績シートの見出しをそのままランキング種目にする ----
// 成績シートには打撃50数項目・投手60数項目が横に並んでいる。ランキングの選択肢を
// この見出しから作れば、スプシに指標を足したときサイト側の修正なしで選べるようになる。

// 小さいほど上位の指標（成績シートの見出し名で判定）。
// 併殺（打者の併殺打）は多い順に並べる（サークルの希望）ので入れない
const STAT_ASC = {
  "本塁打率": 1, "WRIP": 1,
  "防御率": 1, "失点率": 1, "FIP": 1, "tRA": 1, "WHIP": 1, "BB/9": 1, "HR/9": 1,
  "被打率": 1, "被出塁率": 1, "被長打率": 1, "被OPS": 1, "得点圏被打率": 1,
  "三振率": 1, "3バント失敗": 1, "スクイズ失敗": 1
};
// 見出しに「率」や「/」が無いが、比較には規定打席・規定投球回を設けたい指標。
// wRAA・wRC・RSAA・PR は累積値（打席が多いほど増える）なので規定は設けない。
const STAT_RATE_EXTRA = {
  "OPS": 1, "被OPS": 1, "BABIP": 1, "wOBA": 1, "wRC+": 1,
  "FIP": 1, "tRA": 1, "WHIP": 1, "LOB%": 1
};
function isRateLabel(label) {
  return /[率%％]/.test(label) || label.indexOf("/") >= 0 || !!STAT_RATE_EXTRA[label];
}

// 成績シートのセルを数値にする（"#DIV/0!" などのエラー値や空欄は null）
function statNum(v) {
  if (typeof v === "number") return isFinite(v) ? v : null;
  const s = String(v == null ? "" : v).trim();
  if (!s || s.charAt(0) === "#") return null;
  const n = parseFloat(s.replace(/[,%％]/g, ""));
  return isNaN(n) ? null : n;
}

// ランキングの表示。スプシの表示書式をそのまま使い、取れないときだけ自前で整形する
function sheetDisp(src, r, c, label) {
  const d = src.display && src.display[r] ? String(src.display[r][c] || "").trim() : "";
  if (d) return d;
  const v = src.values[r][c];
  if (typeof v !== "number" || !isFinite(v)) return fmtStat(v);
  if (Math.round(v) === v) return String(v);
  if (/率$/.test(label) && v > -1 && v < 1) return f3(v);
  return f2(v);
}

// 成績シートは「打撃ブロック」と「投手ブロック」が横に並ぶ。
// 投手ブロックの先頭は投手名の列なので、A列に出てくる名前が並ぶ列を境界とする。
function seisekiSplitCol(values) {
  const names = Object.create(null);
  for (let r = 1; r < values.length; r++) {
    const n = normName(values[r][0]);
    if (n) names[n] = 1;
  }
  const width = values[0].length;
  for (let c = 1; c < width; c++) {
    let hit = 0, nonEmpty = 0;
    for (let r = 1; r < values.length; r++) {
      const v = values[r][c];
      if (v === "" || v === null || v === undefined) continue;
      nonEmpty++;
      if (typeof v === "number") continue; // 数値の列は名前ではないので照合しない
      if (names[normName(v)]) hit++;
    }
    if (nonEmpty >= 3 && hit >= nonEmpty * 0.8) return c;
  }
  return -1;
}

// 成績シートを1回だけ読んで、見出し・値・打撃/投手の境界を覚えておく
var _seisekiRankCache = {};
function seisekiRankSource(sheet) {
  if (!sheet) return null;
  const key = sheet.getParent().getId() + "/" + sheet.getName();
  if (_seisekiRankCache[key]) return _seisekiRankCache[key];
  const range = sheet.getDataRange();
  const values = range.getValues();
  if (!values.length) return null;
  const split = seisekiSplitCol(values);
  _seisekiRankCache[key] = {
    values: values,                      // 並べ替え用の生の数値
    display: range.getDisplayValues(),   // 表示はスプシの書式をそのまま使う
    headers: values[0],
    split: split,
    batTo: (split > 1) ? split - 1 : values[0].length - 1
  };
  return _seisekiRankCache[key];
}

// 見出しからランキング種目を作る（打撃= 1〜batTo列、投手= split+1〜末尾）
function sheetRankDefs(src, isBat) {
  if (!src) return [];
  if (!isBat && src.split < 1) return [];
  const from = isBat ? 1 : src.split + 1;
  const to = isBat ? src.batTo : src.headers.length - 1;
  const defs = [], seen = {};
  for (let c = from; c <= to; c++) {
    const label = String(src.headers[c] || "").trim();
    if (!label) continue;
    // 同じ見出しが2つある場合に区別できるよう、2つ目以降は列番号を付ける
    const id = seen[label] ? (label + "#" + c) : label;
    seen[label] = 1;
    defs.push({
      id: "c:" + id, col: c, label: label, sheetCol: true,
      rate: isRateLabel(label), asc: !!STAT_ASC[label]
    });
  }
  return defs;
}

// 出場したかの判定に使う列（打者=出場、投手=登坂。無ければ打席／投球回）。-1 なら判定しない
function appearColOf_(src, isBat) {
  const from = isBat ? 1 : src.split + 1;
  const to = isBat ? src.batTo : src.headers.length - 1;
  const want = isBat ? ["出場"] : ["登坂", "登板"];
  for (let c = from; c <= to; c++) {
    if (want.indexOf(String(src.headers[c] || "").trim()) >= 0) return c;
  }
  return qualColOf(src, isBat);
}

// 規定打席／規定投球回の判定に使う列
function qualColOf(src, isBat) {
  const from = isBat ? 1 : src.split + 1;
  const to = isBat ? src.batTo : src.headers.length - 1;
  const want = isBat ? "打席" : "投球回";
  for (let c = from; c <= to; c++) {
    if (String(src.headers[c] || "").trim() === want) return c;
  }
  return -1;
}

// 期間タブ用: 存在する月間経過シートを列挙（[{sheet, label}]。先頭は全期間）
const CAREER_PERIOD = "__career__";     // 全シーズン合算（成績ページの期間セレクタ用）
const STATSONLY_PERIOD = "__statsonly__"; // 成績のみの年度（試合データ無し）
// 期間セレクタ（シーズンと期間を1つにまとめた選択肢）。上から順に:
//   今シーズン通算 → 今シーズンn月 → 全シーズン通算 → 過去シーズン（各シーズン通算のみ）
// 値: "" = 今シーズン通算 / 月間シート名 / CAREER_PERIOD / "s:<シーズンID>"
var _periodOptsMemo = null;   // 書き出し中だけ使う
function periodOptions() {
  if (_rowsMemo && _periodOptsMemo) return _periodOptsMemo;
  const out = periodOptionsRaw_();
  if (_rowsMemo) _periodOptsMemo = out;
  return out;
}
function periodOptionsRaw_() {
  const out = [{ value: "", label: "今シーズン通算" }];
  // 今シーズンの月間（現行スプレッドシートから）
  bookById(currentSeasonId()).getSheets().forEach(function (s) {
    const n = s.getName();
    const m = n.match(/^(\d+(?:-\d+)?)月月間試合経過$/) || n.match(/^(\d+(?:-\d+)?)月試合経過$/);
    if (m) out.push({ value: n, label: "今シーズン " + m[1] + "月" });
  });
  if (seasonList().length >= 2) {
    out.push({ value: CAREER_PERIOD, label: "全シーズン通算" });
    // 試合データを持つ過去シーズン
    playableSeasons().forEach(function (s) {
      if (!s.current) out.push({ value: "s:" + s.id, label: s.label });
    });
    // 成績のみの年度（試合データ無し）。成績は見られるが試合一覧には出ない
    seasonList().forEach(function (s) {
      if (s.statsSheet) out.push({ value: "so:" + s.id, label: s.label });
    });
  }
  return out;
}

// 統一期間の値を {seasonId, sheet, statsOnly} に解く
/**
 * その期間の活動日数。分からないときは null。
 *
 * 日付シート（1試合1枚）の名前は "YYYY-MM-DD..." なので、名前の先頭10文字を
 * 重複なく数えれば活動日数になる。同じ日に2試合あってもシートは2枚だが日付は
 * 同じなので1日と数えられる。シート名だけで済むので全試合経過は読まない。
 */
function activeDaysOf(rp) {
  try {
    // 成績表しかない年度は試合の日付が分からない。通算は規定を固定値にしているので数えない
    if (!rp || rp.statsOnly || rp.sheet === CAREER_PERIOD) return null;
    const mm = /^(\d+)月試合経過$/.exec(String(rp.sheet || ""));
    const month = mm ? +mm[1] : 0;   // 月間の期間なら、その月の日付だけ数える
    const days = {};
    gameSheetNames().forEach(function (n) {
      const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(n);
      if (!m) return;
      if (month && +m[2] !== month) return;
      days[m[0]] = 1;
    });
    return Object.keys(days).length;
  } catch (e) { return null; }
}

/** サークルの決まりでの規定打席・規定投球回。活動日が分からなければ null */
function kiteiOf(rp) {
  const days = activeDaysOf(rp);
  if (!days) return null;
  return { days: days, pa: days * PA_PER_DAY, ip: days * IP_PER_DAY };
}

/** 規定の案内（成績ページの一番下に出す） */
function kiteiBoxHtml(rp) {
  const k = kiteiOf(rp);
  if (!k) return "";
  return '<div class="card" style="line-height:1.8">' +
    '<b>この期間の規定</b><br>' +
    '規定打席 <b>' + k.pa.toFixed(1) + '</b> 打席' +
    '<span class="sub">（活動日×' + PA_PER_DAY + '）</span><br>' +
    '規定投球回 <b>' + k.ip + '</b> 回' +
    '<span class="sub">（活動日×' + IP_PER_DAY + '）</span><br>' +
    '<span class="sub">同じ日に2試合あっても1日と数えます</span>' +
    '</div>';
}

function resolvePeriodValue(pv) {
  const v = String(pv || "");
  if (v.indexOf("so:") === 0) return { seasonId: v.slice(3), sheet: STATSONLY_PERIOD, statsOnly: true };
  if (v.indexOf("s:") === 0) return { seasonId: v.slice(2), sheet: ALL_GAMES };
  if (v === CAREER_PERIOD) return { seasonId: "", sheet: CAREER_PERIOD };
  if (v && v !== ALL_GAMES) return { seasonId: "", sheet: v }; // 今シーズンの月間
  return { seasonId: "", sheet: ALL_GAMES };
}

// 成績のみの年度の集計データ（指定シーズンの成績表を読む）
function statsOnlyDataOf(seasonId) {
  const s = seasonList().filter(function (x) { return x.id === seasonId && x.statsSheet; })[0];
  if (!s) return { bat: {}, pit: {} };
  return statsOnlySeasonData(bookById(s.id), s.statsSheet);
}
// 成績のみの年度の成績シート本体（選手ページで全項目を出すのに使う）
function statsOnlySheetOf(seasonId) {
  const s = seasonList().filter(function (x) { return x.id === seasonId && x.statsSheet; })[0];
  if (!s) return null;
  return bookById(s.id).getSheetByName(s.statsSheet);
}

// 期間パラメータに過去シーズンが指定されていれば、そのシーズンに切り替える（stats/player用）
function applyPeriodSeason(pv) {
  const r = resolvePeriodValue(pv);
  if (r.seasonId && playableSeasons().some(function (s) { return s.id === r.seasonId && !s.current; })) {
    _seasonId = r.seasonId;
  }
}

// 統一期間セレクタのHTML。現在の選択値を自動判定する
function periodSelectHtml(currentPeriodValue) {
  const opts = periodOptions();
  let cur = String(currentPeriodValue || "");
  // 過去シーズン閲覧中で期間指定が無いときは、そのシーズンを選択状態にする
  if (_seasonId && cur.indexOf("s:") !== 0 && (cur === "" || cur === ALL_GAMES)) cur = "s:" + _seasonId;
  if (cur === ALL_GAMES) cur = "";
  if (!opts.some(function (o) { return o.value === cur; })) cur = "";
  return '<select name="period" onchange="this.form.submit()">' +
    opts.map(function (o) {
      return '<option value="' + esc(o.value) + '"' + (o.value === cur ? ' selected' : '') + '>' +
        esc(o.label) + '</option>';
    }).join('') + '</select>';
}

// 通算: 全シーズンの「全試合経過」を1回だけ読んで、行・打者・投手をまとめて返す。
// 「通算」を選んだときにしか呼ばれないので、普段の表示は現行シーズンだけで軽いまま。
// 試合データが無く成績表だけ残っている年度（2022など）を、通算用のデータに変換する。
// 列は見出し名で探すので、多少レイアウトが違っても拾える。
function statsOnlySeasonData(book, sheetName) {
  const bat = {}, pit = {};
  const sh = book.getSheetByName(sheetName);
  if (!sh || sh.getLastRow() < 2) return { bat: bat, pit: pit };
  const v = sh.getDataRange().getValues();
  const hdr = (v[0] || []).map(function (x) { return stripSpace(x); });
  function col(label) {
    for (let i = 0; i < hdr.length; i++) if (hdr[i] === label) return i;
    return -1;
  }
  const c = {
    g: col("出場"), app: col("登坂"), gs: col("先発"), phr: col("被本塁打"),
    pa: col("打席"), ab: col("打数"), h: col("安打"), hr: col("本塁打"), tb: col("塁打"),
    rbi: col("打点"), bb: col("四球"), so: col("三振"), d2: col("二塁打"), d3: col("三塁打"),
    hbp: col("死球"), sf: col("犠飛"),
    ip: col("投球回"), ph: col("被安打"), pbb: col("与四球"), k: col("奪三振"),
    er: col("自責点"), runs: col("失点"), np: col("投球数"),
    w: col("勝"), l: col("敗"), hld: col("ホールド"), sv: col("セーブ")
  };
  function n(row, i) { return i >= 0 ? (+row[i] || 0) : 0; }
  for (let r = 1; r < v.length; r++) {
    const nm = normName(v[r][0]);
    if (!nm || nm === "平均" || nm === "合計") continue;
    const pa = n(v[r], c.pa), ab = n(v[r], c.ab);
    if (pa || ab) {
      bat[nm] = {
        g: n(v[r], c.g),
        pa: pa, ab: ab, h: n(v[r], c.h), d2: n(v[r], c.d2), d3: n(v[r], c.d3),
        hr: n(v[r], c.hr), tb: n(v[r], c.tb), bb: n(v[r], c.bb), hbp: n(v[r], c.hbp),
        sf: n(v[r], c.sf), so: n(v[r], c.so), rbi: n(v[r], c.rbi), rab: 0, rh: 0
      };
    }
    const ip = c.ip >= 0 ? (+v[r][c.ip] || 0) : 0;
    const outs = Math.round(ip * 3); // 投球回は小数（20.333=20回1/3）なので3倍してアウト数に
    const w = n(v[r], c.w), l = n(v[r], c.l), hld = n(v[r], c.hld), sv = n(v[r], c.sv);
    if (outs || w || l || hld || sv) {
      pit[nm] = {
        app: n(v[r], c.app), gs: n(v[r], c.gs), hr: n(v[r], c.phr),
        outs: outs, np: n(v[r], c.np), ab: 0, h: n(v[r], c.ph), k: n(v[r], c.k),
        bb: n(v[r], c.pbb), hbp: 0, runs: n(v[r], c.runs), er: n(v[r], c.er),
        w: w, l: l, hld: hld, sv: sv
      };
    }
  }
  return { bat: bat, pit: pit };
}

// ================= 全シーズン通算（成績シートと同じ式で計算する） =================
//
// 全シーズン通算には成績シートが無いので、各シーズンの試合記録（2023年〜）と、
// 成績表しか残っていない年度（2022年度）を合算して作る。
//
// 2022年度の表にある項目（出場・打席・打数・安打・本塁打・塁打・打点・四球・三振／
// 登坂・先発・勝敗・H・S・投球回・被安打・被本塁打・与四球・奪三振・自責点）だけで
// 計算できる種目は、2022年度も含めて合算する（src: "all"）。
// それ以外の項目が要る種目は、2023年以降の試合記録だけから計算する（src: "rec"）。
// 分子と分母で集計する年度がずれると値が狂う（たとえば失点率を2022年度の投球回込み・
// 2022年度の失点抜きで割ると低く出る）ため、種目ごとにどちらか一方に揃える。
//
// 式は各シーズンの成績シートに合わせてある。ただし次の点は成績シートと違う:
//  ・FIP・RSAA・PR は、成績シートでは参照先のセルがずれている（別の選手の値や空セルを
//    見ている）ので、本来の式（リーグ全体の防御率・失点率を基準）で計算する
//  ・打者の中・右中間・右打球率は、成績シートでは左・左中間と同じ値を数えているので、
//    投手側と同じ 3・4・5 で数える
//  ・リーグ平均（wOBA・防御率・失点率）は、選手ごとの値の単純平均ではなく、
//    打席・投球回で重み付けした全体の値を使う（打席の少ない選手に引っぱられないように）

/** 試合記録の結果が「打数」に入るか（成績シートの打数の式と同じ除外） */
function isCareerAtBat_(res) {
  return !(res === "四球" || res === "死球" || res === "犠飛" || res === "犠打" ||
    res === "スクイズ" || res === "打撃妨害" || res === "妨害");
}
/** 得点圏（二塁か三塁に走者）。成績シートは「*二*・一三塁・三塁・満塁」で数えている */
function isRisp_(bases) {
  const b = String(bases || "");
  return /[二三]/.test(b) || b === "満塁";
}

function newRecBat_() {
  return { g: 0, pa: 0, ab: 0, h: 0, s1: 0, d2: 0, d3: 0, hr: 0, tb: 0, rbi: 0, runs: 0,
    sbunt: 0, sh: 0, b3f: 0, sq: 0, sqf: 0, sf: 0, kl: 0, ks: 0, so: 0, bb: 0, hbp: 0,
    roe: 0, gdp: 0, np: 0, rab: 0, rh: 0, bt: 0, go: 0, ld: 0, fb: 0, dn: 0, dir: [0, 0, 0, 0, 0, 0, 0] };
}
function newRecPit_() {
  return { app: 0, gs: 0, w: 0, l: 0, hld: 0, sv: 0, outs: 0, bf: 0, runs: 0, er: 0,
    k: 0, kl: 0, ks: 0, bb: 0, hbp: 0, sac: 0, go: 0, ifb: 0, ofb: 0, ld: 0,
    h: 0, s1: 0, d2: 0, d3: 0, hr: 0, roe: 0, np: 0, ab: 0, rab: 0, rh: 0,
    bt: 0, gob: 0, ldb: 0, fbb: 0, dn: 0, dir: [0, 0, 0, 0, 0, 0, 0] };
}

/**
 * 1シーズンの試合記録から、成績シートと同じ数え方で集計する。
 * rows は rowsOf の結果（打球方向 dir・打球性質 btype を含む）。
 * 出場・登坂・先発・勝敗・H・S・失点・自責は、全試合経過の右側の「出場者・投手成績」欄から数える
 */
function recStatsFrom_(rows, blockSheet, book) {
  const bat = {}, pit = {};
  function B(nm) { return bat[nm] || (bat[nm] = newRecBat_()); }
  function P(nm) { return pit[nm] || (pit[nm] = newRecPit_()); }
  rows.forEach(function (r) {
    const res = r.result, tb = r.tbases, risp = isRisp_(r.bases);
    const dir = String(r.dir === undefined || r.dir === null ? "" : r.dir).trim();
    const bt = String(r.btype || "").trim();
    const d = /^[0-6]$/.test(dir) ? +dir : -1;
    if (r.batter) {
      const b = B(r.batter);
      b.pa++;
      const ab = isCareerAtBat_(res);
      if (ab) { b.ab++; if (risp) b.rab++; }
      if (tb >= 1) { b.h++; if (risp) b.rh++; }
      if (tb === 1) b.s1++; else if (tb === 2) b.d2++; else if (tb === 3) b.d3++; else if (tb === 4) b.hr++;
      if (tb >= 1 && tb <= 4) b.tb += tb;
      if (res !== "併殺") { b.rbi += r.rbi; b.runs += r.runs; }
      if (res === "生犠打") b.sbunt++;
      else if (res === "犠打") b.sh++;
      else if (res === "3犠打失敗") { b.b3f++; b.so++; }   // スリーバント失敗は三振に数える
      else if (res === "スクイズ") b.sq++;
      else if (res === "スク失敗") b.sqf++;
      else if (res === "犠飛") b.sf++;
      else if (res === "見三振") { b.kl++; b.so++; }
      else if (res === "空三振") { b.ks++; b.so++; }
      else if (res === "四球") b.bb++;
      else if (res === "死球") b.hbp++;
      else if (res === "失策") b.roe++;
      else if (res === "併殺") b.gdp++;
      b.np += r.pitches;
      if (bt) { b.bt++; if (bt === "ゴロ") b.go++; else if (bt === "ライナー") b.ld++; else if (bt === "フライ") b.fb++; }
      if (dir) { b.dn++; if (d >= 0) b.dir[d]++; }
    }
    if (r.pitcher) {
      const p = P(r.pitcher);
      p.bf++;
      p.outs += outsAddedOf(r);
      if (res === "見三振") { p.kl++; p.k++; }
      else if (res === "空三振") { p.ks++; p.k++; }
      else if (res === "3犠打失敗") p.k++;
      else if (res === "四球") p.bb++;
      else if (res === "死球") p.hbp++;
      if (res === "生犠打" || res === "犠打" || res === "スクイズ") p.sac++;
      if (res === "ゴロ") p.go++;
      if (res === "フライ" && d === 0) p.ifb++;
      if ((res === "フライ" && d >= 1 && d <= 5) || res === "犠飛") p.ofb++;
      if (res === "ライナー") p.ld++;
      if (tb >= 1) { p.h++; if (risp) p.rh++; }
      if (tb === 1) p.s1++; else if (tb === 2) p.d2++; else if (tb === 3) p.d3++; else if (tb === 4) p.hr++;
      if (r.errs >= 1 && r.errs <= 4) p.roe++;
      p.np += r.pitches;
      if (isCareerAtBat_(res)) { p.ab++; if (risp) p.rab++; }
      if (bt) { p.bt++; if (bt === "ゴロ") p.gob++; else if (bt === "ライナー") p.ldb++; else if (bt === "フライ") p.fbb++; }
      if (dir) { p.dn++; if (d >= 0) p.dir[d]++; }
    }
  });
  // 出場者・投手成績の欄（新形式は AD〜AL、旧形式は Z〜AH）
  const sh = (book || ss()).getSheetByName(blockSheet);
  if (sh) {
    const PB = layoutOf(book || ss()).pblockName;
    const v = sh.getDataRange().getValues();
    for (let r = 1; r < v.length; r++) {
      if (v[r].length < PB + 8) continue;
      const g = normName(v[r][PB - 1]); if (g) B(g).g++;
      const pn = normName(v[r][PB]);
      if (pn) { const p = P(pn); p.app++; p.runs += +v[r][PB + 1] || 0; p.er += +v[r][PB + 2] || 0; }
      const st = normName(v[r][PB + 3]); if (st) P(st).gs++;
      const w = normName(v[r][PB + 4]); if (w) P(w).w++;
      const l = normName(v[r][PB + 5]); if (l) P(l).l++;
      const hd = normName(v[r][PB + 6]); if (hd) P(hd).hld++;
      const s = normName(v[r][PB + 7]); if (s) P(s).sv++;
    }
  }
  return { bat: bat, pit: pit };
}

// 2022年度の表にもある項目（2022年度も含めて合算する）
const CAREER_COMMON_BAT = ["g", "pa", "ab", "h", "hr", "tb", "rbi", "bb", "so"];
const CAREER_COMMON_PIT = ["app", "gs", "w", "l", "hld", "sv", "outs", "h", "hr", "bb", "k", "er"];

var _careerCache = null;
/**
 * 全シーズン通算の集計。bat[名前] / pit[名前] は 2022年度も含む共通項目を持ち、
 * .r に 2023年以降の試合記録だけの詳しい集計を持つ。lg はリーグ全体の基準値
 */
function careerData() {
  if (_careerCache) return _careerCache;
  const rows = [];
  const bat = {}, pit = {};
  function slotBat(nm) {
    return bat[nm] || (bat[nm] = { g: 0, pa: 0, ab: 0, h: 0, hr: 0, tb: 0, rbi: 0, bb: 0, so: 0, r: newRecBat_() });
  }
  function slotPit(nm) {
    return pit[nm] || (pit[nm] = { app: 0, gs: 0, w: 0, l: 0, hld: 0, sv: 0, outs: 0, h: 0, hr: 0, bb: 0, k: 0, er: 0, r: newRecPit_() });
  }
  function add(dst, src, keys) { keys.forEach(function (k) { dst[k] += src[k] || 0; }); }
  function addRec(dst, src) {
    Object.keys(src).forEach(function (k) {
      if (k === "dir") { for (let i = 0; i < 7; i++) dst.dir[i] += src.dir[i] || 0; }
      else dst[k] += src[k] || 0;
    });
  }
  seasonList().forEach(function (s) {
    const book = bookById(s.id);
    if (s.statsSheet) {
      // 成績のみの年度: 共通項目だけ
      const d = statsOnlySeasonData(book, s.statsSheet);
      Object.keys(d.bat).forEach(function (nm) { add(slotBat(nm), d.bat[nm], CAREER_COMMON_BAT); });
      Object.keys(d.pit).forEach(function (nm) { add(slotPit(nm), d.pit[nm], CAREER_COMMON_PIT); });
      return;
    }
    const r = rowsOf(ALL_GAMES, book); // 各シーズン1回だけ読む
    if (!r.length) return;
    rows.push.apply(rows, r);
    const rec = recStatsFrom_(r, ALL_GAMES, book);
    Object.keys(rec.bat).forEach(function (nm) {
      const a = slotBat(nm);
      add(a, rec.bat[nm], CAREER_COMMON_BAT);
      addRec(a.r, rec.bat[nm]);
    });
    Object.keys(rec.pit).forEach(function (nm) {
      const a = slotPit(nm);
      add(a, rec.pit[nm], CAREER_COMMON_PIT);
      addRec(a.r, rec.pit[nm]);
    });
  });
  _careerCache = { rows: rows, bat: bat, pit: pit, lg: careerLeague_(bat, pit) };
  return _careerCache;
}
function careerBatData() { return careerData().bat; }
function careerPitData() { return careerData().pit; }

/** wOBA の分子と分母（成績シートの係数） */
function wobaParts_(b) {
  return {
    n: 0.692 * b.bb + 0.73 * b.hbp + 0.966 * b.roe + 0.865 * b.s1 + 1.334 * b.d2 + 1.725 * b.d3 + 2.065 * b.hr,
    d: b.ab + b.bb + b.hbp + b.sf
  };
}
/** tRA の分子と分母（成績シートの係数） */
function traParts_(p) {
  return {
    n: 0.297 * p.bb + 0.327 * p.hbp - 0.108 * p.k + 1.401 * p.hr + 0.036 * p.go - 0.124 * p.ifb + 0.132 * p.ofb + 0.289 * p.ld,
    d: p.k + 0.745 * p.go + 0.304 * p.ld + 0.994 * p.ifb + 0.675 * p.ofb
  };
}

/** リーグ全体の基準値（2023年以降の試合記録、打席・投球回で重み付け） */
function careerLeague_(bat, pit) {
  let wn = 0, wd = 0, runs = 0, pa = 0;
  Object.keys(bat).forEach(function (nm) {
    const b = bat[nm].r, w = wobaParts_(b);
    wn += w.n; wd += w.d; runs += b.runs; pa += b.pa;
  });
  let outs = 0, er = 0, pr = 0, hr = 0, bb = 0, hbp = 0, k = 0, tn = 0, td = 0;
  Object.keys(pit).forEach(function (nm) {
    const p = pit[nm].r, t = traParts_(p);
    outs += p.outs; er += p.er; pr += p.runs; hr += p.hr; bb += p.bb; hbp += p.hbp; k += p.k;
    tn += t.n; td += t.d;
  });
  const ip = outs / 3;
  const lg = {
    woba: wd ? wn / wd : null,
    rpa: pa ? runs / pa : null,          // 打席あたりの得点
    era: ip ? er * 9 / ip : null,
    ra: ip ? pr * 9 / ip : null
  };
  lg.fipC = (ip && lg.era !== null) ? lg.era - (13 * hr + 3 * (bb + hbp) - 2 * k) / ip : null;
  lg.traC = (td && lg.ra !== null) ? lg.ra - tn / td * 27 : null;
  return lg;
}

function c3(x) { return x.toFixed(3); }   // 0.345（シーズンの成績シートと同じ見せ方）
function c2(x) { return x.toFixed(2); }
function c1(x) { return x.toFixed(1); }
function div_(a, b) { return b ? a / b : null; }

/**
 * 全シーズン通算の種目。並びと名前は成績シートの見出しと同じ。
 * id も成績シートの種目と同じにしてあるので、期間を全シーズン通算に切り替えても
 * 選んでいた種目がそのまま出る。val は (集計, リーグ基準値) から値を返す
 */
function careerDef_(label, src, val, fmt) {
  return { id: "c:" + label, label: label.replace(/\n.*/, ""), src: src, val: val, fmt: fmt,
           rate: isRateLabel(label), asc: !!STAT_ASC[label.replace(/\n.*/, "")] };
}
function dirRate_(i) { return function (x) { return div_(x.dir[i], x.dn); }; }

const CAREER_BAT = [
  careerDef_("出場", "all", x => x.g),
  careerDef_("打席", "all", x => x.pa),
  careerDef_("打数", "all", x => x.ab),
  careerDef_("安打", "all", x => x.h),
  careerDef_("単打", "rec", x => x.s1),
  careerDef_("二塁打", "rec", x => x.d2),
  careerDef_("三塁打", "rec", x => x.d3),
  careerDef_("本塁打", "all", x => x.hr),
  careerDef_("打点", "all", x => x.rbi),
  careerDef_("得点\n※※", "rec", x => x.runs),
  careerDef_("生犠打", "rec", x => x.sbunt),
  careerDef_("犠打", "rec", x => x.sh),
  careerDef_("3バント失敗", "rec", x => x.b3f),
  careerDef_("スクイズ", "rec", x => x.sq),
  careerDef_("スクイズ失敗", "rec", x => x.sqf),
  careerDef_("犠飛", "rec", x => x.sf),
  careerDef_("三振", "all", x => x.so),
  careerDef_("見三振", "rec", x => x.kl),
  careerDef_("空三振", "rec", x => x.ks),
  careerDef_("四球", "all", x => x.bb),
  careerDef_("死球", "rec", x => x.hbp),
  careerDef_("失策出塁", "rec", x => x.roe),
  careerDef_("併殺", "rec", x => x.gdp),
  careerDef_("塁打", "all", x => x.tb),
  careerDef_("打率", "all", x => div_(x.h, x.ab), c3),
  careerDef_("出塁率", "rec", x => div_(x.h + x.bb + x.hbp, x.ab + x.bb + x.hbp + x.sf), c3),
  careerDef_("長打率", "all", x => div_(x.tb, x.ab), c3),
  careerDef_("純粋長打率", "all", x => x.ab ? (x.tb - x.h) / x.ab : null, c3),
  careerDef_("OPS", "rec", x => {
    const ob = x.ab + x.bb + x.hbp + x.sf;
    return (ob && x.ab) ? (x.h + x.bb + x.hbp) / ob + x.tb / x.ab : null;
  }, c3),
  careerDef_("本塁打率", "all", x => div_(x.ab, x.hr), c1),
  careerDef_("スクイズ成功率", "rec", x => div_(x.sq, x.sq + x.b3f + x.sqf), c3),
  careerDef_("得点圏打数", "rec", x => x.rab),
  careerDef_("得点圏安打", "rec", x => x.rh),
  careerDef_("得点圏打率", "rec", x => div_(x.rh, x.rab), c3),
  careerDef_("四球率", "all", x => div_(x.bb, x.pa), c3),
  careerDef_("死球率", "rec", x => div_(x.hbp, x.pa), c3),
  careerDef_("三振率", "all", x => div_(x.so, x.pa), c3),
  careerDef_("BB/K", "all", x => div_(x.bb, x.so), c2),
  careerDef_("P/PA", "rec", x => div_(x.np, x.pa), c2),
  careerDef_("BABIP", "rec", x => div_(x.h - x.hr, x.ab - x.so - x.hr + x.sf), c3),
  careerDef_("wOBA", "rec", x => { const w = wobaParts_(x); return div_(w.n, w.d); }, c3),
  careerDef_("wRAA", "rec", (x, lg) => {
    const w = wobaParts_(x);
    return (w.d && lg.woba !== null) ? (w.n / w.d - lg.woba) / 1.24 * x.pa : null;
  }, c3),
  careerDef_("wRC", "rec", (x, lg) => {
    const w = wobaParts_(x);
    return (w.d && lg.woba !== null && lg.rpa !== null) ? ((w.n / w.d - lg.woba) / 1.24 + lg.rpa) * x.pa : null;
  }, c3),
  careerDef_("wRC+", "rec", (x, lg) => {
    const w = wobaParts_(x);
    if (!w.d || !x.pa || lg.woba === null || !lg.rpa) return null;
    return ((w.n / w.d - lg.woba) / 1.24 + lg.rpa) / lg.rpa * 100;
  }, c1),
  careerDef_("ゴロ打球率", "rec", x => div_(x.go, x.bt), c3),
  careerDef_("ライナー打球率", "rec", x => div_(x.ld, x.bt), c3),
  careerDef_("フライ打球率", "rec", x => div_(x.fb, x.bt), c3),
  careerDef_("左打球率", "rec", dirRate_(1), c3),
  careerDef_("左中間打球率", "rec", dirRate_(2), c3),
  careerDef_("中打球率", "rec", dirRate_(3), c3),
  careerDef_("右中間打球率", "rec", dirRate_(4), c3),
  careerDef_("右打球率", "rec", dirRate_(5), c3),
  careerDef_("投打球率", "rec", dirRate_(0), c3),
  careerDef_("邪打球率", "rec", dirRate_(6), c3)
];

function ip_(x) { return x.outs / 3; }
const CAREER_PIT = [
  careerDef_("登坂", "all", x => x.app),
  careerDef_("先発", "all", x => x.gs),
  careerDef_("救援", "all", x => x.app - x.gs),
  careerDef_("勝", "all", x => x.w),
  careerDef_("敗", "all", x => x.l),
  careerDef_("勝率", "all", x => div_(x.w, x.w + x.l), c3),
  careerDef_("ホールド", "all", x => x.hld),
  careerDef_("セーブ", "all", x => x.sv),
  careerDef_("投球回", "all", x => ip_(x), x => ipStr(Math.round(x * 3))),
  careerDef_("打者数", "rec", x => x.bf),
  careerDef_("失点", "rec", x => x.runs),
  careerDef_("自責点", "all", x => x.er),
  careerDef_("奪三振", "all", x => x.k),
  careerDef_("見三振", "rec", x => x.kl),
  careerDef_("空三振", "rec", x => x.ks),
  careerDef_("与四球", "all", x => x.bb),
  careerDef_("与死球", "rec", x => x.hbp),
  careerDef_("被犠打", "rec", x => x.sac),
  careerDef_("奪ゴロ", "rec", x => x.go),
  careerDef_("内野フライ", "rec", x => x.ifb),
  careerDef_("外野フライ", "rec", x => x.ofb),
  careerDef_("奪ライナー", "rec", x => x.ld),
  careerDef_("被安打", "all", x => x.h),
  careerDef_("被単打", "rec", x => x.s1),
  careerDef_("被二塁打", "rec", x => x.d2),
  careerDef_("被三塁打", "rec", x => x.d3),
  careerDef_("被本塁打", "all", x => x.hr),
  careerDef_("許失出塁", "rec", x => x.roe),
  careerDef_("投球数", "rec", x => x.np),
  careerDef_("防御率", "all", x => x.outs ? x.er * 27 / x.outs : null, c2),
  careerDef_("失点率", "rec", x => x.outs ? x.runs * 27 / x.outs : null, c2),
  careerDef_("FIP", "rec", (x, lg) => (x.outs && lg.fipC !== null)
    ? (13 * x.hr + 3 * (x.bb + x.hbp) - 2 * x.k) / ip_(x) + lg.fipC : null, c2),
  careerDef_("tRA", "rec", (x, lg) => {
    const t = traParts_(x);
    return (t.d && lg.traC !== null) ? t.n / t.d * 27 + lg.traC : null;
  }, c2),
  careerDef_("RSAA", "rec", (x, lg) => (x.outs && lg.ra !== null)
    ? (lg.ra - x.runs * 27 / x.outs) * ip_(x) / 9 : null, c2),
  careerDef_("PR", "rec", (x, lg) => (x.outs && lg.era !== null)
    ? (lg.era - x.er * 27 / x.outs) * ip_(x) / 9 : null, c2),
  careerDef_("WRIP", "all", x => x.outs ? (x.bb + x.hr) / ip_(x) : null, c2),
  careerDef_("WHIP", "all", x => x.outs ? (x.bb + x.h) / ip_(x) : null, c2),
  careerDef_("LOB%", "rec", x => div_(x.h + x.bb + x.hbp - x.runs, x.h + x.bb + x.hbp - 1.4 * x.hr), c2),
  careerDef_("HR/9", "all", x => x.outs ? x.hr * 27 / x.outs : null, c2),
  careerDef_("BB/9", "all", x => x.outs ? x.bb * 27 / x.outs : null, c2),
  careerDef_("K/9", "all", x => x.outs ? x.k * 27 / x.outs : null, c2),
  careerDef_("K/BB", "all", x => div_(x.k, x.bb), c2),
  careerDef_("BABIP", "rec", x => div_(x.h - x.hr, x.bf - x.bb - x.hbp - x.k - x.hr), c3),
  careerDef_("被打数", "rec", x => x.ab),
  careerDef_("被OPS", "rec", x => {
    const ob = x.ab + x.bb + x.hbp + x.sac;
    return (ob && x.ab) ? (x.h + x.bb + x.hbp) / ob + (x.s1 + 2 * x.d2 + 3 * x.d3 + 4 * x.hr) / x.ab : null;
  }, c3),
  careerDef_("得点圏被打数", "rec", x => x.rab),
  careerDef_("得点圏被安打", "rec", x => x.rh),
  careerDef_("得点圏被打率", "rec", x => div_(x.rh, x.rab), c3),
  careerDef_("被打率", "rec", x => div_(x.h, x.ab), c3),
  // 成績シートの式どおり、分母に被犠打を入れている
  careerDef_("被出塁率", "rec", x => div_(x.h + x.bb + x.hbp, x.ab + x.bb + x.hbp + x.sac), c3),
  careerDef_("被長打率", "rec", x => div_(x.s1 + 2 * x.d2 + 3 * x.d3 + 4 * x.hr, x.ab), c3),
  careerDef_("P/PA", "rec", x => div_(x.np, x.bf), c2),
  careerDef_("ゴロ打球率", "rec", x => div_(x.gob, x.bt), c3),
  careerDef_("ライナー打球率", "rec", x => div_(x.ldb, x.bt), c3),
  careerDef_("フライ打球率", "rec", x => div_(x.fbb, x.bt), c3),
  careerDef_("左打球率", "rec", dirRate_(1), c3),
  careerDef_("左中打球率", "rec", dirRate_(2), c3),
  careerDef_("中打球率", "rec", dirRate_(3), c3),
  careerDef_("右中打球率", "rec", dirRate_(4), c3),
  careerDef_("右打球率", "rec", dirRate_(5), c3),
  careerDef_("投打球率", "rec", dirRate_(0), c3),
  careerDef_("邪打球率", "rec", dirRate_(6), c3)
];

/** 種目の集計元（2022年度込みの共通項目か、2023年以降の試合記録か） */
function careerSrc_(def, d) { return d ? (def.src === "rec" ? d.r : d) : null; }
const CAREER_REC_NOTE = "この種目は2022年度の成績表に無い項目を使うため、2023年以降の試合記録から集計しています";

// ---------------- 選手個人ページ ----------------

// 選手名を個人ページへのリンクにする（rawモードでは url が除去され相対リンクになる）
function plink(url, name, short) {
  if (!name) return "";
  // リンク先は正式名、表示はフルネーム（登録があれば）。short なら正式名（苗字）のまま出す
  return '<a target="_top" href="' + url + '?view=player&name=' +
    encodeURIComponent(name) + seasonQ() + '">' + esc(short ? name : displayName(name)) + '</a>';
}

// 全試合経過の行を試合ごとに分割（イニングが戻る＝次の試合、日付が変わる＝次の試合）
function splitGames(rows) {
  const games = [];
  let cur = null, prev = null;
  rows.forEach(function (r) {
    if (!prev || r.date !== prev.date || r.inning < prev.inning) { cur = []; games.push(cur); }
    cur.push(r); prev = r;
  });
  return games;
}

// 経過シート名に対応する成績シート（〜成績。A1に集計元の経過シート名が入っている）を返す
// 成績シートのA1 → シート名の対応表。シートを1枚ずつ開くと遅いのでブック単位で覚えておく
var _seisekiMapCache = {};
function seisekiMapOf(book) {
  const b = book || ss();
  const id = b.getId();
  if (_seisekiMapCache[id]) return _seisekiMapCache[id];
  const map = {};
  sheetNamesOf(b).forEach(function (n) {
    if (!/成績$/.test(n)) return;
    try {
      const a1 = String(b.getSheetByName(n).getRange("A1").getValue());
      if (a1 && !map[a1]) map[a1] = n;
    } catch (e) {}
  });
  _seisekiMapCache[id] = map;
  return map;
}

function seisekiSheetFor(keikaName) {
  const book = ss();
  // 現行: 成績シートのA1に集計元の経過シート名が入っている
  const hit = seisekiMapOf(book)[keikaName];
  if (hit) return book.getSheetByName(hit);
  // 過去シーズン: A1が一致しない。全期間なら「全指標」または「シーズン通算成績」を使う
  if (keikaName === ALL_GAMES) {
    const names = sheetNamesOf(book);
    if (names.indexOf("全指標") >= 0) return book.getSheetByName("全指標");
    if (names.indexOf("シーズン通算成績") >= 0) return book.getSheetByName("シーズン通算成績");
  }
  return null;
}

// 成績シートの数値を見やすく整える（整数はそのまま、小数は3桁に丸める）
function fmtStat(v) {
  if (v === "" || v === null || v === undefined) return "-";
  if (typeof v === "number") {
    if (!isFinite(v)) return "∞";
    if (Math.round(v) === v) return String(v);
    return String(Math.round(v * 1000) / 1000);
  }
  return String(v);
}

// 成績シートの1行から、列 from〜to を「項目 / 値」表にする（見出しが空の列は飛ばす）
function seisekiTable(headers, row, from, to) {
  let t = '<div class="tbl"><table class="st"><tr><th class="name">項目</th><th>値</th></tr>';
  let any = false;
  for (let c = from; c <= to; c++) {
    const label = String(headers[c] || "").trim();
    if (!label) continue;
    any = true;
    t += '<tr><td class="name">' + esc(label) + '</td><td><b>' + esc(fmtStat(row[c])) + '</b></td></tr>';
  }
  return any ? (t + '</table></div>') : '';
}

// 対戦成績（相性）の表。map = { 相手名: {ab,h,hr} }。対戦打数の多い順
function matchupTable(url, map, oppHeader, hrHeader, avgHeader) {
  const arr = Object.keys(map).map(function (k) {
    const o = map[k];
    return { opp: k, ab: o.ab, h: o.h, hr: o.hr };
  }).filter(function (x) { return x.ab > 0 || x.h > 0 || x.hr > 0; });
  if (!arr.length) return '';
  // 打率（安打/打数）の高い順。打数0（四球のみ等）は末尾へ。同率は対戦打数の多い順
  arr.sort(function (a, b) {
    const aa = a.ab ? a.h / a.ab : -1, bb = b.ab ? b.h / b.ab : -1;
    return bb - aa || b.ab - a.ab;
  });
  let t = '<div class="tbl"><table class="st"><tr><th class="name">' + esc(oppHeader) + '</th>' +
    '<th>打数</th><th>安打</th><th>' + esc(hrHeader) + '</th><th>' + esc(avgHeader) + '</th></tr>';
  arr.forEach(function (x) {
    t += '<tr><td class="name">' + plink(url, x.opp) + '</td><td>' + x.ab + '</td><td>' + x.h +
      '</td><td>' + x.hr + '</td><td><b>' + avgStr(x.h, x.ab) + '</b></td></tr>';
  });
  return t + '</table></div>';
}

// 全試合経過の日付セル（Dateオブジェクト等）を "YYYY-MM-DD" に整える
function ymd(dval) {
  if (!dval && dval !== 0) return "";
  const d = (dval instanceof Date) ? dval : new Date(dval);
  if (isNaN(d.getTime())) return String(dval);
  return Utilities.formatDate(d, "Asia/Tokyo", "yyyy-MM-dd");
}

// 日付 → その日の試合シート名（D, D-2, … の順）
function gamesByDate() {
  const map = {};
  gameSheetNames().forEach(function (n) {
    const m = n.match(/^(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/);
    if (!m) return;
    (map[m[1]] = map[m[1]] || []).push({ n: n, k: m[2] ? parseInt(m[2], 10) : 1 });
  });
  Object.keys(map).forEach(function (d) { map[d].sort(function (a, b) { return a.k - b.k; }); });
  return map;
}


/**
 * 全シーズン通算の選手ページの表。成績シートと同じ全種目を、値と順位つきで並べる。
 * 2023年以降の試合記録から集計した種目には＊を付ける
 */
function careerMetricTable_(map, defs, isBat, name, lg) {
  const d = map[name];
  let t = '<div class="tbl"><table class="st"><tr><th class="name">項目</th><th>値</th><th>順位</th></tr>';
  defs.forEach(function (def) {
    const x = careerSrc_(def, d);
    const v = x ? def.val(x, lg) : null;
    const label = esc(def.label) + (def.src === "rec" ? '<span class="sub">＊</span>' : '');
    if (v === null || v === undefined || (typeof v === "number" && !isFinite(v))) {
      t += '<tr><td class="name">' + label + '</td><td>-</td><td>-</td></tr>';
      return;
    }
    const rk = careerRankOf_(map, def, isBat, name, lg);
    const rkStr = rk.rank ? (rk.rank + '位 / ' + rk.total + '人') : (def.rate ? '規定未満' : '-');
    t += '<tr><td class="name">' + label + '</td><td><b>' + esc(def.fmt ? def.fmt(v) : String(v)) +
      '</b></td><td class="sub" style="text-align:center">' + rkStr + '</td></tr>';
  });
  return t + '</table></div>';
}

/** 全シーズン通算での順位（率の種目は通算の規定以上の人の中で）。{rank, total} */
function careerRankOf_(map, def, isBat, name, lg) {
  const arr = [];
  Object.keys(map).forEach(function (nm) {
    const x = careerSrc_(def, map[nm]);
    if (!x) return;
    const q = isBat ? x.pa : x.outs;
    if (!q) return;
    if (def.rate && q < (isBat ? CAREER_MIN_PA : CAREER_MIN_OUTS)) return;
    const v = def.val(x, lg);
    if (v === null || v === undefined || (typeof v === "number" && !isFinite(v))) return;
    arr.push({ nm: nm, v: v });
  });
  arr.sort(function (a, b) { return def.asc ? a.v - b.v : b.v - a.v; });
  let rank = 0, shown = 0, prev = null, mine = null;
  for (let i = 0; i < arr.length; i++) {
    shown++;
    if (prev === null || arr[i].v !== prev) rank = shown;
    prev = arr[i].v;
    if (arr[i].nm === name) mine = rank;
  }
  return { rank: mine, total: arr.length };
}


function renderPlayer(nameRaw, period) {
  const url = siteUrl();
  // 古い表記のリンク（冨高など）で来ても正式名のページを開けるように正規化する
  const name = normName(nameRaw);
  // 期間（統一セレクタ: 今シーズン通算/今シーズンn月/全シーズン通算/過去シーズン）
  const rp = resolvePeriodValue(period);
  const isCareer = rp.sheet === CAREER_PERIOD;
  const isStatsOnly = !!rp.statsOnly;
  // 通算は全シーズンを1回だけ読んで合算。成績のみの年度は試合データが無いので空
  const allRows = isCareer ? careerData().rows : (isStatsOnly ? [] : rowsOf(rp.sheet));
  const games = splitGames(allRows);

  const disp = displayName(name); // タイトルはフルネーム（登録があれば）
  let body = '<div class="top"><a target="_top" href="' + url + '?view=stats' + seasonQ() + '">‹ 成績一覧へ</a></div>' +
    '<h1>' + esc(disp) + '</h1>' +
    '<form method="get" action="' + url + '" target="_top" class="selrow">' +
    '<input type="hidden" name="view" value="player">' +
    '<input type="hidden" name="name" value="' + esc(name) + '">' +
    periodSelectHtml(period) + '</form>';

  // 通算は成績シートが存在しないので、全シーズン合算した基本成績を計算して出す
  let found = false;
  if (isCareer) {
    const cd = careerData();
    const cb = cd.bat, cp = cd.pit;
    if (cb[name] && cb[name].pa) {
      found = true;
      body += '<h2>打撃成績（全シーズン通算）</h2>' + careerMetricTable_(cb, CAREER_BAT, true, name, cd.lg);
    }
    const p = cp[name];
    if (p && (p.outs > 0 || p.app || p.w || p.l || p.hld || p.sv)) {
      found = true;
      body += '<h2>投手成績（全シーズン通算）</h2>' + careerMetricTable_(cp, CAREER_PIT, false, name, cd.lg);
    }
    if (found) body += '<p class="sub">※ ＊の種目は2022年度の成績表に無い項目を使うため、2023年以降の試合記録から集計しています</p>';
    if (!found) {
      body += '<p class="sub">通算データにこの選手の記録が見つかりませんでした。</p>';
    }
  }

  // 全指標: 期間に対応する成績シートの該当行を、列見出しつきでそのまま表示する
  const seiseki = isCareer ? null
    : (isStatsOnly ? statsOnlySheetOf(rp.seasonId) : seisekiSheetFor(rp.sheet));
  if (seiseki) {
    // 成績シートは同じ実行の中では1回だけ読む（書き出しで選手ページを何十枚も作るとき、
    // 1枚ごとに116列の表を読み直していた）
    const src0 = seisekiRankSource(seiseki);
    const sv = src0 ? src0.values : seiseki.getDataRange().getValues();
    const headers = sv[0];
    let prow = null;
    // 成績シート側もフルネーム等の表記ゆれがあるので正規化して突き合わせる
    for (let r = 1; r < sv.length; r++) {
      if (normName(sv[r][0]) === name) { prow = sv[r]; break; }
    }
    if (prow) {
      found = true;
      // 投手ブロックの名前列（col0以外で値が選手名と一致する最初の列）を打撃/投手の境界にする
      let j = -1;
      for (let c = 1; c < prow.length; c++) {
        if (normName(prow[c]) === name) { j = c; break; }
      }
      const batTo = (j > 1) ? j - 1 : prow.length - 1;
      // 名前が2度出ないシート（打撃と投手が1行に並ぶ形式）は分割せず一覧で出す
      body += '<h2>' + (j >= 0 ? '打撃成績（全指標）' : '成績（全指標）') + '</h2>' +
        seisekiTable(headers, prow, 1, batTo);
      if (j >= 0 && j + 1 < prow.length) {
        body += '<h2>投手成績（全指標）</h2>' + seisekiTable(headers, prow, j + 1, prow.length - 1);
      }
    }
  }
  if (!found && !isCareer) {
    body += '<p class="sub">この期間の成績にこの選手の行が見つかりませんでした' +
      (isStatsOnly ? '（この年度は未在籍の可能性）。' : '（集計対象外の助っ人などの可能性）。下に出場した試合のみ表示します。') +
      '</p>';
  }

  // 対戦成績（相性）: 全試合経過は1打席ごとに打者・投手が入っているので head-to-head を集計できる
  const batVs = {}, pitVs = {};
  allRows.forEach(function (r) {
    if (r.batter === name && r.pitcher) {
      const o = batVs[r.pitcher] || (batVs[r.pitcher] = { ab: 0, h: 0, hr: 0 });
      if (isAtBatResult(r.result)) o.ab++;
      if (isHitResult(r.result)) o.h++;
      if (r.result === "4塁打") o.hr++;
    }
    if (r.pitcher === name && r.batter) {
      const o = pitVs[r.batter] || (pitVs[r.batter] = { ab: 0, h: 0, hr: 0 });
      if (isAtBatResult(r.result)) o.ab++;
      if (isHitResult(r.result)) o.h++;
      if (r.result === "4塁打") o.hr++;
    }
  });
  if (Object.keys(batVs).length) {
    body += '<h2>対戦成績　VS投手</h2>' +
      matchupTable(url, batVs, "投手", "本", "対戦打率");
  }
  if (Object.keys(pitVs).length) {
    body += '<h2>対戦成績　VS打者</h2>' +
      matchupTable(url, pitVs, "打者", "被本", "被打率");
  }

  // 試合ごとの成績（打撃・投球の1試合ぶん。試合ページへリンク）
  // 通算は試合シートが別スプレッドシートに散らばるため、試合ページへのリンクは付けない
  const gmap = isCareer ? {} : gamesByDate();
  const dateSeen = {};
  let log = '';
  games.forEach(function (g) {
    if (!g.length) return;
    // 全試合経過の日付セルはDateオブジェクト。試合シート名(YYYY-MM-DD)と照合するため変換する
    const date = ymd(g[0].date);
    const idx = (dateSeen[date] = (dateSeen[date] || 0));
    dateSeen[date] = idx + 1;
    const sheetName = (gmap[date] && gmap[date][idx]) ? gmap[date][idx].n : null;

    let ab = 0, h = 0, hr = 0, rbi = 0, batted = false;
    let outs = 0, ph = 0, pk = 0, pbb = 0, pruns = 0, pitched = false;
    g.forEach(function (r) {
      if (r.batter === name) {
        batted = true;
        if (isAtBatResult(r.result)) ab++;
        if (isHitResult(r.result)) h++;
        if (r.result === "4塁打") hr++;
        rbi += r.rbi;
      }
      if (r.pitcher === name) {
        pitched = true;
        outs += outsAddedOf(r);
        if (isHitResult(r.result)) ph++;
        if (isStrikeout_(r.result)) pk++;
        if (r.result === "四球") pbb++;
        pruns += r.runs;
      }
    });
    if (!batted && !pitched) return;

    let line = '';
    if (batted) line += '打 ' + ab + '-' + h + (hr ? ' 本' + hr : '') + (rbi ? ' 点' + rbi : '');
    if (pitched) line += (line ? '　' : '') + '投 ' + ipStr(outs) + '回 被' + ph + ' 奪' + pk + ' 四' + pbb + ' 失' + pruns;
    const label = esc(date) + '　' + esc(g[0].stadium || '');
    if (sheetName) {
      log += '<a class="card" target="_top" href="' + url + '?view=game&sheet=' + encodeURIComponent(sheetName) + seasonQ() + '">' +
        '<div class="d">' + label + '</div><div style="margin-top:2px">' + esc(line) + '</div></a>';
    } else {
      log += '<div class="card"><div class="d">' + label + '</div><div style="margin-top:2px">' + esc(line) + '</div></div>';
    }
  });
  if (log) body += '<h2>試合ごとの成績</h2>' + log;

  return page(disp + " の成績", body, false);
}

function renderStats(type, statId, period) {
  const url = siteUrl();
  const isBat = type !== "pit";

  // 期間（統一セレクタ: 今シーズン通算/今シーズンn月/全シーズン通算/過去シーズン）
  const rp = resolvePeriodValue(period);
  const isCareer = rp.sheet === CAREER_PERIOD;

  // 成績シートがある期間は、その見出しをそのままランキング種目にする（スプシの全項目）。
  // 全シーズン通算だけは対応する成績シートが無いので、従来どおり試合記録から集計する。
  const seiseki = isCareer ? null
    : (rp.statsOnly ? statsOnlySheetOf(rp.seasonId) : seisekiSheetFor(rp.sheet));
  const src = seisekiRankSource(seiseki);
  const sheetDefs = sheetRankDefs(src, isBat);
  const useSheet = sheetDefs.length > 0;

  const defs = useSheet ? sheetDefs
    : isCareer ? (isBat ? CAREER_BAT : CAREER_PIT)
    : (isBat ? BAT_RANK : PIT_RANK);
  // 指定が無い（または期間を変えて種目が入れ替わった）ときの既定は打率／防御率。
  // 成績シートの並び順そのままだと先頭が「出場」「登坂」になってしまうため。
  const fallback = isBat ? "打率" : "防御率";
  const def0 = defs.filter(d => d.id === statId)[0] ||
    defs.filter(d => d.label === fallback)[0] || defs[0];
  const subLabel = isBat ? "打席" : "投球回";

  // 得点圏打率の右の列は、打席ではなく得点圏打数（打率の分母）。
  // 成績シートの「得点圏打数」の列を使う（全シーズン通算・成績シートの無い期間は試合記録の集計 rab）。
  // どちらも無い年度は打席のまま
  const RISP_LABEL = "得点圏打率", RISP_SUB = "得点圏打数";
  let rispAbCol = -1;
  if (isBat && useSheet) {
    for (let c = 1; c <= src.batTo; c++) if (String(src.headers[c] || "").trim() === RISP_SUB) { rispAbCol = c; break; }
  }
  const rispSubOf = (def, r, x) => def.label !== RISP_LABEL ? null
    : useSheet ? (rispAbCol >= 0 ? sheetDisp(src, r, rispAbCol, RISP_SUB) : null)
    : (x && x.rab !== undefined ? String(x.rab) : null);

  // 成績シートが無い期間の集計は、種目に関係なく1回だけ行う
  let data = null, lg = null;
  if (!useSheet) {
    if (isCareer) {
      data = isBat ? careerBatData() : careerPitData();
      lg = careerData().lg;
    } else if (rp.statsOnly) {
      const d = statsOnlyDataOf(rp.seasonId);
      data = isBat ? d.bat : d.pit;
    } else {
      data = isBat ? batAllFrom(rowsOf(rp.sheet)) : pitAllFrom(rowsOf(rp.sheet), rp.sheet);
    }
    if (isBat && !isCareer) attachWrcPlus(data); // WRC+ はリーグ全体から算出するため事前に付与
  }

  // 全種目の順位表を1ページに入れ、種目の切り替えはブラウザの中で行う。
  // 種目ごとに別ページにすると、期間×打者投手×種目で数百ページになり、試合のたびに
  // 全シーズン通算や月間まで作り直すと書き出しが追いつかない。種目を変えるたびに
  // 読み込みが走ることも無くなる。選手名は何度も出るので一覧にして番号で引く
  const players = [], pIndex = {};
  function pid(nm) {
    if (!(nm in pIndex)) {
      pIndex[nm] = players.length;
      players.push([url + '?view=player&name=' + encodeURIComponent(nm) + seasonQ(), displayName(nm)]);
    }
    return pIndex[nm];
  }

  /** 1種目ぶんの順位表。[選手番号, 順位, 値の表示, 打席or投球回] の並び（同値は同順位） */
  function rankRows(def) {
    const list = [];
    if (useSheet) {
      const nameCol = isBat ? 0 : src.split;
      const qc = qualColOf(src, isBat);
      const ac = appearColOf_(src, isBat);
      for (let r = 1; r < src.values.length; r++) {
        const nm = normName(src.values[r][nameCol]);
        if (!nm) continue;
        // 成績シートの「合計」「平均」の行は選手ではないので順位に入れない（合計が1位に並んでいた）
        if (/^(平均|合計|計|total)$/i.test(nm)) continue;
        // その期間に1回も出ていない選手は載せない（成績シートには全員の行があり、0が並んでいた）
        if (ac >= 0 && !(statNum(src.values[r][ac]) > 0)) continue;
        const q = qc >= 0 ? statNum(src.values[r][qc]) : null;
        // 各シーズンは規定で絞らない。打席・投球回が空の人だけ外す
        if (def.rate && qc >= 0 && q === null) continue;
        const v = statNum(src.values[r][def.col]);
        if (v === null) continue;
        const rs = rispSubOf(def, r, null);
        list.push({ name: nm, v: v,
          disp: sheetDisp(src, r, def.col, def.label),
          sub: rs !== null ? rs : (q === null ? "-" : sheetDisp(src, r, qc, subLabel)) });
      }
    } else {
      Object.keys(data).forEach(nm => {
        // 全シーズン通算は、種目ごとに 2022年度込み か 2023年以降の試合記録 かを使い分ける
        const x = isCareer ? careerSrc_(def, data[nm]) : data[nm];
        if (!x) return;
        const q = isBat ? x.pa : x.outs;
        if (def.rate) {
          // 絞り込むのは全シーズン通算のときだけ。各シーズンは全員を載せる
          if (isCareer && isBat && q < CAREER_MIN_PA) return;
          if (isCareer && !isBat && q < CAREER_MIN_OUTS) return;
        }
        if (isCareer && !q) return;   // その集計範囲で打席・投球回が無い人は載せない
        const v = isCareer ? def.val(x, lg) : def.val(x);
        if (v === null || v === undefined || isNaN(v) && v !== Infinity) return;
        const rs = rispSubOf(def, -1, x);
        list.push({ name: nm, v: v, disp: def.fmt ? def.fmt(v) : String(v),
          sub: rs !== null ? rs : (isBat ? String(q) : ipStr(q)) });
      });
    }
    list.sort((a, b) => def.asc ? a.v - b.v : b.v - a.v);
    const rows = [];
    let rank = 0, shown = 0, prev = null;
    list.forEach(e => {
      shown++;
      if (prev === null || e.v !== prev) rank = shown;
      prev = e.v;
      rows.push([pid(e.name), rank, e.disp, e.sub]);
    });
    return rows;
  }
  const all = defs.map(d => {
    const o = { id: d.id, label: d.label, rate: !!d.rate, rows: rankRows(d),
      note: (isCareer && d.src === "rec") ? CAREER_REC_NOTE : "" };
    // 右の列の見出しをこの種目だけ変える（得点圏打率 → 得点圏打席）
    if (d.label === RISP_LABEL && isBat && (useSheet ? rispAbCol >= 0 : !rp.statsOnly)) o.sub = RISP_SUB;
    return o;
  });
  const i0 = Math.max(0, defs.indexOf(def0));

  function sel(name, opts, current, extra) {
    let s = '<select' + (name ? ' name="' + name + '"' : '') + (extra || '') + '>';
    opts.forEach(o => {
      // 種目の値は成績シートの見出しから作るのでエスケープする
      s += '<option value="' + esc(o.value).replace(/"/g, "&quot;") + '"' +
        (o.value === current ? ' selected' : '') + '>' + esc(o.label) + '</option>';
    });
    return s + '</select>';
  }
  const careerNote = !isCareer ? '' : isBat
    ? '全シーズン通算は ' + CAREER_MIN_PA + '打席以上の選手を載せています'
    : '全シーズン通算は ' + ipStr(CAREER_MIN_OUTS) + '回以上投げた投手を載せています';

  let body = '<div class="top"><a target="_top" href="' + url + '?' + seasonParam() + '">‹ 試合一覧</a></div>' +
    '<h1>個人成績ランキング</h1>' +
    '<form method="get" action="' + url + '" target="_top" class="selrow">' +
    '<input type="hidden" name="view" value="stats">' +
    sel("type", [{ value: "bat", label: "打者成績" }, { value: "pit", label: "投手成績" }], isBat ? "bat" : "pit",
      ' onchange="this.form.submit()"') +
    periodSelectHtml(period) +
    // 種目には name を付けない＝送信されない。切り替えはページ内のスクリプトで行う
    sel("", defs.map(d => ({ value: d.id, label: d.label })), def0.id, ' id="ppStat"') +
    '</form>';

  // 最初の表はサーバーで描いておく（スクリプトが動かなくても見える）
  const first = all[i0];
  let t = '<div class="tbl" id="ppRank"><table class="st"><tr><th style="width:3em">順位</th>' +
    '<th class="name">選手名</th><th>' + esc(first.label) + '</th><th>' + esc(first.sub || subLabel) + '</th></tr>';
  first.rows.forEach(r => {
    const pl = players[r[0]];
    t += '<tr><td>' + r[1] + '</td><td class="name"><a target="_top" href="' + pl[0] + '">' + esc(pl[1]) + '</a></td>' +
      '<td><b>' + esc(r[2]) + '</b></td><td>' + esc(r[3]) + '</td></tr>';
  });
  if (first.rows.length === 0) t += '<tr><td colspan="4">対象者がいません</td></tr>';
  body += t + '</table></div>';
  body += '<div id="ppNote">' + (careerNote && first.rate ? '<p class="sub">※ ' + esc(careerNote) + '</p>' : '') +
    (first.note ? '<p class="sub">※ ' + esc(first.note) + '</p>' : '') + '</div>';
  body += kiteiBoxHtml(rp);   // サークルの決まり。ページの一番下に置く

  // < を逃がしておかないと、選手名などに </script> が含まれたときにページが壊れる
  const js = function (v) { return JSON.stringify(v).replace(/</g, '\\u003c'); };
  body += '<script>(' + statsSwitch_.toString() + ')(' +
    [js(players), js(all), js(subLabel), js(careerNote), js(isBat ? "bat" : "pit")].join(',') + ');</script>';
  return page("個人成績", body, false);
}

/**
 * 成績ページの種目切り替え。この関数はサーバーでは実行せず、ソースをページに埋めて
 * ブラウザで動かす（古い端末でも動くよう ES5 で書く）。
 * 期間や打者⇔投手を変えるとページが変わるので、選んでいた種目は sessionStorage に
 * 覚えておき、次のページでも同じ種目を出す。URL の stat= は古いリンクやGAS直のとき用
 */
function statsSwitch_(P, S, SUB, CN, TY) {
  function e(s) {
    return String(s).replace(/[&<>"]/g, function (c) {
      return { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c];
    });
  }
  var sel = document.getElementById("ppStat");
  if (!sel) return;
  function draw(i) {
    var d = S[i];
    var h = '<table class="st"><tr><th style="width:3em">順位</th><th class="name">選手名</th><th>' +
      e(d.label) + '</th><th>' + e(d.sub || SUB) + '</th></tr>';
    for (var k = 0; k < d.rows.length; k++) {
      var r = d.rows[k], p = P[r[0]];
      h += '<tr><td>' + r[1] + '</td><td class="name"><a target="_top" href="' + e(p[0]) + '">' + e(p[1]) +
        '</a></td><td><b>' + e(r[2]) + '</b></td><td>' + e(r[3]) + '</td></tr>';
    }
    if (!d.rows.length) h += '<tr><td colspan="4">対象者がいません</td></tr>';
    document.getElementById("ppRank").innerHTML = h + '</table>';
    document.getElementById("ppNote").innerHTML = ((CN && d.rate) ? '<p class="sub">※ ' + e(CN) + '</p>' : '') +
      (d.note ? '<p class="sub">※ ' + e(d.note) + '</p>' : '');
    sel.selectedIndex = i;
  }
  function find(id) {
    for (var i = 0; i < S.length; i++) if (S[i].id === id) return i;
    return -1;
  }
  var want = null;
  try {
    var m = /[?&]stat=([^&]*)/.exec(location.search);
    if (m) want = decodeURIComponent(m[1].replace(/\+/g, " "));
  } catch (x) {}
  if (want === null) { try { want = sessionStorage.getItem("ppStat:" + TY); } catch (x) {} }
  var i = want === null ? -1 : find(want);
  if (i >= 0 && i !== sel.selectedIndex) draw(i);
  sel.onchange = function () {
    draw(sel.selectedIndex);
    try { sessionStorage.setItem("ppStat:" + TY, S[sel.selectedIndex].id); } catch (x) {}
  };
}

// ---- 特定の選手名だけ文字色を変える ----
// ページの本文で、この名前（フルネーム表示も含む）を青い文字にする。
// タグの中（リンク先・属性）と、script/style/title/textarea/select の中身は触らない
// （select の選択肢や JS の文字列を壊さないため）。
const BLUE_NAME_RE = /鵜飼[ 　]?泰佑|鵜飼/g;

function highlightNames_(html) {
  const PROTECT = /<(script|style|textarea|title|select)\b[\s\S]*?<\/\1\s*>/gi;
  let out = "", last = 0, m;
  while ((m = PROTECT.exec(html))) {
    out += highlightText_(html.slice(last, m.index)) + m[0];
    last = PROTECT.lastIndex;
  }
  return out + highlightText_(html.slice(last));
}

function highlightText_(s) {
  return s.split(/(<[^>]*>)/).map(function (part) {
    return part.charAt(0) === "<" ? part : part.replace(BLUE_NAME_RE, '<span class="ub">$&</span>');
  }).join("");
}

function page(title, body, autoRefresh) {
  return '<!DOCTYPE html><html lang="ja"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">' +
    // GASのWebページはiframe内で動くため、リンクは最上位ウィンドウで開く必要がある
    '<base target="_top">' +
    // 自動更新は meta refresh でなく JS（ラッパーページ経由でも動くように）
    (autoRefresh ? '<script>setTimeout(function(){location.reload()},15000)</script>' : '') +
    '<title>' + esc(title) + '</title><style>' +
    '*{box-sizing:border-box}' +
    'body{margin:0;background:#0d0d10;color:#e9e9ec;' +
    'font-family:-apple-system,BlinkMacSystemFont,"Hiragino Kaku Gothic ProN","Noto Sans JP",sans-serif;' +
    '-webkit-font-smoothing:antialiased}' +
    '.wrap{max-width:520px;margin:0 auto;padding:10px 12px 48px}' +
    '.top a{color:#9fa3ad;font-size:.9em}' +
    'h1{font-size:1.12em;margin:8px 2px 12px;line-height:1.4}' +
    'h2{font-size:.92em;margin:22px 2px 8px;padding-left:9px;border-left:4px solid #f5a623;color:#fff}' +
    'a{color:inherit;text-decoration:none}' +
    '.card{display:block;background:#17181d;border:1px solid #26272e;border-radius:14px;padding:13px 16px;margin:10px 0}' +
    '.card .d{color:#9fa3ad;font-size:.8em}' +
    '.card .s{font-size:1.2em;font-weight:700;margin-top:3px;text-align:center;letter-spacing:.04em}' +
    '.card.live{border-color:#e5484d;box-shadow:0 0 12px rgba(229,72,77,.25)}' +
    '.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#e5484d;margin-right:6px;' +
    'vertical-align:1px;animation:pk 1.3s ease-in-out infinite}' +
    '@keyframes pk{50%{opacity:.2}}' +
    '.badge{display:inline-block;background:#e5484d;color:#fff;border-radius:5px;padding:1px 8px;font-size:.68em;' +
    'vertical-align:2px;margin-left:8px}' +
    '.sub{color:#9fa3ad;font-size:.82em;margin:6px 2px}' +
    '.board{background:#17181d;border:1px solid #26272e;border-radius:14px;padding:10px 8px;overflow-x:auto}' +
    '.board table{border-collapse:separate;border-spacing:3px;margin:0 auto}' +
    '.board th{color:#9fa3ad;font-size:.72em;font-weight:600;padding:0 2px 3px;min-width:24px}' +
    '.board td{background:#23252d;border-radius:5px;min-width:26px;height:30px;text-align:center;' +
    'font-weight:700;font-size:.95em;padding:0 4px}' +
    '.board td.tm{background:none;font-weight:700;min-width:30px;font-size:.85em;color:#cfd2da}' +
    '.board td.tot{background:#333748;color:#ffd479}' +
    '.tbl{background:#17181d;border:1px solid #26272e;border-radius:14px;overflow:hidden;margin:8px 0}' +
    'table.st{width:100%;border-collapse:collapse;font-size:.88em}' +
    '.st th{background:#1e2026;color:#9fa3ad;font-weight:600;font-size:.75em;padding:8px 3px}' +
    '.st td{padding:9px 3px;text-align:center;border-top:1px solid #24252b}' +
    '.st .name{text-align:left;padding-left:14px;white-space:nowrap}' +
    '.chip{display:inline-block;min-width:1.6em;text-align:center;border-radius:5px;padding:2px 6px;' +
    'font-size:.78em;font-weight:700;color:#fff}' +
    '.chip.win{background:#2f6fdd}.chip.lose{background:#c04343}.chip.hold{background:#3aa06b}.chip.save{background:#b8862f}' +
    '.foot{color:#63666e;font-size:.75em;text-align:center;margin-top:34px}' +
    'table.order{width:100%;border-collapse:collapse;font-size:.9em}' +
    'table.order th{background:#1e2026;color:#cfd2da;font-weight:700;padding:8px 4px;border-bottom:1px solid #33343c}' +
    'table.order th+th{border-left:1px solid #33343c}' +
    'table.order td{padding:9px 4px;border-top:1px solid #24252b}' +
    'table.order td.no{width:2em;text-align:center;color:#9fa3ad}' +
    'table.order td.nm{text-align:left;white-space:nowrap}' +
    'table.order td.no:nth-child(3){border-left:1px solid #33343c}' +
    // 1球速報カード
    '.live1{background:#17181d;border:1px solid #26272e;border-radius:14px;padding:12px 14px;margin:10px 0}' +
    '.live1 .row{display:flex;align-items:center;gap:10px}' +
    '.live1 .who{flex:1}' +
    '.live1 .who .lab{color:#9fa3ad;font-size:.72em}' +
    '.live1 .who .nm{font-size:1.05em;font-weight:700}' +
    '.live1 .who .nm .lr{background:#e5006e;color:#fff;border-radius:4px;font-size:.6em;padding:1px 5px;margin-left:5px;vertical-align:2px}' +
    '.count{display:flex;gap:14px;align-items:center;margin:10px 0 4px}' +
    '.count .g{display:flex;align-items:center;gap:4px}' +
    '.count .lb{color:#9fa3ad;font-weight:700;font-size:.8em}' +
    '.pip{width:12px;height:12px;border-radius:50%;background:#3a3d46;display:inline-block}' +
    '.pip.b{background:#18b56a}.pip.s{background:#f5c518}.pip.o{background:#e5484d}' +
    '.dia{position:relative;width:34px;height:34px;margin-left:auto}' +
    '.dia i{position:absolute;width:13px;height:13px;background:#3a3d46;transform:rotate(45deg)}' +
    '.dia i.on{background:#f5a623}' +
    '.dia .b1{right:0;top:10px}.dia .b2{left:10px;top:0}.dia .b3{left:0;top:10px}' +
    '.plist{margin-top:8px}' +
    '.plist .p{display:flex;align-items:center;gap:10px;padding:7px 2px;border-top:1px solid #24252b}' +
    '.plist .n{width:22px;height:22px;border-radius:50%;background:#3a3d46;color:#fff;font-size:.78em;' +
    'display:flex;align-items:center;justify-content:center;font-weight:700}' +
    '.plist .n.b{background:#18b56a}.plist .n.s{background:#f5c518;color:#111}.plist .n.f{background:#c7b37a;color:#111}' +
    '.selrow{display:flex;gap:8px;margin:10px 0}' +
    '.selrow select{flex:1;background:#17181d;color:#e9e9ec;border:1px solid #33343c;' +
    'border-radius:10px;padding:10px 12px;font-size:.95em}' +
    '.mc{background:#17181d;border:1px solid #26272e;border-radius:14px;padding:14px 16px;margin:10px 0}' +
    '.mn{font-size:1.05em;font-weight:700;margin-bottom:8px}' +
    '.furi{color:#9fa3ad;font-size:.75em;font-weight:400;margin-left:8px}' +
    '.ml{color:#f5a623;font-size:.72em;font-weight:700;margin:10px 0 4px;padding-left:2px}' +
    // 曲は「1行＝1曲」の一覧を主役にして、プレイヤーはタップしたときだけ開く。
    // 全曲ぶんの埋め込みを常に出すと画面が埋まってしまうため。
    '.mt{display:flex;align-items:center;gap:6px;padding:9px 2px;border-top:1px solid #23242b}' +
    '.ml + .mt,.ml + .sg .mt{border-top:none}' +
    '.mt .ti{flex:1;min-width:0}' +
    '.mt .tt{font-weight:600;font-size:.92em}' +
    '.mt .ar{color:#9fa3ad;font-size:.78em;margin-left:6px}' +
    '.mt .sl{background:#f5a623;color:#fff;font-size:.68em;font-weight:700;padding:1px 5px;border-radius:3px;flex:none}' +
    '.sg>summary{list-style:none;cursor:pointer}' +
    '.sg>summary::-webkit-details-marker{display:none}' +
    '.pl{margin-left:auto;flex:none;color:#9fa3ad;font-size:.72em;line-height:1;' +
    'border:1px solid #33343c;border-radius:999px;padding:4px 10px}' +
    '.sg[open] .pl{color:#0d0d10;background:#e9e9ec;border-color:#e9e9ec}' +
    '.emb{padding:2px 0 10px}' +
    '.ytm{margin-left:auto;flex:none;color:#9fa3ad;font-size:.72em;line-height:1;text-decoration:none;' +
    'border:1px solid #33343c;border-radius:999px;padding:4px 10px}' +
    // 鵜飼の名前: 深い青のグラデーションに淡い光が流れる「キラキラ」文字
    '.ub{font-weight:700;' +
    // 深いロイヤルブルーが地の色。黒背景に沈まないよう、青い光の縁取りを強めにしている
    // 光が途切れず流れ続けるよう、グラデーションは「左端と右端が同じ色」の繰り返し模様にし、
    // 模様1枚ぶん（文字幅の2倍）だけずらして1周させる。1枚に光が2本あるので、文字の上には
    // いつもどこかに光がある。斜めにすると模様の継ぎ目が出るので水平（90deg）にしている
    'background:linear-gradient(90deg,#1c3ad8 0%,#2f5cff 17%,#c4d8ff 25%,#2f5cff 33%,#1c3ad8 50%,' +
    '#2f5cff 67%,#c4d8ff 75%,#2f5cff 83%,#1c3ad8 100%);' +
    'background-size:200% 100%;background-repeat:repeat-x;' +
    '-webkit-background-clip:text;background-clip:text;' +
    'color:transparent;-webkit-text-fill-color:transparent;' +
    'filter:drop-shadow(0 0 4px rgba(70,120,255,.75));animation:ubs 3s linear infinite}' +
    '@keyframes ubs{from{background-position:200% 0}to{background-position:0 0}}' +
    // 動きを減らす設定の端末では光を止め、グラデーションだけにする
    '@media (prefers-reduced-motion:reduce){.ub{animation:none;background-position:50% 0}}' +
    '</style></head><body>' + (SITE_PASSWORD ? '<div id="gate" style="max-width:320px;margin:80px auto;text-align:center">' +
    '<h2 style="color:#e9e9ec">🔒 パスワードを入力</h2>' +
    '<input id="pw" type="password" placeholder="パスワード" style="width:100%;padding:12px;border-radius:10px;border:1px solid #33343c;background:#17181d;color:#e9e9ec;font-size:1em;margin:12px 0">' +
    '<button onclick="chk()" style="width:100%;padding:12px;border-radius:10px;border:none;background:#2f6fdd;color:#fff;font-size:1em;font-weight:700;cursor:pointer">入場</button>' +
    '<p id="err" style="color:#e5484d;font-size:.85em;margin-top:8px"></p></div>' : '') +
    '<div id="main" class="wrap"' + (SITE_PASSWORD ? ' style="display:none"' : '') + '>' + highlightNames_(body) +
    '<p class="foot">ピンポン野球サークル 速報 (' + SITE_VER + ')</p></div>' +
    (SITE_PASSWORD ? '<script>' +
    'var P="' + SITE_PASSWORD + '";' +
    'if(localStorage.getItem("site_auth")===P){document.getElementById("gate").style.display="none";document.getElementById("main").style.display=""}' +
    'function chk(){var v=document.getElementById("pw").value;if(v===P){localStorage.setItem("site_auth",P);document.getElementById("gate").style.display="none";document.getElementById("main").style.display=""}else{document.getElementById("err").textContent="パスワードが違います"}}' +
    'document.getElementById("pw").addEventListener("keydown",function(e){if(e.key==="Enter")chk()})' +
    '</script>' : '') +
    '</body></html>';
}

/** 試合中の枠のカード。試合一覧に出すのと、サイト側から聞き直されたときに返すのと共通 */
function liveCardsHtml_(url) {
  let html = "", count = 0;
  for (let slot = 1; slot <= LIVE_SLOTS; slot++) {
    const meta = liveMeta(slot);
    const shName = liveSheetName(slot);
    // 一度も使っていない枠のシートは存在しないので、無駄な問い合わせを省く
    if (!meta && sheetNamesOf().indexOf(shName) < 0) continue;
    const liveRows = rowsOf(shName);
    if (!meta && liveRows.length === 0) continue;
    count++;
    const l = lineScore(liveRows);
    const d = liveRows[0] ? liveRows[0].date : (meta ? meta.date : "");
    const st = liveRows[0] ? liveRows[0].stadium : (meta ? meta.stadium : "");
    // 同じ日・同じ球場で複数試合が並ぶので、打者が出てきたらチーム名で見分けられるようにする
    const tn = liveRows.length ? teamNames(liveRows) : null;
    const score = tn ? (esc(tn.f) + ' ' + l.scoreF + ' - ' + l.scoreS + ' ' + esc(tn.s))
      : ('先攻 ' + l.scoreF + ' - ' + l.scoreS + ' 後攻');
    html += '<a class="card live" target="_top" href="' + url + '?view=game&sheet=' + shName + '">' +
      '<div class="d"><span class="dot"></span>試合中　' + esc(d) + '　' + esc(st) + '</div>' +
      '<div class="s">' + score + '</div></a>';
  }
  return { html: html, count: count };
}

/**
 * ブラウザで動く（サーバーでは実行しない）。試合中の枠をGASに聞いて差し替え、
 * 開いている間は1分ごとに聞き直す。GAS_URL はラッパー（site/index.html）が持っている。
 * GASのページを直接開いたときは GAS_URL が無く、最初から最新なので何もしない
 */
function liveRefresh_() {
  if (typeof GAS_URL === "undefined" || !window.fetch) return;
  function load() {
    fetch(GAS_URL + "?action=live").then(function (r) { return r.json(); }).then(function (j) {
      var box = document.getElementById("ppLive");
      if (box && j && typeof j.html === "string") box.innerHTML = j.html;
    }).catch(function () {});
  }
  // ラッパーは先に手元の控えを出してから最新に差し替えるので、2回走ることがある
  if (window.__ppLiveTimer) clearInterval(window.__ppLiveTimer);
  load();
  window.__ppLiveTimer = setInterval(load, 60000);
}

function renderIndex() {
  const url = siteUrl();
  // 試合一覧に出すのは試合データを持つシーズンのみ（成績のみの年度は通算専用）
  const seasons = playableSeasons();
  let body = '<h1>⚾ ピンポン野球 速報</h1>';
  // シーズン切り替え（2つ以上あるときだけ）。現行=通常、過去=アーカイブ表示
  if (seasons.length >= 2) {
    const selStyle = 'background:#17181d;color:#e9e9ec;border:1px solid #33343c;border-radius:8px;padding:8px;width:100%';
    body += '<form method="get" action="' + url + '" target="_top" style="margin:0 0 10px">' +
      '<select name="season" onchange="this.form.submit()" style="' + selStyle + '">' +
      seasons.map(function (s) {
        const cur = s.current;
        const sel = (cur && !_seasonId) || (!cur && _seasonId === s.id);
        return '<option value="' + (cur ? '' : esc(s.id)) + '"' + (sel ? ' selected' : '') + '>' +
          esc(s.label) + (cur ? '（今シーズン）' : '') + '</option>';
      }).join('') + '</select></form>';
    if (_seasonId) {
      body += '<p class="sub">📁 アーカイブ表示中: <b>' + esc((seasons.filter(function (s) { return s.id === _seasonId; })[0] || {}).label || '') + '</b></p>';
    }
  }
  body += '<a class="card" target="_top" href="' + url + '?view=stats' + seasonQ() + '">' +
    '<div class="d">📊 個人成績ランキング</div>' +
    '<div style="font-size:.85em;color:#9fa3ad;margin-top:2px">打率・本塁打・防御率など</div></a>' +
    '<a class="card" target="_top" href="' + url + '?view=music' + seasonQ() + '">' +
    '<div class="d">🎵 登場曲紹介</div>' +
    '<div style="font-size:.85em;color:#9fa3ad;margin-top:2px">メンバーの打席曲・投手曲一覧</div></a>';

  // アプリ配布リンク（APK_URL 設定時のみ表示）。Driveのプレビューページ経由が最も確実
  const apkId = fileId(APK_URL);
  if (apkId) {
    // バージョンを出しておくと、メンバーが自分のアプリが古いかどうか判断できる
    const ver = APK_VER ? '　v' + esc(APK_VER) : '';
    body += '<a class="card" target="_top" href="https://drive.google.com/file/d/' + apkId + '/view">' +
      '<div class="d">📲 記録アプリをダウンロード（Android）' + ver + '</div>' +
      '<div style="font-size:.85em;color:#9fa3ad;margin-top:2px">開いた画面の⬇ダウンロードでAPKを保存 → インストール（上書き更新できます）</div></a>';
  }

  // 試合中（速報枠1〜LIVE_SLOTS を全部並べる）。アーカイブ（過去シーズン）表示中は出さない
  const live = _seasonId ? { html: "", count: 0 } : liveCardsHtml_(url);
  const liveCount = live.count;
  body += '<div id="ppLive">' + live.html + '</div>';
  // 試合一覧は書き出したページを配っているので、ここで描いた「試合中」は書き出した時点の
  // まま止まる（試合が始まっても一覧に出ない）。サイト経由で開いたときは、試合中の枠だけ
  // GASに聞き直して差し替える
  if (!_seasonId) body += '<script>(' + liveRefresh_.toString() + ')();</script>';

  const names = gameSheetNames().reverse();
  if (names.length === 0 && !liveCount) body += '<p class="sub">まだ試合がありません。</p>';
  const sums = gameSummaries(names); // 要約は永続キャッシュ済み（初回だけ各シートを読む）
  names.forEach(n => {
    const g = sums[n];
    if (!g) return;
    body += '<a class="card" target="_top" href="' + url + '?view=game&sheet=' + encodeURIComponent(n) + seasonQ() + '">' +
      '<div class="d">' + esc(n) + '　' + esc(g.st) + '</div>' +
      '<div class="s">' + esc(g.f) + ' ' + g.a + ' - ' + g.b + ' ' + esc(g.s) + '</div></a>';
  });
  return page("試合一覧", body, false);
}

function renderGame(name) {
  const liveSlot = liveSlotOfSheet(name);
  const isLive = liveSlot > 0;
  const rows = rowsOf(name);
  const meta = isLive ? liveMeta(liveSlot) : null;
  const url = siteUrl();
  if (rows.length === 0 && !meta) {
    return page("試合", '<p>データがありません。</p><a class="card" target="_top" href="' + url + '?' + seasonParam() + '">← 一覧へ</a>', isLive);
  }
  const date = rows[0] ? rows[0].date : meta.date;
  const stadium = rows[0] ? rows[0].stadium : meta.stadium;
  const l = lineScore(rows);
  // シーズン集計は「その試合終了時点」まで。全試合経過は追記順なので、
  // この試合の日付が最後に現れる行までで打ち切る。
  // ライブ中は12秒ごとに再読込されるため、重い全試合経過は読まず当日分のみで集計する
  let allRows = isLive ? [] : allGameRows();
  if (!isLive) {
    let lastIdx = -1;
    for (let i = 0; i < allRows.length; i++) {
      if (String(allRows[i].date) === String(date)) lastIdx = i;
    }
    if (lastIdx >= 0) allRows = allRows.slice(0, lastIdx + 1);
  }
  const seasonRows = allRows.concat(isLive ? rows : []);

  // タイトル: "2026年7月17日 ○○小 第2試合" 形式（1試合のみなら第○試合省略）
  var gameNum = "";
  if (!isLive) {
    var m = name.match(/^(\d{4}-\d{2}-\d{2})(?:-(\d+))?$/);
    if (m) {
      var sameDay = gameSheetNames().filter(function(n){ return n === m[1] || n.indexOf(m[1] + "-") === 0; });
      if (sameDay.length > 1) gameNum = " 第" + (m[2] ? m[2] : "1") + "試合";
    }
  }
  // シート名(YYYY-MM-DD形式)から日付を取得。ライブ時やマッチしない場合はDateオブジェクトをパース
  var dateStr;
  var nm = String(name).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (nm) {
    dateStr = nm[1] + "年" + parseInt(nm[2]) + "月" + parseInt(nm[3]) + "日";
  } else {
    var dt = new Date(date);
    dateStr = isNaN(dt.getTime()) ? String(date)
      : dt.getFullYear() + "年" + (dt.getMonth()+1) + "月" + dt.getDate() + "日";
  }
  let body = '<div class="top"><a target="_top" href="' + url + '?' + seasonParam() + '">‹ 試合一覧</a></div>' +
    '<h1>' + esc(dateStr) + ' ' + esc(stadium) + esc(gameNum) +
    (isLive ? '<span class="badge">試合中</span>' : '') + '</h1>';
  if (isLive) {
    const last = rows[rows.length - 1];
    body += '<p class="sub"><span class="dot"></span>' +
      (last ? last.nInning + '回' + esc(last.nTb) + ' ' + last.nOuts + 'アウト　' : '試合開始前　') +
      '約12秒ごとに自動更新</p>';
  }

  const tn = teamNames(rows);
  // チーム名は頭文字（チーム山村→山）。スコアボード・経過・バッテリーで使う
  var shortF = tn.f.replace(/^チーム/, "").charAt(0) || "先";
  var shortS = tn.s.replace(/^チーム/, "").charAt(0) || "後";

  // スコアボード（マス目表示）。どの面でも上に出す。
  // 回の数字を押すと「経過」のその回の攻撃へ飛ぶ（打席のある回だけ）
  const halves = {};
  rows.forEach(r => { halves[r.inning + r.tb] = 1; });
  function cell(inn, tb, v) {
    return halves[inn + tb] ? '<td class="ln" data-go="inn-' + inn + '-' + (tb === "表" ? "t" : "b") + '">' + v + '</td>'
      : '<td>' + v + '</td>';
  }
  let sb = '<div class="board"><table><tr><th></th>';
  for (let i = 1; i <= l.maxIn; i++) sb += '<th>' + i + '</th>';
  sb += '<th>計</th><th>安</th><th>失</th></tr>';
  sb += '<tr><td class="tm">' + esc(shortF) + '</td>' + l.fi.map((x, i) => cell(i + 1, "表", x)).join('') +
    '<td class="tot">' + l.scoreF + '</td><td>' + l.hitsF + '</td><td>' + l.errF + '</td></tr>';
  sb += '<tr><td class="tm">' + esc(shortS) + '</td>' + l.se.map((x, i) => cell(i + 1, "裏", x)).join('') +
    '<td class="tot">' + l.scoreS + '</td><td>' + l.hitsS + '</td><td>' + l.errS + '</td></tr></table></div>';

  // ===== トップ =====
  let topHtml = '';

  // 責任投手（試合終了後のみ。シーズン通算の勝敗HSを併記）
  const pb = isLive ? null : pblockOf(name);
  if (pb && (pb.win || pb.loss || pb.saves.length || pb.holds.length)) {
    const srec = seasonPitcherRecords(date);
    topHtml += '<h2>責任投手</h2><div class="tbl"><table class="st">';
    if (pb.win) topHtml += '<tr><td style="width:3.2em"><span class="chip win">勝</span></td><td class="name">' +
      plink(url, pb.win) + '<span class="sub">' + recStr(srec, pb.win) + '</span></td></tr>';
    if (pb.loss) topHtml += '<tr><td><span class="chip lose">敗</span></td><td class="name">' +
      plink(url, pb.loss) + '<span class="sub">' + recStr(srec, pb.loss) + '</span></td></tr>';
    pb.holds.forEach(h => topHtml += '<tr><td><span class="chip hold">H</span></td><td class="name">' +
      plink(url, h) + '<span class="sub">' + recStr(srec, h) + '</span></td></tr>');
    pb.saves.forEach(s => topHtml += '<tr><td><span class="chip save">S</span></td><td class="name">' +
      plink(url, s) + '<span class="sub">' + recStr(srec, s) + '</span></td></tr>');
    topHtml += '</table></div>';
  }

  // 本塁打（号数はシーズン通算）
  const hrs = rows.filter(r => r.result === "4塁打");
  if (hrs.length > 0) {
    topHtml += '<h2>本塁打</h2><div class="tbl"><table class="st">';
    hrs.forEach(hr => {
      let no = 0;
      for (let i = 0; i < seasonRows.length; i++) {
        const sr = seasonRows[i];
        if (sr.result === "4塁打" && sr.batter === hr.batter) {
          no++;
          if (sr.date === hr.date && sr.inning === hr.inning && sr.tb === hr.tb) break;
        }
      }
      topHtml += '<tr><td class="name">' + plink(url, hr.batter) + '</td><td>' + no + '号（' +
        hr.inning + '回' + esc(hr.tb) + hrKind_(hr.runs) + '）</td></tr>';
    });
    topHtml += '</table></div>';
  }

  // 戦評（試合終了後のみ。Gemini APIキー設定時に自動生成し、シートにキャッシュ）
  if (!isLive) {
    const review = ensureReview(name, rows, pb);
    if (review) {
      topHtml += '<h2>戦評</h2><div class="card" style="line-height:1.9;font-size:.92em">' +
        esc(review).replace(/\n/g, '<br>') + '</div>';
    }
  }

  // バッテリー（捕手は記録していないので投手だけ。登板順に投球回を添える）
  const batF = batteryOf_(rows, true), batS = batteryOf_(rows, false);
  if (batF.length || batS.length) {
    // 名前は苗字（正式名）だけ。同じ苗字の人は正式名で区別されている（谷遼・谷彬など）
    const line = list => list.map(p => plink(url, p.name, true) + '<span class="ip">(' + p.ip + ')</span>').join('、');
    topHtml += '<h2>バッテリー</h2><div class="tbl"><table class="st">' +
      '<tr><td class="tmc f">' + esc(shortF) + '</td><td class="name bl">' + line(batF) + '</td></tr>' +
      '<tr><td class="tmc s">' + esc(shortS) + '</td><td class="name bl">' + line(batS) + '</td></tr></table></div>';
  }

  // 打順（両チームを2列で表示）
  const ordF = battingOrder(rows, true), ordS = battingOrder(rows, false);
  const rowsN = Math.max(ordF.length, ordS.length);
  if (rowsN > 0) {
    let ob = '<h2>打順</h2><div class="tbl"><table class="order">' +
      '<tr><th colspan="2">' + esc(tn.f) + '</th><th colspan="2">' + esc(tn.s) + '</th></tr>';
    for (let i = 0; i < rowsN; i++) {
      ob += '<tr>' +
        '<td class="no">' + (ordF[i] ? (i + 1) : '') + '</td><td class="nm">' + (ordF[i] ? plink(url, ordF[i]) : '') + '</td>' +
        '<td class="no">' + (ordS[i] ? (i + 1) : '') + '</td><td class="nm">' + (ordS[i] ? plink(url, ordS[i]) : '') + '</td>' +
        '</tr>';
    }
    topHtml += ob + '</table></div>';
  }

  // YouTube用タイムスタンプ（ブラウザ版スコアブックで記録した試合のみ。保存済みのときだけボタンを出す）
  if (!isLive && getTsText(name)) {
    topHtml += '<a class="card" target="_top" href="' + url + '?view=ts&sheet=' + encodeURIComponent(name) + seasonQ() + '">' +
      '<div class="d">📋 YouTube用タイムスタンプ</div>' +
      '<div style="font-size:.85em;color:#9fa3ad;margin-top:2px">概要欄に貼る時刻の一覧・動画の登録</div></a>';
  }

  // 動画が登録されていれば、経過の各打席からその場面に飛べるようにする（時刻は登録したずれを足す）
  const ts = isLive ? null : getTsInfo_(name);
  const vid = ts ? youtubeIdOf_(ts.url) : "";
  const paTimes = vid ? tsPaTimes_(ts.text) : null;
  const paSeen = { "表": {}, "裏": {} };
  function ytLink(r) {
    if (!paTimes) return "";
    const k = paSeen[r.tb][r.batter] = (paSeen[r.tb][r.batter] || 0) + 1;   // この打者の何打席目か
    const list = (paTimes[r.tb] || {})[r.batter];
    if (!list || list[k - 1] === undefined) return "";
    // 動画が試合の途中から始まっていて、この打席が動画に入っていない（30秒より前）ならリンクを出さない
    if (list[k - 1] + ts.off < -30) return "";
    const sec = Math.max(0, list[k - 1] + ts.off);
    const mmss = Math.floor(sec / 60) + ":" + ("0" + (sec % 60)).slice(-2);
    return '<a target="_blank" rel="noopener" href="https://www.youtube.com/watch?v=' + vid + '&t=' + sec + 's">' +
      '▶ YouTube でこの打席を見る（' + mmss + '〜）</a>';
  }

  // ===== 速報（試合中のみ。現在の打者・カウント・投球経過）=====
  const liveHtml = isLive ? (live1HTML(liveState(liveSlot)) || '<p class="sub">試合開始前です。</p>') : '';

  // ===== 経過（1打席ずつ）=====
  let keikaHtml = '';
  let curHalf = '';
  const lastPitcher = { "表": "", "裏": "" };   // 守っている側ごとの直前の投手
  rows.forEach(r => {
    const top = r.tb === "表";
    const half = r.inning + r.tb;
    if (half !== curHalf) {
      curHalf = half;
      keikaHtml += '<div class="ih ' + (top ? 'f' : 's') + '" id="inn-' + r.inning + '-' + (top ? 't' : 'b') + '">' +
        r.inning + '回' + esc(r.tb) + ' ' + esc(top ? tn.f : tn.s) + 'の攻撃</div>';
    }
    const no = (top ? ordF : ordS).indexOf(r.batter) + 1;
    const kind = playKind_(r);
    const after = playAfter_(r, shortF, shortS);
    const yl = ytLink(r);
    // 投手が替わった打席は、打者の行の下に「投手交代: 前の投手 → 次の投手」を出す（回をまたいでも）
    const prevP = lastPitcher[r.tb];
    const change = prevP && r.pitcher && prevP !== r.pitcher
      ? '<div class="pchg">投手交代: ' + esc(prevP) + ' → ' + esc(r.pitcher) + '</div>' : '';
    if (r.pitcher) lastPitcher[r.tb] = r.pitcher;
    keikaHtml += '<div class="pa"><span class="po">' + (no || '') + '</span><span class="pb">' +
      (no ? no + '番：' : '') + plink(url, r.batter) + '<span class="sit">' + situationText_(r.outs, r.bases) + '</span></span>' +
      (yl ? '<button type="button" class="ytb" aria-label="動画のリンクを表示">▼</button>' : '') + '</div>' + change +
      '<div class="pr"><span class="pc ' + kind + '">' + (r.pitches || '') + '</span><span class="pt' + (r.rbi > 0 ? ' rbi' : '') + '">' +
      esc(playText_(r)) + (after ? ' ' + esc(after) : '') + '</span></div>' +
      (yl ? '<div class="yl" style="display:none">' + yl + '</div>' : '');
  });
  if (!keikaHtml) keikaHtml = '<p class="sub">まだ打席がありません。</p>';

  // ===== 成績（打者成績と投手成績を切り替え）=====
  // 打者成績。打率は通算（表/裏を分けず、全打席を合算した「その試合終了時点」の打率）
  const seasonBat = batAllFrom(seasonRows);
  function batTable(title, top) {
    const st = batStats(rows, top);
    const names = Object.keys(st).sort((a, b) => st[a].order - st[b].order);
    if (names.length === 0) return '';
    let t = '<h2>' + title + ' 打者成績</h2><div class="tbl"><table class="st">' +
      '<tr><th class="name">選手名</th><th>打率</th><th>打数</th><th>安</th><th>四死</th><th>点</th><th>本</th></tr>';
    names.forEach(n => {
      const b = st[n];
      const sa = seasonBat[n] || { ab: 0, h: 0 };
      t += '<tr><td class="name">' + plink(url, n) + '</td><td>' + avgStr(sa.h, sa.ab) + '</td>' +
        '<td>' + b.ab + '</td><td>' + b.h + '</td><td>' + (b.bb + b.hbp) + '</td>' +
        '<td>' + b.rbi + '</td><td>' + b.hr + '</td></tr>';
    });
    return t + '</table></div>';
  }

  // 投手成績
  function pitTable(title, top) {
    const st = pitStats(rows, top);
    const names = Object.keys(st).sort((a, b) => st[a].order - st[b].order);
    if (names.length === 0) return '';
    let t = '<h2>' + title + ' 投手成績</h2><div class="tbl"><table class="st">' +
      '<tr><th></th><th class="name">選手名</th>' +
      '<th>回</th><th>球</th><th>安</th><th>振</th><th>四</th><th>死</th><th>失</th><th>自責</th></tr>';
    names.forEach(n => {
      const p = st[n];
      let mark = '';
      if (pb) {
        if (pb.win === n) mark = '<span class="chip win">勝</span>';
        else if (pb.loss === n) mark = '<span class="chip lose">敗</span>';
        else if (pb.holds.indexOf(n) >= 0) mark = '<span class="chip hold">H</span>';
        else if (pb.saves.indexOf(n) >= 0) mark = '<span class="chip save">S</span>';
      }
      const rec = pb && pb.pitchers[n] ? pb.pitchers[n] : null;
      t += '<tr><td style="width:3.2em">' + mark + '</td><td class="name">' + plink(url, n) + '</td>' +
        '<td>' + ipStr(p.outs) + '</td><td>' + p.np + '</td><td>' + p.h + '</td>' +
        '<td>' + p.k + '</td><td>' + p.bb + '</td><td>' + p.hbp + '</td>' +
        '<td>' + (rec ? rec.runs : p.runs) + '</td><td>' + (rec ? rec.er : '-') + '</td></tr>';
    });
    return t + '</table></div>';
  }
  const statHtml = '<div class="stabs"><button type="button" data-s="bat" class="on">打者成績</button>' +
    '<button type="button" data-s="pit">投手成績</button></div>' +
    '<div class="gs" id="gs-bat">' + batTable(tn.f, true) + batTable(tn.s, false) + '</div>' +
    '<div class="gs" id="gs-pit" style="display:none">' + pitTable(tn.f, true) + pitTable(tn.s, false) + '</div>';

  // ===== 組み立て: 見出し → 面の切り替え → スコアボード → 各面 =====
  // 試合中は「トップ・速報・経過・成績」、終わったら速報を消して3面
  const tabs = [["top", "トップ"]].concat(isLive ? [["live", "速報"]] : [], [["keika", "経過"], ["seiseki", "成績"]]);
  const panes = { top: topHtml, live: liveHtml, keika: keikaHtml, seiseki: statHtml };
  // 「試合一覧へ」・見出し・面の切り替え・スコアボードは、下にスクロールしても上に残す
  body = GAME_CSS_ + '<div id="gtop"></div><div class="ghead">' + body +
    '<div class="gtabs">' + tabs.map(t => '<button type="button" data-t="' + t[0] + '">' + t[1] + '</button>').join('') + '</div>' +
    sb + '</div>' +
    // 各面を横に並べ、左右にスクロールして移る
    '<div class="gpanes" id="gpanes">' +
    tabs.map(t => '<div class="gp" id="gp-' + t[0] + '">' + panes[t[0]] + '</div>').join('') + '</div>' +
    // 面の切り替え（押す・左右にスクロール）。開いていた面は再読み込みしても覚えておく
    '<script>(' + gameTabs_.toString() + ')(' + JSON.stringify("ppGameTab:" + name).replace(/</g, '\\u003c') + ',' +
    JSON.stringify(isLive ? "live" : "top") + ');</script>';

  // タブの題名はシート名（YYYY-MM-DD[-n]）から。セルの日付は Date になっていることがある
  return page((nm ? name : dateStr) + ' の試合', body, isLive);
}

// ---- 試合ページの部品 ----
const GAME_CSS_ = '<style>' +
  // 上に残す部分（下の面の中身が透けないよう背景を塗る）
  '.ghead{position:sticky;top:0;z-index:5;background:#0d0d10;margin:-10px -12px 0;padding:10px 12px 8px;' +
  'border-bottom:1px solid #26272e}' +
  '.ghead h1{margin:4px 2px 8px}' +
  '.gtabs{display:flex;border-bottom:1px solid #26272e;margin:0 -12px 10px}' +
  '.gtabs button{flex:1;background:none;border:none;color:#cfd2da;font-size:.95em;padding:11px 0;cursor:pointer;' +
  'border-bottom:3px solid transparent;font-family:inherit}' +
  '.gtabs button+button{border-left:1px solid #26272e}' +
  '.gtabs button.on{color:#f5a623;border-bottom-color:#f5a623;font-weight:700}' +
  '.board td.ln{cursor:pointer}' +
  '.ih{background:#1e2026;border-left:4px solid #2f6fdd;padding:9px 10px;margin:14px 0 0;font-size:.92em;font-weight:700}' +
  '.ih.s{border-left-color:#f5a623}' +
  '.pa{display:flex;align-items:center;gap:8px;padding:8px 6px;border-top:1px solid #24252b;background:#15161b}' +
  '.pa .po{width:1.4em;text-align:center;color:#9fa3ad}' +
  '.pa .sit{margin-left:10px;color:#cfd2da}' +
  '.pr{display:flex;align-items:flex-start;gap:8px;padding:8px 6px;border-top:1px solid #24252b}' +
  '.pc{flex:none;width:22px;height:22px;border-radius:50%;color:#fff;font-size:.75em;font-weight:700;' +
  'display:flex;align-items:center;justify-content:center;margin-top:1px}' +
  '.pc.out{background:#e5484d}.pc.walk{background:#18b56a}.pc.hit{background:#2f6fdd}' +
  '.pt{line-height:1.6}.pt.rbi{color:#f5b82e}' +
  '.tmc{width:2.4em;font-weight:700;border-left:4px solid #2f6fdd}.tmc.s{border-left-color:#f5a623}' +
  '.st .name.bl{white-space:normal;line-height:1.7}' +
  '.ip{color:#9fa3ad;margin-left:2px}' +
  '.stabs{display:flex;margin:10px 0 4px;border-bottom:1px solid #26272e}' +
  '.stabs button{flex:1;background:none;border:none;color:#9fa3ad;font-size:.92em;padding:9px 0;cursor:pointer;' +
  'border-bottom:3px solid transparent;font-family:inherit}' +
  '.stabs button.on{color:#f5a623;border-bottom-color:#f5a623;font-weight:700}' +
  // 面は横並び。高さは今の面に合わせる（JS）ので、隣の面の長さで余白ができない
  '.gpanes{display:flex;align-items:flex-start;overflow-x:auto;overflow-y:hidden;scroll-snap-type:x mandatory;' +
  '-webkit-overflow-scrolling:touch;scrollbar-width:none;margin:0 -12px}' +
  '.gpanes::-webkit-scrollbar{display:none}' +
  '.gp{flex:0 0 100%;min-width:0;padding:0 12px;scroll-snap-align:start;scroll-snap-stop:always}' +
  '.ytb{margin-left:auto;flex:none;background:none;border:none;color:#9fa3ad;font-size:.85em;padding:2px 6px;cursor:pointer;' +
  'transition:transform .15s}' +
  '.ytb.open{transform:rotate(180deg)}' +
  '.pchg{padding:7px 6px 7px 36px;border-top:1px solid #24252b;color:#3ccf7e;font-size:.9em;font-weight:700}' +
  '.yl{padding:8px 6px 10px 36px;border-top:1px solid #24252b;font-size:.9em}' +
  '.yl a{color:#ff6b6b;font-weight:700}' +
  '</style>';

/** 本塁打の種類（打点ではなく、その打席で入った点数で決める） */
function hrKind_(runs) {
  return runs >= 4 ? "満塁" : runs === 3 ? "3ラン" : runs === 2 ? "2ラン" : "ソロ";
}

/**
 * HR集ツール用: シーズンのホームラン一覧（記録の順）。その選手のシーズン何号かも付ける。
 * game は同じ日の何試合目か（全試合経過で日付が変わる・回が戻る所で次の試合と数える）。
 * スコア表示用に、打席前の得点（先攻 sf・後攻 ss）、カウント（"B-S"）、チーム名（f 先攻・s 後攻）も付ける
 */
function hrList_(label) {
  const s = seasonList().filter(function (x) { return !x.statsSheet && (x.label === label || x.id === label); })[0];
  if (!s) return { ok: false, error: "シーズンが見つかりません: " + label };
  return withSeason_(s.id, function () {
    const book = ss(), L = layoutOf(book), sh = book.getSheetByName(ALL_GAMES);
    if (!sh || sh.getLastRow() < 2) return { ok: true, season: s.label, hrs: [] };
    const v = sh.getRange(2, 1, sh.getLastRow() - 1, Math.min(28, sh.getMaxColumns())).getValues();
    // 1) 試合ごとに分ける（チーム名は試合の両方の先発投手から決まるので、先に試合をまとめる）
    const games = [];
    let prev = null, cur = null;
    v.forEach(function (a) {
      if (String(a[L.batter] || "") === "") return;
      const r = rowObj(a, L), d = ymd(a[0]).slice(0, 10);
      if (!prev || d !== prev.d || r.inning < prev.inn) {
        cur = { d: d, k: prev && d === prev.d ? cur.k + 1 : 1, rows: [] };
        games.push(cur);
      }
      prev = { d: d, inn: r.inning };
      r.sf = +a[L.sf] || 0; r.ss = +a[L.ss] || 0;
      cur.rows.push(r);
    });
    // 2) ホームランを拾い、選手ごとに何号かを数える。
    //    その試合の動画（タイムスタンプシートのリンク）と、その打席の秒数（打席の時刻＋ずれ）も付ける
    const byDate = gamesByDate();
    const no = {}, hrs = [];
    games.forEach(function (g) {
      const tn = teamNames(g.rows);
      const list = byDate[g.d] || [];
      const sheet = (list.filter(function (x) { return x.k === g.k; })[0] || list[g.k - 1] || {}).n || "";
      const ts = sheet ? getTsInfo_(sheet) : { text: "", url: "", off: 0 };
      const vid = youtubeIdOf_(ts.url);
      const pa = vid ? tsPaTimes_(ts.text) : null;
      const seen = {};
      g.rows.forEach(function (r) {
        const who = normName(r.batter), key = r.tb + "|" + who;
        seen[key] = (seen[key] || 0) + 1;
        if (r.result !== "4塁打") return;
        no[r.batter] = (no[r.batter] || 0) + 1;
        const t = pa && pa[r.tb] && pa[r.tb][who] ? pa[r.tb][who][seen[key] - 1] : undefined;
        hrs.push({ date: g.d, game: g.k, inning: r.inning, tb: r.tb, outs: r.outs, bases: basesText_(r.bases),
          batter: r.batter, pitcher: r.pitcher, runs: r.runs, kind: hrKind_(r.runs), dir: DIR_NAME_[r.dir] || "", no: no[r.batter],
          count: r.count, sf: r.sf, ss: r.ss, f: tn.f, s: tn.s,
          sheet: sheet, vid: vid, sec: (t === undefined || t + ts.off < 0) ? null : t + ts.off });
      });
    });
    return { ok: true, season: s.label, hrs: hrs };
  });
}

/** 塁の表示（"一塁"〜"満塁"）。走者なしは "" */
function basesText_(label) {
  const s = String(label || "").trim();
  return (!s || s === "無塁" || s === "なし" || s === "走者なし") ? "" : s;
}

/** 打席前の状況（例: 一死一塁、無死走者なし） */
function situationText_(outs, bases) {
  return (["無死", "一死", "二死"][outs] || "") + (basesText_(bases) || "走者なし");
}

/** 球数の丸の色分け: アウト=赤 / 四死球=緑 / 安打・エラー=青 */
function playKind_(r) {
  if (isHitResult(r.result) || r.result === "失策") return "hit";
  if (r.result === "四球" || r.result === "死球" || r.result === "妨害") return "walk";
  return "out";
}

// 打球方向（0=投 1=左 2=左中 3=中 4=右中 5=右 6=邪）
const DIR_NAME_ = { "0": "ピッチャー", "1": "レフト", "2": "左中間", "3": "センター", "4": "右中間", "5": "ライト", "6": "ファウルゾーン" };

/** 打席の結果を文章にする（例: レフトへの2ランホームラン、セカンド…ではなく方向で「レフトフライ」） */
function playText_(r) {
  const res = r.result, d = DIR_NAME_[r.dir] || "";
  const to = d ? d + "への" : "";
  const hits = { "1塁打": "ヒット", "2塁打": "ツーベースヒット", "3塁打": "スリーベースヒット" };
  const err = r.errs > 0 ? "とエラー" : "";
  const cnt = r.count ? r.count + "から" : "";   // 安打だけ「1-0から」を付ける
  if (res === "4塁打") return cnt + to + hrKind_(r.runs) + "ホームラン" + err;
  if (hits[res]) return cnt + to + hits[res] + err;
  switch (res) {
    case "四球": return "フォアボールを選ぶ";
    case "死球": return "デッドボール";
    case "妨害": return "打撃妨害で出塁";
    case "空三振": return "空振り三振";
    case "見三振": return "見逃し三振";
    case "失策": return (d ? d + "の" : "") + "エラーで出塁";
    case "犠飛": return to + "犠牲フライ";
    case "犠打": return "送りバント";
    case "スクイズ": return "スクイズ";
    case "スク失敗": return "スクイズ失敗";
    case "3犠打失敗": return "スリーバント失敗（三振）";
    case "犠打失敗": return "送りバント失敗";
    case "生犠打": return to + "バントヒット";
    case "併殺": return to + "併殺打";
  }
  if (res === "ゴロ" || res === "フライ" || res === "ライナー") {
    if (!d) return res;
    if (r.dir === "6") return "ファウル" + res;
    if (r.dir === "2" || r.dir === "4") return d + "への" + res;
    return d + res;   // レフトフライ・ピッチャーゴロ
  }
  return res || "-";
}

/** 結果のあとの状況（例: 1アウト、一塁、3アウト）と、点が入ったときのスコア */
function playAfter_(r, shortF, shortS) {
  const ended = r.nTb !== r.tb || r.nInning !== r.inning;
  const added = outsAddedOf(r);
  let t;
  if (ended && added > 0) t = "3アウト";
  else {
    const b = basesText_(r.nBases);
    t = (added > 0 ? r.nOuts + "アウト" : "") + (b || (added > 0 || r.runs > 0 ? "" : "走者なし"));
  }
  if (r.runs > 0) t += (t ? " " : "") + shortF + " " + r.nSf + "-" + r.nSs + " " + shortS;
  return t;
}

/**
 * バッテリー欄の投手（登板順）と投球回。top=true→先攻チームの投手（裏の行）。
 * 一度降りて再び登板した投手は、登板ごとに分ける（例: 金田 (0.2)、野平 (0.1)、金田 (3)）。
 * 回を投げ切って降板したら "5"、次の回に登板して1アウトも取れずに降板したら "5.0"、
 * 途中のアウトは "5.1" "5.2"。
 */
function batteryOf_(rows, top) {
  const stints = [];
  rows.forEach(r => {
    if ((r.tb === "裏") !== top || !r.pitcher) return;
    let p = stints[stints.length - 1];
    if (!p || p.name !== r.pitcher) {   // 投手が替わったら新しい登板
      p = { name: r.pitcher, outs: 0, half: "", halfOuts: 0 };
      stints.push(p);
    }
    const h = r.inning + r.tb;
    if (p.half !== h) { p.half = h; p.halfOuts = 0; }   // 最後に投げた回のアウト数だけ数え直す
    const a = outsAddedOf(r);
    p.outs += a; p.halfOuts += a;
  });
  return stints.map(p => {
    const whole = Math.floor(p.outs / 3), part = p.outs % 3;
    return { name: p.name, ip: part ? whole + "." + part : (p.halfOuts === 0 ? whole + ".0" : String(whole)) };
  });
}

/**
 * 試合ページの面の切り替え（ページに埋め込んで使う。古い端末でも動くよう ES5 で書く）。
 * 面は横に並んでいて、左右にスクロールすると隣の面に移る。上のボタンを押しても移る。
 */
function gameTabs_(KEY, DEF) {
  var bar = document.querySelector(".gtabs"), box = document.getElementById("gpanes");
  if (!bar || !box) return;
  var btns = bar.querySelectorAll("button"), order = [], panes = [], cur = -1, i;
  for (i = 0; i < btns.length; i++) {
    order.push(btns[i].getAttribute("data-t"));
    panes.push(document.getElementById("gp-" + order[i]));
  }
  // 箱の高さを今の面に合わせる（隣の面が長くても下に余白が出ないように）
  function fit() { if (panes[cur]) box.style.height = panes[cur].offsetHeight + "px"; }
  function mark(j) {
    if (j === cur || j < 0 || j >= order.length) return;
    cur = j;
    for (var k = 0; k < btns.length; k++) btns[k].className = k === j ? "on" : "";
    try { sessionStorage.setItem(KEY, order[j]); } catch (e) {}
  }
  function go(j, smooth) {
    mark(j);
    var x = cur * box.clientWidth;
    if (smooth && box.scrollTo) box.scrollTo({ left: x, behavior: "smooth" });
    else box.scrollLeft = x;
    fit();
  }
  // 上に残している部分（見出し〜スコアボード）。その下から面の中身が始まる
  var head = document.querySelector(".ghead") || bar;
  function toTop() {   // 下の方にいたら、面の中身の先頭まで戻す
    var y = box.getBoundingClientRect().top + window.pageYOffset - head.offsetHeight;
    if (window.pageYOffset > y) window.scrollTo(0, Math.max(0, y));
  }
  var saved = null;
  try { saved = sessionStorage.getItem(KEY); } catch (e) {}
  var first = order.indexOf(saved), start = first >= 0 ? first : Math.max(0, order.indexOf(DEF));
  mark(start);
  // パスワードの入り口が閉じるまでは中身が隠れていて、幅も高さも0と測られる
  // （そのまま高さを合わせると、最初の面が高さ0で見えなくなる）。見えるようになってから合わせる
  (function waitShown() {
    if (!box.clientWidth) { setTimeout(waitShown, 50); return; }
    go(start, false);
  })();
  // 面の中身の大きさが変わったら（文字の読み込み、表の切り替えなど）高さを合わせ直す
  if (window.ResizeObserver) {
    var ro = new ResizeObserver(function () { fit(); });
    for (i = 0; i < panes.length; i++) if (panes[i]) ro.observe(panes[i]);
  }

  for (i = 0; i < btns.length; i++) {
    btns[i].onclick = (function (j) { return function () { toTop(); go(j, true); }; })(i);
  }
  // 指で横に動かしたとき: 動かしている間にボタンの色を変え、止まったら高さを合わせる
  var timer = null;
  box.addEventListener("scroll", function () {
    var j = Math.round(box.scrollLeft / Math.max(1, box.clientWidth));
    if (j !== cur) { mark(j); toTop(); }
    clearTimeout(timer);
    timer = setTimeout(fit, 120);
  }, { passive: true });
  window.addEventListener("resize", function () { box.scrollLeft = cur * box.clientWidth; fit(); });

  // スコアボードの回の数字 → 経過のその回へ
  var cells = document.querySelectorAll("[data-go]");
  for (i = 0; i < cells.length; i++) {
    cells[i].onclick = function () {
      go(order.indexOf("keika"), false);
      var el = document.getElementById(this.getAttribute("data-go"));
      // 上に残している部分に隠れないよう、その高さぶん手前で止める
      if (el) window.scrollTo(0, el.getBoundingClientRect().top + window.pageYOffset - head.offsetHeight - 4);
    };
  }
  // 成績の中の「打者成績／投手成績」
  var sb = document.querySelectorAll(".stabs button");
  for (i = 0; i < sb.length; i++) {
    sb[i].onclick = function () {
      for (var k = 0; k < sb.length; k++) {
        var on = sb[k] === this;
        sb[k].className = on ? "on" : "";
        var g = document.getElementById("gs-" + sb[k].getAttribute("data-s"));
        if (g) g.style.display = on ? "" : "none";
      }
      fit();
    };
  }
  // 経過の ▼ → その打席の動画リンクを出す／しまう
  var yb = document.querySelectorAll(".ytb");
  for (i = 0; i < yb.length; i++) {
    yb[i].onclick = function () {
      // 打者の行の後ろ（投手交代・結果の行の先）にあるリンクの行を探す
      var yl = this.parentNode.nextSibling;
      while (yl && yl.className !== "yl" && yl.className !== "pa") yl = yl.nextSibling;
      if (!yl || yl.className !== "yl") return;
      var open = yl.style.display === "none";
      yl.style.display = open ? "" : "none";
      this.className = open ? "ytb open" : "ytb";
      fit();
    };
  }
}

// YouTube概要欄用タイムスタンプの閲覧ページ（どの端末からでも見られる・コピーできる）
// タイムスタンプ本文の各行頭の時刻（M:SS / H:MM:SS）を deltaSec ぶんずらす（下限0）
function shiftTsText(text, deltaSec) {
  if (!deltaSec) return text;
  function fmt(s) {
    s = Math.max(0, s);
    var h = Math.floor(s / 3600), m = Math.floor(s % 3600 / 60), ss = s % 60;
    function p(n) { return (n < 10 ? "0" : "") + n; }
    return h > 0 ? h + ":" + p(m) + ":" + p(ss) : m + ":" + p(ss);
  }
  return text.split("\n").map(function (line) {
    // 行頭が "H:MM:SS " または "M:SS " で始まる行だけ時刻を補正
    var m = line.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?(\s)/);
    if (!m) return line;
    var sec = (m[3] != null)
      ? (parseInt(m[1], 10) * 3600 + parseInt(m[2], 10) * 60 + parseInt(m[3], 10))
      : (parseInt(m[1], 10) * 60 + parseInt(m[2], 10));
    return fmt(sec + deltaSec) + m[4] + line.slice(m[0].length);
  }).join("\n");
}

function renderTs(name, notice) {
  const url = siteUrl();
  const back = '<div class="top"><a target="_top" href="' + url + '?view=game&sheet=' +
    encodeURIComponent(name) + seasonQ() + '">‹ 試合へ戻る</a></div>';
  const info = getTsInfo_(name);
  let body = back + '<h1>📋 YouTube用タイムスタンプ</h1>';
  if (!info.text) {
    body += '<p class="sub">この試合はタイムスタンプが保存されていません。' +
      'スコアブックで記録・保存した試合のみ表示されます。</p>';
    return page("タイムスタンプ", body, false);
  }
  // 動画の登録（GETフォームなのでラッパー経由でも動く）。
  // ずれは「登録した値」で置き換える。概要欄用の時刻と、試合ページ「経過」の動画リンクの両方に効く
  const a = Math.abs(info.off);
  body += (notice ? '<p class="sub" style="color:#ffd479">' + esc(notice) + '</p>' : '') +
    '<div class="card"><div class="d">🎬 YouTube の動画とずれ</div>' +
    '<div class="sub" style="margin:4px 0 8px">動画のURLを登録すると、試合ページの「経過」から各打席の場面に飛べます。' +
    '動画の中で試合開始が 0:00 より後なら「＋」、前なら「−」で、そのずれを入れてください。</div>' +
    '<form method="get" action="' + url + '" target="_top">' +
    '<input type="hidden" name="view" value="ts">' + seasonHidden() +
    '<input type="hidden" name="sheet" value="' + esc(name) + '">' +
    '<input type="hidden" name="save" value="1">' +
    '<input name="yt" type="url" value="' + esc(info.url) + '" placeholder="https://www.youtube.com/watch?v=…" ' +
    'class="tsin" style="width:100%;margin-bottom:8px" aria-label="YouTubeの動画URL">' +
    '<div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap">ずれ ' +
    '<select name="sign" class="tsin"><option value="plus"' + (info.off >= 0 ? ' selected' : '') + '>＋</option>' +
    '<option value="minus"' + (info.off < 0 ? ' selected' : '') + '>−</option></select>' +
    '<input name="mm" type="number" value="' + Math.floor(a / 60) + '" min="0" class="tsin" style="width:4.5em" aria-label="分"> 分' +
    '<input name="ss" type="number" value="' + (a % 60) + '" min="0" max="59" class="tsin" style="width:4.5em" aria-label="秒"> 秒' +
    '<button class="tsbtn" style="margin-left:auto">登録</button></div>' +
    '</form>' +
    '<style>.tsbtn{border:none;border-radius:8px;padding:9px 16px;font-weight:700;color:#fff;' +
    'background:#2f6fdd;cursor:pointer;font-size:.9em}' +
    '.tsin{background:#0d0d10;color:#e9e9ec;border:1px solid #33343c;border-radius:8px;padding:8px;font-size:.92em}</style></div>';
  const text = shiftTsText(info.text, info.off);
  body += '<p class="sub">下の枠をタップ→「すべて選択」でコピーし、YouTubeの概要欄に貼り付けてください。</p>' +
    '<button class="btn" id="tscopy" onclick="tsCopy()" ' +
    'style="width:100%;border:none;border-radius:10px;padding:12px;font-weight:700;color:#fff;background:#2f6fdd;cursor:pointer">全文コピー</button>' +
    '<textarea id="tstext" readonly onclick="this.select()" ' +
    'style="width:100%;height:60vh;margin-top:10px;background:#0d0d10;color:#e9e9ec;border:1px solid #33343c;' +
    'border-radius:10px;padding:12px;font-size:.86em;line-height:1.6">' + esc(text) + '</textarea>' +
    '<script>function tsCopy(){var t=document.getElementById("tstext");' +
    'var d=function(){var b=document.getElementById("tscopy");b.textContent="コピーしました";' +
    'setTimeout(function(){b.textContent="全文コピー"},1800)};' +
    'if(navigator.clipboard&&navigator.clipboard.writeText){navigator.clipboard.writeText(t.value).then(d,' +
    'function(){t.select();document.execCommand("copy");d()})}else{t.select();document.execCommand("copy");d()}}' +
    // 補正適用後の再読み込みで二重補正にならないよう、URLから mm/ss/dir を消す
    'try{history.replaceState(null,"","?view=ts&sheet=' + encodeURIComponent(name) + seasonQ() + '")}catch(e){}<\/script>';
  return page("タイムスタンプ", body, false);
}

// ---- 過去の試合の YouTube リンクとずれを、概要欄のタイムスタンプから自動で登録する（一度きり）----
// YT_TS_DESC（ファイルの一番下）は、非公開の動画の概要欄（タイムスタンプが貼ってあるもの）を集めたもの。
// 1) タイムスタンプのシートに記録の時刻がある試合は、記録の時刻と概要欄の時刻を打席ごとに比べ、
//    差の真ん中の値をずれにする。動画は、打席の時刻がよく合い、試合が一番多く入っているものを選ぶ
//    （同じなら動画名の日付が試合と同じもの、動画名が日付だけのもの）。
// 2) 記録の時刻が無い試合（アプリでサイトに保存する前の 7〜8月の試合など）は、試合の日付の前後1日の動画から、
//    選手ごとの打席数が合う概要欄の部分を探し、その本文をタイムスタンプのシートに入れる（ずれは0）。
// 使い方: まず autoTsLinksDryRun() で確認 → 問題なければ autoTsLinks() を実行。
function autoTsLinksDryRun() { return autoTsLinks_(false); }
function autoTsLinks() { return autoTsLinks_(true); }

/**
 * YT_TS_DESC を読む。[{ id, title, len, day, parts: [{ tag, text, t: { "表": {選手: [秒…]}, "裏": {…} } }] }]
 * 概要欄は「【第1試合】」などの行で試合ごとに分ける
 */
function ytTsVideos_() {
  const GAME = /^【?第[0-9０-９一二三四五]+試合】?/;
  return YT_TS_DESC.map(function (f) {
    const secs = [];
    let cur = null;
    String(f[3]).split(/\r?\n/).forEach(function (line) {
      const s = line.trim();
      if (!cur || GAME.test(s)) { cur = { tag: (s.match(/第[0-9０-９一二三四五]+試合/) || [""])[0], lines: [] }; secs.push(cur); }
      cur.lines.push(line);
    });
    return {
      id: f[0], title: f[1], len: +f[2], day: (f[1].match(/^\d{8}/) || [""])[0],
      parts: secs.map(function (x) {
        const text = x.lines.join("\n").replace(/^\s+|\s+$/g, "");
        return { tag: x.tag, text: text, t: tsPaTimes_(text) };
      }).filter(function (x) { return Object.keys(x.t["表"]).length + Object.keys(x.t["裏"]).length > 0; })
    };
  });
}

/** 試合の打席数 cnt（"表|選手" → 数）と概要欄の部分 t の、選手ごとの打席数が合う割合 */
function paCountScore_(cnt, t) {
  const keys = {};
  Object.keys(cnt).forEach(function (k) { keys[k] = 1; });
  ["表", "裏"].forEach(function (k) { Object.keys(t[k]).forEach(function (n) { keys[k + "|" + n] = 1; }); });
  const all = Object.keys(keys);
  if (!all.length) return 0;
  const ok = all.filter(function (k) {
    const p = k.split("|"), a = t[p[0]][p[1]];
    return a && a.length === cnt[k];
  }).length;
  return ok / all.length;
}
function dayNum_(d) { return Date.UTC(+d.slice(0, 4), +d.slice(4, 6) - 1, +d.slice(6, 8)) / 86400000; }

/** 記録の時刻 raw と概要欄の時刻 part を比べる。{ off: ずれ, fit: 合った打席の割合, cover: 動画に入る打席の割合, pairs } */
function tsFit_(raw, part, len) {
  const diffs = [], all = [];
  ["表", "裏"].forEach(function (k) {
    Object.keys(raw[k]).forEach(function (who) {
      const b = part.t[k][who] || [];
      raw[k][who].forEach(function (s, j) {
        all.push(s);
        // 0:00 は「ずらして0より前になったので0にした」時刻かもしれないので使わない
        if (j < b.length && b[j] > 0) diffs.push(b[j] - s);
      });
    });
  });
  if (diffs.length < 5) return null;
  diffs.sort(function (x, y) { return x - y; });
  const off = diffs[Math.floor(diffs.length / 2)];
  const good = diffs.filter(function (d) { return Math.abs(d - off) <= 3; }).length;
  const inside = all.filter(function (s) { return s + off >= 0 && s + off <= len; }).length;
  return { off: off, fit: good / diffs.length, cover: inside / all.length, pairs: diffs.length };
}

function autoTsLinks_(apply) {
  const videos = ytTsVideos_();
  const out = [], made = [], none = [], noRaw = [], keep = [];
  let total = 0;
  const fmt = function (s) {
    const a = Math.abs(s);
    return (s < 0 ? "−" : "＋") + Math.floor(a / 60) + "分" + (a % 60) + "秒";
  };
  seasonList().filter(function (s) { return !s.statsSheet; }).forEach(function (s) {
    withSeason_(s.id, function () {
      const sh = ss().getSheetByName(TS_SHEET);
      const v = sh && sh.getLastRow() >= 2 ? sh.getRange(2, 1, sh.getLastRow() - 1, 5).getValues() : [];
      const has = {}, emptyRow = {};
      let changed = false;
      v.forEach(function (r, i) {
        const name = tsKeyOf(r[0]);
        const day = name.replace(/-/g, "").slice(0, 8);
        const raw = tsPaTimes_(String(r[1] || ""));
        if (!/^\d{8}$/.test(day)) return;
        if (!Object.keys(raw["表"]).length) { emptyRow[name] = 1; return; }
        has[name] = 1;
        let best = null;
        videos.forEach(function (vd) {
          // 動画名の日付が試合の日付とずれていることがある（夜の試合を翌日の日付で記録した等）ので、
          // 日付が違う動画も打席の時刻で比べる。その場合は合う打席を多めに求める
          const sameDay = vd.day === day ? 1 : 0;
          vd.parts.forEach(function (p) {
            const m = tsFit_(raw, p, vd.len);
            if (!m || m.fit < 0.6 || (!sameDay && (m.fit < 0.8 || m.pairs < 10))) return;
            const plain = vd.title === day ? 1 : 0;
            const c = !best ? 1 : m.cover > best.m.cover + 0.05 ? 1 : m.cover < best.m.cover - 0.05 ? -1 :
              sameDay !== best.sameDay ? sameDay - best.sameDay : plain !== best.plain ? plain - best.plain : m.fit - best.m.fit;
            if (c > 0) best = { vd: vd, p: p, m: m, plain: plain, sameDay: sameDay };
          });
        });
        if (!best) { none.push("  " + s.label + " / " + name); return; }
        const url = "https://www.youtube.com/watch?v=" + best.vd.id;
        const nowUrl = String(r[3] || "").trim(), nowOff = Math.round(+r[4] || 0);
        const same = youtubeIdOf_(nowUrl) === best.vd.id && nowOff === best.m.off;
        out.push("  " + s.label + " / " + name + " → 「" + best.vd.title + "」" + (best.p.tag ? best.p.tag : "") +
          " ずれ " + fmt(best.m.off) + "（合った打席 " + Math.round(best.m.fit * 100) + "%）" +
          (best.m.cover < 0.9 ? " ※ 動画に入っているのは試合の" + Math.round(best.m.cover * 100) + "%" : "") +
          (best.sameDay ? "" : " ※ 動画名の日付が試合と違います") +
          (same ? " ／ 登録済み" : (nowUrl ? " ／ 今の登録: " + nowUrl + " " + fmt(nowOff) : "")));
        if (same) return;
        // すでに別の動画・ずれが登録されている試合は、手で直した値かもしれないので書き換えない（ログに出すだけ）
        if (nowUrl) { keep.push(out.pop().replace(/^  /, "  ※ ")); return; }
        total++;
        if (apply) {
          sh.getRange(i + 2, 4, 1, 2).setValues([[url, best.m.off]]);
          try { CacheService.getScriptCache().remove("ts:" + name); } catch (e) {}
          changed = true;
        }
      });
      // 2) 記録の時刻が無い試合は、概要欄の本文から作る
      gameSheetNames().forEach(function (name) {
        if (has[name]) return;
        const day = name.replace(/-/g, "").slice(0, 8);
        const near = videos.filter(function (vd) { return vd.day && Math.abs(dayNum_(vd.day) - dayNum_(day)) <= 1; });
        if (!near.length) return;
        const cnt = {};
        rowsOf(name).forEach(function (r) {
          const k = r.tb + "|" + normName(r.batter);
          cnt[k] = (cnt[k] || 0) + 1;
        });
        const cands = [];
        near.forEach(function (vd) {
          vd.parts.forEach(function (p) {
            const score = paCountScore_(cnt, p.t);
            if (score < 0.7) return;
            const ts = [];
            ["表", "裏"].forEach(function (k) { Object.keys(p.t[k]).forEach(function (n) { ts.push.apply(ts, p.t[k][n]); }); });
            cands.push({
              vd: vd, p: p, score: score, sameDay: vd.day === day ? 1 : 0, plain: vd.title === day ? 1 : 0,
              // 0:00 は「ずらして0より前になったので0にした」時刻のことがあるので、動画に入っている打席に数えない
              cover: ts.filter(function (x) { return x > 0 && x <= vd.len; }).length / Math.max(1, ts.length),
              zeros: ts.filter(function (x) { return x === 0; }).length
            });
          });
        });
        if (!cands.length) { if (emptyRow[name]) noRaw.push("  " + s.label + " / " + name); return; }
        const cmp = function (a, b) {
          if (Math.abs(a.score - b.score) > 0.05) return b.score - a.score;
          if (Math.abs(a.cover - b.cover) > 0.05) return b.cover - a.cover;
          if (a.sameDay !== b.sameDay) return b.sameDay - a.sameDay;
          return b.plain - a.plain;
        };
        cands.sort(cmp);
        const best = cands[0];
        let text = best.p.text, off = 0, from = "";
        // 動画が試合の途中から始まり、概要欄の時刻が 0:00 に切り詰められている場合は、
        // 切り詰められていない別の動画の概要欄を本文にして、この動画とのずれを入れる（動画に入っていない打席はリンクを出さない）
        if (best.zeros > 1) {
          cands.filter(function (c) { return c !== best && c.zeros < best.zeros; })
            .sort(function (a, b) { return a.zeros - b.zeros; })
            .some(function (c) {
              const m = tsFit_(c.p.t, best.p, best.vd.len);
              if (!m || m.fit < 0.8) return false;
              text = c.p.text; off = m.off; from = "「" + c.vd.title + "」の概要欄の時刻から";
              return true;
            });
        }
        const url = "https://www.youtube.com/watch?v=" + best.vd.id;
        made.push("  " + s.label + " / " + name + " → 「" + best.vd.title + "」" + best.p.tag +
          "（打席数が合った選手 " + Math.round(best.score * 100) + "%）" + (from ? " " + from + "ずれ " + fmt(off) : "") +
          (best.cover < 0.9 ? " ※ 動画に入っているのは試合の" + Math.round(best.cover * 100) + "%" : "") +
          (best.sameDay ? "" : " ※ 動画名の日付が試合と違います"));
        total++;
        if (apply) {
          const at = tsRowOf_(name);
          at.sh.getRange(at.row, 2, 1, 4).setValues([[text, new Date(), url, off]]);
          if (!String(at.sh.getRange(1, 4).getValue())) at.sh.getRange(1, 4, 1, 2).setValues([["YouTube", "ずれ（秒）"]]);
          try { CacheService.getScriptCache().remove("ts:" + name); } catch (e) {}
        }
      });
      if (changed && !String(sh.getRange(1, 4).getValue())) sh.getRange(1, 4, 1, 2).setValues([["YouTube", "ずれ（秒）"]]);
    });
  });
  if (apply && total) {
    SpreadsheetApp.flush();
    invalidatePageCaches();
    publishAllSoon();
  }
  const msg = (apply ? "動画とずれを登録しました: " : "登録する試合（まだ変更していません）: ") + total + " 試合\n" + out.join("\n") +
    (keep.length ? "\n\nすでに登録があるので書き換えない試合（概要欄から計算した値と今の登録が違う）: " + keep.length + " 試合\n" + keep.join("\n") : "") +
    (made.length ? "\n\n記録の時刻が無かったので、概要欄の本文からタイムスタンプを作る試合: " + made.length + " 試合\n" + made.join("\n") : "") +
    (none.length ? "\n\n動画が見つからなかった試合（概要欄にタイムスタンプが無いなど）: " + none.length + " 試合\n" + none.join("\n") : "") +
    (noRaw.length ? "\n\nタイムスタンプのシートに打席の時刻が無い試合: " + noRaw.length + " 試合\n" + noRaw.join("\n") : "") +
    (apply ? "" : "\n\n問題なければ autoTsLinks() を実行してください。");
  Logger.log(msg);
  return msg;
}

// 非公開の動画の概要欄（タイムスタンプが貼ってあるもの）。2026-11-03 と 2026-12-11 にブラウザで集めた。autoTsLinks で使う
// 1つ = [動画ID, 動画名, 長さ（秒）, 概要欄の本文]
const YT_TS_DESC = [
  ["f_EEqn8aPuw", "20261012", 6886, "【第1試合】ハイライト\n25:45 4回裏 山村2ランホームラン\n29:57 5回表 金田タイムリーヒット\n42:27 6回裏 鵜飼エラー出塁（1点）\n43:51 6回裏 山村2点タイムリー2塁打\n50:57 7回裏 橋本タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.林\n0:00 第1打席 フライアウト\n14:20 第2打席 ゴロアウト\n27:29 第3打席 フライアウト\n35:51 第4打席 三振\n46:57 第5打席 死球\n55:29 第6打席 ゴロアウト\n\n2.谷\n1:35 第1打席 フライアウト\n15:31 第2打席 ゴロアウト\n28:27 第3打席 ゴロアウト\n36:58 第4打席 フライアウト\n47:16 第5打席 三振\n57:56 第6打席 ゴロアウト\n\n3.玉木\n2:02 第1打席 ゴロアウト\n15:50 第2打席 ゴロアウト\n28:41 第3打席 2塁打\n37:18 第4打席 2塁打\n51:50 第5打席 三振\n59:41 第6打席 ゴロアウト\n\n4.石田\n8:20 第1打席 ライナーアウト\n19:53 第2打席 ゴロアウト\n29:20 第3打席 ヒット\n37:42 第4打席 ゴロアウト\n53:09 第5打席 三振\n59:55 第6打席 ヒット\n\n5.金田\n9:23 第1打席 ゴロアウト\n21:06 第2打席 ゴロアウト\n29:49 第3打席 タイムリーヒット\n44:41 第4打席 三振\n54:05 第5打席 ヒット\n1:00:22 第6打席 三振\n\n6.大嶋\n9:49 第1打席 三振\n21:22 第2打席 三振\n30:12 第3打席 三振\n46:00 第4打席 三振\n54:52 第5打席 エラー出塁\n\n後攻チーム\n1.布目\n2:42 第1打席 三振\n11:26 第2打席 フライアウト\n19:13 第3打席 ライナーアウト\n31:06 第4打席 三振\n39:35 第5打席 ゴロアウト\n48:09 第6打席 2塁打\n57:26 第7打席 ゴロアウト\n\n2.仙田\n5:03 第1打席 ヒット\n12:17 第2打席 三振\n22:13 第3打席 三振\n32:26 第4打席 三振\n41:11 第5打席 三振\n49:18 第6打席 三振\n57:45 第7打席 ゴロアウト\n\n3.鵜飼\n6:10 第1打席 ゴロアウト\n13:47 第2打席 ライナーアウト\n23:35 第3打席 三振\n33:07 第4打席 エラー出塁\n42:17 第5打席 エラー出塁（1点）\n50:16 第6打席 ゴロアウト\n\n4.橋本\n7:20 第1打席 フライアウト\n16:13 第2打席 ゴロアウト\n24:18 第3打席 2塁打\n34:55 第4打席 ヒット\n42:40 第5打席 2塁打\n50:36 第6打席 タイムリー2塁打\n\n5.山村\n10:31 第1打席 ヒット\n17:20 第2打席 2塁打\n25:34 第3打席 2ランホームラン\n35:22 第4打席 フライアウト\n43:30 第5打席 2点タイムリー2塁打\n51:14 第6打席 ゴロアウト\n\n6.西村\n18:08 第1打席 三振\n26:03 第2打席 ゴロアウト\n38:39 第3打席 1H2E\n44:06 第4打席 ライナーアウト\n56:23 第5打席 ゴロアウト"],
  ["6SGkGxCnPFg", "20261027", 5353, "ハイライト\n4:46 1回表 石田ソロホームラン\n1:20:31 9回裏 大庭フライアウト\n\n各選手の打席\n先攻チーム\n1.野平\n0:00 第1打席 ゴロアウト\n12:30 第2打席 三振\n20:44 第3打席 三振\n35:53 第4打席 三振\n45:53 第5打席 ヒット\n58:34 第6打席 三振\n1:08:50 第7打席 2塁打\n1:24:37 第8打席 フライアウト\n\n2.石田\n4:30 第1打席 ソロホームラン\n13:21 第2打席 ゴロアウト\n26:57 第3打席 ヒット\n37:29 第4打席 フライアウト\n46:46 第5打席 ゴロアウト\n1:00:03 第6打席 ゴロアウト\n1:09:32 第7打席 三振\n1:25:02 第8打席 ゴロアウト\n\n3.仙田\n5:11 第1打席 ゴロアウト\n17:02 第2打席 ゴロアウト\n27:49 第3打席 ゴロアウト\n38:53 第4打席 四球\n47:11 第5打席 ゴロアウト\n1:00:23 第6打席 四球\n1:10:20 第7打席 四球\n\n4.鵜飼\n6:04 第1打席 ゴロアウト\n18:02 第2打席 ヒット\n28:16 第3打席 フライアウト\n39:40 第4打席 四球\n51:07 第5打席 フライアウト\n1:01:33 第6打席 ヒット\n1:12:18 第7打席 ゴロアウト\n\n5.橋本\n10:10 第1打席 ゴロアウト\n18:47 第2打席 ヒット\n28:52 第3打席 四球\n41:07 第4打席 三振\n52:25 第5打席 ゴロアウト\n1:02:11 第6打席 フライアウト\n1:22:37 第7打席 四球\n\n6.堀江\n12:02 第1打席 2塁打\n19:49 第2打席 三振\n30:23 第3打席 フライアウト\n44:42 第4打席 ゴロアウト\n52:47 第5打席 フライアウト\n1:07:42 第6打席 ゴロアウト\n1:24:14 第7打席 ゴロアウト\n\n後攻チーム\n1.大庭\n6:42 第1打席 ゴロアウト\n16:01 第2打席 ゴロアウト\n25:14 第3打席 ゴロアウト\n42:28 第4打席 ゴロアウト\n54:12 第5打席 ゴロアウト\n1:06:57 第6打席 2塁打\n1:20:09 第7打席 フライアウト\n1:27:52 第8打席 2塁打\n\n2.金田\n8:32 第1打席 ヒット\n16:15 第2打席 三振\n25:46 第3打席 三振\n43:20 第4打席 三振\n54:52 第5打席 三振\n1:07:28 第6打席 ゴロアウト\n1:20:57 第7打席 エラー出塁\n1:28:14 第8打席 三振\n\n3.中根\n9:07 第1打席 フライアウト\n22:05 第2打席 ヒット\n31:23 第3打席 三振\n43:51 第4打席 三振\n55:39 第5打席 ヒット\n1:13:50 第6打席 三振\n1:21:51 第7打席 ゴロアウト\n\n4.布目\n9:46 第1打席 ゴロアウト\n23:17 第2打席 三振\n32:38 第3打席 ライナーアウト\n48:06 第4打席 三振\n57:03 第5打席 フライアウト\n1:15:16 第6打席 ヒット\n1:25:49 第7打席 ゴロアウト\n\n5.山村\n14:58 第1打席 ゴロアウト\n24:04 第2打席 2塁打\n33:05 第3打席 四球\n49:32 第4打席 ゴロアウト\n1:03:12 第5打席 三振\n1:16:38 第6打席 四球\n1:26:49 第7打席 ゴロアウト\n\n6.冨髙\n34:43 第1打席 三振\n49:49 第2打席 三振\n1:05:40 第3打席 三振\n1:18:15 第4打席 四球\n1:27:08 第5打席 四球"],
  ["wJioOt9M0cQ", "20261101", 6675, "ハイライト\n25:20 2回裏 大嶋エラー出塁（1点）\n28:22 2回裏 中根四球（打点1）\n30:29 2回裏 橋本タイムリーヒット\n31:46 2回裏 金田四球（打点1）\n41:14 3回表 山村四球（打点1）\n58:08 4回裏 橋本2点タイムリー2塁打\n1:16:29 6回表 林四球（打点1）\n1:17:44 6回表 大庭フライアウト\n1:30:02 6回裏 橋本四球（打点1）\n1:47:33 9回表 鵜飼2ランホームラン\n\n要確認（ヒット/エラー協議）\n56:06 4回裏 布目\n\n各選手の打席\n先攻チーム\n1.新井\n1:31 第1打席 三振\n19:44 第2打席 三振\n43:59 第3打席 フライアウト\n1:01:25 第4打席 ゴロアウト\n1:15:14 第5打席 ヒット\n1:34:24 第6打席 ゴロアウト\n1:44:53 第7打席 ゴロアウト\n\n2.林\n4:50 第1打席 三振\n34:23 第2打席 四球\n48:10 第3打席 ヒット\n1:02:09 第4打席 四球\n1:15:39 第5打席 四球（打点1）\n1:34:42 第6打席 ゴロアウト\n1:45:47 第7打席 四球\n\n3.大庭\n6:47 第1打席 ゴロアウト\n35:46 第2打席 四球\n49:21 第3打席 ヒット\n1:03:10 第4打席 ヒット\n1:16:40 第5打席 フライアウト\n1:38:09 第6打席 ヒット\n1:46:46 第7打席 ゴロアウト\n\n4.鵜飼\n13:55 第1打席 2塁打\n37:15 第2打席 四球\n50:00 第3打席 ゴロアウト\n1:03:45 第4打席 フライアウト\n1:18:58 第5打席 三振\n1:38:51 第6打席 ヒット\n1:47:05 第7打席 2ランホームラン\n\n5.原田\n15:54 第1打席 ゴロアウト\n38:34 第2打席 三振\n50:14 第3打席 三振\n1:10:58 第4打席 ゴロアウト\n1:31:20 第5打席 ゴロアウト\n1:39:22 第6打席 ゴロアウト\n1:47:46 第7打席 四球\n\n6.山村\n16:11 第1打席 ゴロアウト\n40:14 第2打席 四球（打点1）\n51:15 第3打席 ゴロアウト\n1:12:28 第4打席 四球\n1:32:39 第5打席 四球\n1:39:38 第6打席 ゴロアウト\n1:49:48 第7打席 フライアウト\n\n7.冨髙\n18:16 第1打席 四球\n41:27 第2打席 三振\n59:07 第3打席 三振\n1:13:18 第4打席 四球\n1:34:03 第5打席 ヒット\n1:40:17 第6打席 フライアウト\n\n後攻チーム\n1.金田\n7:46 第1打席 三振\n23:08 第2打席 四球\n30:47 第3打席 四球（打点1）\n52:34 第4打席 エラー出塁\n58:27 第5打席 三振\n1:20:27 第6打席 三振\n1:30:14 第7打席 三振\n1:43:01 第8打席 エラー出塁\n\n2.大嶋\n10:55 第1打席 フライアウト\n24:23 第2打席 エラー出塁（1点）\n32:00 第3打席 併殺\n53:38 第4打席 フライアウト\n1:04:28 第5打席 ゴロアウト\n1:21:55 第6打席 フライアウト\n1:35:08 第7打席 ライナーアウト\n1:43:47 第8打席 ゴロアウト\n\n3.野平\n11:40 第1打席 四球\n25:35 第2打席 ゴロアウト\n44:56 第3打席 三振\n54:18 第4打席 ヒット\n1:06:30 第5打席 三振\n1:23:11 第6打席 四球\n1:36:06 第7打席 ゴロアウト\n1:44:34 第8打席 フライアウト\n\n4.布目\n12:37 第1打席 四球\n26:19 第2打席 四球\n46:37 第3打席 2塁打\n54:36 第4打席 ヒット\n1:07:48 第5打席 ヒット\n1:24:41 第6打席 四球\n1:37:21 第7打席 ゴロアウト\n\n5.中根\n13:27 第1打席 フライアウト\n27:00 第2打席 四球（打点1）\n47:14 第3打席 フライアウト\n56:21 第4打席 ゴロアウト\n1:08:22 第5打席 エラー出塁\n1:26:45 第6打席 ヒット\n1:41:04 第7打席 ゴロアウト\n\n6.橋本\n21:20 第1打席 四球\n28:44 第2打席 タイムリーヒット\n47:41 第3打席 ゴロアウト\n57:43 第4打席 2点タイムリー2塁打\n1:09:40 第5打席 三振\n1:28:08 第6打席 四球（打点1）\n1:42:00 第7打席 四球"],
  ["7sC8cybPWzA", "20261004②", 1100, "ハイライト\n3:25 1回表 鵜飼ゴロアウト\n17:06 2回裏 橋本ソロホームラン\n\n各選手の打席\n先攻チーム\n1.石田\n0:00 第1打席 四球\n12:38 第2打席 三振\n24:05 第3打席 三振\n34:13 第4打席 三振\n\n2.玉木\n1:52 第1打席 2塁打\n13:40 第2打席 三振\n24:55 第3打席 三振\n39:48 第4打席 ゴロアウト\n\n3.中根\n2:17 第1打席 三振\n14:23 第2打席 四球\n28:33 第3打席 三振\n41:03 第4打席 三振\n\n4.鵜飼\n3:18 第1打席 ゴロアウト\n15:28 第2打席 三振\n29:49 第3打席 フライアウト\n42:06 第4打席 ヒット\n\n5.林\n3:48 第1打席 三振\n22:19 第2打席 ゴロアウト\n31:36 第3打席 四球\n42:47 第4打席 三振\n\n6.吉田\n11:08 第1打席 四球\n23:28 第2打席 四球\n32:42 第3打席 四球\n\n後攻チーム\n1.橋本\n4:55 第1打席 四球\n16:29 第2打席 ソロホームラン\n26:58 第3打席 3塁打\n39:12 第4打席 三振\n\n2.山村\n7:11 第1打席 2塁打\n17:24 第2打席 三振\n27:57 第3打席 三振\n43:48 第4打席 ゴロアウト\n\n3.梅谷\n8:00 第1打席 四球\n18:17 第2打席 三振\n34:50 第3打席 ゴロアウト\n44:53 第4打席 2塁打\n\n4.大嶋\n9:03 第1打席 ゴロアウト\n21:36 第2打席 三振\n36:17 第3打席 ヒット\n45:18 第4打席 フライアウト\n\n5.金田\n9:26 第1打席 三振\n25:33 第2打席 ゴロアウト\n37:41 第3打席 四球\n45:57 第4打席 フライアウト\n\n6.堀江\n10:22 第1打席 三振\n26:25 第2打席 ゴロアウト\n38:37 第3打席 フライアウト"],
  ["K3avyig8OaM", "20261006", 6056, "【第1試合】\nハイライト\n50:35 8回裏 杉江タイムリーヒット\n53:11 8回裏 玉木タイムリーヒット\n54:14 8回裏 鵜飼タイムリーヒット\n58:20 9回表 仙田タイムリー3塁打\n\n各選手の打席\n先攻チーム\n1.野平\n0:00 第1打席 ゴロアウト\n8:37 第2打席 ゴロアウト\n16:24 第3打席 三振\n27:02 第4打席 三振\n34:06 第5打席 ライナーアウト\n45:46 第6打席 三振\n57:15 第7打席 ヒット\n\n2.仙田\n0:34 第1打席 ヒット\n8:57 第2打席 三振\n19:44 第3打席 フライアウト\n28:12 第4打席 三振\n38:59 第5打席 フライアウト\n46:27 第6打席 三振\n58:08 第7打席 タイムリー3塁打\n\n3.藤田\n1:25 第1打席 ライナーアウト\n9:54 第2打席 ゴロアウト\n21:14 第3打席 ゴロアウト\n28:59 第4打席 ライナーアウト\n40:04 第5打席 ゴロアウト\n47:48 第6打席 ゴロアウト\n58:41 第7打席 ゴロアウト\n\n4.石田\n2:38 第1打席 ゴロアウト\n13:50 第2打席 三振\n22:17 第3打席 2塁打\n32:46 第4打席 ゴロアウト\n41:23 第5打席 ゴロアウト\n55:54 第6打席 ヒット\n\n5.橋本\n7:05 第1打席 2塁打\n15:36 第2打席 フライアウト\n23:03 第3打席 ゴロアウト\n33:33 第4打席 ゴロアウト\n44:41 第5打席 2塁打\n56:35 第6打席 併殺\n\n後攻チーム\n1.杉江\n3:11 第1打席 三振\n11:14 第2打席 三振\n17:42 第3打席 三振\n25:03 第4打席 三振\n31:58 第5打席 三振\n38:13 第6打席 三振\n43:59 第7打席 ゴロアウト\n50:04 第8打席 タイムリーヒット\n54:28 第9打席 ゴロアウト\n\n2.布目\n5:11 第1打席 3塁打\n12:32 第2打席 ゴロアウト\n18:13 第3打席 三振\n26:07 第4打席 ゴロアウト\n34:47 第5打席 三振\n41:37 第6打席 2塁打\n48:13 第7打席 2塁打\n50:53 第8打席 四球\n54:47 第9打席 三振\n\n3.玉木\n5:37 第1打席 ゴロアウト\n13:17 第2打席 フライアウト\n19:03 第3打席 フライアウト\n30:18 第4打席 フライアウト\n35:55 第5打席 1H1E\n42:29 第6打席 フライアウト\n49:15 第7打席 ヒット\n51:59 第8打席 タイムリーヒット\n\n4.鵜飼\n6:28 第1打席 ゴロアウト\n17:07 第2打席 2塁打\n24:30 第3打席 ゴロアウト\n31:01 第4打席 ゴロアウト\n37:43 第5打席 ゴロアウト\n43:15 第6打席 三振\n49:37 第7打席 ゴロアウト\n53:25 第8打席 タイムリーヒット\n\n【第2試合】\nハイライト\n1:14:48 2回表 藤田3ランホームラン\n1:18:57 2回裏 布目2ランホームラン\n1:21:07 2回裏 鵜飼ソロホームラン\n1:31:08 3回裏 鵜飼ソロホームラン\n1:37:46 4回表 藤田タイムリーヒット\n1:38:36 4回表 石田タイムリーヒット\n1:39:38 4回表 橋本タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.野平\n1:01:10 第1打席 ゴロアウト\n1:12:12 第2打席 ヒット\n1:16:41 第3打席 フライアウト\n1:28:25 第4打席 四球\n1:35:39 第5打席 フライアウト\n1:39:52 第6打席 三振\n\n2.仙田\n1:02:45 第1打席 ゴロアウト\n1:12:51 第2打席 三振\n1:23:47 第3打席 四球\n1:29:20 第4打席 三振\n1:36:15 第5打席 四球\n\n3.藤田\n1:03:27 第1打席 四球\n1:14:09 第2打席 3ランホームラン\n1:25:20 第3打席 併殺\n1:33:13 第4打席 フライアウト\n1:37:06 第5打席 タイムリーヒット\n\n4.石田\n1:04:16 第1打席 ゴロアウト\n1:15:05 第2打席 ゴロアウト\n1:26:06 第3打席 1H1E\n1:34:14 第4打席 2塁打\n1:38:01 第5打席 タイムリーヒット\n\n5.橋本\n1:10:44 第1打席 四球\n1:15:51 第2打席 四球\n1:27:12 第3打席 ヒット\n1:34:51 第4打席 四球\n1:38:50 第5打席 タイムリーヒット\n\n後攻チーム\n1.杉江\n1:05:18 第1打席 四球\n1:17:13 第2打席 四球\n1:21:23 第3打席 三振\n1:31:23 第4打席 ゴロアウト\n\n2.布目\n1:07:32 第1打席 ゴロアウト\n1:18:38 第2打席 2ランホームラン\n1:22:36 第3打席 フライアウト\n1:32:48 第4打席 ゴロアウト\n\n3.玉木\n1:08:44 第1打席 フライアウト\n1:19:11 第2打席 ゴロアウト\n1:29:59 第3打席 フライアウト\n\n4.鵜飼\n1:09:19 第1打席 三振\n1:20:23 第2打席 ソロホームラン\n1:30:43 第3打席 ソロホームラン"],
  ["x4lvHhoVjPo", "20261004", 4327, "ハイライト\n7:26 1回表 鵜飼タイムリー2塁打\n8:19 1回表 石田エラー出塁（2点）\n29:18 4回表 石田2ランホームラン\n44:14 6回表 鵜飼フライアウト\n50:54 7回表 玉木2点タイムリー2塁打\n56:08 7回表 林四球（打点1）\n57:55 7回表 吉田四球（打点1）\n58:23 7回表 石田満塁ホームラン\n1:03:00 7回表 吉田四球（打点1）\n1:03:39 7回表 石田タイムリーヒット\n1:05:22 7回表 玉木四球（打点1）\n1:05:55 7回表 中根フライアウト\n1:06:12 7回表 鵜飼3ランホームラン\n\n各選手の打席\n先攻チーム\n1.石田\n0:00 第1打席 四球\n7:46 第2打席 エラー出塁（2点）\n15:46 第3打席 フライアウト\n28:57 第4打席 2ランホームラン\n36:16 第5打席 フライアウト\n49:54 第6打席 2塁打\n58:08 第7打席 満塁ホームラン\n1:03:14 第8打席 タイムリーヒット\n\n2.玉木\n2:16 第1打席 フライアウト\n8:37 第2打席 フライアウト\n21:24 第3打席 フライアウト\n29:40 第4打席 三振\n40:53 第5打席 フライアウト\n50:29 第6打席 2点タイムリー2塁打\n58:39 第7打席 四球\n1:03:57 第8打席 四球（打点1）\n\n3.中根\n2:50 第1打席 エラー出塁\n12:26 第2打席 ゴロアウト\n22:42 第3打席 三振\n30:23 第4打席 フライアウト\n42:04 第5打席 1H2E\n51:10 第6打席 四球\n59:57 第7打席 ゴロアウト\n1:05:36 第8打席 フライアウト\n\n4.鵜飼\n3:37 第1打席 タイムリー2塁打\n13:29 第2打席 ヒット\n24:00 第3打席 フライアウト\n33:19 第4打席 三振\n42:58 第5打席 フライアウト\n52:28 第6打席 エラー出塁\n1:00:25 第7打席 四球\n1:06:19 第8打席 3ランホームラン\n\n5.林\n7:39 第1打席 ゴロアウト\n14:12 第2打席 フライアウト\n27:53 第3打席 ゴロアウト\n34:38 第4打席 ゴロアウト\n44:31 第5打席 ゴロアウト\n55:14 第6打席 四球（打点1）\n1:01:11 第7打席 四球\n1:06:29 第8打席 ヒット\n\n6.吉田\n14:33 第1打席 四球\n28:32 第2打席 2塁打\n35:18 第3打席 死球\n48:48 第4打席 ヒット\n56:21 第5打席 四球（打点1）\n1:02:00 第6打席 四球（打点1）\n1:07:27 第7打席 ゴロアウト\n\n後攻チーム\n1.橋本\n9:34 第1打席 フライアウト\n17:45 第2打席 2塁打\n26:26 第3打席 フライアウト\n39:00 第4打席 ライナーアウト\n1:09:05 第5打席 フライアウト\n\n2.山村\n11:13 第1打席 ゴロアウト\n18:37 第2打席 ヒット\n27:01 第3打席 三振\n39:34 第4打席 フライアウト\n1:09:54 第5打席 フライアウト\n\n3.梅谷\n11:47 第1打席 フライアウト\n19:11 第2打席 三振\n31:01 第3打席 フライアウト\n45:20 第4打席 四球\n1:10:07 第5打席 三振\n\n4.大嶋\n16:17 第1打席 フライアウト\n19:50 第2打席 三振\n31:55 第3打席 三振\n46:33 第4打席 フライアウト\n\n5.金田\n24:25 第1打席 エラー出塁\n32:48 第2打席 ゴロアウト\n47:17 第3打席 三振\n\n6.堀江\n25:25 第1打席 三振\n37:36 第2打席 三振\n48:29 第3打席 フライアウト"],
  ["XR81biQvg4I", "20260923第2試合", 1533, "ハイライト\n5:11 1回裏 堀江2ランホームラン\n9:19 1回裏 鵜飼エラー出塁（2点）\n18:14 3回表 藤田2ランホームラン\n\n各選手の打席\n先攻チーム\n1.原田\n0:08 第1打席 三振\n2:25 第2打席 三振\n11:38 第3打席 ヒット\n17:10 第4打席 2塁打\n18:29 第5打席 三振\n23:50 第6打席 三振\n\n2.仙田\n0:39 第1打席 フライアウト\n10:22 第2打席 フライアウト\n11:58 第3打席 三振\n17:33 第4打席 フライアウト\n19:15 第5打席 三振\n24:27 第6打席 三振\n\n3.藤田\n1:05 第1打席 2塁打\n10:54 第2打席 2塁打\n13:48 第3打席 ゴロアウト\n18:12 第4打席 2ランホームラン\n22:27 第5打席 フライアウト\n\n後攻チーム\n1.野平\n3:05 第1打席 四球\n5:58 第2打席 四球\n9:33 第3打席 フライアウト\n20:34 第4打席 三振\n\n2.玉木\n4:46 第1打席 フライアウト\n6:46 第2打席 四球\n14:01 第3打席 フライアウト\n21:26 第4打席 三振\n\n3.堀江\n5:03 第1打席 2ランホームラン\n7:38 第2打席 三振\n15:36 第3打席 三振\n22:07 第4打席 フライアウト\n\n4.鵜飼\n5:24 第1打席 2塁打\n8:52 第2打席 エラー出塁（2点）\n16:33 第3打席 フライアウト"],
  ["sHZM_Xo_5RU", "20260922", 7341, "ハイライト\n19:03 2回裏 中根タイムリー2塁打\n21:07 2回裏 橋本タイムリーヒット\n1:09:13 8回表 西村タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.大庭\n1:03 第1打席 ゴロアウト\n13:30 第2打席 三振\n26:38 第3打席 三振\n38:48 第4打席 フライアウト\n51:19 第5打席 三振\n1:03:30 第6打席 ゴロアウト\n1:14:23 第7打席 ライナーアウト\n\n2.大嶋\n3:00 第1打席 ゴロアウト\n14:04 第2打席 三振\n28:34 第3打席 三振\n44:28 第4打席 三振\n52:30 第5打席 四球\n1:06:01 第6打席 エラー出塁\n1:15:39 第7打席 三振\n\n3.野平\n3:38 第1打席 ヒット\n21:33 第2打席 ゴロアウト\n29:20 第3打席 ゴロアウト\n45:55 第4打席 ゴロアウト\n53:51 第5打席 三振\n1:06:55 第6打席 四球\n1:16:36 第7打席 三振\n\n4.西村\n4:03 第1打席 ゴロアウト\n21:52 第2打席 フライアウト\n36:36 第3打席 ゴロアウト\n46:26 第4打席 フライアウト\n55:13 第5打席 三振\n1:07:47 第6打席 タイムリーヒット\n\n5.冨髙\n11:58 第1打席 三振\n22:48 第2打席 ゴロアウト\n38:15 第3打席 ゴロアウト\n48:58 第4打席 四球\n1:00:21 第5打席 ゴロアウト\n1:09:42 第6打席 フライアウト\n\n後攻チーム\n1.上坂\n4:44 第1打席 三振\n14:44 第2打席 三振\n21:22 第3打席 ゴロアウト\n33:46 第4打席 三振\n46:45 第5打席 ゴロアウト\n1:10:39 第6打席 三振\n\n2.金田\n7:30 第1打席 ヒット\n15:59 第2打席 三振\n23:12 第3打席 三振\n35:30 第4打席 ゴロアウト\n47:56 第5打席 三振\n1:12:21 第6打席 フライアウト\n\n3.梅谷\n8:00 第1打席 ヒット\n16:51 第2打席 四球\n24:28 第3打席 フライアウト\n39:07 第4打席 ゴロアウト\n48:38 第5打席 ゴロアウト\n1:13:01 第6打席 三振\n\n4.玉木\n8:50 第1打席 三振\n18:05 第2打席 ヒット\n25:23 第3打席 三振\n40:18 第4打席 四球\n56:03 第5打席 ゴロアウト\n\n5.中根\n10:10 第1打席 エラー出塁\n18:32 第2打席 タイムリー2塁打\n29:59 第3打席 ヒット\n41:26 第4打席 フライアウト\n57:24 第5打席 ゴロアウト\n\n6.橋本\n11:04 第1打席 三振\n19:18 第2打席 タイムリーヒット\n32:24 第3打席 三振\n43:13 第4打席 三振\n58:34 第5打席 三振"],
  ["04LBsDdloG8", "20260923第１試合", 4432, "ハイライト\n7:21 1回表 野平タイムリー2塁打\n7:45 1回表 玉木2点タイムリー2塁打\n14:34 2回裏 原田ソロホームラン\n20:31 2回裏 仙田タイムリーヒット\n22:59 2回裏 原田タイムリーヒット\n34:13 4回表 鵜飼ソロホームラン\n37:02 4回裏 藤田2ランホームラン\n40:24 4回裏 原田タイムリー2塁打\n54:57 6回裏 藤田2ランホームラン\n1:04:12 8回表 鵜飼ソロホームラン\n1:09:35 8回裏 藤田フライアウト\n1:12:42 9回表 玉木タイムリー3塁打\n\n各選手の打席\n先攻チーム\n1.野平\n0:30 第1打席 四球\n7:15 第2打席 タイムリー2塁打\n12:57 第3打席 フライアウト\n27:34 第4打席 フライアウト\n34:28 第5打席 ゴロアウト\n46:36 第6打席 ヒット\n50:08 第7打席 フライアウト\n58:43 第8打席 フライアウト\n1:04:32 第9打席 ヒット\n1:11:28 第10打席 フライアウト\n\n2.玉木\n3:05 第1打席 フライアウト\n7:39 第2打席 2点タイムリー2塁打\n13:24 第3打席 ゴロアウト\n32:27 第4打席 ライナーアウト\n41:42 第5打席 ゴロアウト\n47:40 第6打席 エラー出塁\n56:05 第7打席 フライアウト\n1:02:34 第8打席 フライアウト\n1:05:07 第9打席 ゴロアウト\n1:11:50 第10打席 タイムリー3塁打\n\n3.堀江\n4:01 第1打席 三振\n7:58 第2打席 フライアウト\n24:59 第3打席 ゴロアウト\n33:30 第4打席 フライアウト\n42:47 第5打席 フライアウト\n48:07 第6打席 フライアウト\n57:15 第7打席 2塁打\n1:03:51 第8打席 フライアウト\n1:10:13 第9打席 ゴロアウト\n1:12:56 第10打席 フライアウト\n\n4.鵜飼\n5:52 第1打席 四球\n12:20 第2打席 ゴロアウト\n26:53 第3打席 フライアウト\n34:09 第4打席 ソロホームラン\n43:41 第5打席 フライアウト\n49:27 第6打席 ゴロアウト\n57:57 第7打席 三振\n1:04:04 第8打席 ソロホームラン\n1:11:11 第9打席 2塁打\n\n後攻チーム\n1.原田\n8:24 第1打席 フライアウト\n13:50 第2打席 ソロホームラン\n17:58 第3打席 ゴロアウト\n22:59 第4打席 タイムリーヒット\n29:03 第5打席 三振\n34:57 第6打席 ゴロアウト\n37:22 第7打席 2塁打\n40:06 第8打席 タイムリー2塁打\n44:53 第9打席 三振\n53:48 第10打席 ゴロアウト\n55:15 第11打席 フライアウト\n1:01:30 第12打席 三振\n1:06:58 第13打席 エラー出塁\n1:09:57 第14打席 ゴロアウト\n\n2.仙田\n10:18 第1打席 フライアウト\n15:02 第2打席 四球\n19:13 第3打席 タイムリーヒット\n23:19 第4打席 三振\n29:58 第5打席 三振\n36:03 第6打席 四球\n38:26 第7打席 ヒット\n40:48 第8打席 三振\n45:43 第9打席 三振\n53:55 第10打席 1H1E\n59:39 第11打席 フライアウト\n1:02:03 第12打席 フライアウト\n1:08:58 第13打席 ヒット\n\n3.藤田\n11:28 第1打席 ゴロアウト\n16:08 第2打席 エラー出塁\n20:45 第3打席 ゴロアウト\n28:09 第4打席 エラー出塁\n31:46 第5打席 ゴロアウト\n36:52 第6打席 2ランホームラン\n38:45 第7打席 フライアウト\n43:59 第8打席 ゴロアウト\n51:03 第9打席 ゴロアウト\n54:38 第10打席 2ランホームラン\n1:01:11 第11打席 エラー出塁\n1:05:38 第12打席 ゴロアウト\n1:09:27 第13打席 フライアウト"],
  ["-hezxWxIUMA", "20260917 A面第2試合", 4916, "ハイライト\n4:16 1回表 玉木2点タイムリー2塁打\n11:54 1回裏 鵜飼タイムリーヒット\n20:37 2回表 石田タイムリーヒット\n25:59 2回裏 鵜飼フライアウト\n42:52 4回裏 吉田2ランホームラン\n46:24 5回表 梅谷ソロホームラン\n58:37 6回表 梅谷3ランホームラン\n1:07:17 6回裏 仙田タイムリーヒット\n1:16:06 7回表 野平タイムリー2塁打\n1:20:15 7回裏 堀江ソロホームラン\n\n各選手の打席\n先攻チーム\n1.梅谷\n0:00 第1打席 フライアウト\n18:00 第2打席 四球\n29:03 第3打席 ライナーアウト\n46:13 第4打席 ソロホームラン\n56:45 第5打席 3ランホームラン\n1:14:35 第6打席 フライアウト\n\n2.野平\n2:20 第1打席 四球\n19:08 第2打席 四球\n30:05 第3打席 ゴロアウト\n46:45 第4打席 ゴロアウト\n59:05 第5打席 四球\n1:15:24 第6打席 タイムリー2塁打\n\n3.石田\n3:33 第1打席 2塁打\n20:19 第2打席 タイムリーヒット\n35:06 第3打席 ゴロアウト\n48:22 第4打席 2塁打\n1:00:24 第5打席 2塁打\n1:16:24 第6打席 ゴロアウト\n\n4.玉木\n4:01 第1打席 2点タイムリー2塁打\n20:53 第2打席 三振\n36:30 第3打席 四球\n48:52 第4打席 ゴロアウト\n1:00:44 第5打席 三振\n1:17:04 第6打席 フライアウト\n\n5.林\n4:33 第1打席 三振\n22:02 第2打席 三振\n37:42 第3打席 ゴロアウト\n52:39 第4打席 四球\n1:02:06 第5打席 三振\n\n6.大嶋\n5:49 第1打席 フライアウト\n22:48 第2打席 ゴロアウト\n38:49 第3打席 フライアウト\n55:06 第4打席 三振\n1:11:54 第5打席 四球\n\n7.俣野\n16:20 第1打席 四球\n27:49 第2打席 ゴロアウト\n45:13 第3打席 フライアウト\n56:20 第4打席 ヒット\n1:13:28 第5打席 ヒット\n\n後攻チーム\n1.吉田\n7:10 第1打席 四球\n14:30 第2打席 フライアウト\n30:49 第3打席 四球\n42:44 第4打席 2ランホームラン\n51:03 第5打席 ヒット\n1:07:33 第6打席 三振\n\n2.藤田\n9:30 第1打席 四球\n23:57 第2打席 フライアウト\n32:46 第3打席 三振\n43:16 第4打席 ヒット\n51:37 第5打席 ゴロアウト\n1:10:18 第6打席 三振\n\n3.山村\n10:43 第1打席 ゴロアウト\n25:13 第2打席 3塁打\n34:05 第3打席 フライアウト\n44:17 第4打席 フライアウト\n1:03:07 第5打席 1H1E\n1:17:22 第6打席 フライアウト\n\n4.鵜飼\n11:30 第1打席 タイムリーヒット\n25:47 第2打席 フライアウト\n34:22 第3打席 フライアウト\n44:35 第4打席 三振\n1:05:05 第5打席 四球\n1:18:50 第6打席 ゴロアウト\n\n5.堀江\n12:10 第1打席 三振\n26:14 第2打席 ヒット\n39:51 第3打席 ゴロアウト\n49:25 第4打席 ゴロアウト\n1:05:46 第5打席 ゴロアウト\n1:19:45 第6打席 ソロホームラン\n\n6.仙田\n13:35 第1打席 四球\n27:21 第2打席 フライアウト\n41:48 第3打席 ヒット\n50:26 第4打席 ゴロアウト\n1:07:04 第5打席 タイムリーヒット\n1:20:33 第6打席 三振"],
  ["2eZZxr2tkpU", "20260917 B面第1試合", 6548, "ハイライト\n1:52 1回表 冨髙ソロホームラン\n3:59 1回表 西村2ランホームラン\n5:29 1回表 新井ソロホームラン\n10:07 1回裏 梅谷ソロホームラン\n15:03 1回裏 林エラー出塁（1点）\n15:56 1回裏 大嶋タイムリーヒット\n19:05 1回裏 梅谷フライアウト\n20:23 1回裏 野平2点タイムリー3塁打\n55:22 4回裏 石田四球（打点1）\n59:09 5回表 西村3ランホームラン\n1:21:45 7回表 橋本2ランホームラン\n1:25:19 7回裏 梅谷ソロホームラン\n1:27:24 7回裏 玉木3ランホームラン\n1:44:56 9回表 冨髙2ランホームラン\n\n各選手の打席\n先攻チーム\n1.冨髙\n0:00 第1打席 ソロホームラン\n5:44 第2打席 ゴロアウト\n29:07 第3打席 フライアウト\n43:20 第4打席 三振\n1:02:08 第5打席 ヒット\n1:18:25 第6打席 三振\n1:30:30 第7打席 ゴロアウト\n1:44:27 第8打席 2ランホームラン\n\n2.布目\n2:17 第1打席 ゴロアウト\n21:21 第2打席 2塁打\n30:16 第3打席 ヒット\n56:41 第4打席 2塁打\n1:02:41 第5打席 フライアウト\n1:19:47 第6打席 四球\n1:32:11 第7打席 フライアウト\n1:45:17 第8打席 三振\n\n3.橋本\n3:28 第1打席 ヒット\n22:39 第2打席 フライアウト\n31:21 第3打席 ライナーアウト\n57:32 第4打席 四球\n1:10:02 第5打席 フライアウト\n1:21:20 第6打席 2ランホームラン\n1:32:48 第7打席 三振\n\n4.西村\n3:53 第1打席 2ランホームラン\n23:21 第2打席 ゴロアウト\n39:23 第3打席 2塁打\n58:56 第4打席 3ランホームラン\n1:13:03 第5打席 ヒット\n1:22:01 第6打席 ゴロアウト\n1:40:45 第7打席 三振\n\n5.田中\n4:15 第1打席 三振\n24:47 第2打席 ゴロアウト\n41:34 第3打席 フライアウト\n59:30 第4打席 ゴロアウト\n1:13:27 第5打席 ゴロアウト\n1:22:30 第6打席 2塁打\n1:43:19 第7打席 三振\n\n6.新井\n5:23 第1打席 ソロホームラン\n28:29 第2打席 ゴロアウト\n42:21 第3打席 三振\n1:01:18 第4打席 ゴロアウト\n1:14:09 第5打席 三振\n1:22:46 第6打席 フライアウト\n1:44:03 第7打席 ヒット\n\n後攻チーム\n1.梅谷\n7:36 第1打席 ソロホームラン\n18:43 第2打席 フライアウト\n34:31 第3打席 2塁打\n48:37 第4打席 エラー出塁\n1:07:53 第5打席 エラー出塁\n1:24:40 第6打席 ソロホームラン\n1:34:51 第7打席 四球\n1:49:45 第8打席 四球\n\n2.野平\n10:29 第1打席 2塁打\n19:31 第2打席 2点タイムリー3塁打\n35:17 第3打席 三振\n49:48 第4打席 四球\n1:08:27 第5打席 三振\n1:25:34 第6打席 エラー出塁\n1:36:43 第7打席 フライアウト\n1:51:09 第8打席 フライアウト\n\n3.石田\n11:22 第1打席 ヒット\n20:55 第2打席 ゴロアウト\n36:54 第3打席 ヒット\n52:24 第4打席 四球（打点1）\n1:16:12 第5打席 ゴロアウト\n1:26:51 第6打席 ヒット\n1:37:22 第7打席 四球\n1:51:41 第8打席 2塁打\n\n4.玉木\n11:52 第1打席 四球\n25:12 第2打席 ゴロアウト\n37:23 第3打席 ゴロアウト\n55:44 第4打席 ゴロアウト\n1:17:03 第5打席 ヒット\n1:27:20 第6打席 3ランホームラン\n1:38:15 第7打席 ヒット\n1:52:47 第8打席 三振\n\n5.林\n14:23 第1打席 エラー出塁（1点）\n26:33 第2打席 フライアウト\n44:17 第3打席 ヒット\n1:04:46 第4打席 ゴロアウト\n1:17:32 第5打席 フライアウト\n1:27:41 第6打席 四球\n1:38:44 第7打席 ゴロアウト\n\n6.大嶋\n15:20 第1打席 タイムリーヒット\n28:02 第2打席 フライアウト\n46:25 第3打席 三振\n1:05:57 第4打席 四球\n1:17:46 第5打席 三振\n1:28:57 第6打席 三振\n1:40:00 第7打席 三振\n\n7.俣野\n16:13 第1打席 三振\n32:56 第2打席 フライアウト\n48:10 第3打席 フライアウト\n1:07:17 第4打席 フライアウト\n1:23:20 第5打席 ゴロアウト\n1:30:07 第6打席 フライアウト\n1:47:11 第7打席 三振"],
  ["IXHzY9thobY", "20260829", 6746, "ハイライト\n18:45 2回表 橋本ゴロアウト\n26:53 2回裏 中根タイムリー1H1E\n29:04 2回裏 西村2点タイムリー2塁打\n30:09 2回裏 仙田2点タイムリー2塁打\n51:05 4回表 山村四球（打点1）\n52:14 4回表 大嶋四球（打点1）\n54:15 4回表 橋本四球（打点1）\n\n各選手の打席\n先攻チーム\n1.杉江\n1:00 第1打席 四球\n7:30 第2打席 三振\n19:21 第3打席 三振\n37:14 第4打席 ゴロアウト\n47:21 第5打席 ヒット\n54:28 第6打席 ゴロアウト\n1:05:43 第7打席 ゴロアウト\n1:18:04 第8打席 ゴロアウト\n1:28:11 第9打席 ゴロアウト\n1:37:44 第10打席 ゴロアウト\n1:48:03 第11打席 ゴロアウト\n\n2.野平\n3:32 第1打席 四球\n13:57 第2打席 四球\n20:22 第3打席 四球\n37:53 第4打席 四球\n48:37 第5打席 ヒット\n56:16 第6打席 ゴロアウト\n1:06:57 第7打席 三振\n1:19:19 第8打席 ライナーアウト\n1:32:19 第9打席 ゴロアウト\n1:41:40 第10打席 ライナーアウト\n\n3.山村\n4:17 第1打席 フライアウト\n15:37 第2打席 四球\n21:35 第3打席 ゴロアウト\n39:02 第4打席 ゴロアウト\n49:44 第5打席 四球（打点1）\n1:01:51 第6打席 2塁打\n1:09:02 第7打席 フライアウト\n1:23:50 第8打席 四球\n1:34:18 第9打席 2塁打\n1:43:43 第10打席 四球\n\n4.大嶋\n5:37 第1打席 三振\n16:26 第2打席 四球\n33:35 第3打席 三振\n43:52 第4打席 三振\n51:17 第5打席 四球（打点1）\n1:03:30 第6打席 四球\n1:15:37 第7打席 ゴロアウト\n1:25:44 第8打席 フライアウト\n1:35:13 第9打席 ゴロアウト\n1:45:01 第10打席 三振\n\n5.橋本\n6:40 第1打席 四球\n17:48 第2打席 ゴロアウト\n35:19 第3打席 2塁打\n45:35 第4打席 四球\n52:26 第5打席 四球（打点1）\n1:04:30 第6打席 四球\n1:17:03 第7打席 四球\n1:26:34 第8打席 ゴロアウト\n1:35:39 第9打席 四球\n1:46:45 第10打席 四球\n\n後攻チーム\n1.林\n8:24 第1打席 ゴロアウト\n23:58 第2打席 四球\n30:29 第3打席 ヒット\n56:41 第4打席 三振\n1:12:15 第5打席 フライアウト\n1:28:59 第6打席 ゴロアウト\n1:41:22 第7打席 ゴロアウト\n\n2.上坂\n10:22 第1打席 四球\n25:04 第2打席 フライアウト\n31:51 第3打席 フライアウト\n58:29 第4打席 四球\n1:13:37 第5打席 三振\n1:29:52 第6打席 ゴロアウト\n\n3.中根\n11:32 第1打席 四球\n26:23 第2打席 タイムリー1H1E\n33:00 第3打席 フライアウト\n59:58 第4打席 ヒット\n1:20:05 第5打席 ゴロアウト\n1:31:45 第6打席 ゴロアウト\n\n4.原田\n12:23 第1打席 三振\n27:12 第2打席 四球\n39:44 第3打席 ゴロアウト\n1:00:32 第4打席 ゴロアウト\n1:20:59 第5打席 ヒット\n1:38:44 第6打席 ゴロアウト\n\n5.西村\n13:24 第1打席 ゴロアウト\n28:29 第2打席 2点タイムリー2塁打\n42:26 第3打席 ゴロアウト\n1:01:06 第4打席 ゴロアウト\n1:21:44 第5打席 ゴロアウト\n1:39:47 第6打席 四球\n\n6.仙田\n22:09 第1打席 四球\n29:25 第2打席 2点タイムリー2塁打\n42:57 第3打席 三振\n1:09:48 第4打席 ゴロアウト\n1:22:12 第5打席 三振\n1:40:50 第6打席 ゴロアウト"],
  ["Gnvld6dJi2s", "20260830", 6984, "ハイライト\n8:40 2回表 原田タイムリー2塁打\n15:45 3回表 布目タイムリー3塁打\n17:42 3回表 金田タイムリー2塁打\n19:52 3回表 布目エラー出塁（1点）\n27:26 4回裏 大嶋タイムリー2塁打\n30:40 5回表 玉木ソロホームラン\n34:07 5回表 玉木タイムリーヒット\n36:23 5回表 布目タイムリーヒット\n37:56 5回裏 大嶋ソロホームラン\n40:27 5回裏 谷タイムリー2塁打\n46:49 6回表 玉木3ランホームラン\n\n要確認（ヒット/エラー協議）\n14:26 3回表 原田\n\n各選手の打席\n先攻チーム\n1.玉木\n0:00 第1打席 ゴロアウト\n6:38 第2打席 ヒット\n9:51 第3打席 ゴロアウト\n16:01 第4打席 三振\n20:07 第5打席 三振\n30:00 第6打席 ソロホームラン\n33:36 第7打席 タイムリーヒット\n36:37 第8打席 ゴロアウト\n46:42 第9打席 3ランホームラン\n\n2.金田\n0:54 第1打席 ゴロアウト\n7:16 第2打席 ゴロアウト\n10:30 第3打席 ライナーアウト\n17:20 第4打席 タイムリー2塁打\n23:21 第5打席 ゴロアウト\n31:04 第6打席 ゴロアウト\n34:29 第7打席 フライアウト\n43:26 第8打席 エラー出塁\n47:06 第9打席 フライアウト\n\n3.原田\n1:52 第1打席 ヒット\n8:20 第2打席 タイムリー2塁打\n13:56 第3打席 ヒット\n17:58 第4打席 ゴロアウト\n24:15 第5打席 三振\n31:36 第6打席 2塁打\n35:11 第7打席 ヒット\n44:18 第8打席 フライアウト\n47:47 第9打席 ゴロアウト\n\n4.布目\n2:13 第1打席 三振\n8:56 第2打席 ヒット\n14:43 第3打席 タイムリー3塁打\n19:05 第4打席 エラー出塁（1点）\n25:05 第5打席 フライアウト\n32:33 第6打席 ヒット\n36:03 第7打席 タイムリーヒット\n45:00 第8打席 2塁打\n\n後攻チーム\n1.谷\n3:02 第1打席 ゴロアウト\n11:48 第2打席 ゴロアウト\n21:14 第3打席 2塁打\n26:30 第4打席 フライアウト\n29:36 第5打席 ゴロアウト\n40:09 第6打席 タイムリー2塁打\n48:29 第7打席 ゴロアウト\n\n2.大嶋\n4:55 第1打席 三振\n12:11 第2打席 三振\n22:01 第3打席 三振\n27:01 第4打席 タイムリー2塁打\n37:20 第5打席 ソロホームラン\n40:42 第6打席 三振\n49:13 第7打席 ゴロアウト\n\n3.上坂\n5:53 第1打席 ゴロアウト\n12:58 第2打席 三振\n22:56 第3打席 フライアウト\n27:42 第4打席 四球\n38:15 第5打席 2塁打\n41:17 第6打席 三振\n49:45 第7打席 ヒット\n\n4.西村\n10:51 第1打席 ヒット\n20:37 第2打席 フライアウト\n25:29 第3打席 2塁打\n28:48 第4打席 フライアウト\n39:18 第5打席 エラー出塁\n43:05 第6打席 ゴロアウト\n50:10 第7打席 ゴロアウト"],
  ["zN9C9zUd570", "20260902", 6344, "【第1試合】\nハイライト\n25:38 3回裏 中根フライアウト\n57:04 6回裏 鵜飼2点タイムリー3塁打\n1:07:05 8回裏 鵜飼ソロホームラン\n\n各選手の打席\n先攻チーム\n1.原田\n1:05 第1打席 ゴロアウト\n17:33 第2打席 三振\n31:38 第3打席 三振\n46:35 第4打席 エラー出塁\n59:20 第5打席 ゴロアウト\n1:05:47 第6打席 三振\n\n2.玉木\n2:52 第1打席 三振\n18:54 第2打席 四球\n32:22 第3打席 三振\n47:13 第4打席 三振\n1:02:34 第5打席 ゴロアウト\n1:09:58 第6打席 三振\n\n3.布目\n11:52 第1打席 三振\n28:48 第2打席 ヒット\n38:47 第3打席 三振\n49:32 第4打席 フライアウト\n1:03:26 第5打席 四球\n1:11:17 第6打席 ゴロアウト\n\n4.西村\n13:34 第1打席 ゴロアウト\n29:45 第2打席 四球\n39:26 第3打席 フライアウト\n57:51 第4打席 ゴロアウト\n1:04:33 第5打席 フライアウト\n1:12:26 第6打席 フライアウト\n\n5.藤田\n14:12 第1打席 フライアウト\n30:57 第2打席 三振\n44:59 第3打席 四球\n58:25 第4打席 三振\n1:04:55 第5打席 四球\n\n後攻チーム\n1.梅谷\n4:51 第1打席 四球\n14:49 第2打席 ゴロアウト\n24:01 第3打席 2塁打\n35:20 第4打席 ヒット\n42:07 第5打席 フライアウト\n53:36 第6打席 四球\n1:01:20 第7打席 ゴロアウト\n1:08:23 第8打席 ヒット\n\n2.中根\n8:29 第1打席 ゴロアウト\n16:50 第2打席 ゴロアウト\n24:40 第3打席 フライアウト\n35:56 第4打席 ゴロアウト\n42:23 第5打席 四球\n54:59 第6打席 フライアウト\n1:02:06 第7打席 ライナーアウト\n1:08:51 第8打席 フライアウト\n\n3.鵜飼\n9:01 第1打席 四球\n17:09 第2打席 フライアウト\n26:26 第3打席 ゴロアウト\n36:36 第4打席 ゴロアウト\n43:21 第5打席 フライアウト\n56:08 第6打席 2点タイムリー3塁打\n1:06:41 第7打席 ソロホームラン\n\n4.山村\n10:39 第1打席 フライアウト\n21:18 第2打席 三振\n33:01 第3打席 フライアウト\n39:46 第4打席 ヒット\n50:19 第5打席 四球\n57:20 第6打席 フライアウト\n1:07:26 第7打席 ゴロアウト\n\n5.堀江\n11:12 第1打席 ゴロアウト\n23:04 第2打席 四球\n33:59 第3打席 四球\n40:49 第4打席 三振\n52:27 第5打席 三振\n59:40 第6打席 三振\n1:07:48 第7打席 三振\n\n【第2試合】\nハイライト\n1:18:21 1回表 堀江タイムリーヒット\n1:19:08 1回表 梅谷タイムリー2塁打\n1:19:24 1回表 中根2点タイムリー2塁打\n1:20:13 1回表 鵜飼タイムリー2塁打\n1:34:10 2回裏 藤田タイムリー2塁打\n1:41:03 3回表 中根2ランホームラン\n1:43:05 3回裏 布目ソロホームラン\n1:43:51 3回裏 西村ソロホームラン\n\n各選手の打席\n先攻チーム\n1.梅谷\n1:13:28 第1打席 四球\n1:18:40 第2打席 タイムリー2塁打\n1:29:21 第3打席 1H1E\n1:38:54 第4打席 三振\n\n2.中根\n1:15:29 第1打席 四球\n1:19:23 第2打席 2点タイムリー2塁打\n1:30:25 第3打席 フライアウト\n1:40:51 第4打席 2ランホームラン\n\n3.鵜飼\n1:16:37 第1打席 ゴロアウト\n1:19:43 第2打席 タイムリー2塁打\n1:30:54 第3打席 フライアウト\n1:41:25 第4打席 三振\n\n4.山村\n1:17:04 第1打席 ゴロアウト\n1:20:34 第2打席 ゴロアウト\n1:35:40 第3打席 ヒット\n\n5.堀江\n1:18:14 第1打席 タイムリーヒット\n1:27:30 第2打席 三振\n1:37:19 第3打席 ゴロアウト\n\n後攻チーム\n1.原田\n1:21:27 第1打席 ヒット\n1:26:05 第2打席 ゴロアウト\n1:34:26 第3打席 ゴロアウト\n1:44:27 第4打席 ヒット\n\n2.玉木\n1:23:24 第1打席 フライアウト\n1:31:21 第2打席 フライアウト\n1:42:32 第3打席 フライアウト\n1:44:56 第4打席 ヒット\n\n3.布目\n1:24:09 第1打席 ヒット\n1:32:16 第2打席 ゴロアウト\n1:43:05 第3打席 ソロホームラン\n1:45:30 第4打席 フライアウト\n\n4.西村\n1:24:29 第1打席 フライアウト\n1:32:40 第2打席 ヒット\n1:43:20 第3打席 ソロホームラン\n\n5.藤田\n1:25:00 第1打席 四球\n1:33:12 第2打席 タイムリー2塁打\n1:44:05 第3打席 ゴロアウト"],
  ["4n5jv2cZ_vo", "20260820", 6959, "ハイライト\n35:37 4回表 布目ソロホームラン\n47:09 4回裏 堀江エラー出塁（2点）\n1:01:04 5回裏 大庭四球（打点1）\n1:09:00 6回裏 冨髙ソロホームラン\n1:21:02 7回表 新井タイムリー2塁打\n1:23:46 7回表 布目エラー出塁（1点）\n1:25:30 7回表 藤田四球（打点1）\n1:26:04 7回表 新井2点タイムリー2塁打\n1:36:07 7回裏 冨髙エラー出塁（1点）\n1:37:03 7回裏 堀江四球（打点1）\n1:38:17 7回裏 大庭タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.藤田拓\n0:00 第1打席 三振\n12:52 第2打席 三振\n26:56 第3打席 三振\n48:47 第4打席 三振\n1:06:17 第5打席 三振\n1:21:18 第6打席 四球\n1:26:22 第7打席 四球\n1:47:28 第8打席 四球\n\n2.大嶋\n1:57 第1打席 三振\n13:48 第2打席 三振\n33:57 第3打席 三振\n50:51 第4打席 三振\n1:16:11 第5打席 四球\n1:22:19 第6打席 ゴロアウト\n1:28:44 第7打席 三振\n1:49:21 第8打席 三振\n\n3.布目\n3:23 第1打席 ヒット\n24:28 第2打席 ヒット\n35:33 第3打席 ソロホームラン\n51:54 第4打席 三振\n1:17:30 第5打席 ヒット\n1:23:08 第6打席 エラー出塁（1点）\n1:40:19 第7打席 ゴロアウト\n1:50:07 第8打席 三振\n\n4.藤田\n4:04 第1打席 フライアウト\n25:27 第2打席 フライアウト\n35:59 第3打席 三振\n1:03:05 第4打席 ゴロアウト\n1:18:26 第5打席 三振\n1:24:02 第6打席 四球（打点1）\n1:41:12 第7打席 三振\n1:51:13 第8打席 四球\n\n5.新井\n11:27 第1打席 ゴロアウト\n26:07 第2打席 三振\n37:20 第3打席 三振\n1:05:21 第4打席 三振\n1:20:47 第5打席 タイムリー2塁打\n1:25:41 第6打席 2点タイムリー2塁打\n1:42:22 第7打席 三振\n1:52:38 第8打席 三振\n\n後攻チーム\n1.大庭\n4:26 第1打席 ゴロアウト\n17:38 第2打席 ヒット\n27:58 第3打席 三振\n39:22 第4打席 ゴロアウト\n47:29 第5打席 三振\n1:00:21 第6打席 四球（打点1）\n1:10:43 第7打席 ゴロアウト\n1:32:02 第8打席 四球\n1:37:40 第9打席 タイムリーヒット\n1:45:20 第10打席 エラー出塁\n\n2.俣野\n7:36 第1打席 三振\n18:30 第2打席 四球\n29:38 第3打席 四球\n40:45 第4打席 ヒット\n53:16 第5打席 四球\n1:01:18 第6打席 三振\n1:12:30 第7打席 フライアウト\n1:33:12 第8打席 四球\n1:38:33 第9打席 三振\n1:46:03 第10打席 ゴロアウト\n\n3.梅谷\n9:01 第1打席 四球\n20:13 第2打席 三振\n31:18 第3打席 三振\n42:03 第4打席 ヒット\n56:48 第5打席 四球\n1:02:15 第6打席 ゴロアウト\n1:13:29 第7打席 四球\n1:34:32 第8打席 四球\n1:39:17 第9打席 ゴロアウト\n\n4.堀江\n15:13 第1打席 三振\n22:31 第2打席 三振\n38:38 第3打席 ゴロアウト\n44:03 第4打席 エラー出塁（2点）\n59:03 第5打席 フライアウト\n1:09:19 第6打席 四球\n1:29:46 第7打席 フライアウト\n1:36:27 第8打席 四球（打点1）\n1:44:47 第9打席 三振"],
  ["cwreN0Vr0VU", "20260816_最終回1アウトまで", 6411, "【第1試合】\nハイライト\n4:11 1回表 仙田タイムリーヒット\n4:43 1回表 新井エラー出塁（1点）\n5:28 1回表 大嶋四球（打点1）\n6:10 1回表 野平四球（打点1）\n26:36 3回表 仙田四球（打点1）\n27:08 3回表 橋本タイムリーヒット\n28:17 3回表 新井タイムリーヒット\n31:58 3回裏 俣野タイムリーヒット\n33:13 3回裏 谷タイムリーヒット\n33:29 3回裏 中根エラー出塁（1点）\n42:07 5回表 橋本ソロホームラン\n48:24 5回裏 俣野2ランホームラン\n51:26 6回表 橋本2ランホームラン\n52:57 6回表 大嶋タイムリー3塁打\n53:54 6回表 野平タイムリー2塁打\n55:32 6回表 玉木タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.新井\n0:00 第1打席 2塁打\n4:28 第2打席 エラー出塁（1点）\n19:43 第3打席 ゴロアウト\n27:26 第4打席 タイムリーヒット\n42:45 第5打席 ゴロアウト\n51:57 第6打席 3塁打\n\n2.大嶋\n0:20 第1打席 ヒット\n4:58 第2打席 四球（打点1）\n20:54 第3打席 四球\n28:32 第4打席 三振\n42:48 第5打席 3塁打\n52:49 第6打席 タイムリー3塁打\n\n3.野平\n0:53 第1打席 フライアウト\n5:42 第2打席 四球（打点1）\n21:51 第3打席 四球\n35:15 第4打席 フライアウト\n43:36 第5打席 フライアウト\n53:13 第6打席 タイムリー2塁打\n\n4.石田\n2:18 第1打席 ゴロアウト\n6:23 第2打席 ゴロアウト\n22:32 第3打席 ゴロアウト\n35:35 第4打席 ゴロアウト\n44:27 第5打席 三振\n54:11 第6打席 ヒット\n\n5.玉木\n2:35 第1打席 四球\n12:43 第2打席 フライアウト\n23:23 第3打席 四球\n35:49 第4打席 四球\n49:33 第5打席 エラー出塁\n55:09 第6打席 タイムリー2塁打\n\n6.仙田\n3:25 第1打席 タイムリーヒット\n13:19 第2打席 ゴロアウト\n24:29 第3打席 四球（打点1）\n36:55 第4打席 ゴロアウト\n50:36 第5打席 ゴロアウト\n55:48 第6打席 フライアウト\n\n7.橋本\n14:12 第1打席 三振\n26:50 第2打席 タイムリーヒット\n41:38 第3打席 ソロホームラン\n50:58 第4打席 2ランホームラン\n56:28 第5打席 三振\n\n後攻チーム\n1.俣野\n7:09 第1打席 三振\n17:48 第2打席 三振\n31:37 第3打席 タイムリーヒット\n38:58 第4打席 三振\n47:55 第5打席 2ランホームラン\n\n2.原田\n9:49 第1打席 三振\n18:38 第2打席 2塁打\n32:16 第3打席 ゴロアウト\n39:29 第4打席 2塁打\n48:47 第5打席 ゴロアウト\n\n3.谷\n10:45 第1打席 ヒット\n19:27 第2打席 フライアウト\n32:37 第3打席 タイムリーヒット\n39:48 第4打席 四球\n49:01 第5打席 三振\n\n4.中根\n11:16 第1打席 三振\n29:10 第2打席 フライアウト\n33:29 第3打席 エラー出塁（1点）\n40:52 第4打席 ゴロアウト\n58:03 第5打席 ゴロアウト\n\n5.布目\n15:13 第1打席 四球\n30:02 第2打席 2塁打\n33:51 第3打席 ゴロアウト\n45:35 第4打席 四球\n58:44 第5打席 三振\n\n6.堀江\n17:02 第1打席 三振\n31:16 第2打席 エラー出塁\n37:49 第3打席 ゴロアウト\n47:07 第4打席 三振\n59:25 第5打席 ゴロアウト\n\n【第2試合】\nハイライト\n1:02:28 2回表 橋本ソロホームラン\n1:05:32 2回表 野平2ランホームラン\n1:08:54 2回表 橋本タイムリーヒット\n1:18:42 3回表 橋本四球（打点1）\n1:19:13 3回表 新井エラー出塁（1点）\n1:25:19 3回裏 俣野3ランホームラン\n\n各選手の打席\n先攻チーム\n1.新井\n50:15 第1打席 ヒット\n1:02:44 第2打席 ヒット\n1:09:09 第3打席 フライアウト\n1:18:55 第4打席 エラー出塁（1点）\n\n2.大嶋\n52:29 第1打席 ヒット\n1:03:37 第2打席 三振\n1:13:12 第3打席 ヒット\n1:19:35 第4打席 ゴロアウト\n\n3.野平\n52:47 第1打席 ゴロアウト\n1:04:31 第2打席 2ランホームラン\n1:14:09 第3打席 エラー出塁\n1:27:15 第4打席 フライアウト\n\n4.石田\n53:05 第1打席 四球\n1:05:50 第2打席 ゴロアウト\n1:15:00 第3打席 フライアウト\n1:29:02 第4打席 四球\n\n5.玉木\n54:03 第1打席 三振\n1:06:16 第2打席 四球\n1:15:31 第3打席 四球\n1:30:14 第4打席 フライアウト\n\n6.仙田\n54:48 第1打席 三振\n1:07:00 第2打席 2塁打\n1:16:24 第3打席 三振\n1:31:14 第4打席 フライアウト\n\n7.橋本\n1:01:45 第1打席 ソロホームラン\n1:07:58 第2打席 タイムリーヒット\n1:17:43 第3打席 四球（打点1）\n\n後攻チーム\n1.俣野\n56:11 第1打席 三振\n1:11:19 第2打席 フライアウト\n1:24:59 第3打席 3ランホームラン\n1:36:56 第4打席 ゴロアウト\n\n2.原田\n58:57 第1打席 2塁打\n1:12:11 第2打席 フライアウト\n1:25:40 第3打席 三振\n\n3.谷\n1:00:02 第1打席 フライアウト\n1:20:03 第2打席 四球\n1:32:42 第3打席 ゴロアウト\n\n4.中根\n1:01:22 第1打席 フライアウト\n1:21:22 第2打席 ゴロアウト\n1:33:41 第3打席 四球\n\n5.布目\n1:09:36 第1打席 ゴロアウト\n1:22:24 第2打席 四球\n1:34:57 第3打席 ヒット\n\n6.堀江\n1:10:56 第1打席 2塁打\n1:23:32 第2打席 ゴロアウト\n1:35:58 第3打席 ゴロアウト"],
  ["nHb1KRVZrzc", "20260816-居酒屋実況", 6037, "【第1試合】\nハイライト\n0:00 1回表 仙田タイムリーヒット\n0:00 1回表 新井エラー出塁（1点）\n0:00 1回表 大嶋四球（打点1）\n0:00 1回表 野平四球（打点1）\n14:47 3回表 仙田四球（打点1）\n15:19 3回表 橋本タイムリーヒット\n16:28 3回表 新井タイムリーヒット\n20:09 3回裏 俣野タイムリーヒット\n21:24 3回裏 谷タイムリーヒット\n21:40 3回裏 中根エラー出塁（1点）\n30:18 5回表 橋本ソロホームラン\n36:35 5回裏 俣野2ランホームラン\n39:37 6回表 橋本2ランホームラン\n41:08 6回表 大嶋タイムリー3塁打\n42:05 6回表 野平タイムリー2塁打\n43:43 6回表 玉木タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.新井\n0:00 第1打席 2塁打\n0:00 第2打席 エラー出塁（1点）\n7:54 第3打席 ゴロアウト\n15:37 第4打席 タイムリーヒット\n30:56 第5打席 ゴロアウト\n40:08 第6打席 3塁打\n\n2.大嶋\n0:00 第1打席 ヒット\n0:00 第2打席 四球（打点1）\n9:05 第3打席 四球\n16:43 第4打席 三振\n30:59 第5打席 3塁打\n41:00 第6打席 タイムリー3塁打\n\n3.野平\n0:00 第1打席 フライアウト\n0:00 第2打席 四球（打点1）\n10:02 第3打席 四球\n23:26 第4打席 フライアウト\n31:47 第5打席 フライアウト\n41:24 第6打席 タイムリー2塁打\n\n4.石田\n0:00 第1打席 ゴロアウト\n0:00 第2打席 ゴロアウト\n10:43 第3打席 ゴロアウト\n23:46 第4打席 ゴロアウト\n32:38 第5打席 三振\n42:22 第6打席 ヒット\n\n5.玉木\n0:00 第1打席 四球\n0:54 第2打席 フライアウト\n11:34 第3打席 四球\n24:00 第4打席 四球\n37:44 第5打席 エラー出塁\n43:20 第6打席 タイムリー2塁打\n\n6.仙田\n0:00 第1打席 タイムリーヒット\n1:30 第2打席 ゴロアウト\n12:40 第3打席 四球（打点1）\n25:06 第4打席 ゴロアウト\n38:47 第5打席 ゴロアウト\n43:59 第6打席 フライアウト\n\n7.橋本\n2:23 第1打席 三振\n15:01 第2打席 タイムリーヒット\n29:49 第3打席 ソロホームラン\n39:09 第4打席 2ランホームラン\n44:39 第5打席 三振\n\n後攻チーム\n1.俣野\n0:00 第1打席 三振\n5:59 第2打席 三振\n19:48 第3打席 タイムリーヒット\n27:09 第4打席 三振\n36:06 第5打席 2ランホームラン\n\n2.原田\n0:00 第1打席 三振\n6:49 第2打席 2塁打\n20:27 第3打席 ゴロアウト\n27:40 第4打席 2塁打\n36:58 第5打席 ゴロアウト\n\n3.谷\n0:00 第1打席 ヒット\n7:38 第2打席 フライアウト\n20:48 第3打席 タイムリーヒット\n27:59 第4打席 四球\n37:12 第5打席 三振\n\n4.中根\n0:00 第1打席 三振\n17:21 第2打席 フライアウト\n21:40 第3打席 エラー出塁（1点）\n29:03 第4打席 ゴロアウト\n46:14 第5打席 ゴロアウト\n\n5.布目\n3:24 第1打席 四球\n18:13 第2打席 2塁打\n22:02 第3打席 ゴロアウト\n33:46 第4打席 四球\n46:55 第5打席 三振\n\n6.堀江\n5:13 第1打席 三振\n19:27 第2打席 エラー出塁\n26:00 第3打席 ゴロアウト\n35:18 第4打席 三振\n47:36 第5打席 ゴロアウト\n\n【第2試合】\nハイライト\n1:02:28 2回表 橋本ソロホームラン\n1:05:32 2回表 野平2ランホームラン\n1:08:54 2回表 橋本タイムリーヒット\n1:18:42 3回表 橋本四球（打点1）\n1:19:13 3回表 新井エラー出塁（1点）\n1:25:19 3回裏 俣野3ランホームラン\n\n各選手の打席\n先攻チーム\n1.新井\n50:15 第1打席 ヒット\n1:02:44 第2打席 ヒット\n1:09:09 第3打席 フライアウト\n1:18:55 第4打席 エラー出塁（1点）\n\n2.大嶋\n52:29 第1打席 ヒット\n1:03:37 第2打席 三振\n1:13:12 第3打席 ヒット\n1:19:35 第4打席 ゴロアウト\n\n3.野平\n52:47 第1打席 ゴロアウト\n1:04:31 第2打席 2ランホームラン\n1:14:09 第3打席 エラー出塁\n1:27:15 第4打席 フライアウト\n\n4.石田\n53:05 第1打席 四球\n1:05:50 第2打席 ゴロアウト\n1:15:00 第3打席 フライアウト\n1:29:02 第4打席 四球\n\n5.玉木\n54:03 第1打席 三振\n1:06:16 第2打席 四球\n1:15:31 第3打席 四球\n1:30:14 第4打席 フライアウト\n\n6.仙田\n54:48 第1打席 三振\n1:07:00 第2打席 2塁打\n1:16:24 第3打席 三振\n1:31:14 第4打席 フライアウト\n\n7.橋本\n1:01:45 第1打席 ソロホームラン\n1:07:58 第2打席 タイムリーヒット\n1:17:43 第3打席 四球（打点1）\n\n後攻チーム\n1.俣野\n56:11 第1打席 三振\n1:11:19 第2打席 フライアウト\n1:24:59 第3打席 3ランホームラン\n1:36:56 第4打席 ゴロアウト\n\n2.原田\n58:57 第1打席 2塁打\n1:12:11 第2打席 フライアウト\n1:25:40 第3打席 三振\n\n3.谷\n1:00:02 第1打席 フライアウト\n1:20:03 第2打席 四球\n1:32:42 第3打席 ゴロアウト\n\n4.中根\n1:01:22 第1打席 フライアウト\n1:21:22 第2打席 ゴロアウト\n1:33:41 第3打席 四球\n\n5.布目\n1:09:36 第1打席 ゴロアウト\n1:22:24 第2打席 四球\n1:34:57 第3打席 ヒット\n\n6.堀江\n1:10:56 第1打席 2塁打\n1:23:32 第2打席 ゴロアウト\n1:35:58 第3打席 ゴロアウト"],
  ["ZsUo1MtFSsI", "20260807②", 5769, "【第1試合】\nハイライト\n0:00 1回裏 野平ソロホームラン\n3:35 5回表 仙田タイムリーヒット\n11:04 5回表 林2点タイムリー2塁打\n18:53 5回裏 谷四球（打点1）\n19:40 5回裏 野平タイムリーヒット\n25:20 6回表 藤田ソロホームラン\n\n各選手の打席\n先攻チーム\n1.林\n0:00 第1打席 ゴロアウト\n0:00 第2打席 三振\n0:00 第3打席 3塁打\n9:37 第4打席 2点タイムリー2塁打\n32:16 第5打席 三振\n46:41 第6打席 三振\n\n2.玉木\n0:00 第1打席 フライアウト\n0:00 第2打席 ゴロアウト\n0:00 第3打席 三振\n11:26 第4打席 三振\n33:29 第5打席 ゴロアウト\n50:49 第6打席 ゴロアウト\n\n3.原田\n0:00 第1打席 ヒット\n0:00 第2打席 ゴロアウト\n2:03 第3打席 3塁打\n21:01 第4打席 三振\n34:21 第5打席 ヒット\n52:54 第6打席 フライアウト\n\n4.仙田\n0:00 第1打席 三振\n0:00 第2打席 ゴロアウト\n2:46 第3打席 タイムリーヒット\n23:07 第4打席 ゴロアウト\n35:07 第5打席 ゴロアウト\n53:13 第6打席 フライアウト\n\n5.藤田\n0:00 第1打席 2塁打\n0:00 第2打席 三振\n3:53 第3打席 フライアウト\n24:02 第4打席 ソロホームラン\n42:17 第5打席 ゴロアウト\n\n6.橋本\n0:00 第1打席 四球\n0:00 第2打席 ゴロアウト\n4:38 第3打席 ゴロアウト\n25:41 第4打席 ゴロアウト\n44:11 第5打席 三振\n\n7.中根\n0:00 第1打席 フライアウト\n0:00 第2打席 ライナーアウト\n6:03 第3打席 四球\n30:28 第4打席 四球\n45:22 第5打席 2塁打\n\n後攻チーム\n1.谷\n0:00 第1打席 ゴロアウト\n0:00 第2打席 フライアウト\n0:00 第3打席 ヒット\n1:33 第4打席 フライアウト\n17:58 第5打席 四球（打点1）\n37:05 第6打席 ヒット\n49:10 第7打席 ゴロアウト\n1:00:12 第8打席 三振\n\n2.野平\n0:00 第1打席 ソロホームラン\n0:00 第2打席 ゴロアウト\n0:00 第3打席 三振\n12:49 第4打席 四球\n19:15 第5打席 タイムリーヒット\n38:18 第6打席 三振\n50:01 第7打席 三振\n\n3.上坂\n0:00 第1打席 フライアウト\n0:00 第2打席 ヒット\n0:00 第3打席 エラー出塁\n13:58 第4打席 併殺\n20:06 第5打席 フライアウト\n39:13 第6打席 三振\n54:04 第7打席 ヒット\n\n4.布目\n0:00 第1打席 2塁打\n0:00 第2打席 ゴロアウト\n0:00 第3打席 ゴロアウト\n15:33 第4打席 ヒット\n27:01 第5打席 フライアウト\n40:41 第6打席 ヒット\n55:27 第7打席 2塁打\n\n5.堀江\n0:00 第1打席 四球\n0:00 第2打席 ゴロアウト\n0:37 第3打席 ゴロアウト\n16:01 第4打席 四球\n28:44 第5打席 ゴロアウト\n41:41 第6打席 フライアウト\n56:22 第7打席 フライアウト\n\n6.山村\n0:00 第1打席 ゴロアウト\n0:00 第2打席 ライナーアウト\n0:50 第3打席 四球\n17:23 第4打席 ヒット\n29:40 第5打席 ゴロアウト\n47:52 第6打席 三振\n59:39 第7打席 ゴロアウト\n\n【第2試合】\nハイライト\n1:13:55 1回裏 堀江四球（打点1）\n1:19:00 2回表 中根2ランホームラン\n1:27:44 3回表 橋本タイムリー2塁打\n1:29:26 3回表 中根2点タイムリー2塁打\n1:31:40 3回表 玉木タイムリーヒット\n1:32:47 3回表 仙田タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.林\n1:01:38 第1打席 フライアウト\n1:19:22 第2打席 ゴロアウト\n1:29:43 第3打席 ゴロアウト\n\n2.玉木\n1:04:25 第1打席 ゴロアウト\n1:19:41 第2打席 ゴロアウト\n1:30:45 第3打席 タイムリーヒット\n\n3.原田\n1:05:08 第1打席 四球\n1:23:32 第2打席 フライアウト\n1:31:56 第3打席 2塁打\n\n4.仙田\n1:06:05 第1打席 ゴロアウト\n1:25:14 第2打席 四球\n1:32:30 第3打席 タイムリーヒット\n\n5.藤田\n1:16:08 第1打席 エラー出塁\n1:25:56 第2打席 ヒット\n1:33:07 第3打席 ゴロアウト\n\n6.橋本\n1:17:14 第1打席 ゴロアウト\n1:27:16 第2打席 タイムリー2塁打\n\n7.中根\n1:18:02 第1打席 2ランホームラン\n1:28:10 第2打席 2点タイムリー2塁打\n\n後攻チーム\n1.谷\n1:06:24 第1打席 四球\n1:14:56 第2打席 ゴロアウト\n1:34:35 第3打席 ゴロアウト\n\n2.野平\n1:08:22 第1打席 ライナーアウト\n1:20:26 第2打席 フライアウト\n1:34:47 第3打席 ヒット\n\n3.上坂\n1:09:43 第1打席 四球\n1:21:17 第2打席 ゴロアウト\n1:35:49 第3打席 ゴロアウト\n\n4.布目\n1:10:45 第1打席 四球\n1:22:10 第2打席 ゴロアウト\n\n5.堀江\n1:13:06 第1打席 四球（打点1）\n1:33:19 第2打席 三振\n\n6.山村\n1:14:14 第1打席 フライアウト\n1:34:20 第2打席 ヒット"],
  ["wxfJzK6tnMA", "20260807", 2057, "ハイライト\n11:04 1回裏 野平ソロホームラン\n38:20 5回表 仙田タイムリーヒット\n45:49 5回表 林2点タイムリー2塁打\n53:38 5回裏 谷四球（打点1）\n54:25 5回裏 野平タイムリーヒット\n1:00:05 6回表 藤田ソロホームラン\n\n各選手の打席\n先攻チーム\n1.林\n0:35 第1打席 ゴロアウト\n17:32 第2打席 三振\n30:22 第3打席 3塁打\n44:22 第4打席 2点タイムリー2塁打\n1:07:01 第5打席 三振\n1:21:26 第6打席 三振\n\n2.玉木\n5:20 第1打席 フライアウト\n17:53 第2打席 ゴロアウト\n30:41 第3打席 三振\n46:11 第4打席 三振\n1:08:14 第5打席 ゴロアウト\n1:25:34 第6打席 ゴロアウト\n\n3.原田\n6:10 第1打席 ヒット\n22:04 第2打席 ゴロアウト\n36:48 第3打席 3塁打\n55:46 第4打席 三振\n1:09:06 第5打席 ヒット\n1:27:39 第6打席 フライアウト\n\n4.仙田\n6:49 第1打席 三振\n22:51 第2打席 ゴロアウト\n37:31 第3打席 タイムリーヒット\n57:52 第4打席 ゴロアウト\n1:09:52 第5打席 ゴロアウト\n1:27:58 第6打席 フライアウト\n\n5.藤田\n13:57 第1打席 2塁打\n23:24 第2打席 三振\n38:38 第3打席 フライアウト\n58:47 第4打席 ソロホームラン\n1:17:02 第5打席 ゴロアウト\n\n6.橋本\n15:15 第1打席 四球\n27:58 第2打席 ゴロアウト\n39:23 第3打席 ゴロアウト\n1:00:26 第4打席 ゴロアウト\n1:18:56 第5打席 三振\n\n7.中根\n16:23 第1打席 フライアウト\n29:18 第2打席 ライナーアウト\n40:48 第3打席 四球\n1:05:13 第4打席 四球\n1:20:07 第5打席 2塁打\n\n後攻チーム\n1.谷\n7:41 第1打席 ゴロアウト\n19:03 第2打席 フライアウト\n26:07 第3打席 ヒット\n36:18 第4打席 フライアウト\n52:43 第5打席 四球（打点1）\n1:11:50 第6打席 ヒット\n1:23:55 第7打席 ゴロアウト\n1:34:57 第8打席 三振\n\n2.野平\n11:02 第1打席 ソロホームラン\n20:07 第2打席 ゴロアウト\n26:39 第3打席 三振\n47:34 第4打席 四球\n54:00 第5打席 タイムリーヒット\n1:13:03 第6打席 三振\n1:24:46 第7打席 三振\n\n3.上坂\n11:25 第1打席 フライアウト\n20:28 第2打席 ヒット\n31:59 第3打席 エラー出塁\n48:43 第4打席 併殺\n54:51 第5打席 フライアウト\n1:13:58 第6打席 三振\n1:28:49 第7打席 ヒット\n\n4.布目\n12:18 第1打席 2塁打\n21:27 第2打席 ゴロアウト\n32:54 第3打席 ゴロアウト\n50:18 第4打席 ヒット\n1:01:46 第5打席 フライアウト\n1:15:26 第6打席 ヒット\n1:30:12 第7打席 2塁打\n\n5.堀江\n12:32 第1打席 四球\n24:09 第2打席 ゴロアウト\n35:22 第3打席 ゴロアウト\n50:46 第4打席 四球\n1:03:29 第5打席 ゴロアウト\n1:16:26 第6打席 フライアウト\n1:31:07 第7打席 フライアウト\n\n6.山村\n13:29 第1打席 ゴロアウト\n25:10 第2打席 ライナーアウト\n35:35 第3打席 四球\n52:08 第4打席 ヒット\n1:04:25 第5打席 ゴロアウト\n1:22:37 第6打席 三振\n1:34:24 第7打席 ゴロアウト"],
  ["3nr3eSR9Hcs", "20260714", 5930, "【第一試合】\nハイライト\n30:04 4回裏 玉木タイムリー2塁打\n58:33 6回裏 玉木四球（打点1）\n59:49 6回裏 布目タイムリーヒット\n1:01:38 6回裏 橋本満塁ホームラン\n\n各選手の打席\n先攻チーム\n1.野平\n0:22 第1打席 四球\n12:29 第2打席 ゴロアウト\n25:24 第3打席 ヒット\n41:56 第4打席 3塁打\n\n2.中根\n2:52 第1打席 ゴロアウト\n16:44 第2打席 ゴロアウト\n26:53 第3打席 三振\n42:36 第4打席 三振\n\n3.吉田\n3:50 第1打席 三振\n17:45 第2打席 フライアウト\n31:52 第3打席 ゴロアウト\n43:10 第4打席 四球\n\n4.藤田\n4:42 第1打席 ゴロアウト\n18:37 第2打席 フライアウト\n33:35 第3打席 ゴロアウト\n44:02 第4打席 三振\n\n5.西村\n10:03 第1打席 三振\n23:20 第2打席 フライアウト\n33:53 第3打席 ゴロアウト\n\n6.鵜飼\n11:43 第1打席 三振\n24:24 第2打席 ゴロアウト\n40:16 第3打席 三振\n\n後攻チーム\n1.谷遼\n5:11 第1打席 ゴロアウト\n15:43 第2打席 ゴロアウト\n27:24 第3打席 四球\n37:01 第4打席 三振\n49:31 第5打席 四球\n\n2.梅谷\n7:16 第1打席 四球\n19:04 第2打席 ヒット\n29:04 第3打席 ゴロアウト\n38:17 第4打席 フライアウト\n51:05 第5打席 エラー出塁\n\n3.玉木\n8:16 第1打席 ゴロアウト\n20:41 第2打席 三振\n29:43 第3打席 タイムリー2塁打\n39:01 第4打席 ヒット\n52:00 第5打席 四球（打点1）\n\n4.布目\n9:02 第1打席 三振\n21:15 第2打席 三振\n30:23 第3打席 三振\n39:50 第4打席 フライアウト\n58:49 第5打席 タイムリーヒット\n\n5.山村\n13:47 第1打席 フライアウト\n21:51 第2打席 ヒット\n30:56 第3打席 三振\n44:59 第4打席 ヒット\n1:00:04 第5打席 フライアウト\n\n6.橋本\n14:51 第1打席 三振\n22:13 第2打席 フライアウト\n34:25 第3打席 ヒット\n46:40 第4打席 三振\n1:01:07 第5打席 満塁ホームラン\n\n【第二試合】\nハイライト\n1:12:10 1回裏 山村エラー出塁（1点）\n1:21:42 3回表 吉田タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.野平\n1:03:05 第1打席 フライアウト\n1:19:49 第2打席 ヒット\n1:29:22 第3打席 ライナーアウト\n\n2.中根\n1:04:32 第1打席 三振\n1:20:48 第2打席 ゴロアウト\n1:29:50 第3打席 ゴロアウト\n\n3.吉田\n1:05:25 第1打席 フライアウト\n1:21:42 第2打席 タイムリー2塁打\n1:32:54 第3打席 三振\n\n4.藤田\n1:13:18 第1打席 フライアウト\n1:22:00 第2打席 三振\n1:34:13 第3打席 フライアウト\n\n5.西村\n1:14:10 第1打席 三振\n1:23:08 第2打席 三振\n1:35:03 第3打席 三振\n\n6.鵜飼\n1:14:43 第1打席 フライアウト\n1:27:54 第2打席 三振\n\n後攻チーム\n1.谷遼\n1:06:26 第1打席 フライアウト\n1:15:18 第2打席 フライアウト\n1:26:07 第3打席 ヒット\n1:35:43 第4打席 ゴロアウト\n\n2.梅谷\n1:08:03 第1打席 ヒット\n1:16:46 第2打席 フライアウト\n1:26:58 第3打席 ゴロアウト\n1:36:12 第4打席 ヒット\n\n3.玉木\n1:08:46 第1打席 ゴロアウト\n1:17:23 第2打席 四球\n1:27:22 第3打席 ゴロアウト\n1:36:42 第4打席 三振\n\n4.布目\n1:10:04 第1打席 ヒット\n1:18:17 第2打席 三振\n1:30:30 第3打席 フライアウト\n1:37:15 第4打席 ヒット\n\n5.山村\n1:10:45 第1打席 エラー出塁（1点）\n1:24:13 第2打席 フライアウト\n1:31:05 第3打席 フライアウト\n1:38:12 第4打席 ゴロアウト\n\n6.橋本\n1:12:29 第1打席 フライアウト\n1:25:01 第2打席 四球\n1:31:40 第3打席 ゴロアウト"],
  ["1p-oh3fGwis", "20260809", 6457, "【第1試合】\nハイライト\n6:58 1回裏 中根タイムリーヒット\n7:15 1回裏 石田タイムリーヒット\n27:12 3回裏 石田タイムリー2塁打\n34:31 4回表 玉木2点タイムリー2塁打\n59:27 7回裏 大庭ソロホームラン\n1:00:51 7回裏 梅谷ソロホームラン\n1:04:12 7回裏 谷タイムリーヒット\n1:13:20 8回裏 石田タイムリーヒット\n1:15:00 8回裏 大庭タイムリーヒット\n1:16:07 8回裏 野平3ランホームラン\n\n各選手の打席\n先攻チーム\n1.大嶋\n0:00 第1打席 三振\n19:15 第2打席 三振\n31:46 第3打席 四球\n41:13 第4打席 三振\n54:12 第5打席 四球\n\n2.原田\n0:51 第1打席 フライアウト\n20:33 第2打席 2塁打\n32:46 第3打席 ゴロアウト\n45:30 第4打席 ゴロアウト\n55:58 第5打席 三振\n\n3.玉木\n1:47 第1打席 三振\n20:48 第2打席 三振\n33:28 第3打席 2点タイムリー2塁打\n46:31 第4打席 ゴロアウト\n57:56 第5打席 三振\n\n4.布目\n10:08 第1打席 三振\n21:53 第2打席 ヒット\n34:49 第3打席 ゴロアウト\n47:11 第4打席 ゴロアウト\n1:05:47 第5打席 ゴロアウト\n\n5.冨髙\n11:33 第1打席 四球\n23:04 第2打席 ゴロアウト\n38:27 第3打席 四球\n50:24 第4打席 フライアウト\n1:07:29 第5打席 ゴロアウト\n\n6.上坂\n12:44 第1打席 フライアウト\n29:15 第2打席 ヒット\n39:49 第3打席 ゴロアウト\n51:40 第4打席 ヒット\n1:07:58 第5打席 三振\n\n7.堀江\n13:54 第1打席 三振\n30:34 第2打席 ライナーアウト\n40:36 第3打席 三振\n53:12 第4打席 四球\n\n後攻チーム\n1.大庭\n2:22 第1打席 四球\n8:33 第2打席 三振\n18:37 第3打席 ゴロアウト\n28:25 第4打席 ゴロアウト\n43:37 第5打席 ヒット\n58:42 第6打席 ソロホームラン\n1:04:34 第7打席 ライナーアウト\n1:13:53 第8打席 タイムリーヒット\n\n2.梅谷\n4:59 第1打席 ヒット\n9:34 第2打席 ゴロアウト\n23:40 第3打席 エラー出塁\n35:24 第4打席 フライアウト\n44:37 第5打席 ゴロアウト\n59:46 第6打席 ソロホームラン\n1:05:31 第7打席 フライアウト\n1:15:19 第8打席 ゴロアウト\n\n3.野平\n5:42 第1打席 ゴロアウト\n14:43 第2打席 四球\n24:26 第3打席 ゴロアウト\n36:06 第4打席 フライアウト\n45:03 第5打席 ゴロアウト\n1:01:11 第6打席 フライアウト\n1:09:34 第7打席 1H2E\n1:16:06 第8打席 3ランホームラン\n\n4.中根\n6:35 第1打席 タイムリーヒット\n16:13 第2打席 ゴロアウト\n25:33 第3打席 ヒット\n36:42 第4打席 四球\n48:22 第5打席 ゴロアウト\n1:02:34 第6打席 四球\n1:11:29 第7打席 ゴロアウト\n\n5.石田\n7:16 第1打席 タイムリーヒット\n17:07 第2打席 ゴロアウト\n27:00 第3打席 タイムリー2塁打\n37:46 第4打席 ゴロアウト\n49:39 第5打席 ゴロアウト\n1:03:26 第6打席 2塁打\n1:13:01 第7打席 タイムリーヒット\n\n6.谷\n7:32 第1打席 ヒット\n17:23 第2打席 四球\n27:28 第3打席 三振\n42:26 第4打席 ゴロアウト\n50:06 第5打席 ゴロアウト\n1:04:13 第6打席 タイムリーヒット\n1:13:34 第7打席 2塁打\n\n【第2試合】\nハイライト\n1:22:39 1回表 冨髙タイムリーヒット\n1:27:10 1回裏 中根2ランホームラン\n1:35:04 3回表 冨髙ソロホームラン\n1:39:36 3回裏 大庭2ランホームラン\n1:43:42 4回表 冨髙3ランホームラン\n\n各選手の打席\n先攻チーム\n1.大嶋\n1:18:33 第1打席 四球\n1:29:44 第2打席 三振\n1:41:05 第3打席 ヒット\n\n2.原田\n1:19:48 第1打席 四球\n1:30:38 第2打席 三振\n1:42:02 第3打席 三振\n\n3.玉木\n1:20:38 第1打席 三振\n1:31:14 第2打席 三振\n1:42:39 第3打席 ゴロアウト\n\n4.布目\n1:21:11 第1打席 ゴロアウト\n1:33:57 第2打席 三振\n1:43:10 第3打席 ヒット\n\n5.冨髙\n1:21:45 第1打席 タイムリーヒット\n1:35:04 第2打席 ソロホームラン\n1:43:34 第3打席 3ランホームラン\n\n6.上坂\n1:22:54 第1打席 三振\n1:35:22 第2打席 フライアウト\n1:44:05 第3打席 フライアウト\n\n7.堀江\n1:28:39 第1打席 四球\n1:36:06 第2打席 ゴロアウト\n\n後攻チーム\n1.大庭\n1:23:47 第1打席 ヒット\n1:31:54 第2打席 ゴロアウト\n1:39:31 第3打席 2ランホームラン\n\n2.梅谷\n1:25:29 第1打席 三振\n1:32:40 第2打席 ライナーアウト\n1:39:58 第3打席 三振\n\n3.野平\n1:26:10 第1打席 フライアウト\n1:33:28 第2打席 フライアウト\n1:44:47 第3打席 ヒット\n\n4.中根\n1:26:44 第1打席 2ランホームラン\n1:36:58 第2打席 三振\n1:45:35 第3打席 併殺\n\n5.石田\n1:27:30 第1打席 1H1E\n1:38:34 第2打席 ヒット\n1:46:31 第3打席 ヒット\n\n6.谷\n1:28:06 第1打席 フライアウト\n1:39:01 第2打席 ゴロアウト\n1:46:53 第3打席 ゴロアウト"],
  ["waQ6T4LZGwY", "20260722", 5316, "ハイライト\n21:28 3回表 大庭タイムリーヒット\n23:30 3回表 石田2点タイムリー2塁打\n1:06:57 8回表 大庭タイムリー2塁打\n1:11:46 8回裏 原田ソロホームラン\n1:21:30 9回表 山村四球（打点1）\n1:22:50 9回表 林2点タイムリーヒット\n1:23:25 9回表 大庭タイムリー2塁打\n1:23:55 9回表 藤田2点タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.林\n0:00 第1打席 ゴロアウト\n9:55 第2打席 ヒット\n20:41 第3打席 ゴロアウト\n24:17 第4打席 ライナーアウト\n33:04 第5打席 ゴロアウト\n46:02 第6打席 フライアウト\n53:39 第7打席 三振\n1:05:04 第8打席 ライナーアウト\n1:16:38 第9打席 四球\n1:21:43 第10打席 2点タイムリーヒット\n\n2.大庭\n1:09 第1打席 フライアウト\n10:49 第2打席 ヒット\n21:22 第3打席 タイムリーヒット\n30:01 第4打席 ゴロアウト\n39:18 第5打席 ヒット\n46:55 第6打席 フライアウト\n54:27 第7打席 2塁打\n1:06:03 第8打席 タイムリー2塁打\n1:17:42 第9打席 ゴロアウト\n1:23:09 第10打席 タイムリー2塁打\n\n3.藤田\n1:33 第1打席 ゴロアウト\n11:36 第2打席 ゴロアウト\n21:47 第3打席 四球\n31:00 第4打席 ゴロアウト\n40:23 第5打席 ゴロアウト\n48:11 第6打席 フライアウト\n54:59 第7打席 三振\n1:07:15 第8打席 三振\n1:18:37 第9打席 四球\n1:23:42 第10打席 2点タイムリー2塁打\n\n4.石田\n8:18 第1打席 ゴロアウト\n17:57 第2打席 四球\n23:03 第3打席 2点タイムリー2塁打\n31:16 第4打席 四球\n41:36 第5打席 フライアウト\n52:04 第6打席 ヒット\n1:02:36 第7打席 2塁打\n1:08:40 第8打席 三振\n1:19:41 第9打席 ゴロアウト\n1:24:13 第10打席 ゴロアウト\n\n5.山村\n9:06 第1打席 三振\n20:00 第2打席 ヒット\n23:47 第3打席 ゴロアウト\n32:36 第4打席 ヒット\n42:08 第5打席 ゴロアウト\n52:58 第6打席 三振\n1:03:58 第7打席 四球\n1:15:09 第8打席 2塁打\n1:20:24 第9打席 四球（打点1）\n\n後攻チーム\n1.堀江\n2:16 第1打席 ゴロアウト\n17:46 第2打席 三振\n29:34 第3打席 三振\n43:00 第4打席 ゴロアウト\n56:36 第5打席 三振\n1:12:08 第6打席 ゴロアウト\n1:26:52 第7打席 三振\n\n2.野平\n5:08 第1打席 三振\n17:53 第2打席 三振\n33:22 第3打席 3塁打\n45:00 第4打席 ゴロアウト\n59:41 第5打席 2塁打\n1:13:35 第6打席 ゴロアウト\n1:27:42 第7打席 ゴロアウト\n\n3.布目\n7:28 第1打席 三振\n24:30 第2打席 ゴロアウト\n35:12 第3打席 ゴロアウト\n45:31 第4打席 ゴロアウト\n1:00:08 第5打席 フライアウト\n1:13:51 第6打席 ヒット\n\n4.橋本\n11:56 第1打席 四球\n26:23 第2打席 ライナーアウト\n36:48 第3打席 四球\n48:26 第4打席 フライアウト\n1:00:41 第5打席 ヒット\n1:14:33 第6打席 ゴロアウト\n\n5.中根\n13:29 第1打席 四球\n27:49 第2打席 2塁打\n28:48 第3打席 四球\n38:01 第4打席 ゴロアウト\n50:34 第5打席 フライアウト\n1:01:43 第6打席 三振\n1:24:30 第7打席 ライナーアウト\n\n6.原田\n17:43 第1打席 ゴロアウト\n38:58 第2打席 ゴロアウト\n51:01 第3打席 ゴロアウト\n1:09:29 第4打席 ソロホームラン\n1:26:22 第5打席 ヒット"],
  ["jJVgASAC91U", "20260727", 6498, "ハイライト\n4:58 1回表 橋本フライアウト\n5:37 1回表 石田タイムリー3塁打\n16:03 2回裏 冨髙タイムリー1H1E\n35:57 5回表 石田タイムリー1H2E\n37:45 5回表 山村タイムリー2塁打\n40:18 5回表 石田四球（打点1）\n45:46 5回裏 藤田2ランホームラン\n58:59 7回表 山村エラー出塁（1点）\n1:00:40 7回表 石田タイムリー2塁打\n1:02:02 7回表 山村タイムリーヒット\n1:02:38 7回表 橋本タイムリーヒット\n1:05:29 7回表 吉田四球（打点1）\n1:06:41 7回表 山村満塁ホームラン\n\n各選手の打席\n先攻チーム\n1.石田\n0:17 第1打席 ヒット\n5:25 第2打席 タイムリー3塁打\n11:26 第3打席 フライアウト\n20:01 第4打席 2塁打\n26:30 第5打席 ゴロアウト\n35:34 第6打席 タイムリー1H2E\n39:00 第7打席 四球（打点1）\n47:32 第8打席 ゴロアウト\n56:07 第9打席 ヒット\n59:47 第10打席 タイムリー2塁打\n1:02:55 第11打席 ヒット\n\n2.吉田\n2:43 第1打席 三振\n5:52 第2打席 四球\n11:42 第3打席 ゴロアウト\n20:45 第4打席 ゴロアウト\n26:59 第5打席 1H1E\n36:17 第6打席 四球\n40:30 第7打席 ゴロアウト\n49:16 第8打席 ゴロアウト\n57:37 第9打席 ゴロアウト\n1:00:57 第10打席 ゴロアウト\n1:03:38 第11打席 四球（打点1）\n\n3.山村\n3:22 第1打席 1H1E\n6:35 第2打席 フライアウト\n17:11 第3打席 ヒット\n22:00 第4打席 ゴロアウト\n28:22 第5打席 ゴロアウト\n37:07 第6打席 タイムリー2塁打\n41:12 第7打席 三振\n50:13 第8打席 ヒット\n58:31 第9打席 エラー出塁（1点）\n1:01:32 第10打席 タイムリーヒット\n1:05:54 第11打席 満塁ホームラン\n\n4.橋本\n3:45 第1打席 フライアウト\n9:34 第2打席 フライアウト\n19:13 第3打席 三振\n25:51 第4打席 ゴロアウト\n33:45 第5打席 ヒット\n38:01 第6打席 四球\n41:55 第7打席 ゴロアウト\n50:52 第8打席 ゴロアウト\n59:14 第9打席 ヒット\n1:02:19 第10打席 タイムリーヒット\n1:07:02 第11打席 三振\n\n後攻チーム\n1.大嶋\n6:58 第1打席 三振\n14:44 第2打席 ゴロアウト\n24:33 第3打席 三振\n32:13 第4打席 ゴロアウト\n46:58 第5打席 三振\n55:14 第6打席 三振\n\n2.冨髙\n8:31 第1打席 フライアウト\n15:50 第2打席 タイムリー1H1E\n29:43 第3打席 ゴロアウト\n43:30 第4打席 ゴロアウト\n51:27 第5打席 エラー出塁\n1:07:46 第6打席 三振\n\n3.布目\n8:49 第1打席 三振\n16:18 第2打席 ゴロアウト\n30:07 第3打席 三振\n44:47 第4打席 四球\n52:30 第5打席 フライアウト\n1:08:53 第6打席 三振\n\n4.藤田\n12:18 第1打席 四球\n22:46 第2打席 ゴロアウト\n30:36 第3打席 2塁打\n45:24 第4打席 2ランホームラン\n53:32 第5打席 ヒット\n1:09:31 第6打席 フライアウト\n\n5.堀江\n13:43 第1打席 ゴロアウト\n23:48 第2打席 三振\n31:10 第3打席 四球\n46:06 第4打席 三振\n54:13 第5打席 三振"],
  ["z5hgLnaE0tQ", "20260708", 4951, "ハイライト\n27:48 3回裏 玉木タイムリーヒット\n40:47 5回表 野平ソロホームラン\n54:05 6回表 布目2点タイムリーヒット\n1:15:37 8回裏 鵜飼2ランホームラン\n1:16:15 8回裏 玉木ソロホームラン\n\n各選手の打席\n先攻チーム\n1.大庭\n0:00 第1打席 ゴロアウト\n15:14 第2打席 三振\n34:07 第3打席 三振\n49:31 第4打席 ヒット\n1:01:48 第5打席 フライアウト\n1:19:53 第6打席 フライアウト\n\n2.中根\n1:10 第1打席 三振\n20:39 第2打席 三振\n35:10 第3打席 三振\n50:13 第4打席 ヒット\n1:02:06 第5打席 ゴロアウト\n\n3.野平\n2:10 第1打席 四球\n22:07 第2打席 ゴロアウト\n40:27 第3打席 ソロホームラン\n50:41 第4打席 ゴロアウト\n1:07:47 第5打席 ゴロアウト\n\n4.金田\n3:11 第1打席 ゴロアウト\n22:37 第2打席 四球\n41:04 第3打席 ゴロアウト\n52:03 第4打席 ゴロアウト\n1:09:42 第5打席 ゴロアウト\n\n5.布目\n12:02 第1打席 ゴロアウト\n23:25 第2打席 ゴロアウト\n41:43 第3打席 2塁打\n52:45 第4打席 2点タイムリーヒット\n1:10:43 第5打席 ゴロアウト\n\n6.冨髙\n13:04 第1打席 フライアウト\n30:40 第2打席 ゴロアウト\n42:18 第3打席 ゴロアウト\n54:37 第4打席 フライアウト\n1:17:14 第5打席 三振\n\n7.吉田\n14:06 第1打席 四球\n32:16 第2打席 ヒット\n42:57 第3打席 ゴロアウト\n1:00:51 第4打席 フライアウト\n1:19:07 第5打席 三振\n\n後攻チーム\n1.玉木\n4:49 第1打席 ゴロアウト\n17:17 第2打席 ヒット\n27:13 第3打席 タイムリーヒット\n38:58 第4打席 三振\n48:28 第5打席 ゴロアウト\n1:05:35 第6打席 三振\n1:16:02 第7打席 ソロホームラン\n\n2.原田\n7:03 第1打席 三振\n18:10 第2打席 三振\n28:07 第3打席 ゴロアウト\n43:18 第4打席 三振\n55:16 第5打席 ゴロアウト\n1:06:31 第6打席 ゴロアウト\n1:16:41 第7打席 ゴロアウト\n\n3.石田\n8:14 第1打席 四球\n19:37 第2打席 ゴロアウト\n28:55 第3打席 ゴロアウト\n44:36 第4打席 ゴロアウト\n56:49 第5打席 ヒット\n1:07:15 第6打席 フライアウト\n\n4.山村\n9:46 第1打席 ヒット\n24:03 第2打席 エラー出塁\n29:52 第3打席 ゴロアウト\n45:20 第4打席 死球\n58:31 第5打席 ゴロアウト\n1:11:06 第6打席 ゴロアウト\n\n5.橋本\n10:45 第1打席 三振\n25:11 第2打席 四球\n36:23 第3打席 三振\n45:41 第4打席 四球\n59:11 第5打席 三振\n1:12:47 第6打席 四球\n\n6.堀江\n1:02:36 第1打席 四球\n1:13:53 第2打席 ゴロアウト\n\n7.鵜飼\n16:10 第1打席 フライアウト\n26:16 第2打席 妨害出塁\n37:18 第3打席 三振\n47:49 第4打席 ヒット\n1:03:59 第5打席 ヒット\n1:14:54 第6打席 2ランホームラン"],
  ["miVii2N6y3o", "20260706", 6780, "ハイライト\n19:54 3回表 石田タイムリー2塁打\n30:38 4回表 冨高満塁ホームラン\n38:37 5回表 西村エラー出塁（2点）\n40:05 5回表 石田タイムリーヒット\n40:45 5回表 冨高3ランホームラン\n\n各選手の打席\n先攻チーム\n1.杉江\n0:00 第1打席 フライアウト\n11:39 第2打席 四球\n19:07 第3打席 ゴロアウト\n28:12 第4打席 ヒット\n34:36 第5打席 ゴロアウト\n38:57 第6打席 ゴロアウト\n\n2.石田\n3:02 第1打席 ゴロアウト\n12:21 第2打席 ヒット\n19:37 第3打席 タイムリー2塁打\n28:58 第4打席 ヒット\n35:26 第5打席 ヒット\n39:30 第6打席 タイムリーヒット\n\n3.冨高\n3:23 第1打席 フライアウト\n12:47 第2打席 フライアウト\n20:17 第3打席 ゴロアウト\n29:30 第4打席 満塁ホームラン\n35:44 第5打席 ヒット\n40:21 第6打席 3ランホームラン\n\n4.堀江\n9:52 第1打席 ゴロアウト\n16:39 第2打席 三振\n25:44 第3打席 ゴロアウト\n31:03 第4打席 ゴロアウト\n36:03 第5打席 ヒット\n41:02 第6打席 ゴロアウト\n\n5.西村\n10:43 第1打席 フライアウト\n18:12 第2打席 エラー出塁\n27:04 第3打席 ヒット\n31:36 第4打席 ゴロアウト\n37:57 第5打席 エラー出塁（2点）\n\n後攻チーム\n1.玉木\n4:01 第1打席 ゴロアウト\n14:27 第2打席 ライナーアウト\n23:10 第3打席 エラー出塁\n34:05 第4打席 三振\n\n2.布目\n6:21 第1打席 四球\n15:47 第2打席 ゴロアウト\n24:03 第3打席 三振\n41:52 第4打席 2塁打\n\n3.仙田\n7:27 第1打席 ヒット\n16:17 第2打席 ゴロアウト\n24:54 第3打席 ゴロアウト\n43:07 第4打席 フライアウト\n\n4.藤田\n8:01 第1打席 ゴロアウト\n20:50 第2打席 2塁打\n32:21 第3打席 ゴロアウト\n44:12 第4打席 三振\n\n5.橋本\n8:36 第1打席 ゴロアウト\n22:12 第2打席 三振\n33:08 第3打席 三振\n45:16 第4打席 ゴロアウト"],
  ["aqakHmRVPsI", "20260713", 5715, "ハイライト\n2:42 1回表 布目2ランホームラン\n3:26 1回表 冨髙ソロホームラン\n13:30 2回表 山村ソロホームラン\n24:45 3回裏 谷遼タイムリー2塁打\n27:51 3回裏 中根タイムリーヒット\n38:16 5回表 布目タイムリーヒット\n46:36 6回裏 堀江ソロホームラン\n1:05:12 8回裏 石田タイムリー3塁打\n1:07:38 8回裏 中根タイムリーヒット\n1:09:51 9回表 杉江ソロホームラン\n1:17:24 9回裏 石田ソロホームラン\n\n各選手の打席\n先攻チーム\n1.俣野\n0:00 第1打席 ヒット\n4:32 第2打席 ゴロアウト\n13:51 第3打席 三振\n21:54 第4打席 フライアウト\n36:55 第5打席 ゴロアウト\n43:34 第6打席 ゴロアウト\n50:33 第7打席 三振\n1:08:22 第8打席 フライアウト\n1:14:19 第9打席 四球\n1:28:37 第10打席 ゴロアウト\n\n2.杉江\n0:56 第1打席 ゴロアウト\n5:24 第2打席 三振\n17:17 第3打席 ゴロアウト\n28:41 第4打席 三振\n37:14 第5打席 ゴロアウト\n44:01 第6打席 フライアウト\n59:01 第7打席 ゴロアウト\n1:09:49 第8打席 ソロホームラン\n1:15:21 第9打席 ゴロアウト\n1:29:29 第10打席 ライナーアウト\n\n3.布目\n2:09 第1打席 2ランホームラン\n11:46 第2打席 フライアウト\n18:09 第3打席 四球\n29:30 第4打席 三振\n37:47 第5打席 タイムリーヒット\n47:51 第6打席 ゴロアウト\n59:30 第7打席 四球\n1:10:07 第8打席 四球\n1:20:55 第9打席 ゴロアウト\n1:30:00 第10打席 ヒット\n\n4.冨髙\n2:57 第1打席 ソロホームラン\n12:18 第2打席 ゴロアウト\n19:21 第3打席 四球\n30:26 第4打席 フライアウト\n38:31 第5打席 ゴロアウト\n48:34 第6打席 フライアウト\n1:00:29 第7打席 フライアウト\n1:11:52 第8打席 ヒット\n1:22:16 第9打席 フライアウト\n1:30:56 第10打席 ゴロアウト\n\n5.山村\n3:46 第1打席 エラー出塁\n12:56 第2打席 ソロホームラン\n20:56 第3打席 ゴロアウト\n35:48 第4打席 ヒット\n42:28 第5打席 ライナーアウト\n49:33 第6打席 四球\n1:00:54 第7打席 ゴロアウト\n1:13:34 第8打席 三振\n1:23:01 第9打席 ゴロアウト\n\n後攻チーム\n1.中根\n6:22 第1打席 三振\n15:38 第2打席 2塁打\n23:23 第3打席 ゴロアウト\n26:43 第4打席 タイムリーヒット\n33:33 第5打席 三振\n41:36 第6打席 ヒット\n46:58 第7打席 フライアウト\n54:31 第8打席 四球\n1:01:14 第9打席 四球\n1:07:37 第10打席 タイムリーヒット\n1:18:33 第11打席 ゴロアウト\n1:26:10 第12打席 ゴロアウト\n1:32:57 第13打席 四球\n\n2.谷遼\n9:02 第1打席 フライアウト\n16:05 第2打席 フライアウト\n24:13 第3打席 タイムリー2塁打\n28:09 第4打席 フライアウト\n34:08 第5打席 三振\n41:54 第6打席 ゴロアウト\n47:21 第7打席 ゴロアウト\n55:20 第8打席 ゴロアウト\n1:03:26 第9打席 フライアウト\n1:08:02 第10打席 ゴロアウト\n1:19:28 第11打席 ヒット\n1:26:41 第12打席 四球\n1:33:42 第13打席 三振\n\n3.石田\n9:46 第1打席 ゴロアウト\n16:27 第2打席 三振\n25:02 第3打席 ゴロアウト\n31:08 第4打席 四球\n40:21 第5打席 ゴロアウト\n44:34 第6打席 ゴロアウト\n51:24 第7打席 エラー出塁\n55:51 第8打席 四球\n1:04:49 第9打席 タイムリー3塁打\n1:16:39 第10打席 ソロホームラン\n1:20:13 第11打席 ゴロアウト\n1:27:45 第12打席 ゴロアウト\n1:34:39 第13打席 フライアウト\n\n4.堀江\n14:56 第1打席 ゴロアウト\n23:00 第2打席 ヒット\n25:36 第3打席 四球\n32:28 第4打席 三振\n41:02 第5打席 ゴロアウト\n45:29 第6打席 ソロホームラン\n53:07 第7打席 ゴロアウト\n57:56 第8打席 フライアウト\n1:05:37 第9打席 三振\n1:17:43 第10打席 フライアウト\n1:24:37 第11打席 ライナーアウト\n1:31:24 第12打席 三振"],
  ["VdCdpKLzQS4","20261207",5937,"【第1試合】\nハイライト\n9:10 1回裏 野平タイムリーヒット\n9:55 1回裏 大嶋タイムリーヒット\n19:08 3回表 藤田2ランホームラン\n20:15 3回表 中根2ランホームラン\n27:04 4回表 中根ソロホームラン\n28:59 4回表 藤田2ランホームラン\n31:02 4回表 中根タイムリー2塁打\n31:43 4回表 仙田タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.石田\n0:00 第1打席 三振\n13:14 第2打席 2塁打\n19:47 第3打席 ヒット\n25:32 第4打席 三振\n29:54 第5打席 ヒット\n\n2.中根\n1:30 第1打席 ゴロアウト\n14:05 第2打席 三振\n20:00 第3打席 2ランホームラン\n26:41 第4打席 ソロホームラン\n30:22 第5打席 タイムリー2塁打\n\n3.仙田\n1:59 第1打席 ゴロアウト\n16:46 第2打席 ヒット\n20:38 第3打席 1H1E\n27:28 第4打席 ヒット\n31:18 第5打席 タイムリーヒット\n\n4.藤田\n11:20 第1打席 三振\n18:24 第2打席 2ランホームラン\n21:46 第3打席 ゴロアウト\n27:47 第4打席 2ランホームラン\n32:05 第5打席 フライアウト\n\n5.金田\n12:52 第1打席 ゴロアウト\n19:35 第2打席 フライアウト\n22:15 第3打席 ゴロアウト\n29:13 第4打席 ヒット\n33:13 第5打席 フライアウト\n\n後攻チーム\n1.野平\n3:40 第1打席 三振\n8:22 第2打席 タイムリーヒット\n15:48 第3打席 ゴロアウト\n24:49 第4打席 三振\n36:29 第5打席 併殺\n\n2.大嶋\n6:11 第1打席 三振\n9:25 第2打席 タイムリーヒット\n16:05 第3打席 三振\n33:23 第4打席 四球\n37:29 第5打席 ゴロアウト\n\n3.布目\n7:00 第1打席 ヒット\n10:10 第2打席 三振\n23:04 第3打席 ゴロアウト\n34:59 第4打席 四球\n\n4.橋本\n7:18 第1打席 エラー出塁\n14:57 第2打席 ゴロアウト\n23:56 第3打席 三振\n36:07 第4打席 ヒット\n\n【第2試合】\nハイライト\n55:46 2回裏 野平2点タイムリー2塁打\n1:03:33 3回裏 橋本ソロホームラン\n1:11:03 4回表 仙田タイムリー1H1E\n1:15:46 4回表 石田タイムリーヒット\n1:23:09 4回裏 橋本2点タイムリー2塁打\n1:29:49 5回裏 大嶋フライアウト\n1:36:08 6回表 藤田フライアウト\n1:36:41 6回表 金田タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.石田\n39:14 第1打席 三振\n46:51 第2打席 ヒット\n57:13 第3打席 ヒット\n1:07:35 第4打席 三振\n1:13:42 第5打席 タイムリーヒット\n1:32:10 第6打席 ヒット\n1:37:02 第7打席 三振\n\n2.中根\n40:58 第1打席 ヒット\n47:47 第2打席 ゴロアウト\n58:00 第3打席 フライアウト\n1:09:06 第4打席 四球\n1:16:02 第5打席 三振\n1:33:04 第6打席 三振\n\n3.仙田\n41:21 第1打席 三振\n48:05 第2打席 四球\n58:48 第3打席 三振\n1:10:24 第4打席 タイムリー1H1E\n1:24:24 第5打席 三振\n1:34:21 第6打席 2塁打\n\n4.藤田\n42:38 第1打席 三振\n49:08 第2打席 四球\n59:46 第3打席 三振\n1:11:25 第4打席 四球\n1:25:44 第5打席 フライアウト\n1:35:02 第6打席 フライアウト\n\n5.金田\n46:03 第1打席 ゴロアウト\n50:21 第2打席 ゴロアウト\n1:06:41 第3打席 2塁打\n1:12:36 第4打席 フライアウト\n1:26:12 第5打席 三振\n1:36:33 第6打席 タイムリー2塁打\n\n後攻チーム\n1.野平\n43:15 第1打席 フライアウト\n52:41 第2打席 ヒット\n55:08 第3打席 2点タイムリー2塁打\n1:03:52 第4打席 2塁打\n1:19:07 第5打席 三振\n1:23:24 第6打席 ヒット\n1:28:58 第7打席 ゴロアウト\n\n2.大嶋\n44:54 第1打席 三振\n52:55 第2打席 エラー出塁\n56:01 第3打席 三振\n1:04:24 第4打席 三振\n1:20:07 第5打席 四球\n1:23:45 第6打席 ゴロアウト\n1:29:28 第7打席 フライアウト\n\n3.布目\n45:49 第1打席 ゴロアウト\n54:08 第2打席 エラー出塁\n1:01:11 第3打席 三振\n1:05:42 第4打席 ゴロアウト\n1:20:59 第5打席 ゴロアウト\n1:27:12 第6打席 ヒット\n1:30:14 第7打席 四球\n\n4.橋本\n51:57 第1打席 フライアウト\n54:30 第2打席 ゴロアウト\n1:02:31 第3打席 ソロホームラン\n1:17:50 第4打席 四球\n1:21:29 第5打席 2点タイムリー2塁打\n1:27:53 第6打席 四球\n1:31:30 第7打席 フライアウト"],
  ["kWR2TTFrEPQ","20261201",5896,"ハイライト\n47:40 6回裏 冨髙ソロホームラン\n1:04:54 9回表 大嶋エラー出塁（1点）\n1:28:10 12回表 鵜飼ソロホームラン\n\n各選手の打席\n先攻チーム\n1.梅谷\n2:00 第1打席 三振\n20:33 第2打席 三振\n36:57 第3打席 ライナーアウト\n51:40 第4打席 ゴロアウト\n1:03:38 第5打席 ゴロアウト\n1:17:03 第6打席 三振\n1:31:12 第7打席 ゴロアウト\n\n2.大嶋\n4:23 第1打席 三振\n21:16 第2打席 三振\n42:04 第3打席 ゴロアウト\n52:28 第4打席 三振\n1:04:19 第5打席 エラー出塁（1点）\n1:19:30 第6打席 ゴロアウト\n1:32:19 第7打席 四球\n\n3.野平\n5:35 第1打席 三振\n26:16 第2打席 三振\n42:38 第3打席 三振\n55:31 第4打席 三振\n1:05:09 第5打席 ゴロアウト\n1:20:36 第6打席 フライアウト\n1:32:59 第7打席 三振\n\n4.鵜飼\n11:01 第1打席 三振\n27:39 第2打席 ゴロアウト\n43:50 第3打席 ヒット\n56:53 第4打席 ゴロアウト\n1:09:18 第5打席 フライアウト\n1:27:30 第6打席 ソロホームラン\n\n5.布目\n12:17 第1打席 ゴロアウト\n28:15 第2打席 ゴロアウト\n44:37 第3打席 フライアウト\n57:35 第4打席 ゴロアウト\n1:10:23 第5打席 ゴロアウト\n1:28:31 第6打席 フライアウト\n\n6.橋本\n13:12 第1打席 ゴロアウト\n34:39 第2打席 ゴロアウト\n48:40 第3打席 三振\n1:00:34 第4打席 ヒット\n1:10:38 第5打席 フライアウト\n1:29:02 第6打席 四球\n\n7.上坂\n18:52 第1打席 三振\n35:44 第2打席 三振\n50:38 第3打席 死球\n1:02:42 第4打席 三振\n1:15:32 第5打席 エラー出塁\n1:30:06 第6打席 ヒット\n\n後攻チーム\n1.林\n6:23 第1打席 三振\n16:10 第2打席 三振\n28:55 第3打席 ヒット\n40:00 第4打席 三振\n54:36 第5打席 ゴロアウト\n1:08:25 第6打席 三振\n1:25:29 第7打席 三振\n\n2.玉木\n8:45 第1打席 ヒット\n17:04 第2打席 四球\n29:43 第3打席 三振\n41:02 第4打席 三振\n54:53 第5打席 ゴロアウト\n1:12:16 第6打席 三振\n1:26:26 第7打席 三振\n\n3.中根\n9:21 第1打席 ヒット\n18:01 第2打席 ゴロアウト\n30:49 第3打席 三振\n45:00 第4打席 ゴロアウト\n58:15 第5打席 ゴロアウト\n1:13:38 第6打席 三振\n1:33:58 第7打席 三振\n\n4.石田\n9:43 第1打席 三振\n22:12 第2打席 三振\n31:50 第3打席 四球\n46:23 第4打席 三振\n59:15 第5打席 ゴロアウト\n1:14:36 第6打席 三振\n1:35:28 第7打席 フライアウト\n\n5.冨髙\n10:19 第1打席 ゴロアウト\n23:24 第2打席 四球\n33:23 第3打席 三振\n47:27 第4打席 ソロホームラン\n59:42 第5打席 三振\n1:21:51 第6打席 三振\n1:35:58 第7打席 三振\n\n6.藤田\n13:42 第1打席 2塁打\n24:27 第2打席 三振\n37:22 第3打席 フライアウト\n47:59 第4打席 ゴロアウト\n1:06:18 第5打席 フライアウト\n1:23:43 第6打席 エラー出塁\n\n7.仙田\n15:17 第1打席 三振\n25:37 第2打席 三振\n38:53 第3打席 ヒット\n53:33 第4打席 ゴロアウト\n1:07:11 第5打席 三振\n1:24:23 第6打席 ヒット"],
  ["p8ZCOceoecw","20261123_第1試合",4781,"ハイライト\n27:04 3回裏 鵜飼ソロホームラン\n37:39 4回裏 山村ソロホームラン\n38:09 4回裏 中根ソロホームラン\n1:12:02 8回裏 鵜飼エラー出塁（1点）\n\n各選手の打席\n先攻チーム\n1.大嶋\n2:02 第1打席 三振\n15:56 第2打席 三振\n23:11 第3打席 四球\n34:30 第4打席 ゴロアウト\n43:21 第5打席 2塁打\n55:16 第6打席 ゴロアウト\n1:06:28 第7打席 三振\n1:16:50 第8打席 三振\n\n2.野平\n3:16 第1打席 3塁打\n17:05 第2打席 2塁打\n24:44 第3打席 三振\n35:30 第4打席 ゴロアウト\n44:16 第5打席 三振\n58:21 第6打席 ゴロアウト\n1:07:40 第7打席 三振\n\n3.玉木\n4:19 第1打席 フライアウト\n17:39 第2打席 ゴロアウト\n31:24 第3打席 ヒット\n35:55 第4打席 フライアウト\n51:27 第5打席 フライアウト\n59:53 第6打席 三振\n1:13:07 第7打席 四球\n\n4.石田\n6:01 第1打席 三振\n20:33 第2打席 三振\n32:36 第3打席 ヒット\n41:18 第4打席 フライアウト\n53:06 第5打席 三振\n1:00:50 第6打席 ゴロアウト\n1:15:22 第7打席 ゴロアウト\n\n5.西村\n13:41 第1打席 フライアウト\n22:18 第2打席 フライアウト\n33:14 第3打席 四球\n42:27 第4打席 三振\n54:26 第5打席 ヒット\n1:04:39 第6打席 三振\n1:15:57 第7打席 ゴロアウト\n\n後攻チーム\n1.大庭\n7:12 第1打席 フライアウト\n19:00 第2打席 ゴロアウト\n29:34 第3打席 ヒット\n38:39 第4打席 フライアウト\n49:15 第5打席 フライアウト\n57:33 第6打席 ゴロアウト\n1:10:39 第7打席 ゴロアウト\n\n2.上坂\n9:46 第1打席 フライアウト\n19:42 第2打席 三振\n29:47 第3打席 三振\n40:36 第4打席 ゴロアウト\n50:07 第5打席 フライアウト\n1:01:12 第6打席 三振\n1:11:04 第7打席 ゴロアウト\n\n3.鵜飼\n10:45 第1打席 エラー出塁\n25:39 第2打席 ソロホームラン\n36:19 第3打席 ゴロアウト\n45:35 第4打席 ゴロアウト\n55:34 第5打席 ゴロアウト\n1:03:35 第6打席 フライアウト\n1:11:47 第7打席 エラー出塁（1点）\n\n4.山村\n12:22 第1打席 三振\n27:27 第2打席 ゴロアウト\n37:16 第3打席 ソロホームラン\n46:22 第4打席 ヒット\n56:23 第5打席 フライアウト\n1:04:09 第6打席 フライアウト\n1:12:20 第7打席 三振\n\n5.中根\n18:03 第1打席 フライアウト\n28:51 第2打席 フライアウト\n38:05 第3打席 ソロホームラン\n47:30 第4打席 四球\n57:15 第5打席 2塁打\n1:09:20 第6打席 四球"],
  ["hvtaay5_6Qg","20261106",5813,"ハイライト\n1:04:05 8回裏 鵜飼タイムリーヒット\n\n各選手の打席\n先攻チーム\n1.堀江\n0:00 第1打席 三振\n13:01 第2打席 ゴロアウト\n21:37 第3打席 併殺\n33:14 第4打席 四球\n42:59 第5打席 三振\n58:41 第6打席 三振\n\n2.梅谷\n2:31 第1打席 ヒット\n13:43 第2打席 四球\n25:28 第3打席 フライアウト\n34:38 第4打席 ゴロアウト\n43:34 第5打席 フライアウト\n59:17 第6打席 ゴロアウト\n\n3.野平\n3:05 第1打席 ゴロアウト\n14:37 第2打席 三振\n26:30 第3打席 四球\n35:39 第4打席 ゴロアウト\n47:52 第5打席 フライアウト\n1:07:42 第6打席 ゴロアウト\n\n4.吉田\n4:06 第1打席 ゴロアウト\n15:24 第2打席 フライアウト\n27:11 第3打席 ゴロアウト\n36:48 第4打席 四球\n49:05 第5打席 三振\n1:08:59 第6打席 ゴロアウト\n\n5.橋本\n10:38 第1打席 ヒット\n19:06 第2打席 四球\n27:53 第3打席 四球\n37:41 第4打席 三振\n50:06 第5打席 三振\n1:09:42 第6打席 三振\n\n6.仙田\n11:35 第1打席 四球\n20:25 第2打席 フライアウト\n29:25 第3打席 ゴロアウト\n41:13 第4打席 三振\n57:45 第5打席 フライアウト\n\n後攻チーム\n1.玉木\n5:16 第1打席 三振\n17:35 第2打席 三振\n30:32 第3打席 ヒット\n39:21 第4打席 三振\n47:08 第5打席 三振\n56:35 第6打席 三振\n1:05:10 第7打席 三振\n\n2.中根\n7:51 第1打席 四球\n18:33 第2打席 三振\n30:57 第3打席 三振\n40:23 第4打席 ゴロアウト\n52:05 第5打席 四球\n1:00:05 第6打席 ヒット\n1:06:30 第7打席 ゴロアウト\n\n3.石田\n8:46 第1打席 三振\n22:54 第2打席 三振\n31:56 第3打席 三振\n43:51 第4打席 ゴロアウト\n53:56 第5打席 三振\n1:02:19 第6打席 2塁打\n\n4.鵜飼\n9:21 第1打席 ゴロアウト\n23:52 第2打席 三振\n32:29 第3打席 三振\n45:09 第4打席 三振\n54:38 第5打席 エラー出塁\n1:02:40 第6打席 タイムリーヒット\n\n5.大嶋\n16:13 第1打席 三振\n24:34 第2打席 三振\n38:26 第3打席 三振\n46:18 第4打席 ヒット\n55:17 第5打席 三振\n1:04:21 第6打席 ゴロアウト"],
  ["0CJqkSxj7wE","20261103",7754,"【第1試合】\nハイライト\n10:58 1回裏 西村タイムリー2塁打\n24:32 2回裏 橋本タイムリーヒット\n28:05 3回表 谷タイムリー2塁打\n28:48 3回表 石田フライアウト\n46:04 5回裏 吉田ソロホームラン\n\n各選手の打席\n先攻チーム\n1.原田\n5:11 第1打席 ライナーアウト\n18:35 第2打席 ヒット\n29:13 第3打席 フライアウト\n47:37 第4打席 ゴロアウト\n1:00:38 第5打席 三振\n1:30:19 第6打席 三振\n\n2.藤田拓\n5:30 第1打席 三振\n19:26 第2打席 三振\n33:45 第3打席 三振\n48:40 第4打席 三振\n1:10:38 第5打席 三振\n1:31:23 第6打席 三振\n\n3.金田\n6:28 第1打席 ゴロアウト\n25:50 第2打席 エラー出塁\n34:49 第3打席 ライナーアウト\n49:26 第4打席 三振\n1:12:47 第5打席 ゴロアウト\n\n4.大嶋\n15:37 第1打席 フライアウト\n26:33 第2打席 フライアウト\n35:30 第3打席 ゴロアウト\n54:34 第4打席 ゴロアウト\n1:14:09 第5打席 四球\n\n5.野平\n16:46 第1打席 四球\n27:04 第2打席 四球\n39:52 第3打席 ゴロアウト\n57:01 第4打席 四球\n1:15:25 第5打席 ゴロアウト\n\n6.谷\n17:52 第1打席 フライアウト\n27:48 第2打席 タイムリー2塁打\n41:10 第3打席 ゴロアウト\n58:36 第4打席 三振\n1:28:07 第5打席 三振\n\n後攻チーム\n1.布目\n6:45 第1打席 ヒット\n20:27 第2打席 三振\n32:11 第3打席 ゴロアウト\n44:16 第4打席 ゴロアウト\n1:01:34 第5打席 三振\n1:19:21 第6打席 ゴロアウト\n\n2.吉田\n9:28 第1打席 四球\n21:44 第2打席 2塁打\n33:18 第3打席 フライアウト\n45:17 第4打席 ソロホームラン\n1:04:07 第5打席 四球\n1:20:29 第6打席 四球\n\n3.西村\n10:41 第1打席 タイムリー2塁打\n22:27 第2打席 ゴロアウト\n35:50 第3打席 ゴロアウト\n46:23 第4打席 三振\n1:05:33 第5打席 ゴロアウト\n1:22:10 第6打席 三振\n\n4.橋本\n11:15 第1打席 三振\n22:57 第2打席 タイムリーヒット\n37:30 第3打席 ヒット\n50:12 第4打席 ゴロアウト\n1:07:15 第5打席 四球\n1:24:29 第6打席 三振\n\n5.山村\n12:25 第1打席 フライアウト\n24:51 第2打席 三振\n37:54 第3打席 フライアウト\n52:01 第4打席 ヒット\n1:08:26 第5打席 三振\n\n6.上坂\n13:27 第1打席 四球\n30:32 第2打席 ヒット\n38:30 第3打席 三振\n52:38 第4打席 フライアウト\n1:16:01 第5打席 死球\n\n7.仙田\n14:49 第1打席 フライアウト\n31:43 第2打席 フライアウト\n42:57 第3打席 ゴロアウト\n53:31 第4打席 三振\n1:17:09 第5打席 四球\n\n【第2試合】\nハイライト\n1:40:15 1回表 橋本2点タイムリー3塁打\n1:40:46 1回表 山村エラー出塁（1点）\n1:54:05 2回裏 原田タイムリー1H1E\n\n各選手の打席\n先攻チーム\n1.布目\n1:34:03 第1打席 エラー出塁\n1:48:00 第2打席 フライアウト\n\n2.吉田\n1:35:35 第1打席 四球\n1:48:28 第2打席 ゴロアウト\n\n3.西村\n1:37:19 第1打席 三振\n1:57:57 第2打席 ゴロアウト\n\n4.橋本\n1:39:29 第1打席 2点タイムリー3塁打\n1:58:45 第2打席 四球\n\n5.山村\n1:40:29 第1打席 エラー出塁（1点）\n2:00:06 第2打席 2塁打\n\n6.上坂\n1:41:01 第1打席 ゴロアウト\n2:00:30 第2打席 三振\n\n7.仙田\n1:42:11 第1打席 フライアウト\n2:02:54 第2打席 三振\n\n8.堀江\n1:46:34 第1打席 三振\n\n後攻チーム\n1.原田\n1:43:13 第1打席 ゴロアウト\n1:51:17 第2打席 タイムリー1H1E\n2:06:33 第3打席 2塁打\n\n2.藤田拓\n1:45:08 第1打席 三振\n1:54:26 第2打席 四球\n2:06:51 第3打席 四球\n\n3.金田\n1:45:49 第1打席 フライアウト\n1:55:30 第2打席 フライアウト\n2:08:02 第3打席 三振\n\n4.大嶋\n1:48:55 第1打席 ヒット\n1:57:03 第2打席 フライアウト\n2:08:39 第3打席 フライアウト\n\n5.野平\n1:50:12 第1打席 ライナーアウト\n2:04:44 第2打席 ヒット\n\n6.谷\n1:50:40 第1打席 ヒット\n2:05:32 第2打席 三振"],
  ["e32tf-55nD0","20260921",7037,"ハイライト\n51:33 1回表 玉木ソロホームラン\n1:00:25 1回裏 石田エラー出塁（1点）\n1:21:38 4回表 仙田タイムリーヒット\n1:31:55 5回裏 中根ソロホームラン\n1:45:54 7回裏 中根ソロホームラン\n1:50:09 7回裏 中根満塁ホームラン\n1:53:30 8回表 原田ソロホームラン\n\n各選手の打席\n先攻チーム\n1.原田\n48:47 第1打席 三振\n1:01:24 第2打席 ゴロアウト\n1:04:35 第3打席 ヒット\n1:12:24 第4打席 三振\n1:19:59 第5打席 フライアウト\n1:22:41 第6打席 三振\n1:30:27 第7打席 三振\n1:43:33 第8打席 ゴロアウト\n1:53:20 第9打席 ソロホームラン\n\n2.玉木\n51:30 第1打席 ソロホームラン\n1:02:27 第2打席 ヒット\n1:04:57 第3打席 三振\n1:13:00 第4打席 ヒット\n1:20:15 第5打席 2塁打\n1:27:20 第6打席 ゴロアウト\n1:35:31 第7打席 フライアウト\n1:44:22 第8打席 ライナーアウト\n1:53:46 第9打席 フライアウト\n\n3.仙田\n51:58 第1打席 ゴロアウト\n1:03:01 第2打席 ヒット\n1:10:24 第3打席 ヒット\n1:13:29 第4打席 ゴロアウト\n1:20:39 第5打席 タイムリーヒット\n1:28:19 第6打席 四球\n1:36:45 第7打席 フライアウト\n1:44:51 第8打席 ゴロアウト\n1:54:40 第9打席 三振\n\n4.鵜飼\n53:16 第1打席 ゴロアウト\n1:03:36 第2打席 フライアウト\n1:11:20 第3打席 三振\n1:19:16 第4打席 ヒット\n1:21:53 第5打席 ゴロアウト\n1:29:21 第6打席 ゴロアウト\n1:37:08 第7打席 三振\n1:52:36 第8打席 ゴロアウト\n\n後攻チーム\n1.堀江\n53:55 第1打席 三振\n57:55 第2打席 三振\n1:00:40 第3打席 三振\n1:07:48 第4打席 三振\n1:16:04 第5打席 ゴロアウト\n1:18:15 第6打席 ライナーアウト\n1:26:15 第7打席 ゴロアウト\n1:32:53 第8打席 三振\n1:38:41 第9打席 三振\n1:43:06 第10打席 ゴロアウト\n1:46:51 第11打席 エラー出塁\n1:48:28 第12打席 三振\n1:51:04 第13打席 エラー出塁\n\n2.中根\n56:18 第1打席 ヒット\n59:27 第2打席 四球\n1:05:41 第3打席 ゴロアウト\n1:08:37 第4打席 三振\n1:17:01 第5打席 ヒット\n1:24:29 第6打席 三振\n1:31:01 第7打席 ソロホームラン\n1:33:38 第8打席 フライアウト\n1:41:14 第9打席 ヒット\n1:45:18 第10打席 ソロホームラン\n1:47:06 第11打席 ヒット\n1:49:41 第12打席 満塁ホームラン\n1:51:40 第13打席 フライアウト\n\n3.石田\n57:20 第1打席 ヒット\n1:00:23 第2打席 エラー出塁（1点）\n1:06:40 第3打席 四球\n1:14:08 第4打席 ゴロアウト\n1:17:36 第5打席 ヒット\n1:25:52 第6打席 ゴロアウト\n1:32:28 第7打席 2塁打\n1:34:29 第8打席 ゴロアウト\n1:42:04 第9打席 三振\n1:46:13 第10打席 ゴロアウト\n1:47:40 第11打席 ヒット\n1:50:30 第12打席 ヒット"],
  ["GRbQOqUYnCY","20260915_B面第1試合(中根-原田)",1895,"ハイライト\n14:57 3回表 中根ソロホームラン\n23:12 4回表 中根タイムリー3塁打\n\n各選手の打席\n先攻チーム\n1.野平\n0:00 第1打席 2塁打\n10:12 第2打席 三振\n21:52 第3打席 フライアウト\n\n2.梅谷\n0:59 第1打席 三振\n13:32 第2打席 三振\n22:12 第3打席 ヒット\n\n3.中根\n2:19 第1打席 三振\n14:30 第2打席 ソロホームラン\n22:26 第3打席 タイムリー3塁打\n\n4.山村\n3:25 第1打席 ゴロアウト\n15:19 第2打席 フライアウト\n23:28 第3打席 ゴロアウト\n\n5.仙田\n7:35 第1打席 三振\n15:45 第2打席 三振\n\n6.堀江\n9:14 第1打席 ゴロアウト\n20:37 第2打席 ゴロアウト\n\n後攻チーム\n1.冨髙\n4:05 第1打席 ゴロアウト\n16:21 第2打席 ゴロアウト\n26:25 第3打席 三振\n\n2.鵜飼\n6:03 第1打席 ゴロアウト\n17:50 第2打席 フライアウト\n27:16 第3打席 三振\n\n3.玉木\n6:37 第1打席 三振\n18:10 第2打席 ヒット\n\n4.俣野\n10:57 第1打席 三振\n19:26 第2打席 ゴロアウト\n\n5.林\n11:56 第1打席 三振\n23:58 第2打席 三振\n\n6.原田\n12:44 第1打席 フライアウト\n25:36 第2打席 ヒット"],
  ["FiyP7eP8l5U","20260913",5985,"本体温度上昇の関係で所々カクついているかもしれないです。ご了承ください。\n\nハイライト\n10:18 1回表 金田四球（打点1）\n11:37 1回表 吉田四球（打点1）\n12:51 1回表 原田四球（打点1）\n25:13 2回表 布目四球（打点1）\n26:15 2回表 中根四球（打点1）\n27:23 2回表 金田四球（打点1）\n28:25 2回表 吉田四球（打点1）\n30:01 2回表 原田四球（打点1）\n31:46 2回表 中根四球（打点1）\n32:38 2回表 金田四球（打点1）\n41:49 3回表 吉田四球（打点1）\n44:05 3回表 布目四球（打点1）\n44:55 3回表 中根満塁ホームラン\n56:06 4回表 吉田タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.金田\n0:00 第1打席 フライアウト\n8:09 第2打席 四球（打点1）\n20:57 第3打席 ゴロアウト\n26:26 第4打席 四球（打点1）\n32:00 第5打席 四球（打点1）\n40:21 第6打席 ゴロアウト\n45:10 第7打席 四球\n54:18 第8打席 四球\n\n2.吉田\n4:26 第1打席 フライアウト\n10:30 第2打席 四球（打点1）\n22:26 第3打席 エラー出塁\n27:34 第4打席 四球（打点1）\n32:51 第5打席 フライアウト\n40:47 第6打席 四球（打点1）\n47:04 第7打席 フライアウト\n55:29 第8打席 タイムリー2塁打\n\n3.原田\n4:50 第1打席 四球\n11:49 第2打席 四球（打点1）\n23:06 第3打席 四球\n28:36 第4打席 四球（打点1）\n36:41 第5打席 四球\n42:01 第6打席 ゴロアウト\n50:54 第7打席 ゴロアウト\n56:21 第8打席 ゴロアウト\n\n4.布目\n5:52 第1打席 四球\n13:03 第2打席 三振\n24:15 第3打席 四球（打点1）\n30:17 第4打席 ゴロアウト\n38:31 第5打席 2塁打\n42:48 第6打席 四球（打点1）\n52:32 第7打席 三振\n\n5.中根\n6:43 第1打席 四球\n19:17 第2打席 四球\n25:24 第3打席 四球（打点1）\n31:17 第4打席 四球（打点1）\n39:20 第5打席 四球\n44:19 第6打席 満塁ホームラン\n53:10 第7打席 ヒット\n\n後攻チーム\n1.谷\n14:45 第1打席 ヒット\n35:30 第2打席 フライアウト\n57:51 第3打席 四球\n\n2.新井\n16:48 第1打席 フライアウト\n47:53 第2打席 フライアウト\n58:57 第3打席 ヒット\n\n3.野平\n17:36 第1打席 三振\n48:25 第2打席 エラー出塁\n1:00:04 第3打席 ゴロアウト\n\n4.玉木\n18:31 第1打席 フライアウト\n48:57 第2打席 ヒット\n1:00:20 第3打席 四球\n\n5.堀江\n33:46 第1打席 三振\n49:38 第2打席 三振\n1:01:01 第3打席 ゴロアウト\n\n6.西村\n34:52 第1打席 ゴロアウト\n50:30 第2打席 ゴロアウト\n1:01:59 第3打席 ゴロアウト"],
  ["ulwRULP6ygs","20260825 第１試合②",2712,"ハイライト\n10:35 2回表 冨髙ソロホームラン\n11:12 2回表 藤田ソロホームラン\n19:28 3回表 中根ソロホームラン\n31:24 5回表 中根ソロホームラン\n37:39 6回表 藤田2ランホームラン\n43:15 6回裏 上坂ソロホームラン\n46:36 7回表 中根ソロホームラン\n57:23 9回表 野平ソロホームラン\n\n各選手の打席\n先攻チーム\n1.野平\n0:00 第1打席 ゴロアウト\n8:42 第2打席 ゴロアウト\n12:40 第3打席 2塁打\n19:45 第4打席 ゴロアウト\n25:39 第5打席 ゴロアウト\n31:40 第6打席 フライアウト\n39:05 第7打席 ヒット\n47:01 第8打席 ゴロアウト\n49:26 第9打席 フライアウト\n56:31 第10打席 ソロホームラン\n\n2.冨髙\n2:15 第1打席 ゴロアウト\n10:35 第2打席 ソロホームラン\n13:10 第3打席 ゴロアウト\n20:34 第4打席 フライアウト\n29:04 第5打席 ゴロアウト\n36:04 第6打席 2塁打\n40:08 第7打席 三振\n47:41 第8打席 エラー出塁\n52:33 第9打席 ゴロアウト\n57:46 第10打席 フライアウト\n\n3.藤田\n3:17 第1打席 三振\n10:52 第2打席 ソロホームラン\n18:33 第3打席 フライアウト\n23:18 第4打席 三振\n29:44 第5打席 ゴロアウト\n37:15 第6打席 2ランホームラン\n40:44 第7打席 三振\n48:29 第8打席 フライアウト\n53:21 第9打席 フライアウト\n58:16 第10打席 ライナーアウト\n\n4.中根\n11:30 第1打席 ゴロアウト\n19:18 第2打席 ソロホームラン\n25:10 第3打席 ゴロアウト\n30:59 第4打席 ソロホームラン\n37:55 第5打席 ゴロアウト\n45:22 第6打席 ソロホームラン\n49:03 第7打席 2塁打\n53:40 第8打席 フライアウト\n58:31 第9打席 フライアウト\n\n後攻チーム\n1.金田\n3:52 第1打席 フライアウト\n14:30 第2打席 三振\n22:47 第3打席 ゴロアウト\n32:09 第4打席 ゴロアウト\n41:31 第5打席 フライアウト\n49:49 第6打席 ゴロアウト\n55:14 第7打席 ゴロアウト\n1:01:41 第8打席 三振\n\n2.上坂\n6:00 第1打席 フライアウト\n15:02 第2打席 フライアウト\n26:07 第3打席 ゴロアウト\n33:30 第4打席 ヒット\n42:12 第5打席 ソロホームラン\n51:23 第6打席 三振\n56:08 第7打席 ゴロアウト\n\n3.布目\n6:38 第1打席 三振\n21:26 第2打席 フライアウト\n27:10 第3打席 フライアウト\n33:54 第4打席 ゴロアウト\n43:33 第5打席 フライアウト\n52:13 第6打席 フライアウト\n59:43 第7打席 三振\n\n4.堀江\n13:27 第1打席 フライアウト\n22:02 第2打席 三振\n27:50 第3打席 ゴロアウト\n35:18 第4打席 ゴロアウト\n44:23 第5打席 三振\n54:39 第6打席 フライアウト\n1:01:03 第7打席 三振"],
  ["6R8T1zuCiPQ","IMG 0869",6787,"【第一試合】\nハイライト\n43:10 4回裏 玉木タイムリー2塁打\n1:11:39 6回裏 玉木四球（打点1）\n1:12:55 6回裏 布目タイムリーヒット\n1:14:44 6回裏 橋本満塁ホームラン\n\n各選手の打席\n先攻チーム\n1.野平\n13:28 第1打席 四球\n25:35 第2打席 ゴロアウト\n38:30 第3打席 ヒット\n55:02 第4打席 3塁打\n\n2.中根\n15:58 第1打席 ゴロアウト\n29:50 第2打席 ゴロアウト\n39:59 第3打席 三振\n55:42 第4打席 三振\n\n3.吉田\n16:56 第1打席 三振\n30:51 第2打席 フライアウト\n44:58 第3打席 ゴロアウト\n56:16 第4打席 四球\n\n4.藤田\n17:48 第1打席 ゴロアウト\n31:43 第2打席 フライアウト\n46:41 第3打席 ゴロアウト\n57:08 第4打席 三振\n\n5.西村\n23:09 第1打席 三振\n36:26 第2打席 フライアウト\n46:59 第3打席 ゴロアウト\n\n6.鵜飼\n24:49 第1打席 三振\n37:30 第2打席 ゴロアウト\n53:22 第3打席 三振\n\n後攻チーム\n1.谷遼\n18:17 第1打席 ゴロアウト\n28:49 第2打席 ゴロアウト\n40:30 第3打席 四球\n50:07 第4打席 三振\n1:02:37 第5打席 四球\n\n2.梅谷\n20:22 第1打席 四球\n32:10 第2打席 ヒット\n42:10 第3打席 ゴロアウト\n51:23 第4打席 フライアウト\n1:04:11 第5打席 エラー出塁\n\n3.玉木\n21:22 第1打席 ゴロアウト\n33:47 第2打席 三振\n42:49 第3打席 タイムリー2塁打\n52:07 第4打席 ヒット\n1:05:06 第5打席 四球（打点1）\n\n4.布目\n22:08 第1打席 三振\n34:21 第2打席 三振\n43:29 第3打席 三振\n52:56 第4打席 フライアウト\n1:11:55 第5打席 タイムリーヒット\n\n5.山村\n26:53 第1打席 フライアウト\n34:57 第2打席 ヒット\n44:02 第3打席 三振\n58:05 第4打席 ヒット\n1:13:10 第5打席 フライアウト\n\n6.橋本\n27:57 第1打席 三振\n35:19 第2打席 フライアウト\n47:31 第3打席 ヒット\n59:46 第4打席 三振\n1:14:13 第5打席 満塁ホームラン\n\n【第二試合】\nハイライト\n1:25:13 1回裏 山村エラー出塁（1点）\n1:34:45 3回表 吉田タイムリー2塁打\n\n各選手の打席\n先攻チーム\n1.野平\n1:16:08 第1打席 フライアウト\n1:32:52 第2打席 ヒット\n1:42:25 第3打席 ライナーアウト\n\n2.中根\n1:17:35 第1打席 三振\n1:33:51 第2打席 ゴロアウト\n1:42:53 第3打席 ゴロアウト\n\n3.吉田\n1:18:28 第1打席 フライアウト\n1:34:45 第2打席 タイムリー2塁打\n1:45:57 第3打席 三振\n\n4.藤田\n1:26:21 第1打席 フライアウト\n1:35:03 第2打席 三振\n1:47:16 第3打席 フライアウト\n\n5.西村\n1:27:13 第1打席 三振\n1:36:11 第2打席 三振\n1:48:06 第3打席 三振\n\n6.鵜飼\n1:27:46 第1打席 フライアウト\n1:40:57 第2打席 三振\n\n後攻チーム\n1.谷遼\n1:19:29 第1打席 フライアウト\n1:28:21 第2打席 フライアウト\n1:39:10 第3打席 ヒット\n1:48:46 第4打席 ゴロアウト\n\n2.梅谷\n1:21:06 第1打席 ヒット\n1:29:49 第2打席 フライアウト\n1:40:01 第3打席 ゴロアウト\n1:49:15 第4打席 ヒット\n\n3.玉木\n1:21:49 第1打席 ゴロアウト\n1:30:26 第2打席 四球\n1:40:25 第3打席 ゴロアウト\n1:49:45 第4打席 三振\n\n4.布目\n1:23:07 第1打席 ヒット\n1:31:20 第2打席 三振\n1:43:33 第3打席 フライアウト\n1:50:18 第4打席 ヒット\n\n5.山村\n1:23:48 第1打席 エラー出塁（1点）\n1:37:16 第2打席 フライアウト\n1:44:08 第3打席 フライアウト\n1:51:15 第4打席 ゴロアウト\n\n6.橋本\n1:25:32 第1打席 フライアウト\n1:38:04 第2打席 四球\n1:44:43 第3打席 ゴロアウト"]
];
