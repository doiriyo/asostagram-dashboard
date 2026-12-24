// ============================================================
// asostagram インサイト自動集計 - Google Apps Script v3
// ============================================================
//
// 【概要】
// Instagram Graph API (v25.0) 2026年仕様対応版
// 2025年1月〜4月のAPI廃止・置換に完全対応
// 2026年7月: APIバージョンをv21.0→v25.0へ更新、
//            follower_demographicsにtimeframe(必須化)を追加
//            2025年12月〜2026年6月の新メトリクスを追加:
//              投稿/リール/アカウント: reposts（リポスト数）
//              リール: reels_skip_rate（スキップ率）, crossposted_views（クロスポスト再生数）
//              ストーリー: link_clicks（リンククリック数）
//            ※新列は各シート末尾に自動追加（ensureColumns）。既存列・既存データは不変
//
// 【シート構成（7シート）】
// 1. 通常投稿       - 静止画・カルーセルのインサイト
// 2. リール         - Reelsのインサイト
// 3. ストーリーズ   - Storiesのインサイト
// 4. アカウント全体 - アカウントレベルの日次指標
// 5. 設定           - APIトークン等の設定値
// 6. ログ           - 実行ログ
// 7. タイトル       - ダッシュボードからのカスタムタイトル
// 8. ハッシュタグ   - 指定ハッシュタグの投稿（UGC紹介候補）。設定シートの HASHTAGS で指定
//
// 【2025年API変更対応メモ】
// 投稿: impressions→views, engagement→total_interactions, plays→views
// ストーリー: impressions→views, exits/taps→navigation
// アカウント: profile_views/website_clicks廃止 → 新指標群へ移行
//
// 【トリガー設定】
// - collectDailyAll()        → 毎日 7:00（冒頭でトークンの有効性・期限を毎日点検しメール通知）
// - refreshAccessToken()     → 毎月1日（無期限ページトークン運用なら実質点検のみ）
// - collectHashtagMedia()    → 毎日 8:00（メニュー「ハッシュタグ収集トリガーを設定」で登録）
//
// 【ダッシュボードからの書き込み保護】
// 設定シートに WRITE_KEY を入れると、タイトル保存などの書き込みに同じ合言葉が必要になる。
// 空欄の間は従来どおり誰でも書き込める（移行用）。
//
// 【アクセストークン運用（2026年12月改訂）】
// 長期ユーザートークン(60日)は fb_exchange_token を再実行しても期限が延びないため、
// 月次の「更新」は成功ログが出ても実際には延命できていなかった。
// → トークン再発行後に setupPermanentToken() を1回実行し、期限のない
//   ページアクセストークンへ切り替えて運用する。
// ============================================================


// ── 定数 ──────────────────────────────────

const SHEET_NAMES = {
  FEED: '通常投稿',
  REELS: 'リール',
  STORIES: 'ストーリーズ',
  ACCOUNT: 'アカウント全体',
  SETTINGS: '設定',
  LOG: 'ログ',
  TITLES: 'タイトル',
  HASHTAG: 'ハッシュタグ',
};

const API_VERSION = 'v25.0';
const API_BASE = `https://graph.facebook.com/${API_VERSION}`;

// 各シートのヘッダー（2025年API仕様準拠）
const HEADERS = {
  FEED: [
    '投稿日', '内容', 'メディアタイプ',
    '閲覧数', 'リーチ', 'いいね', 'コメント', '保存数', 'シェア',
    'インタラクション合計', 'フォロー数', 'プロフィールアクティビティ', 'プロフィール訪問数',
    'メディアID', '最終更新',
    'リポスト数',
  ],
  REELS: [
    '投稿日', '内容',
    '閲覧数', 'リーチ', 'いいね', 'コメント', '保存数', 'シェア',
    'インタラクション合計',
    '平均視聴時間(秒)', '総再生時間(秒)',
    'メディアID', '最終更新',
    'サムネイルDriveID', '獲得フォロワー数',
    'スキップ率(%)', 'クロスポスト再生数', 'リポスト数',
  ],
  STORIES: [
    '投稿日', '内容',
    '閲覧数', 'リーチ', 'シェア', 'インタラクション合計',
    'フォロー数', 'プロフィールアクティビティ', 'プロフィール訪問数', 'ナビゲーション',
    'メディアID', '最終更新',
    'リンククリック数',
  ],
  // 先頭6列は旧ハッシュタグ収集スクリプトと同じ並び（既存データをそのまま貼り付けられる）
  HASHTAG: [
    '取得日時', '投稿日時', 'メディアタイプ', 'URL', '画像URL', 'メディアID',
    'ハッシュタグ', 'キャプション', 'いいね', 'コメント', 'サムネイルDriveID', 'ステータス',
  ],
  ACCOUNT: [
    '日付',
    'フォロワー数', 'フォロワー増減',
    '閲覧数', 'アクションを実行したアカウント',
    'インタラクション数', 'いいね数', 'コメント数', '保存数', 'シェア数',
    'プロフィールリンクタップ', 'フォロー/アンフォロー',
    'フォロワー都市TOP5', 'フォロワー国TOP5', 'フォロワー性別年齢',
    'リポスト数',
    'フォロワーリーチ', 'フォロワー外リーチ', 'フォロワー外リーチ比率(%)',
  ],
};


// ── 設定の読み書き ─────────────────────────

function getSetting(key) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  if (!sheet) {
    throw new Error('「設定」シートが見つかりません。先にメニューの「📊 asostagram → 初期セットアップ」を実行してください。');
  }
  const data = sheet.getDataRange().getValues();
  for (const row of data) {
    if (row[0] === key) return row[1];
  }
  return null;
}

function setSetting(key, value) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  if (!sheet) {
    throw new Error('「設定」シートが見つかりません。先に initialSetup() を実行してください。');
  }
  const data = sheet.getDataRange().getValues();
  for (let i = 0; i < data.length; i++) {
    if (data[i][0] === key) {
      sheet.getRange(i + 1, 2).setValue(value);
      return;
    }
  }
  sheet.appendRow([key, value]);
}


// ── ログ ──────────────────────────────────

function writeLog(level, message) {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.LOG);
  if (!sheet) {
    Logger.log(`[${level}] ${message} (ログシート未作成)`);
    return;
  }
  sheet.appendRow([new Date(), level, message]);
  if (sheet.getLastRow() > 500) {
    sheet.deleteRows(2, sheet.getLastRow() - 300);
  }
  Logger.log(`[${level}] ${message}`);
}


// ── Instagram Graph API ──────────────────

function callApi(endpoint, params = {}, options = {}) {
  const token = getSetting('ACCESS_TOKEN');
  if (!token) {
    throw new Error('ACCESS_TOKENが設定されていません。設定シートを確認してください。');
  }

  const queryParts = [`access_token=${encodeURIComponent(token)}`];
  for (const key in params) {
    queryParts.push(`${encodeURIComponent(key)}=${encodeURIComponent(params[key])}`);
  }
  const url = `${API_BASE}/${endpoint}?${queryParts.join('&')}`;

  const maxRetries = 3;
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    try {
      const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
      const code = response.getResponseCode();
      const body = JSON.parse(response.getContentText());

      if (code === 200) return body;

      if (code === 401 || (body.error && body.error.code === 190)) {
        writeLog('ERROR', `アクセストークン期限切れ: ${body.error?.message}`);
        throw new Error('アクセストークンが期限切れ、または無効です。Metaで再発行し、メニューの「トークンを無期限化」を実行してください。');
      }

      if (code === 429) {
        writeLog('WARN', `レート制限（${attempt}/${maxRetries}回目）。60秒待機...`);
        Utilities.sleep(60000);
        continue;
      }

      // 再試行しても無駄なエラー（4xxクライアントエラー / is_transient:false）は即中断。
      // 例: crossposted_views をFB未連携リールで要求（subcode 2207086）等。
      // failFast: 呼び出し側が条件を変えて再試行する場合（同じ条件での再試行は無駄）
      const nonRetryable = options.failFast
        || (code >= 400 && code < 500 && code !== 429)
        || (body.error && body.error.is_transient === false);
      // optional指定（任意メトリクス）の想定内失敗はERROR扱いにせず静かに諦める
      if (!options.optional && !options.failFast) {
        writeLog('ERROR', `API Error ${code}: ${JSON.stringify(body.error)}`);
      }
      if (nonRetryable || attempt === maxRetries) {
        const err = new Error(`API Error: ${body.error?.message}`);
        err.apiHandled = true; // 下のcatchでリトライさせず確実に上位へ投げる
        throw err;
      }
      Utilities.sleep(5000 * attempt);

    } catch (e) {
      if (e.message.includes('アクセストークン') || e.apiHandled) throw e;
      if (attempt === maxRetries || options.optional) throw e;
      writeLog('WARN', `リトライ ${attempt}/${maxRetries}: ${e.message}`);
      Utilities.sleep(5000 * attempt);
    }
  }
}

/**
 * 個別メトリクスを安全に取得（非対応メトリクスでも他に影響しない）
 */
function safeGetInsight(mediaId, metric) {
  try {
    // optional: 非対応/取得不可（例: FB未連携リールのcrossposted_views）でも
    // リトライせずERRORログも出さず、静かに0へフォールバックする
    const response = callApi(`${mediaId}/insights`, { metric: metric }, { optional: true });
    if (response.data && response.data.length > 0) {
      return response.data[0].values[0].value;
    }
  } catch (e) {
    // 非対応メトリクスの場合は静かにスキップ
  }
  return 0;
}

/**
 * 複数メトリクスを一括取得
 */
function safeGetInsights(mediaId, metrics) {
  const result = {};
  try {
    const response = callApi(`${mediaId}/insights`, { metric: metrics });
    for (const item of response.data) {
      result[item.name] = item.values[0].value;
    }
  } catch (e) {
    writeLog('WARN', `インサイト一括取得失敗 (${mediaId}, ${metrics}): ${e.message}`);
  }
  return result;
}


// ── ヘルパー ─────────────────────────────

/**
 * ページネーションで全メディアを取得（期間指定対応）
 * @param {string} igUserId - InstagramユーザーID
 * @param {Date} sinceDate - 取得開始日（これ以降の投稿を取得）
 * @param {Date} untilDate - 取得終了日（これ以前の投稿を取得）
 * @returns {Array} メディアオブジェクトの配列
 */
function fetchAllMediaInRange(igUserId, sinceDate, untilDate) {
  const allMedia = [];
  let afterCursor = null;
  let page = 0;

  while (true) {
    page++;
    const params = {
      fields: 'id,caption,timestamp,media_type,media_product_type,like_count,comments_count,thumbnail_url',
      limit: '50',
    };
    if (afterCursor) params.after = afterCursor;

    const response = callApi(`${igUserId}/media`, params);
    if (!response.data || response.data.length === 0) break;

    let reachedBeforeRange = false;
    for (const media of response.data) {
      const postDate = new Date(media.timestamp);
      // 期間より後の投稿はスキップ
      if (postDate > untilDate) continue;
      // 期間より前の投稿に到達したら終了
      if (postDate < sinceDate) {
        reachedBeforeRange = true;
        break;
      }
      allMedia.push(media);
    }

    if (reachedBeforeRange) break;

    // 次ページがなければ終了
    if (!response.paging || !response.paging.cursors || !response.paging.cursors.after) break;
    afterCursor = response.paging.cursors.after;

    writeLog('INFO', `メディア取得中: ${page}ページ目完了（累計${allMedia.length}件）`);
    Utilities.sleep(1000);
  }

  writeLog('INFO', `メディア取得完了: 全${allMedia.length}件（${Utilities.formatDate(sinceDate, 'Asia/Tokyo', 'yyyy/M/d')}〜${Utilities.formatDate(untilDate, 'Asia/Tokyo', 'yyyy/M/d')}）`);
  return allMedia;
}

function getExistingMediaIds(sheet, mediaIdColIndex) {
  const ids = new Set();
  if (sheet.getLastRow() < 2) return ids;
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][mediaIdColIndex]) ids.add(String(data[i][mediaIdColIndex]));
  }
  return ids;
}

function updateRow(sheet, mediaId, mediaIdColIndex, updates) {
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][mediaIdColIndex]) === String(mediaId)) {
      const row = i + 1;
      for (const [col, val] of Object.entries(updates)) {
        sheet.getRange(row, parseInt(col)).setValue(val);
      }
      return true;
    }
  }
  return false;
}

/**
 * 既存シートのヘッダー行に不足している列名を末尾に追加する。
 * 既存の列位置・既存データには一切触れない（末尾追記のみ）。
 * 2026年新メトリクス列（リポスト数・スキップ率等）の自動マイグレーション用。
 */
function ensureColumns(sheet, headers) {
  if (sheet.getLastRow() === 0) return;
  const current = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const missing = headers.filter(h => current.indexOf(h) === -1);
  if (missing.length > 0) {
    sheet.getRange(1, current.length + 1, 1, missing.length).setValues([missing]);
    writeLog('INFO', `${sheet.getName()}: ヘッダー列を追加 → ${missing.join(', ')}`);
  }
}


// ── サムネイル保存 ───────────────────────

const THUMBNAIL_FOLDER_ID = '1Q-vhbp1PJSuieR-L2qlEQCWV_UO1n8Ek';

/**
 * Drive権限の承認用（GASエディタで一度実行してください）
 * 実行すると権限承認ダイアログが表示されます。
 */
function authorizeDrive() {
  const folder = DriveApp.getFolderById(THUMBNAIL_FOLDER_ID);
  // 書き込み権限もトリガーするためテストファイルを作成→即削除
  const testFile = folder.createFile('_auth_test.txt', 'test');
  testFile.setTrashed(true);
  SpreadsheetApp.getUi().alert('Drive権限OK', `フォルダ「${folder.getName()}」への読み書きアクセスを確認しました。`, SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * サムネイル画像をGoogle Driveに保存し、fileIdを返す
 * @param {string} mediaId - InstagramメディアID
 * @param {string} thumbnailUrl - サムネイルURL
 * @param {string} [folderId] - 保存先フォルダ（省略時はリール用フォルダ）
 * @returns {string|null} DriveのfileId（失敗時はnull）
 */
function saveThumbnail(mediaId, thumbnailUrl, folderId) {
  try {
    const blob = UrlFetchApp.fetch(thumbnailUrl, { muteHttpExceptions: true }).getBlob();
    blob.setName(mediaId + '.jpg');
    const folder = DriveApp.getFolderById(folderId || THUMBNAIL_FOLDER_ID);
    const file = folder.createFile(blob);
    file.setSharing(DriveApp.Access.ANYONE_WITH_LINK, DriveApp.Permission.VIEW);
    return file.getId();
  } catch (e) {
    writeLog('WARN', `サムネイル保存失敗 (${mediaId}): ${e.message}`);
    return null;
  }
}

/**
 * 既存リールのサムネイルを遡及取得（6分制限対策: 5分で安全停止）
 * 未保存のものだけ処理する。全件完了するまで複数回実行する想定。
 */
function backfillReelThumbnails() {
  const startTime = new Date().getTime();
  const TIME_LIMIT_MS = 5 * 60 * 1000; // 5分で安全停止

  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.REELS);

  if (!sheet || sheet.getLastRow() < 2) {
    writeLog('INFO', 'サムネイルバックフィル: リールデータなし');
    return;
  }

  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const mediaIdCol = headers.indexOf('メディアID');    // 0-based
  const thumbCol = headers.indexOf('サムネイルDriveID'); // 0-based

  // ヘッダーにサムネイル列がまだなければ追加
  if (thumbCol === -1) {
    sheet.getRange(1, headers.length + 1).setValue('サムネイルDriveID');
    writeLog('INFO', 'サムネイルバックフィル: ヘッダー列を追加しました');
    // 再取得
    return backfillReelThumbnails();
  }

  let processed = 0, saved = 0, skipped = 0;

  for (let i = 1; i < data.length; i++) {
    // 経過時間チェック
    if (new Date().getTime() - startTime > TIME_LIMIT_MS) {
      writeLog('INFO', `サムネイルバックフィル: 5分制限に到達。処理${processed}件（保存${saved}件）。残りは次回実行で処理します`);
      return;
    }

    const mediaId = String(data[i][mediaIdCol] || '');
    const existingThumbId = data[i][thumbCol];

    // 既に保存済みならスキップ
    if (existingThumbId) {
      skipped++;
      continue;
    }

    if (!mediaId) continue;

    // Instagram APIからthumbnail_urlを取得
    try {
      const mediaInfo = callApi(mediaId, { fields: 'thumbnail_url' });
      if (mediaInfo.thumbnail_url) {
        const fileId = saveThumbnail(mediaId, mediaInfo.thumbnail_url);
        if (fileId) {
          sheet.getRange(i + 1, thumbCol + 1).setValue(fileId);
          saved++;
        }
      }
    } catch (e) {
      writeLog('WARN', `サムネイル取得失敗 (${mediaId}): ${e.message}`);
    }

    processed++;
    Utilities.sleep(1500); // レート制限対策
  }

  writeLog('INFO', `サムネイルバックフィル完了: 処理${processed}件, 保存${saved}件, スキップ${skipped}件（保存済み）`);
}


// ══════════════════════════════════════════
// メイン処理①：通常投稿（静止画・カルーセル）
// ──────────────────────────────────────────
// 使用メトリクス:
//   views, reach, saved, shares,
//   total_interactions, follows, profile_activity, profile_visits
// ══════════════════════════════════════════

function collectFeedInsights() {
  const startTime = new Date().getTime();
  const TIME_LIMIT_MS = 5 * 60 * 1000; // 5分で安全停止

  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.FEED);

  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS.FEED);
  ensureColumns(sheet, HEADERS.FEED); // 2026年新列（リポスト数）を自動補完

  const existingIds = getExistingMediaIds(sheet, 13); // メディアID = N列(index 13)

  // 2025/4/1以降の全投稿を取得（現在まで）
  const sinceDate = new Date('2025-04-01T00:00:00+09:00');
  const untilDate = new Date();
  const allMedia = fetchAllMediaInRange(igUserId, sinceDate, untilDate);

  let newCount = 0, updateCount = 0, skippedCount = 0;

  for (const media of allMedia) {
    // 経過時間チェック
    if (new Date().getTime() - startTime > TIME_LIMIT_MS) {
      writeLog('INFO', `通常投稿: 5分制限に到達。新規${newCount}件, 更新${updateCount}件, スキップ${skippedCount}件。残りは次回実行で処理します`);
      return;
    }

    if (media.media_product_type === 'REELS' || media.media_product_type === 'STORY') continue;

    // 既にシートにあり30日以上前の投稿はスキップ（更新不要）
    if (existingIds.has(media.id)) {
      const daysSince = (new Date() - new Date(media.timestamp)) / 86400000;
      if (daysSince > 30) {
        skippedCount++;
        continue;
      }
    }

    const mediaType = media.media_type === 'CAROUSEL_ALBUM' ? 'カルーセル' : '静止画';

    // 確実に取れるメトリクスを一括取得
    const base = safeGetInsights(media.id, 'reach,saved');
    // 個別取得
    const views = safeGetInsight(media.id, 'views');
    const shares = safeGetInsight(media.id, 'shares');
    const totalInteractions = safeGetInsight(media.id, 'total_interactions');
    const follows = safeGetInsight(media.id, 'follows');
    const profileActivity = safeGetInsight(media.id, 'profile_activity');
    const profileVisits = safeGetInsight(media.id, 'profile_visits');
    const reposts = safeGetInsight(media.id, 'reposts'); // 2025年12月追加メトリクス

    const postDate = Utilities.formatDate(new Date(media.timestamp), 'Asia/Tokyo', 'yyyy/M/d');
    const caption = (media.caption || '').substring(0, 100);

    if (existingIds.has(media.id)) {
      updateRow(sheet, media.id, 13, {
        4: views,                         // 閲覧数
        5: base.reach || 0,               // リーチ
        6: media.like_count || 0,         // いいね
        7: media.comments_count || 0,     // コメント
        8: base.saved || 0,               // 保存数
        9: shares,                        // シェア
        10: totalInteractions,            // インタラクション合計
        11: follows,                      // フォロー数
        12: profileActivity,              // プロフィールアクティビティ
        13: profileVisits,                // プロフィール訪問数
        15: new Date(),                   // 最終更新
        16: reposts,                      // リポスト数
      });
      updateCount++;
    } else {
      sheet.appendRow([
        postDate, caption, mediaType,
        views, base.reach || 0, media.like_count || 0, media.comments_count || 0,
        base.saved || 0, shares,
        totalInteractions, follows, profileActivity, profileVisits,
        media.id, new Date(),
        reposts,
      ]);
      newCount++;
      existingIds.add(media.id); // 次回実行時の重複防止
    }
    Utilities.sleep(1000);
  }

  writeLog('INFO', `通常投稿: 新規${newCount}件, 更新${updateCount}件, スキップ${skippedCount}件（完了）`);
}


// ══════════════════════════════════════════
// メイン処理②：リール
// ──────────────────────────────────────────
// 使用メトリクス:
//   views (旧plays), reach, saved,
//   shares, total_interactions,
//   ig_reels_avg_watch_time, ig_reels_video_view_total_time,
//   reels_skip_rate, crossposted_views, reposts (2025年12月追加)
// ※ follows はリールでは非対応（通常投稿・ストーリーズのみ）
// ══════════════════════════════════════════

function collectReelsInsights() {
  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.REELS);

  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS.REELS);
  ensureColumns(sheet, HEADERS.REELS); // 2026年新列（スキップ率等）を自動補完

  const existingIds = getExistingMediaIds(sheet, 11); // メディアID = L列(index 11)

  // 2025/4/1以降の全投稿を取得（現在まで）
  const sinceDate = new Date('2025-04-01T00:00:00+09:00');
  const untilDate = new Date();
  const allMedia = fetchAllMediaInRange(igUserId, sinceDate, untilDate);

  let newCount = 0, updateCount = 0;

  for (const media of allMedia) {
    if (media.media_product_type !== 'REELS') continue;

    // 確実に取れるメトリクスを一括取得
    const base = safeGetInsights(media.id, 'reach,saved');
    // 個別取得
    const views = safeGetInsight(media.id, 'views');
    const shares = safeGetInsight(media.id, 'shares');
    const totalInteractions = safeGetInsight(media.id, 'total_interactions');
    const avgWatchTime = safeGetInsight(media.id, 'ig_reels_avg_watch_time');
    const totalWatchTime = safeGetInsight(media.id, 'ig_reels_video_view_total_time');
    // 2025年12月追加メトリクス
    const skipRate = safeGetInsight(media.id, 'reels_skip_rate');
    const crosspostedViews = safeGetInsight(media.id, 'crossposted_views');
    const reposts = safeGetInsight(media.id, 'reposts');

    const postDate = Utilities.formatDate(new Date(media.timestamp), 'Asia/Tokyo', 'yyyy/M/d');
    const caption = (media.caption || '').substring(0, 100);

    if (existingIds.has(media.id)) {
      const daysSince = (new Date() - new Date(media.timestamp)) / 86400000;
      if (daysSince <= 30) {
        updateRow(sheet, media.id, 11, {
          3: views,                         // 閲覧数
          4: base.reach || 0,               // リーチ
          5: media.like_count || 0,         // いいね
          6: media.comments_count || 0,     // コメント
          7: base.saved || 0,               // 保存数
          8: shares,                        // シェア
          9: totalInteractions,             // インタラクション合計
          10: avgWatchTime,                 // 平均視聴時間
          11: totalWatchTime,               // 総再生時間
          13: new Date(),                   // 最終更新
          16: skipRate,                     // スキップ率(%)
          17: crosspostedViews,             // クロスポスト再生数
          18: reposts,                      // リポスト数
        });
        updateCount++;
      }
    } else {
      // 新規投稿: サムネイルも保存
      let thumbDriveId = '';
      if (media.thumbnail_url) {
        thumbDriveId = saveThumbnail(media.id, media.thumbnail_url) || '';
      }

      sheet.appendRow([
        postDate, caption,
        views, base.reach || 0, media.like_count || 0, media.comments_count || 0,
        base.saved || 0, shares,
        totalInteractions,
        avgWatchTime, totalWatchTime,
        media.id, new Date(),
        thumbDriveId,
        '', // 獲得フォロワー数（ダッシュボードから手入力）
        skipRate, crosspostedViews, reposts,
      ]);
      newCount++;
    }
    Utilities.sleep(1000);
  }

  writeLog('INFO', `リール: 新規${newCount}件, 更新${updateCount}件`);
}


// ══════════════════════════════════════════
// メイン処理③：ストーリーズ
// ──────────────────────────────────────────
// 使用メトリクス:
//   views, reach, shares, total_interactions,
//   follows, profile_activity, profile_visits, navigation,
//   link_clicks (2026年6月追加・リンクスタンプのタップ数)
// ══════════════════════════════════════════

function collectStoriesInsights() {
  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.STORIES);

  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS.STORIES);
  ensureColumns(sheet, HEADERS.STORIES); // 2026年新列（リンククリック数）を自動補完

  const existingIds = getExistingMediaIds(sheet, 10); // メディアID = K列(index 10)

  let storiesResponse;
  try {
    storiesResponse = callApi(`${igUserId}/stories`, {
      fields: 'id,caption,timestamp,media_type',
    });
  } catch (e) {
    writeLog('INFO', `ストーリーズ: 取得対象なし（現在公開中のストーリーズがない可能性）`);
    return;
  }

  if (!storiesResponse.data || storiesResponse.data.length === 0) {
    writeLog('INFO', 'ストーリーズ: 公開中のストーリーズなし');
    return;
  }

  let newCount = 0;

  for (const story of storiesResponse.data) {
    if (existingIds.has(story.id)) continue;

    const views = safeGetInsight(story.id, 'views');
    const reach = safeGetInsight(story.id, 'reach');
    const shares = safeGetInsight(story.id, 'shares');
    const totalInteractions = safeGetInsight(story.id, 'total_interactions');
    const follows = safeGetInsight(story.id, 'follows');
    const profileActivity = safeGetInsight(story.id, 'profile_activity');
    const profileVisits = safeGetInsight(story.id, 'profile_visits');
    const navigation = safeGetInsight(story.id, 'navigation');
    const linkClicks = safeGetInsight(story.id, 'link_clicks'); // 2026年6月追加メトリクス

    const postDate = Utilities.formatDate(new Date(story.timestamp), 'Asia/Tokyo', 'yyyy/M/d');
    const caption = (story.caption || '').substring(0, 100);

    sheet.appendRow([
      postDate, caption,
      views, reach, shares, totalInteractions,
      follows, profileActivity, profileVisits, navigation,
      story.id, new Date(),
      linkClicks,
    ]);
    newCount++;
    Utilities.sleep(1000);
  }

  writeLog('INFO', `ストーリーズ: 新規${newCount}件`);
}


// ══════════════════════════════════════════
// メイン処理④：アカウント全体の指標
// ──────────────────────────────────────────
// 使用メトリクス（2025年新指標群）:
//   views, accounts_engaged, total_interactions,
//   likes, comments, saves, shares,
//   profile_links_taps, follows_and_unfollows, follower_count,
//   reposts (2025年12月追加),
//   reach + breakdown=follow_type（フォロワー外リーチ比率・トレンド判定指標）
// ※ 旧: profile_views, website_clicks → 廃止済み
// ══════════════════════════════════════════

function collectAccountInsights() {
  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.ACCOUNT);

  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS.ACCOUNT);
  ensureColumns(sheet, HEADERS.ACCOUNT); // 2026年新列（リポスト数）を自動補完

  const today = Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/M/d');

  // 同日の重複チェック
  if (sheet.getLastRow() >= 2) {
    const lastDate = sheet.getRange(sheet.getLastRow(), 1).getDisplayValue();
    if (lastDate === today) {
      writeLog('INFO', `アカウント全体: 本日分は記録済み（${today}）。スキップ`);
      return;
    }
  }

  // フォロワー数（プロフィール情報から取得）
  const profile = callApi(igUserId, { fields: 'followers_count' });
  const followersCount = profile.followers_count;

  let delta = 0;
  if (sheet.getLastRow() >= 2) {
    const prevCount = sheet.getRange(sheet.getLastRow(), 2).getValue();
    delta = followersCount - prevCount;
  }

  // アカウントレベル新指標（day period）
  let views = 0;
  let accountsEngaged = 0;
  let totalInteractions = 0;
  let likes = 0;
  let comments = 0;
  let saves = 0;
  let shares = 0;
  let profileLinksTaps = 0;
  let followsAndUnfollows = 0;
  let reposts = 0;

  // 一括取得できるメトリクスをまとめて取得
  // ※ 期間指定なしのため、返る値は直近2つの集計日（JST 17時区切り）の合算＝約38時間分で、
  //   隣り合う日と一部重複する（詳細は fetchAccountDayMetrics のコメント）。
  //   過去データとの連続性を優先し、この方法のまま運用する（2026/12/24 決定）。
  //   1日分に切り替える場合は since/until で確定済みの集計日1つを指定する。
  try {
    const dayInsights = callApi(`${igUserId}/insights`, {
      metric: 'views,accounts_engaged,total_interactions,likes,comments,saves,shares,profile_links_taps,follows_and_unfollows,reposts',
      metric_type: 'total_value',
      period: 'day',
    });
    for (const item of dayInsights.data) {
      const val = item.total_value ? item.total_value.value : (item.values && item.values.length > 0 ? item.values[item.values.length - 1].value : 0);
      switch (item.name) {
        case 'views': views = val; break;
        case 'accounts_engaged': accountsEngaged = val; break;
        case 'total_interactions': totalInteractions = val; break;
        case 'likes': likes = val; break;
        case 'comments': comments = val; break;
        case 'saves': saves = val; break;
        case 'shares': shares = val; break;
        case 'profile_links_taps': profileLinksTaps = val; break;
        case 'follows_and_unfollows': followsAndUnfollows = val; break;
        case 'reposts': reposts = val; break;
      }
    }
  } catch (e) {
    writeLog('WARN', `アカウント日次指標取得失敗: ${e.message}`);
    // 個別に取得を試みる
    const metrics = ['views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'saves', 'shares', 'profile_links_taps', 'follows_and_unfollows', 'reposts'];
    const values = { views: 0, accounts_engaged: 0, total_interactions: 0, likes: 0, comments: 0, saves: 0, shares: 0, profile_links_taps: 0, follows_and_unfollows: 0, reposts: 0 };
    for (const m of metrics) {
      try {
        const res = callApi(`${igUserId}/insights`, { metric: m, metric_type: 'total_value', period: 'day' });
        if (res.data && res.data.length > 0) {
          values[m] = res.data[0].total_value ? res.data[0].total_value.value : res.data[0].values[res.data[0].values.length - 1].value;
        }
      } catch (e2) { /* スキップ */ }
    }
    views = values.views;
    accountsEngaged = values.accounts_engaged;
    totalInteractions = values.total_interactions;
    likes = values.likes;
    comments = values.comments;
    saves = values.saves;
    shares = values.shares;
    profileLinksTaps = values.profile_links_taps;
    followsAndUnfollows = values.follows_and_unfollows;
    reposts = values.reposts;
  }

  // フォロワー属性（lifetime）- breakdownパラメータが必須
  let audienceCity = '';
  let audienceCountry = '';
  let audienceGenderAge = '';

  // 都市別
  try {
    const cityRes = callApi(`${igUserId}/insights`, {
      metric: 'follower_demographics',
      period: 'lifetime',
      timeframe: 'this_month', // 2025年以降の仕様でdemographics系は必須
      metric_type: 'total_value',
      breakdown: 'city',
    });
    if (cityRes.data && cityRes.data.length > 0) {
      const results = cityRes.data[0].total_value.breakdowns[0].results;
      const sorted = results.sort((a, b) => b.value - a.value).slice(0, 5);
      audienceCity = sorted.map(r => `${r.dimension_values[0]}:${r.value}`).join(', ');
    }
  } catch (e) { /* スキップ */ }

  // 国別
  try {
    const countryRes = callApi(`${igUserId}/insights`, {
      metric: 'follower_demographics',
      period: 'lifetime',
      timeframe: 'this_month', // 2025年以降の仕様でdemographics系は必須
      metric_type: 'total_value',
      breakdown: 'country',
    });
    if (countryRes.data && countryRes.data.length > 0) {
      const results = countryRes.data[0].total_value.breakdowns[0].results;
      const sorted = results.sort((a, b) => b.value - a.value).slice(0, 5);
      audienceCountry = sorted.map(r => `${r.dimension_values[0]}:${r.value}`).join(', ');
    }
  } catch (e) { /* スキップ */ }

  // 性別×年齢
  try {
    const genderRes = callApi(`${igUserId}/insights`, {
      metric: 'follower_demographics',
      period: 'lifetime',
      timeframe: 'this_month', // 2025年以降の仕様でdemographics系は必須
      metric_type: 'total_value',
      breakdown: 'gender,age',
    });
    if (genderRes.data && genderRes.data.length > 0) {
      const results = genderRes.data[0].total_value.breakdowns[0].results;
      const sorted = results.sort((a, b) => b.value - a.value).slice(0, 8);
      audienceGenderAge = sorted.map(r => `${r.dimension_values.join('/')}:${r.value}`).join(', ');
    }
  } catch (e) { /* スキップ */ }

  // フォロワー外リーチ比率（reachをfollow_typeでbreakdown）
  const nfr = getNonFollowerReach(igUserId);

  sheet.appendRow([
    today,
    followersCount, delta,
    views, accountsEngaged,
    totalInteractions, likes, comments, saves, shares,
    profileLinksTaps, followsAndUnfollows,
    audienceCity, audienceCountry, audienceGenderAge,
    reposts,
    nfr.follower, nfr.nonFollower, nfr.rate,
  ]);

  writeLog('INFO', `アカウント全体: ${today} | ${followersCount}フォロワー (${delta >= 0 ? '+' : ''}${delta}) | 閲覧:${views} | インタラクション:${totalInteractions} | リンクタップ:${profileLinksTaps} | フォロワー外リーチ:${nfr.rate !== '' ? nfr.rate + '%' : 'N/A'}`);
}

/**
 * フォロワー外リーチを取得（reach + breakdown=follow_type, period=day）。
 * アルゴリズムのトレンド判定指標（フォロワー外60%超が目安）。
 * 分母は総リーチ(total_value.value)＝UNKNOWN込みで過大評価を防ぐ。
 * @returns {{follower:number, nonFollower:number, rate:(number|'')}} rateは%（総リーチ0なら空欄）
 */
function getNonFollowerReach(igUserId) {
  const out = { follower: 0, nonFollower: 0, rate: '' };
  try {
    const reachRes = callApi(`${igUserId}/insights`, {
      metric: 'reach',
      period: 'day',
      metric_type: 'total_value',
      breakdown: 'follow_type',
    });
    if (reachRes.data && reachRes.data.length > 0) {
      const item = reachRes.data[0];
      const totalReach = item.total_value ? item.total_value.value : 0;
      const results = (item.total_value && item.total_value.breakdowns && item.total_value.breakdowns.length > 0)
        ? item.total_value.breakdowns[0].results : [];
      for (const r of results) {
        const dim = (r.dimension_values && r.dimension_values[0]) || '';
        if (dim === 'FOLLOWER') out.follower = r.value || 0;
        else if (dim === 'NON_FOLLOWER') out.nonFollower = r.value || 0;
      }
      if (totalReach > 0) {
        out.rate = +(out.nonFollower / totalReach * 100).toFixed(1);
      }
    }
  } catch (e) { /* スキップ（取得不可でも収集は継続） */ }
  return out;
}

/**
 * 当日行のフォロワー外リーチ3列を埋める（検証・遡及用）。
 * 同日ガードでcollectAccountInsightsがスキップされた日でも、
 * 既存の当日行を壊さず新3列だけ後追いで更新する。
 */
function backfillTodayNonFollowerReach() {
  const igUserId = getSetting('IG_USER_ID');
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.ACCOUNT);
  if (!sheet || sheet.getLastRow() < 2) {
    writeLog('WARN', 'フォロワー外リーチ backfill: アカウントデータがありません');
    return;
  }
  ensureColumns(sheet, HEADERS.ACCOUNT);

  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const cFollower = headers.indexOf('フォロワーリーチ') + 1;
  const cNon = headers.indexOf('フォロワー外リーチ') + 1;
  const cRate = headers.indexOf('フォロワー外リーチ比率(%)') + 1;
  if (cFollower === 0 || cNon === 0 || cRate === 0) {
    writeLog('ERROR', 'フォロワー外リーチ backfill: 列が見つかりません');
    return;
  }

  const nfr = getNonFollowerReach(igUserId);
  const row = sheet.getLastRow();
  sheet.getRange(row, cFollower).setValue(nfr.follower);
  sheet.getRange(row, cNon).setValue(nfr.nonFollower);
  sheet.getRange(row, cRate).setValue(nfr.rate);

  const dateStr = sheet.getRange(row, 1).getDisplayValue();
  writeLog('INFO', `フォロワー外リーチ backfill: ${dateStr} | フォロワー外:${nfr.rate !== '' ? nfr.rate + '%' : 'N/A'}（F:${nfr.follower} / N:${nfr.nonFollower}）`);
}


// ══════════════════════════════════════════
// 欠損日の補完（アカウント全体）
// ──────────────────────────────────────────
// 収集が止まっていた日の行を、APIから期間指定で取り直して挿入する。
// ・日次指標（閲覧数〜リポスト数、フォロワー内外リーチ）: APIから再取得
// ・フォロワー数: 過去日の値はAPIで取得できないため、前後の実測値から按分した推定値
// ・フォロワー属性（都市/国/性別年齢）: 過去時点の値は取得できないため空欄
// 欠損直後の行（復旧日の行）は定時外に収集されているので、同じ方法で日次指標を取り直す。
// 書き込み前に内容を確認ダイアログで表示する。
// 取り直す時間幅の根拠は fetchAccountDayMetrics のコメントを参照。
// ══════════════════════════════════════════

const ACCOUNT_DAY_METRICS = {
  views: '閲覧数',
  accounts_engaged: 'アクションを実行したアカウント',
  total_interactions: 'インタラクション数',
  likes: 'いいね数',
  comments: 'コメント数',
  saves: '保存数',
  shares: 'シェア数',
  profile_links_taps: 'プロフィールリンクタップ',
  follows_and_unfollows: 'フォロー/アンフォロー',
  reposts: 'リポスト数',
};
const BACKFILL_MAX_DAYS_AGO = 28; // APIが期間指定で返せる範囲の内側に収める

/** 'yyyy/M/d' → その日のUTC 0時のミリ秒（日付の差分計算用。時差の影響を受けない） */
function parseSheetDate(str) {
  const m = String(str).match(/^(\d{4})\/(\d{1,2})\/(\d{1,2})$/);
  return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) : null;
}
function formatSheetDate(utcMs) {
  const d = new Date(utcMs);
  return `${d.getUTCFullYear()}/${d.getUTCMonth() + 1}/${d.getUTCDate()}`;
}

/**
 * 日付列（表示文字列の配列、古い順）から欠損区間を見つける。
 * @return {Array<{beforeIndex:number, afterIndex:number, missing:number[]}>} missing はUTCミリ秒
 */
function findAccountGaps(dateStrings) {
  const DAY = 86400000;
  const gaps = [];
  for (let i = 1; i < dateStrings.length; i++) {
    const prev = parseSheetDate(dateStrings[i - 1]);
    const curr = parseSheetDate(dateStrings[i]);
    if (prev === null || curr === null) continue;
    const diff = Math.round((curr - prev) / DAY);
    if (diff <= 1) continue;
    const missing = [];
    for (let k = 1; k < diff; k++) missing.push(prev + k * DAY);
    gaps.push({ beforeIndex: i - 1, afterIndex: i, missing });
  }
  return gaps;
}

/** 前後の実測フォロワー数の間を等分して、欠損日の推定値を返す */
function interpolateFollowers(before, after, count) {
  const out = [];
  for (let k = 1; k <= count; k++) {
    out.push(Math.round(before + (after - before) * k / (count + 1)));
  }
  return out;
}

/**
 * 行の日付 D に対応する日次指標を取り直す。
 *
 * 【集計幅について（2026/12/24 の診断で確認）】
 * Instagramのアカウント指標は太平洋時間の1日（JST 17:00〜翌17:00）単位で集計されている。
 * 期間指定なしの定時収集（朝7時）は直近2つの集計日を合算して返すため、行 D の値は
 *   「D-2日の集計日（確定済み）＋ D-1日の集計日（収集時点までの約14時間分）」になっている。
 * ここでは同じ2つの集計日を指定して取り直す。D-1日分が丸1日になるぶん、定時収集の値より
 * 1〜3割ほど大きくなる（収集時点の途中経過は後から再現できない）。
 * 主要指標が取れなければ例外（0で埋めない）。
 */
function fetchAccountDayMetrics(igUserId, rowDateUtcMs) {
  const until = Math.floor(rowDateUtcMs / 1000);
  const since = until - 2 * 86400;
  const out = {};

  const res = callApi(`${igUserId}/insights`, {
    metric: Object.keys(ACCOUNT_DAY_METRICS).join(','),
    metric_type: 'total_value',
    period: 'day',
    since: since,
    until: until,
  });
  if (!res.data || res.data.length === 0) throw new Error('日次指標が空で返りました');
  for (const item of res.data) {
    const header = ACCOUNT_DAY_METRICS[item.name];
    if (header && item.total_value) out[header] = item.total_value.value || 0;
  }
  if (out['閲覧数'] === undefined) throw new Error('閲覧数が取得できませんでした');

  try {
    const reachRes = callApi(`${igUserId}/insights`, {
      metric: 'reach', period: 'day', metric_type: 'total_value', breakdown: 'follow_type',
      since: since, until: until,
    });
    const item = reachRes.data && reachRes.data[0];
    if (item && item.total_value) {
      const results = item.total_value.breakdowns && item.total_value.breakdowns.length > 0
        ? item.total_value.breakdowns[0].results : [];
      let follower = 0;
      let nonFollower = 0;
      for (const r of results) {
        const dim = (r.dimension_values && r.dimension_values[0]) || '';
        if (dim === 'FOLLOWER') follower = r.value || 0;
        else if (dim === 'NON_FOLLOWER') nonFollower = r.value || 0;
      }
      const total = item.total_value.value || 0;
      out['フォロワーリーチ'] = follower;
      out['フォロワー外リーチ'] = nonFollower;
      out['フォロワー外リーチ比率(%)'] = total > 0 ? +(nonFollower / total * 100).toFixed(1) : '';
    }
  } catch (e) { /* リーチ内訳は任意。取れなければ空欄のまま */ }

  return out;
}

function backfillAccountGaps() {
  const ui = SpreadsheetApp.getUi();
  let writing = false;
  try {
    const igUserId = getSetting('IG_USER_ID');
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAMES.ACCOUNT);
    if (!sheet || sheet.getLastRow() < 3) {
      ui.alert('欠損日の補完', 'アカウント全体のデータがありません。', ui.ButtonSet.OK);
      return;
    }
    ensureColumns(sheet, HEADERS.ACCOUNT);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const col = name => headers.indexOf(name) + 1; // 1-based（0なら列なし）

    // 直近の行だけ調べる（古い欠損はAPIの取得範囲外）
    const lastRow = sheet.getLastRow();
    const firstRow = Math.max(2, lastRow - 45);
    const dates = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, 1).getDisplayValues().map(r => r[0]);
    const todayMs = parseSheetDate(Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/M/d'));
    const oldest = todayMs - BACKFILL_MAX_DAYS_AGO * 86400000;
    const gaps = findAccountGaps(dates).filter(g => g.missing[0] >= oldest);

    if (gaps.length === 0) {
      ui.alert('欠損日の補完', `直近${BACKFILL_MAX_DAYS_AGO}日に欠損日はありません。`, ui.ButtonSet.OK);
      return;
    }

    // ── 取得（まだ書き込まない） ──
    const plans = [];
    for (const gap of gaps) {
      const beforeRow = firstRow + gap.beforeIndex;
      const afterRow = firstRow + gap.afterIndex;
      const followersBefore = Number(sheet.getRange(beforeRow, col('フォロワー数')).getValue());
      const followersAfter = Number(sheet.getRange(afterRow, col('フォロワー数')).getValue());
      const estimates = interpolateFollowers(followersBefore, followersAfter, gap.missing.length);

      const rows = gap.missing.map((ms, k) => ({
        date: formatSheetDate(ms),
        followers: estimates[k],
        delta: estimates[k] - (k === 0 ? followersBefore : estimates[k - 1]),
        metrics: fetchAccountDayMetrics(igUserId, ms),
      }));
      const afterDateMs = parseSheetDate(dates[gap.afterIndex]);
      plans.push({
        gap, beforeRow, afterRow, rows,
        after: {
          date: dates[gap.afterIndex],
          delta: followersAfter - estimates[estimates.length - 1],
          recordedViews: sheet.getRange(afterRow, col('閲覧数')).getValue(),
          metrics: fetchAccountDayMetrics(igUserId, afterDateMs),
        },
        // 照合用: 欠損直前の正常な行を同じ方法で取り直し、記録済みの値と見比べる
        check: {
          date: dates[gap.beforeIndex],
          recordedViews: sheet.getRange(beforeRow, col('閲覧数')).getValue(),
          refetchedViews: fetchAccountDayMetrics(igUserId, parseSheetDate(dates[gap.beforeIndex]))['閲覧数'],
        },
      });
    }

    // ── 確認 ──
    const n = v => Number(v).toLocaleString();
    let text = '次の内容で書き込みます。\n';
    for (const plan of plans) {
      text += `\n【照合】${plan.check.date} の閲覧数: 記録 ${n(plan.check.recordedViews)} / 取り直し ${n(plan.check.refetchedViews)}\n`
        + '（取り直しは記録より1〜3割多くなるのが正常です。桁が違うなど大きく外れる場合は「いいえ」を選んでください）\n\n';
      writeLog('INFO', `欠損日の補完 照合: ${plan.check.date} の閲覧数 記録 ${plan.check.recordedViews} / 取り直し ${plan.check.refetchedViews}`);
      for (const r of plan.rows) {
        text += `追加 ${r.date}: 閲覧 ${n(r.metrics['閲覧数'])} / インタラクション ${n(r.metrics['インタラクション数'] || 0)} / フォロワー 約${n(r.followers)}（推定）\n`;
      }
      text += `修正 ${plan.after.date}: 閲覧 ${n(plan.after.recordedViews)} → ${n(plan.after.metrics['閲覧数'])}、フォロワー増減 → ${plan.after.delta}\n`;
    }
    text += '\n書き込みますか？';
    if (ui.alert('欠損日の補完', text, ui.ButtonSet.YES_NO) !== ui.Button.YES) {
      writeLog('INFO', '欠損日の補完: 確認ダイアログで中止');
      return;
    }

    // ── 書き込み（行番号がずれないよう、下の欠損区間から処理する） ──
    const writeMetrics = (row, metrics) => {
      for (const name in metrics) {
        if (col(name) > 0) sheet.getRange(row, col(name)).setValue(metrics[name]);
      }
    };
    let added = 0;
    writing = true;
    for (const plan of plans.slice().reverse()) {
      writeMetrics(plan.afterRow, plan.after.metrics);
      sheet.getRange(plan.afterRow, col('フォロワー増減')).setValue(plan.after.delta);

      sheet.insertRowsAfter(plan.beforeRow, plan.rows.length);
      plan.rows.forEach((r, k) => {
        const row = plan.beforeRow + 1 + k;
        sheet.getRange(row, 1).setValue(r.date);
        sheet.getRange(row, col('フォロワー数')).setValue(r.followers);
        sheet.getRange(row, col('フォロワー増減')).setValue(r.delta);
        writeMetrics(row, r.metrics);
        added++;
      });
    }

    const summary = plans.map(p => p.rows.map(r => r.date).join(', ')).join(', ');
    writeLog('INFO', `欠損日の補完: ${added}日分を追加（${summary}）。フォロワー数は前後からの推定値、フォロワー属性は空欄`);
    ui.alert('欠損日の補完', `${added}日分を追加しました。\n${summary}`, ui.ButtonSet.OK);
  } catch (e) {
    writeLog('ERROR', `欠損日の補完に失敗: ${e.message}`);
    ui.alert('欠損日の補完に失敗', e.message + '\n\n' + (writing
      ? '書き込みの途中で止まりました。アカウント全体シートの末尾付近を確認してください。'
      : 'シートには何も書き込んでいません。'), ui.ButtonSet.OK);
  }
}


/**
 * 既にある行の日次指標を、指定した日付範囲について取り直して上書きする。
 * フォロワー数・フォロワー増減・フォロワー属性には触れない。
 * 用途: 取得幅を誤って補完した行の修正、定時外に収集した行の修正。
 */
function refetchAccountDays() {
  const ui = SpreadsheetApp.getUi();
  let writing = false;
  try {
    const answer = ui.prompt('日次指標の取り直し',
      '取り直す日付の範囲を入力してください（例: 2026/12/21-2026/12/24）。1日だけなら日付を1つ。',
      ui.ButtonSet.OK_CANCEL);
    if (answer.getSelectedButton() !== ui.Button.OK) return;

    const parts = answer.getResponseText().split(/[-〜~]/).map(t => parseSheetDate(t.trim()));
    const fromMs = parts[0];
    const toMs = parts.length > 1 ? parts[1] : parts[0];
    if (fromMs === null || toMs === null || toMs < fromMs) {
      ui.alert('日次指標の取り直し', '日付の形式が正しくありません（例: 2026/12/21-2026/12/24）。', ui.ButtonSet.OK);
      return;
    }
    const todayMs = parseSheetDate(Utilities.formatDate(new Date(), 'Asia/Tokyo', 'yyyy/M/d'));
    if (fromMs < todayMs - BACKFILL_MAX_DAYS_AGO * 86400000 || toMs > todayMs) {
      ui.alert('日次指標の取り直し', `指定できるのは直近${BACKFILL_MAX_DAYS_AGO}日から今日までです。`, ui.ButtonSet.OK);
      return;
    }

    const igUserId = getSetting('IG_USER_ID');
    const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAMES.ACCOUNT);
    const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
    const col = name => headers.indexOf(name) + 1;
    const lastRow = sheet.getLastRow();
    const firstRow = Math.max(2, lastRow - 45);
    const dates = sheet.getRange(firstRow, 1, lastRow - firstRow + 1, 1).getDisplayValues().map(r => r[0]);

    const targets = [];
    dates.forEach((d, i) => {
      const ms = parseSheetDate(d);
      if (ms !== null && ms >= fromMs && ms <= toMs) {
        const row = firstRow + i;
        targets.push({
          row, date: d,
          oldViews: sheet.getRange(row, col('閲覧数')).getValue(),
          metrics: fetchAccountDayMetrics(igUserId, ms),
        });
      }
    });
    if (targets.length === 0) {
      ui.alert('日次指標の取り直し', '指定した範囲の行が見つかりません。', ui.ButtonSet.OK);
      return;
    }

    const n = v => Number(v).toLocaleString();
    const text = '次の行の日次指標を上書きします（フォロワー数・属性は変更しません）。\n\n'
      + targets.map(t => `${t.date}: 閲覧 ${n(t.oldViews)} → ${n(t.metrics['閲覧数'])}`).join('\n')
      + '\n\n上書きしますか？';
    if (ui.alert('日次指標の取り直し', text, ui.ButtonSet.YES_NO) !== ui.Button.YES) return;

    writing = true;
    for (const t of targets) {
      for (const name in t.metrics) {
        if (col(name) > 0) sheet.getRange(t.row, col(name)).setValue(t.metrics[name]);
      }
    }
    writeLog('INFO', '日次指標の取り直し: '
      + targets.map(t => `${t.date} 閲覧 ${t.oldViews}→${t.metrics['閲覧数']}`).join(' / '));
    ui.alert('日次指標の取り直し', `${targets.length}日分を上書きしました。`, ui.ButtonSet.OK);
  } catch (e) {
    writeLog('ERROR', `日次指標の取り直しに失敗: ${e.message}`);
    ui.alert('日次指標の取り直しに失敗', e.message + '\n\n' + (writing
      ? '書き込みの途中で止まりました。もう一度同じ範囲で実行してください。'
      : 'シートには何も書き込んでいません。'), ui.ButtonSet.OK);
  }
}

/**
 * 診断用（読み取りのみ・シートのデータは変更しない）。
 * 日次収集（期間指定なし）が実際にどの時間幅を集計しているかを調べるため、
 * 閲覧数をいくつかの時間幅で取り直し、記録済みの値と並べてログに出す。
 */
function debugAccountWindows() {
  const igUserId = getSetting('IG_USER_ID');
  const DAY = 86400;
  const now = Math.floor(Date.now() / 1000);
  const utc0 = Math.floor(now / DAY) * DAY;                       // 今日のUTC 0時（JST 9時）
  const pt0 = Math.floor((now - 8 * 3600) / DAY) * DAY + 8 * 3600; // 直近の太平洋時間0時（UTC 8時）

  const views = (since, until) => {
    const params = { metric: 'views', metric_type: 'total_value', period: 'day' };
    if (since) { params.since = since; params.until = until; }
    try {
      const res = callApi(`${igUserId}/insights`, params, { failFast: true });
      const item = res.data && res.data[0];
      // 応答をそのまま出さない（paging のURLにアクセストークンが含まれるため）
      return item && item.total_value ? item.total_value.value : '値なし';
    } catch (e) {
      return `エラー: ${e.message}`;
    }
  };

  const lines = [];
  lines.push(`期間指定なし（日次収集と同じ）: ${views()}`);
  lines.push(`直近24時間: ${views(now - DAY, now)}`);
  lines.push(`直近48時間: ${views(now - 2 * DAY, now)}`);
  lines.push(`今日のUTC 0時〜現在: ${views(utc0, now)}`);
  lines.push(`昨日のUTC 1日分: ${views(utc0 - DAY, utc0)}`);
  lines.push(`昨日までのUTC 2日分: ${views(utc0 - 2 * DAY, utc0)}`);
  lines.push(`直近の太平洋時間 1日分: ${views(pt0 - DAY, pt0)}`);

  // 朝7時に正常収集できていた日について、記録値と各時間幅の取り直し値を比べる
  const sheet = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(SHEET_NAMES.ACCOUNT);
  const headers = sheet.getRange(1, 1, 1, sheet.getLastColumn()).getValues()[0];
  const viewsCol = headers.indexOf('閲覧数') + 1;
  const firstRow = Math.max(2, sheet.getLastRow() - 20);
  const count = sheet.getLastRow() - firstRow + 1;
  const dates = sheet.getRange(firstRow, 1, count, 1).getDisplayValues().map(r => r[0]);
  const recorded = sheet.getRange(firstRow, viewsCol, count, 1).getValues().map(r => r[0]);
  for (const target of ['2026/12/18', '2026/12/19', '2026/12/20']) {
    const idx = dates.indexOf(target);
    if (idx === -1) continue;
    const d0 = parseSheetDate(target) / 1000; // 行の日付のUTC 0時
    const runAt = d0 - DAY + 22 * 3600 + 8 * 60; // 収集時刻（JST 7:08 = 前日UTC 22:08）
    lines.push(`${target} 記録 ${recorded[idx]}`
      + ` / UTC前日1日分 ${views(d0 - DAY, d0)}`
      + ` / UTC前日まで2日分 ${views(d0 - 2 * DAY, d0)}`
      + ` / 収集時刻まで24時間 ${views(runAt - DAY, runAt)}`
      + ` / 収集時刻まで48時間 ${views(runAt - 2 * DAY, runAt)}`
      + ` / UTC前日0時〜収集時刻 ${views(d0 - DAY, runAt)}`
      + ` / UTC前々日0時〜収集時刻 ${views(d0 - 2 * DAY, runAt)}`);
  }

  lines.forEach(line => writeLog('INFO', `[集計幅の診断] ${line}`));
  SpreadsheetApp.getUi().alert('集計幅の診断', lines.join('\n'), SpreadsheetApp.getUi().ButtonSet.OK);
}


// ══════════════════════════════════════════
// メイン処理⑤：ハッシュタグ投稿の収集（UGC紹介候補）
// ──────────────────────────────────────────
// 設定シート HASHTAGS にカンマ区切りで指定（#は不要）。例: my_aso,阿蘇
// recent_media（24時間以内の投稿）と top_media（人気投稿）を取得する。
// ※ APIの制約: 投稿者のユーザー名は取得不可／7日間で検索できるのは30タグまで
// ══════════════════════════════════════════

const HASHTAG_MAX_PAGES = 6; // 1ページ最大25件（従来の50件×3ページと同じ約150件）
const HASHTAG_STATUSES = ['', '候補', '紹介済み', '対象外'];

function getHashtagList() {
  return String(getSetting('HASHTAGS') || '')
    .split(/[,、\s]+/)
    .map(t => t.replace(/^[#＃]/, '').trim())
    .filter(Boolean);
}

/** ハッシュタグ名→IDを取得（IDは不変なのでスクリプトプロパティに保存して再利用） */
function getHashtagId(tagName) {
  const props = PropertiesService.getScriptProperties();
  const cacheKey = `HASHTAG_ID_${tagName}`;
  const cached = props.getProperty(cacheKey);
  if (cached) return cached;

  const res = callApi('ig_hashtag_search', { user_id: getSetting('IG_USER_ID'), q: tagName });
  const id = res.data && res.data.length > 0 ? res.data[0].id : null;
  if (id) props.setProperty(cacheKey, id);
  return id;
}

// ハッシュタグ検索は1回の要求量が多いと「Please reduce the amount of data」(500)で失敗する。
// 軽い条件へ順に切り替えて再試行する（最後の2段はカルーセルの子画像を諦める）。
const HASHTAG_FETCH_STEPS = [
  { limit: 25, children: true },
  { limit: 10, children: true },
  { limit: 10, children: false },
  { limit: 5, children: false },
];
const HASHTAG_FIELDS = 'id,caption,media_type,media_url,permalink,timestamp,like_count,comments_count';

/** 指定エッジ（recent_media / top_media）の投稿をページ送りしながら取得 */
function fetchHashtagMedia(hashtagId, edge, maxPages) {
  const posts = [];
  let after = null;
  let step = 0; // 一度下げた条件は、以降のページでも維持する

  for (let page = 0; page < maxPages; page++) {
    let res = null;
    while (res === null) {
      const cfg = HASHTAG_FETCH_STEPS[step];
      const params = {
        user_id: getSetting('IG_USER_ID'),
        fields: HASHTAG_FIELDS + (cfg.children ? ',children{media_type,media_url}' : ''),
        limit: cfg.limit,
      };
      if (after) params.after = after;
      try {
        res = callApi(`${hashtagId}/${edge}`, params, { failFast: true });
      } catch (e) {
        const tooMuch = /reduce the amount of data/i.test(e.message);
        if (!tooMuch || step === HASHTAG_FETCH_STEPS.length - 1) {
          // 途中まで取れていれば、その分は捨てずに返す
          if (posts.length > 0) {
            writeLog('WARN', `ハッシュタグ ${edge}: ${page + 1}ページ目で中断（${e.message}）。取得済み${posts.length}件を保存します`);
            return posts;
          }
          throw e;
        }
        step++;
        const next = HASHTAG_FETCH_STEPS[step];
        writeLog('INFO', `ハッシュタグ ${edge}: データ量超過のため条件を下げて再試行（${next.limit}件ずつ${next.children ? '' : '・カルーセル画像なし'}）`);
        Utilities.sleep(2000);
      }
    }
    if (res.data) posts.push(...res.data);
    after = res.paging && res.paging.next && res.paging.cursors ? res.paging.cursors.after : null;
    if (!after) break;
    Utilities.sleep(2000);
  }
  return posts;
}

/** 一覧表示用の画像URL（カルーセルは1枚目、動画はURLなし） */
function pickHashtagImageUrl(post) {
  if (post.media_type === 'IMAGE') return post.media_url || '';
  if (post.media_type === 'CAROUSEL_ALBUM' && post.children && post.children.data) {
    const firstImage = post.children.data.find(c => c.media_type === 'IMAGE' && c.media_url);
    return firstImage ? firstImage.media_url : '';
  }
  return '';
}

const HASHTAG_THUMBNAIL_FOLDER_NAME = 'hashtag_thumbnail';
const HASHTAG_THUMBNAIL_PREFIX = 'hashtag_';

/**
 * ハッシュタグ用サムネイルの保存先フォルダIDを返す。
 * 設定シート HASHTAG_THUMBNAIL_FOLDER_ID があればそれを使う。なければリール用フォルダと
 * 同じ階層に「hashtag_thumbnail」を用意し（同名があれば再利用）、IDを設定シートに記録する。
 */
function getHashtagThumbnailFolderId() {
  const configured = String(getSetting('HASHTAG_THUMBNAIL_FOLDER_ID') || '').trim();
  if (configured) return configured;

  const reelFolder = DriveApp.getFolderById(THUMBNAIL_FOLDER_ID);
  const parents = reelFolder.getParents();
  const parent = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const existing = parent.getFoldersByName(HASHTAG_THUMBNAIL_FOLDER_NAME);
  const folder = existing.hasNext() ? existing.next() : parent.createFolder(HASHTAG_THUMBNAIL_FOLDER_NAME);

  setSetting('HASHTAG_THUMBNAIL_FOLDER_ID', folder.getId());
  writeLog('INFO', `ハッシュタグ用サムネイルフォルダを設定: ${folder.getName()}（${folder.getUrl()}）`);
  return folder.getId();
}

/**
 * リール用フォルダに保存済みのハッシュタグ画像を、ハッシュタグ用フォルダへ移す。
 * 移動してもファイルIDと共有設定は変わらないので、シートのDriveIDはそのまま使える。
 */
function moveHashtagThumbnails(targetFolderId) {
  if (targetFolderId === THUMBNAIL_FOLDER_ID) return 0;
  const target = DriveApp.getFolderById(targetFolderId);
  const files = DriveApp.getFolderById(THUMBNAIL_FOLDER_ID)
    .searchFiles(`title contains '${HASHTAG_THUMBNAIL_PREFIX}'`);
  let moved = 0;
  while (files.hasNext()) {
    const file = files.next();
    if (file.getName().indexOf(HASHTAG_THUMBNAIL_PREFIX) !== 0) continue; // 前方一致のものだけ
    file.moveTo(target);
    moved++;
  }
  if (moved > 0) writeLog('INFO', `ハッシュタグ画像${moved}件をハッシュタグ用フォルダへ移動`);
  return moved;
}

function collectHashtagMedia() {
  const startTime = new Date().getTime();
  const TIME_LIMIT_MS = 5 * 60 * 1000; // 5分で安全停止

  const tags = getHashtagList();
  if (tags.length === 0) {
    writeLog('INFO', 'ハッシュタグ: 設定シートの HASHTAGS が空のためスキップ');
    return;
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let sheet = ss.getSheetByName(SHEET_NAMES.HASHTAG);
  if (!sheet) sheet = ss.insertSheet(SHEET_NAMES.HASHTAG);
  if (sheet.getLastRow() === 0) sheet.appendRow(HEADERS.HASHTAG);
  ensureColumns(sheet, HEADERS.HASHTAG);

  const COL = {};
  HEADERS.HASHTAG.forEach((h, i) => { COL[h] = i + 1; }); // 1-based

  // メディアIDは17桁以上あり、数値として入ると丸められるため列ごと書式なしテキストにする
  sheet.getRange(1, COL['メディアID'], sheet.getMaxRows(), 1).setNumberFormat('@');

  // 既存行: 投稿URL → 行番号（旧スクリプト由来の行はIDが丸められているため、URLで重複判定する）
  const rowByUrl = {};
  if (sheet.getLastRow() >= 2) {
    const urls = sheet.getRange(2, COL['URL'], sheet.getLastRow() - 1, 1).getDisplayValues();
    urls.forEach((r, i) => { if (r[0]) rowByUrl[r[0]] = i + 2; });
  }

  // サムネイルをDriveに保存するか（画像URLは数日で失効するため既定は保存する。FALSEで無効化）
  const saveThumbs = String(getSetting('HASHTAG_SAVE_THUMBNAILS')).toUpperCase() !== 'FALSE';
  let thumbFolderId = null;
  if (saveThumbs) {
    try {
      thumbFolderId = getHashtagThumbnailFolderId();
      moveHashtagThumbnails(thumbFolderId);
    } catch (e) {
      // フォルダの用意に失敗しても収集は続ける（従来どおりリール用フォルダに保存）
      writeLog('WARN', `ハッシュタグ用フォルダの準備に失敗（リール用フォルダに保存します）: ${e.message}`);
      thumbFolderId = null;
    }
  }

  let newCount = 0;
  let updatedCount = 0;
  let timedOut = false;

  for (const tag of tags) {
    if (timedOut) break;
    let posts = [];
    try {
      const hashtagId = getHashtagId(tag);
      if (!hashtagId) {
        writeLog('WARN', `ハッシュタグ: #${tag} のIDが見つかりません`);
        continue;
      }
      for (const [edge, pages] of [['recent_media', HASHTAG_MAX_PAGES], ['top_media', 1]]) {
        try {
          posts = posts.concat(fetchHashtagMedia(hashtagId, edge, pages));
        } catch (e) {
          writeLog('ERROR', `ハッシュタグ #${tag} ${edge}: ${e.message}`);
        }
      }
    } catch (e) {
      writeLog('ERROR', `ハッシュタグ #${tag}: ${e.message}`);
      continue;
    }

    // 古い順に追記する。recent と top の重複は1件にまとめる
    const seen = {};
    posts = posts.filter(p => (seen[p.id] ? false : (seen[p.id] = true)));
    posts.sort((a, b) => new Date(a.timestamp) - new Date(b.timestamp));

    for (const post of posts) {
      if (new Date().getTime() - startTime > TIME_LIMIT_MS) {
        timedOut = true;
        break;
      }

      const existingRow = post.permalink ? rowByUrl[post.permalink] : null;
      if (existingRow) {
        // 既存: いいね・コメント数だけ最新化（ステータス等の手入力は触らない）
        sheet.getRange(existingRow, COL['いいね'], 1, 2)
          .setValues([[post.like_count || 0, post.comments_count || 0]]);
        updatedCount++;
        continue;
      }

      const imageUrl = pickHashtagImageUrl(post);
      const thumbId = saveThumbs && imageUrl
        ? (saveThumbnail(HASHTAG_THUMBNAIL_PREFIX + post.id, imageUrl, thumbFolderId) || '') : '';

      sheet.appendRow([
        new Date(),
        new Date(post.timestamp),
        post.media_type || '',
        post.permalink || '',
        imageUrl,
        String(post.id),
        tag,
        sanitizeCellText((post.caption || '').substring(0, 300)),
        post.like_count || 0,
        post.comments_count || 0,
        thumbId,
        '',
      ]);
      if (post.permalink) rowByUrl[post.permalink] = sheet.getLastRow();
      newCount++;
    }
  }

  writeLog(timedOut ? 'WARN' : 'INFO',
    `ハッシュタグ: 新規${newCount}件, 更新${updatedCount}件（${tags.map(t => '#' + t).join(' ')}）`
    + (timedOut ? ' ※時間制限のため途中で停止。再実行で続きを取得します' : ''));
}

/** ハッシュタグ収集の日次トリガー（毎日8時）を登録する。登録済みなら何もしない */
function installHashtagTrigger() {
  const ui = SpreadsheetApp.getUi();
  const exists = ScriptApp.getProjectTriggers()
    .some(t => t.getHandlerFunction() === 'collectHashtagMedia');
  if (exists) {
    ui.alert('ハッシュタグ収集トリガー', 'すでに登録されています。', ui.ButtonSet.OK);
    return;
  }
  ScriptApp.newTrigger('collectHashtagMedia').timeBased().everyDays(1).atHour(8).create();
  writeLog('INFO', 'ハッシュタグ収集トリガーを登録（毎日8時台）');
  ui.alert('ハッシュタグ収集トリガー', '毎日8時台に実行するトリガーを登録しました。', ui.ButtonSet.OK);
}


// ══════════════════════════════════════════
// 一括実行（日次トリガー用）
// ══════════════════════════════════════════

function collectDailyAll() {
  writeLog('INFO', '【日次一括収集】開始');

  // トークンが無効なら各収集を回さず、通知して終了（無駄なAPIエラーの連発を防ぐ）
  if (!checkTokenHealth()) {
    writeLog('ERROR', 'アクセストークンが無効のため、本日の収集を中止しました');
    return;
  }

  try { collectAccountInsights(); } catch (e) { writeLog('ERROR', `アカウント全体: ${e.message}`); }
  try { collectFeedInsights(); } catch (e) { writeLog('ERROR', `通常投稿: ${e.message}`); }
  try { collectReelsInsights(); } catch (e) { writeLog('ERROR', `リール: ${e.message}`); }
  try { collectStoriesInsights(); } catch (e) { writeLog('ERROR', `ストーリーズ: ${e.message}`); }
  try { backfillReelThumbnails(); } catch (e) { writeLog('ERROR', `サムネイルバックフィル: ${e.message}`); }

  writeLog('INFO', '【日次一括収集】完了');
}


// ══════════════════════════════════════════
// アクセストークン更新
// ══════════════════════════════════════════

const TOKEN_WARN_DAYS = [14, 7, 3, 2, 1, 0]; // 期限の何日前に通知するか

/**
 * debug_token でトークンの実際の状態（種別・有効性・期限）を取得する。
 * 期限は expires_in ではなくここで得られる expires_at を正とする。
 */
function inspectToken(token) {
  const appId = getSetting('APP_ID');
  const appSecret = getSetting('APP_SECRET');
  if (!token || !appId || !appSecret) {
    throw new Error('ACCESS_TOKEN / APP_ID / APP_SECRET のいずれかが設定されていません');
  }
  const url = `${API_BASE}/debug_token`
    + `?input_token=${encodeURIComponent(token)}`
    + `&access_token=${encodeURIComponent(appId + '|' + appSecret)}`;
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const body = JSON.parse(response.getContentText());
  if (!body.data) {
    throw new Error(`debug_token失敗: ${body.error?.message || 'HTTP ' + response.getResponseCode()}`);
  }
  return body.data;
}

function formatTokenTime(unixSec) {
  if (!unixSec) return '無期限';
  return Utilities.formatDate(new Date(unixSec * 1000), 'Asia/Tokyo', 'yyyy/MM/dd HH:mm');
}

/**
 * 長期ユーザートークンへの交換（短期→長期のみ有効。長期→長期では期限は延びない）
 */
function exchangeForLongLivedToken(token) {
  const url = `${API_BASE}/oauth/access_token`
    + `?grant_type=fb_exchange_token`
    + `&client_id=${encodeURIComponent(getSetting('APP_ID'))}`
    + `&client_secret=${encodeURIComponent(getSetting('APP_SECRET'))}`
    + `&fb_exchange_token=${encodeURIComponent(token)}`;
  const response = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
  const body = JSON.parse(response.getContentText());
  if (!body.access_token) {
    throw new Error(`トークン交換失敗: ${body.error?.message || '不明なエラー'}`);
  }
  return body.access_token;
}

/**
 * トークンの健全性チェック（日次トリガーの冒頭で実行）
 * - 実際の期限を設定シートに記録
 * - 無効 / 期限間近ならメール通知
 * @return {boolean} トークンが有効なら true（状態を確認できなかった場合も収集は止めず true）
 */
function checkTokenHealth() {
  let info;
  try {
    info = inspectToken(getSetting('ACCESS_TOKEN'));
  } catch (e) {
    writeLog('WARN', `トークン状態を確認できませんでした: ${e.message}`);
    return true;
  }

  setSetting('TOKEN_TYPE', info.type || '');
  setSetting('TOKEN_EXPIRES', formatTokenTime(info.expires_at));
  setSetting('DATA_ACCESS_EXPIRES', formatTokenTime(info.data_access_expires_at));
  setSetting('TOKEN_CHECKED', new Date().toISOString());

  if (!info.is_valid) {
    const reason = info.error?.message || '期限切れ、または無効化されています';
    writeLog('ERROR', `アクセストークンが無効です: ${reason}`);
    notifyTokenError(
      '【asostagram】アクセストークンが無効です（収集停止中）',
      `アクセストークンが無効のため、インサイトの自動収集が止まっています。\n\n理由: ${reason}`
    );
    return false;
  }

  const nowSec = Date.now() / 1000;
  const checks = [
    ['アクセストークン', info.expires_at],
    ['データアクセス権限', info.data_access_expires_at],
  ];
  for (const [label, expiresAt] of checks) {
    if (!expiresAt) continue; // 0 = 無期限
    const daysLeft = Math.floor((expiresAt - nowSec) / 86400);
    if (daysLeft <= TOKEN_WARN_DAYS[0]) {
      writeLog('WARN', `${label}の期限まで残り${daysLeft}日（${formatTokenTime(expiresAt)}）`);
    }
    if (TOKEN_WARN_DAYS.includes(daysLeft)) {
      notifyTokenError(
        `【asostagram】${label}の期限まで残り${daysLeft}日です`,
        `${label}が ${formatTokenTime(expiresAt)} に期限切れになります。\n期限を過ぎるとインサイトの自動収集が止まります。`
      );
    }
  }
  return true;
}

/**
 * 月次トリガー / メニュー用。
 * 無期限のページトークンなら点検のみ。ユーザートークンの場合は交換を試み、
 * 「実際に期限が延びたか」を debug_token で確かめてから結果を記録する。
 */
function refreshAccessToken() {
  try {
    const currentToken = getSetting('ACCESS_TOKEN');
    const before = inspectToken(currentToken);

    if (before.is_valid && before.type === 'PAGE' && !before.expires_at) {
      writeLog('INFO', '無期限のページトークンで運用中のため、更新は不要です');
      checkTokenHealth();
      return;
    }
    if (!before.is_valid) {
      checkTokenHealth(); // 無効通知はこちらで送る
      return;
    }

    const newToken = exchangeForLongLivedToken(currentToken);
    const after = inspectToken(newToken);
    setSetting('ACCESS_TOKEN', newToken);
    setSetting('TOKEN_UPDATED', new Date().toISOString());

    if (after.expires_at && before.expires_at && after.expires_at <= before.expires_at) {
      writeLog('WARN', `トークンを交換しましたが期限は延びていません（${formatTokenTime(after.expires_at)}）。`
        + 'メニューの「トークンを無期限化」を実行してください。');
    } else {
      writeLog('INFO', `アクセストークン更新成功。有効期限: ${formatTokenTime(after.expires_at)}`);
    }
    checkTokenHealth();
  } catch (e) {
    writeLog('ERROR', `refreshAccessToken失敗: ${e.message}`);
    notifyTokenError('【asostagram】アクセストークンの更新に失敗しました', `エラー内容: ${e.message}`);
  }
}

/**
 * トークン再発行後に1回だけ実行する。
 * 設定シートの ACCESS_TOKEN（Metaで発行したユーザートークン）から、
 * 期限のないページアクセストークンを取得して差し替える。
 *   ユーザートークン(短期/長期) → 長期ユーザートークン → ページトークン(無期限)
 */
function setupPermanentToken() {
  const ui = SpreadsheetApp.getUi();
  try {
    const igUserId = String(getSetting('IG_USER_ID')).trim();
    const currentToken = getSetting('ACCESS_TOKEN');
    const info = inspectToken(currentToken);

    if (!info.is_valid) {
      throw new Error('現在のACCESS_TOKENは無効です。Metaで再発行したトークンを設定シートに貼り付けてから実行してください。');
    }
    if (info.type === 'PAGE' && !info.expires_at) {
      checkTokenHealth();
      ui.alert('トークンの無期限化', 'すでに無期限のページトークンで運用中です。', ui.ButtonSet.OK);
      return;
    }

    const longToken = exchangeForLongLivedToken(currentToken);

    const pagesUrl = `${API_BASE}/me/accounts`
      + `?fields=${encodeURIComponent('id,name,access_token,instagram_business_account')}`
      + `&limit=100&access_token=${encodeURIComponent(longToken)}`;
    const pagesBody = JSON.parse(UrlFetchApp.fetch(pagesUrl, { muteHttpExceptions: true }).getContentText());
    if (!pagesBody.data) {
      throw new Error(`ページ一覧の取得に失敗: ${pagesBody.error?.message || '不明なエラー'}`);
    }
    const page = pagesBody.data.find(p =>
      p.instagram_business_account && String(p.instagram_business_account.id) === igUserId);
    if (!page || !page.access_token) {
      const names = pagesBody.data.map(p => p.name).join(', ') || 'なし';
      throw new Error(`IG_USER_ID(${igUserId})に連携したFacebookページが見つかりません。`
        + `取得できたページ: ${names}。トークン発行時に pages_show_list / pages_read_engagement と対象ページを許可してください。`);
    }

    // 保存前に、ページトークンで実際にInstagramへアクセスできることを確かめる
    const pageInfo = inspectToken(page.access_token);
    const testUrl = `${API_BASE}/${igUserId}?fields=username&access_token=${encodeURIComponent(page.access_token)}`;
    const testRes = UrlFetchApp.fetch(testUrl, { muteHttpExceptions: true });
    const testBody = JSON.parse(testRes.getContentText());
    if (testRes.getResponseCode() !== 200) {
      throw new Error(`ページトークンでの接続テストに失敗: ${testBody.error?.message || 'HTTP ' + testRes.getResponseCode()}`);
    }

    setSetting('ACCESS_TOKEN', page.access_token);
    setSetting('TOKEN_UPDATED', new Date().toISOString());
    checkTokenHealth();

    const expiry = formatTokenTime(pageInfo.expires_at);
    writeLog('INFO', `ページトークンへ切替完了: ${page.name} / @${testBody.username} / 有効期限: ${expiry}`);
    ui.alert('トークンの無期限化',
      `ページ「${page.name}」のトークンに切り替えました。\n\n`
      + `接続確認: @${testBody.username}\n有効期限: ${expiry}\n`
      + `データアクセス期限: ${formatTokenTime(pageInfo.data_access_expires_at)}`,
      ui.ButtonSet.OK);
  } catch (e) {
    writeLog('ERROR', `setupPermanentToken失敗: ${e.message}`);
    ui.alert('トークンの無期限化に失敗', e.message, ui.ButtonSet.OK);
  }
}

function notifyTokenError(subject, detail) {
  const email = getSetting('NOTIFY_EMAIL');
  if (!email) return;
  try {
    MailApp.sendEmail({
      to: email,
      subject: subject,
      body: `${detail}\n\n`
        + `対応: Metaでトークンを再発行して設定シートのACCESS_TOKENに貼り付け、\n`
        + `メニュー「📊 asostagram → トークンを無期限化（再発行後に実行）」を実行してください。\n\n`
        + `スプレッドシート: ${SpreadsheetApp.getActiveSpreadsheet().getUrl()}`,
    });
  } catch (e) {
    writeLog('WARN', `通知メールの送信に失敗: ${e.message}`);
  }
}


// ══════════════════════════════════════════
// 初期セットアップ
// ══════════════════════════════════════════

function initialSetup() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();

  for (const name of Object.values(SHEET_NAMES)) {
    if (!ss.getSheetByName(name)) {
      ss.insertSheet(name);
    }
  }

  const settingsSheet = ss.getSheetByName(SHEET_NAMES.SETTINGS);
  if (settingsSheet.getLastRow() === 0) {
    const settings = [
      ['設定キー', '値（ここを編集）'],
      ['IG_USER_ID', '（InstagramビジネスアカウントのユーザーID）'],
      ['ACCESS_TOKEN', '（Meta Business Suiteで取得した長期アクセストークン）'],
      ['APP_ID', '（MetaアプリのApp ID）'],
      ['APP_SECRET', '（MetaアプリのApp Secret）'],
      ['NOTIFY_EMAIL', '（トークンエラー通知先メールアドレス）'],
      ['TOKEN_UPDATED', ''],
      ['HASHTAGS', '（収集するハッシュタグ。#なし・カンマ区切り）'],
      ['WRITE_KEY', ''],
    ];
    settingsSheet.getRange(1, 1, settings.length, 2).setValues(settings);
    settingsSheet.setColumnWidth(1, 200);
    settingsSheet.setColumnWidth(2, 500);
  }

  const sheetHeaderMap = {
    [SHEET_NAMES.FEED]: HEADERS.FEED,
    [SHEET_NAMES.REELS]: HEADERS.REELS,
    [SHEET_NAMES.STORIES]: HEADERS.STORIES,
    [SHEET_NAMES.ACCOUNT]: HEADERS.ACCOUNT,
  };

  for (const [sheetName, headers] of Object.entries(sheetHeaderMap)) {
    const s = ss.getSheetByName(sheetName);
    if (s && s.getLastRow() === 0) {
      s.appendRow(headers);
    }
  }

  // タイトルシートの初期化
  const titlesSheet = ss.getSheetByName(SHEET_NAMES.TITLES);
  if (titlesSheet && titlesSheet.getLastRow() === 0) {
    titlesSheet.appendRow(['キー', 'タイトル']);
  }

  const logSheet = ss.getSheetByName(SHEET_NAMES.LOG);
  if (logSheet.getLastRow() === 0) {
    logSheet.appendRow(['日時', 'レベル', 'メッセージ']);
  }

  writeLog('INFO', '初期セットアップ完了（v3: 2025年API仕様対応）');
  SpreadsheetApp.getUi().alert(
    'セットアップ完了（v3）',
    'シート構成:\n'
    + '・通常投稿（静止画・カルーセル）\n'
    + '・リール\n'
    + '・ストーリーズ\n'
    + '・アカウント全体\n'
    + '・タイトル（ダッシュボード用）\n\n'
    + '2025年API仕様に対応済みです。\n'
    + '「設定」シートにAPI情報を入力してください。',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}


// ══════════════════════════════════════════
// 接続テスト・デバッグ
// ══════════════════════════════════════════

function testConnection() {
  try {
    const igUserId = getSetting('IG_USER_ID');
    const data = callApi(igUserId, {
      fields: 'username,followers_count,media_count',
    });

    SpreadsheetApp.getUi().alert('接続テスト',
      `接続成功！\n\nユーザー名: ${data.username}\nフォロワー数: ${data.followers_count.toLocaleString()}\n投稿数: ${data.media_count}`,
      SpreadsheetApp.getUi().ButtonSet.OK
    );
    writeLog('INFO', `接続テスト成功: @${data.username} (${data.followers_count}フォロワー)`);
  } catch (e) {
    SpreadsheetApp.getUi().alert('接続エラー',
      `エラー: ${e.message}\n\n設定シートのIG_USER_IDとACCESS_TOKENを確認してください。`,
      SpreadsheetApp.getUi().ButtonSet.OK
    );
  }
}

/**
 * デバッグ用：最新3投稿のメトリクス対応状況を確認
 */
function debugInsights() {
  const igUserId = getSetting('IG_USER_ID');
  const token = getSetting('ACCESS_TOKEN');

  const mediaUrl = `${API_BASE}/${igUserId}/media?fields=id,caption,media_type,media_product_type,like_count,timestamp&limit=3&access_token=${encodeURIComponent(token)}`;
  const mediaRes = UrlFetchApp.fetch(mediaUrl, { muteHttpExceptions: true });
  const mediaBody = JSON.parse(mediaRes.getContentText());

  Logger.log('=== 最新3投稿（v3: 2025年API仕様） ===');
  for (const m of mediaBody.data) {
    Logger.log(`\n${m.media_product_type} | ${m.id} | ${(m.caption || '').substring(0, 30)}`);

    // 2025年公式仕様準拠のメトリクス
    const metrics = m.media_product_type === 'REELS'
      ? ['views', 'reach', 'saved', 'shares', 'total_interactions', 'ig_reels_avg_watch_time', 'ig_reels_video_view_total_time', 'reels_skip_rate', 'crossposted_views', 'reposts']
      : ['views', 'reach', 'saved', 'shares', 'total_interactions', 'follows', 'profile_activity', 'profile_visits', 'reposts'];

    for (const metric of metrics) {
      const insightsUrl = `${API_BASE}/${m.id}/insights?metric=${metric}&access_token=${encodeURIComponent(token)}`;
      const res = UrlFetchApp.fetch(insightsUrl, { muteHttpExceptions: true });
      const code = res.getResponseCode();
      if (code === 200) {
        const data = JSON.parse(res.getContentText());
        if (data.data && data.data.length > 0 && data.data[0].values && data.data[0].values.length > 0) {
          Logger.log(`  ✅ ${metric}: ${data.data[0].values[0].value}`);
        } else {
          Logger.log(`  ⚠️ ${metric}: HTTP 200 だがデータが空`);
        }
      } else {
        const err = JSON.parse(res.getContentText());
        Logger.log(`  ❌ ${metric}: HTTP ${code} - ${err.error?.message || ''}`);
      }
    }
  }

  // アカウント指標もテスト
  Logger.log('\n=== アカウント全体指標テスト ===');
  const accountMetrics = ['views', 'accounts_engaged', 'total_interactions', 'likes', 'comments', 'saves', 'shares', 'profile_links_taps', 'follows_and_unfollows', 'reposts'];
  for (const m of accountMetrics) {
    const url = `${API_BASE}/${igUserId}/insights?metric=${m}&metric_type=total_value&period=day&access_token=${encodeURIComponent(token)}`;
    const res = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    const code = res.getResponseCode();
    if (code === 200) {
      const data = JSON.parse(res.getContentText());
      if (data.data && data.data.length > 0) {
        const item = data.data[0];
        let val = 0;
        if (item.total_value) {
          val = item.total_value.value;
        } else if (item.values && item.values.length > 0) {
          val = item.values[item.values.length - 1].value;
        }
        Logger.log(`  ✅ ${m}: ${val}`);
      } else {
        Logger.log(`  ⚠️ ${m}: HTTP 200 だがデータが空`);
      }
    } else {
      const err = JSON.parse(res.getContentText());
      Logger.log(`  ❌ ${m}: HTTP ${code} - ${err.error?.message || ''}`);
    }
  }

  SpreadsheetApp.getUi().alert('デバッグ完了',
    '「表示」→「ログ」に2025年API仕様でのメトリクス対応状況を出力しました。',
    SpreadsheetApp.getUi().ButtonSet.OK
  );
}


// ══════════════════════════════════════════
// JSON APIエンドポイント（フロントエンド連携用）
// ══════════════════════════════════════════

function doGet(e) {
  const type = e.parameter.type || 'summary';
  const from = e.parameter.from || '';
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  let result;

  try {
    // 書き込み系（GETベース: CORSプリフライト回避のため）
    if (e.parameter.action) {
      result = handleWriteAction(ss, e.parameter);
    } else {
      switch (type) {
        case 'all': result = getAllData(ss, from); break;
        case 'account': result = getSheetData(ss, SHEET_NAMES.ACCOUNT, from); break;
        case 'feed': result = getSheetData(ss, SHEET_NAMES.FEED, from); break;
        case 'reels': result = getSheetData(ss, SHEET_NAMES.REELS, from); break;
        case 'stories': result = getSheetData(ss, SHEET_NAMES.STORIES, from); break;
        case 'hashtag': result = getHashtagData(ss); break;
        case 'titles': result = getTitlesData(ss); break;
        case 'summary': result = getSummaryData(ss, from); break;
        default: result = { error: 'Unknown type. Use: all, account, feed, reels, stories, hashtag, titles, summary' };
      }
    }
  } catch (err) {
    result = { error: err.message };
  }

  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

function doPost(e) {
  let result;
  try {
    const body = JSON.parse(e.postData.contents);
    result = handleWriteAction(SpreadsheetApp.getActiveSpreadsheet(), body);
  } catch (err) {
    result = { error: err.message };
  }
  return ContentService.createTextOutput(JSON.stringify(result)).setMimeType(ContentService.MimeType.JSON);
}

/**
 * ダッシュボードからの書き込みを一手に受ける。
 * 設定シートに WRITE_KEY があれば、同じ合言葉（パラメータ wk）を必須にする。
 */
function handleWriteAction(ss, p) {
  const writeKey = String(getSetting('WRITE_KEY') || '').trim();
  if (writeKey && String(p.wk || '') !== writeKey) {
    return { error: 'unauthorized', message: '編集キーが正しくありません' };
  }

  switch (p.action) {
    case 'checkKey':
      return { success: true, protected: !!writeKey };
    case 'setTitle':
      if (!p.key) return { error: 'key が必要です' };
      return saveTitleData(ss, String(p.key).substring(0, 300), String(p.title || '').substring(0, 200));
    case 'setReelFollowers': {
      const value = Number(p.value);
      if (!p.mediaId || !/^\d{5,25}$/.test(String(p.mediaId))) return { error: 'mediaId が不正です' };
      if (!Number.isInteger(value) || value < 0 || value > 100000000) return { error: 'value が不正です' };
      return saveReelFollowers(ss, p.mediaId, value);
    }
    case 'setHashtagStatus': {
      const status = String(p.status || '');
      if (!/^https:\/\/www\.instagram\.com\/[\w\-\/.]+$/.test(String(p.url || ''))) return { error: 'url が不正です' };
      if (!HASHTAG_STATUSES.includes(status)) return { error: 'status が不正です' };
      return saveHashtagStatus(ss, String(p.url), status);
    }
    default:
      return { error: 'Unknown action' };
  }
}

/**
 * 外部から届いた文字列をセルに書く前の無害化。
 * 先頭が = + - @ の文字列はシート上で数式として実行されうるため、全角に置き換える。
 */
function sanitizeCellText(text) {
  const map = { '=': '＝', '+': '＋', '-': '－', '@': '＠' };
  return String(text).replace(/^\s*[=+\-@]/, m => map[m.trim()]);
}

function getHashtagData(ss) {
  const result = getSheetData(ss, SHEET_NAMES.HASHTAG, '');
  // 17桁のメディアIDはJSONの数値にすると丸められるため、必ず文字列で返す
  const sheet = ss.getSheetByName(SHEET_NAMES.HASHTAG);
  if (sheet && result.data.length > 0) {
    const idCol = HEADERS.HASHTAG.indexOf('メディアID') + 1;
    const ids = sheet.getRange(2, idCol, result.data.length, 1).getDisplayValues();
    result.data.forEach((row, i) => { row['メディアID'] = ids[i][0]; });
  }
  return result;
}

function saveHashtagStatus(ss, url, status) {
  const sheet = ss.getSheetByName(SHEET_NAMES.HASHTAG);
  if (!sheet || sheet.getLastRow() < 2) return { error: 'ハッシュタグシートが見つかりません' };
  const urlCol = HEADERS.HASHTAG.indexOf('URL') + 1;
  const statusCol = HEADERS.HASHTAG.indexOf('ステータス') + 1;
  const urls = sheet.getRange(2, urlCol, sheet.getLastRow() - 1, 1).getDisplayValues();
  for (let i = 0; i < urls.length; i++) {
    if (urls[i][0] === url) {
      sheet.getRange(i + 2, statusCol).setValue(status);
      return { success: true };
    }
  }
  return { error: '投稿が見つかりません' };
}

function getAllData(ss, from) {
  return {
    type: 'all',
    account: getSheetData(ss, SHEET_NAMES.ACCOUNT, from),
    feed: getSheetData(ss, SHEET_NAMES.FEED, from),
    reels: getSheetData(ss, SHEET_NAMES.REELS, from),
    stories: getSheetData(ss, SHEET_NAMES.STORIES, from),
    titles: getTitlesData(ss),
  };
}

function getSheetData(ss, sheetName, from) {
  const sheet = ss.getSheetByName(sheetName);
  if (!sheet || sheet.getLastRow() < 2) return { type: sheetName, count: 0, data: [] };
  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const rows = [];
  // from（YYYY-MM-DD）以降だけ返す。日付として解釈できない場合は絞り込まない
  const fromDate = from ? new Date(from) : null;
  const fromTime = fromDate && !isNaN(fromDate.getTime()) ? fromDate.getTime() : null;
  for (let i = 1; i < data.length; i++) {
    const rowDate = data[i][0];
    if (fromTime !== null && rowDate instanceof Date && rowDate.getTime() < fromTime) continue;
    const row = {};
    for (let j = 0; j < headers.length; j++) {
      row[headers[j]] = data[i][j];
    }
    rows.push(row);
  }
  return { type: sheetName, count: rows.length, data: rows };
}

function saveTitleData(ss, key, title) {
  let sheet = ss.getSheetByName(SHEET_NAMES.TITLES);
  if (!sheet) {
    sheet = ss.insertSheet(SHEET_NAMES.TITLES);
    sheet.appendRow(['キー', 'タイトル']);
  }
  title = sanitizeCellText(title);
  const data = sheet.getDataRange().getValues();
  for (let i = 1; i < data.length; i++) {
    if (data[i][0] === key) {
      sheet.getRange(i + 1, 2).setValue(title);
      return { success: true, updated: true };
    }
  }
  sheet.appendRow([sanitizeCellText(key), title]);
  return { success: true, created: true };
}

function saveReelFollowers(ss, mediaId, value) {
  const sheet = ss.getSheetByName(SHEET_NAMES.REELS);
  if (!sheet || sheet.getLastRow() < 2) return { error: 'リールシートが見つかりません' };

  const data = sheet.getDataRange().getValues();
  const headers = data[0];
  const mediaIdCol = headers.indexOf('メディアID');
  let followersCol = headers.indexOf('獲得フォロワー数');

  // 列がなければ追加
  if (followersCol === -1) {
    followersCol = headers.length;
    sheet.getRange(1, followersCol + 1).setValue('獲得フォロワー数');
  }

  for (let i = 1; i < data.length; i++) {
    if (String(data[i][mediaIdCol]) === String(mediaId)) {
      sheet.getRange(i + 1, followersCol + 1).setValue(Number(value) || 0);
      return { success: true };
    }
  }
  return { error: 'メディアIDが見つかりません' };
}

function getTitlesData(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.TITLES);
  if (!sheet || sheet.getLastRow() < 2) return { data: {} };
  const data = sheet.getDataRange().getValues();
  const titles = {};
  for (let i = 1; i < data.length; i++) {
    if (data[i][0]) titles[data[i][0]] = data[i][1];
  }
  return { data: titles };
}

function getSummaryData(ss, from) {
  const account = getSheetData(ss, SHEET_NAMES.ACCOUNT, from);
  const feed = getSheetData(ss, SHEET_NAMES.FEED, from);
  const reels = getSheetData(ss, SHEET_NAMES.REELS, from);

  return {
    type: 'summary',
    account: {
      days: account.data.length,
      latestFollowers: account.data.length > 0 ? account.data[account.data.length - 1]['フォロワー数'] : 0,
      firstFollowers: account.data.length > 0 ? account.data[0]['フォロワー数'] - account.data[0]['フォロワー増減'] : 0,
    },
    feed: {
      count: feed.data.length,
      totalViews: feed.data.reduce((s, r) => s + (r['閲覧数'] || 0), 0),
      totalReach: feed.data.reduce((s, r) => s + (r['リーチ'] || 0), 0),
      totalLikes: feed.data.reduce((s, r) => s + (r['いいね'] || 0), 0),
      totalSaves: feed.data.reduce((s, r) => s + (r['保存数'] || 0), 0),
    },
    reels: {
      count: reels.data.length,
      totalViews: reels.data.reduce((s, r) => s + (r['閲覧数'] || 0), 0),
      totalReach: reels.data.reduce((s, r) => s + (r['リーチ'] || 0), 0),
      totalSaves: reels.data.reduce((s, r) => s + (r['保存数'] || 0), 0),
      totalShares: reels.data.reduce((s, r) => s + (r['シェア'] || 0), 0),
    },
  };
}


// ══════════════════════════════════════════
// カスタムメニュー
// ══════════════════════════════════════════

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📊 asostagram')
    .addItem('初期セットアップ', 'initialSetup')
    .addItem('接続テスト', 'testConnection')
    .addItem('インサイト取得テスト', 'debugInsights')
    .addSeparator()
    .addItem('全データを今すぐ取得', 'collectDailyAll')
    .addSeparator()
    .addItem('通常投稿のみ取得', 'collectFeedInsights')
    .addItem('リールのみ取得', 'collectReelsInsights')
    .addItem('ストーリーズのみ取得', 'collectStoriesInsights')
    .addItem('アカウント全体のみ取得', 'collectAccountInsights')
    .addItem('当日フォロワー外リーチを補完', 'backfillTodayNonFollowerReach')
    .addItem('欠損日を補完（アカウント全体）', 'backfillAccountGaps')
    .addItem('日次指標を取り直す（日付指定）', 'refetchAccountDays')
    .addItem('集計幅の診断（読み取りのみ）', 'debugAccountWindows')
    .addSeparator()
    .addItem('リールサムネイル一括取得', 'backfillReelThumbnails')
    .addSeparator()
    .addItem('ハッシュタグ投稿を今すぐ取得', 'collectHashtagMedia')
    .addItem('ハッシュタグ収集トリガーを設定', 'installHashtagTrigger')
    .addSeparator()
    .addItem('トークンを無期限化（再発行後に実行）', 'setupPermanentToken')
    .addItem('トークンの状態を確認', 'checkTokenHealth')
    .addItem('アクセストークンを更新', 'refreshAccessToken')
    .addToUi();
}
