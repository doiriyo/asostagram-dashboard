import { useState, useEffect, useCallback } from 'react'
import {
  LineChart, Line, BarChart, Bar, XAxis, YAxis, CartesianGrid,
  Tooltip, ResponsiveContainer, Legend, ReferenceLine,
} from 'recharts'

// ── API設定 ──
// 開発時は .env.local の VITE_API_URL で差し替え可能（モックや検証用デプロイ向け）
const API_URL = import.meta.env.VITE_API_URL
  || 'https://script.google.com/macros/s/AKfycbxsc_jxDYbCii17j3z4VQxWigMogJA9Evu4JtrX79VPU8FJDMTYIoyXYz1-ESL0dVfv6g/exec'

// ── 編集キー（書き込み保護） ──
// GASの設定シート WRITE_KEY と同じ合言葉。コードには含めず、このブラウザにだけ保存する
const WRITE_KEY_STORAGE = 'asosta_write_key'
const getWriteKey = () => { try { return localStorage.getItem(WRITE_KEY_STORAGE) || '' } catch { return '' } }
const setWriteKey = (v) => { try { v ? localStorage.setItem(WRITE_KEY_STORAGE, v) : localStorage.removeItem(WRITE_KEY_STORAGE) } catch { /* 保存不可でも続行 */ } }

/**
 * 書き込みリクエスト。編集キーが違う場合は入力を求めて1回だけ再試行する。
 * @returns {Promise<boolean>} 保存できたら true
 */
const apiWrite = async (params, { retried = false } = {}) => {
  const query = new URLSearchParams({ ...params, wk: getWriteKey() })
  let json
  try {
    json = await (await fetch(`${API_URL}?${query}`)).json()
  } catch {
    window.alert('保存できませんでした（通信エラー）。時間をおいて再度お試しください。')
    return false
  }
  if (json.error === 'unauthorized') {
    if (retried) {
      window.alert('編集キーが正しくないため、保存できませんでした。')
      return false
    }
    const entered = window.prompt('保存には編集キーが必要です。編集キーを入力してください。')
    if (!entered) return false
    setWriteKey(entered.trim())
    return apiWrite(params, { retried: true })
  }
  if (json.error) {
    window.alert(`保存できませんでした: ${json.error}`)
    return false
  }
  return true
}

// ── 表示用キャッシュ ──
// 前回取得したデータを即表示し、裏で最新を取りにいく（GASの応答に数秒かかるため）
const CACHE_STORAGE = 'asosta_data_cache_v1'
const loadCache = () => { try { return JSON.parse(localStorage.getItem(CACHE_STORAGE) || 'null') } catch { return null } }
const saveCache = (payload) => { try { localStorage.setItem(CACHE_STORAGE, JSON.stringify(payload)) } catch { /* 容量超過時は保存しない */ } }

// ── カラーテーマ ──
const C = {
  accent: '#1a7a45',
  accentLight: '#28a85e',
  accentBg: 'rgba(26,122,69,0.06)',
  accentBorder: 'rgba(26,122,69,0.15)',
  bg: '#ffffff',
  pageBg: '#f4f7f5',
  card: '#f4f7f5',
  cardBorder: '#dce6df',
  text: '#1a2b22',
  textSub: '#4a6055',
  textMuted: '#94a89c',
  red: '#d64545',
  blue: '#3b82f6',
}

// ── ユーティリティ ──

/** 日付文字列やタイムスタンプを Date に変換 */
const parseDate = (raw) => {
  const d = new Date(raw)
  if (!isNaN(d.getTime())) return d
  return null
}

/** X軸用: MM/DD 形式 */
const formatDate = (raw) => {
  const d = parseDate(raw)
  if (d) return `${d.getMonth() + 1}/${d.getDate()}`
  const m = String(raw).match(/(\d{1,2})[\/\-](\d{1,2})$/)
  return m ? `${parseInt(m[1])}/${parseInt(m[2])}` : String(raw)
}

/** ツールチップ用: YYYY/MM/DD 形式 */
const formatDateLong = (raw) => {
  const d = parseDate(raw)
  if (d) return `${d.getFullYear()}/${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`
  const m = String(raw).match(/(\d{2,4})[\/\-](\d{1,2})[\/\-](\d{1,2})/)
  if (m) return `${m[1].padStart(4, '20')}/${m[2].padStart(2, '0')}/${m[3].padStart(2, '0')}`
  return String(raw)
}

/** エンゲージメント率を算出（分子÷分母×100、小数1桁）。分母0や欠損は0を返す */
const rateOf = (numerator, denominator) => {
  const d = Number(denominator) || 0
  if (d <= 0) return 0
  return +((Number(numerator) || 0) / d * 100).toFixed(1)
}

/** データ配列から年度(4月始まり)・四半期境界を抽出する */
const getFiscalBoundaries = (chartData) => {
  const results = []
  for (let i = 1; i < chartData.length; i++) {
    const prev = parseDate(chartData[i - 1].rawDate)
    const curr = parseDate(chartData[i].rawDate)
    if (!prev || !curr) continue
    if (prev.getMonth() === curr.getMonth()) continue
    const cm = curr.getMonth() + 1
    if (cm === 4 || cm === 7 || cm === 10 || cm === 1) {
      results.push({
        idx: i,
        type: cm === 4 ? 'year' : 'quarter',
        dateLabel: `${cm}/1`,
      })
    }
  }
  return results
}

/** 年度ラベルの表示位置（各年度区間の中央インデックス）を算出する */
const getFiscalYearLabels = (chartData, boundaries) => {
  const yearStarts = boundaries.filter(b => b.type === 'year').map(b => b.idx)
  const points = [0, ...yearStarts, chartData.length]
  const labels = []
  for (let i = 0; i < points.length - 1; i++) {
    const midIdx = Math.floor((points[i] + points[i + 1]) / 2)
    const d = parseDate(chartData[midIdx]?.rawDate)
    if (d) {
      const fy = d.getMonth() + 1 >= 4 ? d.getFullYear() : d.getFullYear() - 1
      labels.push({ idx: midIdx, label: `${fy}年度` })
    }
  }
  return labels
}

/** 境界線の下部に日付ラベルを表示するカスタムコンポーネント */
const BoundaryDateLabel = ({ viewBox, value }) => {
  if (!viewBox) return null
  return (
    <text x={viewBox.x} y={viewBox.y + viewBox.height + 14} textAnchor="middle"
      fontSize={9} fontWeight={600} fill={C.textMuted}>
      {value}
    </text>
  )
}

// ── 共通コンポーネント ──

const KpiCard = ({ label, value, sub, accent }) => (
  <div style={{
    flex: 1, minWidth: 140, padding: '16px 14px', textAlign: 'center',
    background: accent ? `linear-gradient(135deg, ${C.accent}, ${C.accentLight})` : C.card,
    border: `1px solid ${accent ? 'transparent' : C.cardBorder}`,
    borderRadius: 12,
  }}>
    <div style={{ fontSize: 11, color: accent ? 'rgba(255,255,255,0.8)' : C.textMuted, fontWeight: 500, marginBottom: 3 }}>{label}</div>
    <div style={{ fontSize: 24, fontWeight: 800, color: accent ? '#fff' : C.accent, letterSpacing: '-0.5px', lineHeight: 1.2 }}>{value}</div>
    {sub && <div style={{ fontSize: 10, color: accent ? 'rgba(255,255,255,0.7)' : C.textMuted, marginTop: 3 }}>{sub}</div>}
  </div>
)

const SectionTitle = ({ children }) => (
  <div style={{ fontSize: 14, fontWeight: 700, color: C.text, marginBottom: 10, marginTop: 20, display: 'flex', alignItems: 'center', gap: 8 }}>
    <div style={{ width: 3, height: 18, background: C.accent, borderRadius: 2 }} />
    {children}
  </div>
)

const ChartTooltip = ({ active, payload, label }) => {
  if (!active || !payload || payload.length === 0) return null
  const displayDate = payload[0]?.payload?.tooltipDate || label
  return (
    <div style={{ background: '#fff', border: `1px solid ${C.cardBorder}`, borderRadius: 8, padding: '8px 12px', fontSize: 11, boxShadow: '0 2px 8px rgba(0,0,0,0.08)' }}>
      <div style={{ fontWeight: 700, marginBottom: 4 }}>{displayDate}</div>
      {payload.map((p, i) => (
        <div key={i} style={{ color: p.color }}>{p.name}: {Number(p.value).toLocaleString()}</div>
      ))}
    </div>
  )
}

/** ソート可能なカラムか判定（数値 or 日付文字列） */
const isSortableColumn = (rows, colIndex) => {
  for (const row of rows) {
    const cell = row[colIndex]
    if (cell == null || cell === '' || cell === 0) continue
    if (typeof cell === 'number') return true
    if (typeof cell === 'string' && /^\d{4}\/\d{1,2}\/\d{1,2}$/.test(cell)) return true
    return false
  }
  return false
}

/** セル値の比較（数値 or 日付文字列） */
const compareCells = (a, b) => {
  if (typeof a === 'number' && typeof b === 'number') return a - b
  return String(a || '').localeCompare(String(b || ''), 'ja')
}

/** ソートインジケーター */
const SortIndicator = ({ direction }) => (
  <span style={{ marginLeft: 3, fontSize: 10, color: C.accent }}>
    {direction === 'asc' ? '▲' : '▼'}
  </span>
)

const useSortableTable = (rows, defaultSortCol = 0, defaultDir = 'desc') => {
  const [sortCol, setSortCol] = useState(defaultSortCol)
  const [sortDir, setSortDir] = useState(defaultDir)

  const handleSort = (colIndex) => {
    if (sortCol === colIndex) {
      setSortDir(prev => prev === 'asc' ? 'desc' : 'asc')
    } else {
      setSortCol(colIndex)
      setSortDir('desc')
    }
  }

  const sortedRows = [...rows].sort((a, b) => {
    const result = compareCells(a[sortCol], b[sortCol])
    return sortDir === 'asc' ? result : -result
  })

  return { sortedRows, sortCol, sortDir, handleSort }
}

// ── CSV出力 ──

const escapeCell = (val) => {
  const str = val == null ? '' : String(val)
  if (str.includes(',') || str.includes('"') || str.includes('\n')) {
    return `"${str.replace(/"/g, '""')}"`
  }
  return str
}

const downloadCsv = (headers, rows, filename, titleMap = {}) => {
  const csvRows = [
    headers.map(escapeCell).join(','),
    ...rows.map(row => row.map(cell => {
      if (cell && typeof cell === 'object' && 'content' in cell) {
        return escapeCell(titleMap[cell.content] || cell.content || '')
      }
      if (cell && typeof cell === 'object' && 'value' in cell) {
        return escapeCell(cell.value ?? '')
      }
      return escapeCell(cell)
    }).join(',')),
  ]
  const bom = '\uFEFF'
  const blob = new Blob([bom + csvRows.join('\n')], { type: 'text/csv;charset=utf-8;' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = `${filename}_${new Date().toISOString().slice(0, 10)}.csv`
  a.click()
  URL.revokeObjectURL(url)
}

const CsvExportPanel = ({ headers, rows, filename, titleMap = {} }) => {
  const [from, setFrom] = useState('2025-04-01')
  const [to, setTo] = useState('2026-03-31')

  const handleExport = () => {
    // YYYYMMDD の数値で比較（タイムゾーンの影響を受けない）
    const fromNum = Number(from.replace(/-/g, ''))
    const toNum = Number(to.replace(/-/g, ''))
    const filtered = rows.filter(row => {
      const dateStr = String(row[0])
      const m = dateStr.match(/(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/)
      if (!m) return true
      const dateNum = Number(m[1]) * 10000 + Number(m[2]) * 100 + Number(m[3])
      return dateNum >= fromNum && dateNum <= toNum
    })
    downloadCsv(headers, filtered, filename, titleMap)
  }

  const inputStyle = {
    padding: '4px 8px', border: `1px solid ${C.cardBorder}`, borderRadius: 6,
    fontSize: 11, fontFamily: 'inherit', outline: 'none', color: C.text,
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
      <input type="date" value={from} onChange={e => setFrom(e.target.value)} style={inputStyle} />
      <span style={{ fontSize: 11, color: C.textMuted }}>〜</span>
      <input type="date" value={to} onChange={e => setTo(e.target.value)} style={inputStyle} />
      <button onClick={handleExport} style={{
        padding: '5px 14px', border: `1px solid ${C.cardBorder}`, borderRadius: 6,
        background: C.bg, fontSize: 11, cursor: 'pointer', color: C.textSub, fontWeight: 600,
      }}>CSV出力</button>
    </div>
  )
}

// ── ページネーション ──

const Pagination = ({ currentPage, totalPages, onPageChange }) => {
  if (totalPages <= 1) return null
  return (
    <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', gap: 8, marginTop: 12, fontSize: 12 }}>
      <button onClick={() => onPageChange(currentPage - 1)} disabled={currentPage === 1} style={{
        padding: '4px 10px', border: `1px solid ${C.cardBorder}`, borderRadius: 6,
        background: currentPage === 1 ? C.card : C.bg, color: currentPage === 1 ? C.textMuted : C.text,
        cursor: currentPage === 1 ? 'default' : 'pointer', fontWeight: 600,
      }}>← 前</button>
      <span style={{ color: C.textSub }}>{currentPage} / {totalPages}</span>
      <button onClick={() => onPageChange(currentPage + 1)} disabled={currentPage === totalPages} style={{
        padding: '4px 10px', border: `1px solid ${C.cardBorder}`, borderRadius: 6,
        background: currentPage === totalPages ? C.card : C.bg, color: currentPage === totalPages ? C.textMuted : C.text,
        cursor: currentPage === totalPages ? 'default' : 'pointer', fontWeight: 600,
      }}>次 →</button>
    </div>
  )
}

const DataTable = ({ headers, rows, perPage = 100 }) => {
  const [page, setPage] = useState(1)
  const { sortedRows, sortCol, sortDir, handleSort } = useSortableTable(rows)
  const sortable = headers.map((_, i) => isSortableColumn(rows, i))

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / perPage))
  const safePage = Math.min(page, totalPages)
  const pageRows = sortedRows.slice((safePage - 1) * perPage, safePage * perPage)

  return (
    <div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              {headers.map((h, i) => (
                <th key={i} onClick={() => sortable[i] && handleSort(i)} style={{
                  textAlign: i === 0 || i === 1 ? 'left' : 'right',
                  padding: '8px 10px', color: sortCol === i ? C.accent : C.textMuted, fontWeight: 600,
                  borderBottom: `2px solid ${C.cardBorder}`, whiteSpace: 'nowrap',
                  cursor: sortable[i] ? 'pointer' : 'default',
                  userSelect: 'none',
                }}>
                  {h}{sortCol === i && <SortIndicator direction={sortDir} />}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, i) => (
              <tr key={i} style={{ borderBottom: `1px solid ${C.cardBorder}` }}>
                {row.map((cell, j) => (
                  <td key={j} style={{
                    textAlign: j === 0 || j === 1 ? 'left' : 'right',
                    padding: '8px 10px', color: j <= 1 ? C.text : C.textSub,
                    fontWeight: j <= 1 ? 600 : 400,
                    maxWidth: j === 1 ? 200 : 'none',
                    overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>{typeof cell === 'number' ? cell.toLocaleString() : cell}</td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination currentPage={safePage} totalPages={totalPages} onPageChange={setPage} />
    </div>
  )
}

const Loading = () => (
  <div style={{ display: 'flex', justifyContent: 'center', alignItems: 'center', height: 300, color: C.textMuted }}>
    <div>データを読み込み中...</div>
  </div>
)

const ErrorMsg = ({ message, onRetry }) => (
  <div style={{ textAlign: 'center', padding: 40, color: C.textSub }}>
    <div style={{ fontSize: 14, marginBottom: 12 }}>{message}</div>
    {onRetry && (
      <button onClick={onRetry} style={{
        padding: '8px 20px', border: `1px solid ${C.accent}`, borderRadius: 8,
        background: 'transparent', color: C.accent, fontSize: 13, fontWeight: 600, cursor: 'pointer',
      }}>再読み込み</button>
    )}
  </div>
)


// ── アカウント概要タブ ──

const PERIOD_OPTIONS = [
  { key: 7, label: '7日' },
  { key: 14, label: '14日' },
  { key: 30, label: '30日' },
  { key: 0, label: '全期間' },
]

function AccountTab({ data }) {
  const [period, setPeriod] = useState(0)

  if (!data || data.length === 0) return <ErrorMsg message="アカウントデータがまだありません" />

  const filtered = period > 0 ? data.slice(-period) : data

  const latest = filtered[filtered.length - 1]
  const first = filtered[0]
  const startFollowers = (first['フォロワー数'] || 0) - (first['フォロワー増減'] || 0)
  const endFollowers = latest['フォロワー数'] || 0
  const netGain = endFollowers - startFollowers
  const dailyAvg = filtered.length > 0 ? (netGain / filtered.length).toFixed(1) : 0

  // フォロワー推移チャート用データ
  const followerChart = filtered.map((d, i) => ({
    idx: i,
    date: formatDate(d['日付']),
    rawDate: d['日付'],
    tooltipDate: formatDateLong(d['日付']),
    followers: d['フォロワー数'],
    delta: d['フォロワー増減'],
  }))

  // 日次指標チャート
  const dailyChart = filtered.map((d, i) => ({
    idx: i,
    date: formatDate(d['日付']),
    rawDate: d['日付'],
    tooltipDate: formatDateLong(d['日付']),
    views: d['閲覧数'] || 0,
    interactions: d['インタラクション数'] || 0,
  }))

  // フォロワー外リーチ比率の推移（値が入っている日のみ。60%超でトレンド判定の目安）
  const nonFollowerChart = filtered
    .filter(d => d['フォロワー外リーチ比率(%)'] !== '' && d['フォロワー外リーチ比率(%)'] != null)
    .map((d, i) => ({
      idx: i,
      date: formatDate(d['日付']),
      rawDate: d['日付'],
      tooltipDate: formatDateLong(d['日付']),
      nonFollowerRate: Number(d['フォロワー外リーチ比率(%)']) || 0,
    }))
  const latestNonFollowerRate = nonFollowerChart.length > 0
    ? nonFollowerChart[nonFollowerChart.length - 1].nonFollowerRate : null

  const followerBoundaries = getFiscalBoundaries(followerChart)
  const followerFYLabels = getFiscalYearLabels(followerChart, followerBoundaries)
  const dailyBoundaries = getFiscalBoundaries(dailyChart)
  const dailyFYLabels = getFiscalYearLabels(dailyChart, dailyBoundaries)

  return (
    <div>
      {/* 期間セレクター */}
      <div style={{ display: 'flex', gap: 4, marginBottom: 14, background: C.bg, padding: 3, borderRadius: 8, border: `1px solid ${C.cardBorder}`, width: 'fit-content' }}>
        {PERIOD_OPTIONS.map(o => (
          <button key={o.key} onClick={() => setPeriod(o.key)} style={{
            padding: '5px 14px', border: 'none', borderRadius: 6, cursor: 'pointer',
            fontSize: 12, fontWeight: 600, transition: 'all 0.2s',
            background: period === o.key ? C.accent : 'transparent',
            color: period === o.key ? '#fff' : C.textMuted,
          }}>{o.label}</button>
        ))}
      </div>

      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="現在のフォロワー" value={endFollowers.toLocaleString()} sub={`開始時 ${startFollowers.toLocaleString()}`} accent />
        <KpiCard label="フォロワー純増" value={`+${netGain.toLocaleString()}`} sub={`${filtered.length}日間`} />
        <KpiCard label="日平均純増" value={`${dailyAvg}人`} />
        <KpiCard label="昨日の閲覧数" value={(latest['閲覧数'] || 0).toLocaleString()} />
        <KpiCard label="昨日のインタラクション" value={(latest['インタラクション数'] || 0).toLocaleString()} />
        {latestNonFollowerRate != null && (
          <KpiCard label="フォロワー外リーチ比率" value={`${latestNonFollowerRate}%`}
            sub={latestNonFollowerRate >= 60 ? 'トレンド目安60%超 ✅' : '目安60%'} />
        )}
      </div>

      <SectionTitle>フォロワー推移</SectionTitle>
      <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: '16px 12px 8px' }}>
        <ResponsiveContainer width="100%" height={280}>
          <LineChart data={followerChart} margin={{ top: 20 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={C.cardBorder} vertical={followerBoundaries.length === 0} />
            <XAxis dataKey="idx" type="number" domain={[0, followerChart.length - 1]}
              tickFormatter={i => followerChart[Math.round(i)]?.date || ''}
              tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} axisLine={false}
              domain={['dataMin - 100', 'dataMax + 100']}
              tickFormatter={v => `${(v / 1000).toFixed(1)}K`} />
            <Tooltip content={<ChartTooltip />} />
            {followerFYLabels.map(fl => (
              <ReferenceLine key={fl.label} x={fl.idx} stroke="none"
                label={{ value: fl.label, position: 'top', fontSize: 10, fontWeight: 700, fill: C.textSub }} />
            ))}
            {followerBoundaries.map((b, i) => (
              <ReferenceLine key={`fb-${i}`} x={b.idx}
                stroke={b.type === 'year' ? C.textMuted : C.cardBorder}
                strokeWidth={b.type === 'year' ? 1.5 : 1}
                strokeDasharray={b.type === 'year' ? '' : '3 3'}
                label={<BoundaryDateLabel value={b.dateLabel} />} />
            ))}
            <Line type="monotone" dataKey="followers" name="フォロワー数" stroke={C.accent} strokeWidth={2.5} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      <SectionTitle>フォロワー増減（日次）</SectionTitle>
      <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: '16px 12px 8px' }}>
        <ResponsiveContainer width="100%" height={200}>
          <BarChart data={followerChart} margin={{ top: 20 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={C.cardBorder} vertical={false} />
            <XAxis dataKey="idx" type="number" domain={[0, followerChart.length - 1]}
              tickFormatter={i => followerChart[Math.round(i)]?.date || ''}
              tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} axisLine={false} />
            <Tooltip content={<ChartTooltip />} />
            {followerFYLabels.map(fl => (
              <ReferenceLine key={fl.label} x={fl.idx} stroke="none"
                label={{ value: fl.label, position: 'top', fontSize: 10, fontWeight: 700, fill: C.textSub }} />
            ))}
            {followerBoundaries.map((b, i) => (
              <ReferenceLine key={`fb2-${i}`} x={b.idx}
                stroke={b.type === 'year' ? C.textMuted : C.cardBorder}
                strokeWidth={b.type === 'year' ? 1.5 : 1}
                strokeDasharray={b.type === 'year' ? '' : '3 3'}
                label={<BoundaryDateLabel value={b.dateLabel} />} />
            ))}
            <Bar dataKey="delta" name="増減" radius={[3, 3, 0, 0]}>
              {followerChart.map((d, i) => (
                <rect key={i} fill={d.delta >= 0 ? C.accentLight : C.red} />
              ))}
            </Bar>
          </BarChart>
        </ResponsiveContainer>
      </div>

      <SectionTitle>閲覧数・インタラクション（日次）</SectionTitle>
      <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: '16px 12px 8px' }}>
        <ResponsiveContainer width="100%" height={200}>
          <LineChart data={dailyChart} margin={{ top: 20 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={C.cardBorder} vertical={dailyBoundaries.length === 0} />
            <XAxis dataKey="idx" type="number" domain={[0, dailyChart.length - 1]}
              tickFormatter={i => dailyChart[Math.round(i)]?.date || ''}
              tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} />
            <YAxis tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} axisLine={false} />
            <Tooltip content={<ChartTooltip />} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            {dailyFYLabels.map(fl => (
              <ReferenceLine key={fl.label} x={fl.idx} stroke="none"
                label={{ value: fl.label, position: 'top', fontSize: 10, fontWeight: 700, fill: C.textSub }} />
            ))}
            {dailyBoundaries.map((b, i) => (
              <ReferenceLine key={`db-${i}`} x={b.idx}
                stroke={b.type === 'year' ? C.textMuted : C.cardBorder}
                strokeWidth={b.type === 'year' ? 1.5 : 1}
                strokeDasharray={b.type === 'year' ? '' : '3 3'}
                label={<BoundaryDateLabel value={b.dateLabel} />} />
            ))}
            <Line type="monotone" dataKey="views" name="閲覧数" stroke={C.blue} strokeWidth={2} dot={false} />
            <Line type="monotone" dataKey="interactions" name="インタラクション" stroke={C.accent} strokeWidth={2} dot={false} />
          </LineChart>
        </ResponsiveContainer>
      </div>

      {/* フォロワー外リーチ比率（トレンド判定指標・60%超が目安） */}
      {nonFollowerChart.length > 0 && (
        <>
          <SectionTitle>フォロワー外リーチ比率（日次・60%超で拡散傾向）</SectionTitle>
          <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: '16px 12px 8px' }}>
            <ResponsiveContainer width="100%" height={200}>
              <LineChart data={nonFollowerChart} margin={{ top: 20 }}>
                <CartesianGrid strokeDasharray="3 3" stroke={C.cardBorder} vertical={false} />
                <XAxis dataKey="idx" type="number" domain={[0, nonFollowerChart.length - 1]}
                  tickFormatter={i => nonFollowerChart[Math.round(i)]?.date || ''}
                  tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} />
                <YAxis domain={[0, 100]} tick={{ fontSize: 10, fill: C.textMuted }} tickLine={false} axisLine={false}
                  tickFormatter={v => `${v}%`} />
                <Tooltip content={<ChartTooltip />} />
                <ReferenceLine y={60} stroke={C.accent} strokeDasharray="5 4"
                  label={{ value: 'トレンド目安 60%', position: 'insideTopRight', fontSize: 10, fill: C.accent }} />
                <Line type="monotone" dataKey="nonFollowerRate" name="フォロワー外リーチ比率" stroke={C.blue} strokeWidth={2} dot={false} />
              </LineChart>
            </ResponsiveContainer>
          </div>
        </>
      )}

      {/* フォロワー属性（常に最新データを使用） */}
      {data[data.length - 1]['フォロワー都市TOP5'] && (
        <>
          <SectionTitle>フォロワー属性</SectionTitle>
          <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: 16, fontSize: 12, color: C.textSub, lineHeight: 1.8 }}>
            <div><strong style={{ color: C.text }}>都市TOP5:</strong> {data[data.length - 1]['フォロワー都市TOP5']}</div>
            <div><strong style={{ color: C.text }}>国TOP5:</strong> {data[data.length - 1]['フォロワー国TOP5']}</div>
            <div><strong style={{ color: C.text }}>性別×年齢:</strong> {data[data.length - 1]['フォロワー性別年齢']}</div>
          </div>
        </>
      )}
    </div>
  )
}


// ── タイトル編集コンポーネント ──

const EditableTitle = ({ content, title, onSave }) => {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(title || '')

  const handleSave = () => {
    onSave(content, value)
    setEditing(false)
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Escape') { setValue(title || ''); setEditing(false) }
  }

  if (editing) {
    return (
      <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
        <input
          value={value} onChange={e => setValue(e.target.value)}
          onKeyDown={handleKeyDown} autoFocus
          style={{
            flex: 1, padding: '3px 6px', border: `1px solid ${C.accent}`, borderRadius: 4,
            fontSize: 12, fontFamily: 'inherit', outline: 'none', minWidth: 120,
          }}
          placeholder="タイトルを入力"
        />
        <button onClick={handleSave} style={{
          padding: '2px 8px', border: 'none', borderRadius: 4, background: C.accent,
          color: '#fff', fontSize: 10, cursor: 'pointer', fontWeight: 600, whiteSpace: 'nowrap',
        }}>保存</button>
        <button onClick={() => { setValue(title || ''); setEditing(false) }} style={{
          padding: '2px 8px', border: `1px solid ${C.cardBorder}`, borderRadius: 4,
          background: 'transparent', color: C.textMuted, fontSize: 10, cursor: 'pointer', whiteSpace: 'nowrap',
        }}>✕</button>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }} onClick={() => setEditing(true)}>
      <span style={{
        maxWidth: 180, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap',
        color: title ? C.text : C.textMuted,
      }}>
        {title || content || '—'}
      </span>
      <span style={{ fontSize: 10, color: C.textMuted, flexShrink: 0 }}>✏️</span>
    </div>
  )
}

// ── 編集可能な数値セル ──

const EditableNumber = ({ value, onSave }) => {
  const [editing, setEditing] = useState(false)
  const [input, setInput] = useState(value ?? '')

  const handleSave = () => {
    onSave(Number(input) || 0)
    setEditing(false)
  }

  const handleKeyDown = (e) => {
    if (e.key === 'Enter') handleSave()
    if (e.key === 'Escape') { setInput(value ?? ''); setEditing(false) }
  }

  if (editing) {
    return (
      <div style={{ display: 'flex', gap: 4, alignItems: 'center', justifyContent: 'flex-end' }}>
        <input
          type="number" value={input} onChange={e => setInput(e.target.value)}
          onKeyDown={handleKeyDown} autoFocus
          style={{
            width: 60, padding: '3px 6px', border: `1px solid ${C.accent}`, borderRadius: 4,
            fontSize: 12, fontFamily: 'inherit', outline: 'none', textAlign: 'right',
          }}
        />
        <button onClick={handleSave} style={{
          padding: '2px 8px', border: 'none', borderRadius: 4, background: C.accent,
          color: '#fff', fontSize: 10, cursor: 'pointer', fontWeight: 600, whiteSpace: 'nowrap',
        }}>保存</button>
        <button onClick={() => { setInput(value ?? ''); setEditing(false) }} style={{
          padding: '2px 8px', border: `1px solid ${C.cardBorder}`, borderRadius: 4,
          background: 'transparent', color: C.textMuted, fontSize: 10, cursor: 'pointer', whiteSpace: 'nowrap',
        }}>✕</button>
      </div>
    )
  }

  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 4, justifyContent: 'flex-end', cursor: 'pointer' }} onClick={() => setEditing(true)}>
      <span style={{ color: (value != null && value !== 0 && value !== '') ? C.text : C.textMuted }}>
        {(value != null && value !== '' && value !== 0) ? Number(value).toLocaleString() : '—'}
      </span>
      <span style={{ fontSize: 10, color: C.textMuted, flexShrink: 0 }}>✏️</span>
    </div>
  )
}

// ── タイトル付きデータテーブル ──

const TitledDataTable = ({ headers, rows, titleMap, onSaveTitle, titleColIndex = 1, perPage = 100 }) => {
  const [page, setPage] = useState(1)
  const { sortedRows, sortCol, sortDir, handleSort } = useSortableTable(rows)
  const sortable = headers.map((_, i) => i !== titleColIndex && isSortableColumn(rows, i))

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / perPage))
  const safePage = Math.min(page, totalPages)
  const pageRows = sortedRows.slice((safePage - 1) * perPage, safePage * perPage)

  return (
    <div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              {headers.map((h, i) => (
                <th key={i} onClick={() => sortable[i] && handleSort(i)} style={{
                  textAlign: i === 0 || i === titleColIndex ? 'left' : 'right',
                  padding: '8px 10px', color: sortCol === i ? C.accent : C.textMuted, fontWeight: 600,
                  borderBottom: `2px solid ${C.cardBorder}`, whiteSpace: 'nowrap',
                  cursor: sortable[i] ? 'pointer' : 'default',
                  userSelect: 'none',
                }}>
                  {h}{sortCol === i && <SortIndicator direction={sortDir} />}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, i) => (
              <tr key={i} style={{ borderBottom: `1px solid ${C.cardBorder}` }}>
                {row.map((cell, j) => (
                  <td key={j} style={{
                    textAlign: j === 0 || j === titleColIndex ? 'left' : 'right',
                    padding: '8px 10px', color: j <= titleColIndex ? C.text : C.textSub,
                    fontWeight: j <= titleColIndex ? 600 : 400,
                    maxWidth: j === titleColIndex ? 220 : 'none',
                    overflow: j === titleColIndex ? 'visible' : 'hidden',
                    textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {j === titleColIndex ? (
                      <EditableTitle
                        content={cell.content}
                        title={titleMap[cell.content]}
                        onSave={onSaveTitle}
                      />
                    ) : (
                      typeof cell === 'number' ? cell.toLocaleString() : cell
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination currentPage={safePage} totalPages={totalPages} onPageChange={setPage} />
    </div>
  )
}


// ── 通常投稿タブ ──

function FeedTab({ data, titleMap, onSaveTitle }) {
  if (!data || data.length === 0) return <ErrorMsg message="通常投稿のデータがまだありません" />

  const totalReach = data.reduce((s, d) => s + (d['リーチ'] || 0), 0)
  const totalViews = data.reduce((s, d) => s + (d['閲覧数'] || 0), 0)
  const totalLikes = data.reduce((s, d) => s + (d['いいね'] || 0), 0)
  const totalSaves = data.reduce((s, d) => s + (d['保存数'] || 0), 0)
  const totalFollows = data.reduce((s, d) => s + (d['フォロー数'] || 0), 0)

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="投稿数" value={data.length} accent />
        <KpiCard label="閲覧数合計" value={totalViews.toLocaleString()} />
        <KpiCard label="リーチ合計" value={totalReach.toLocaleString()} />
        <KpiCard label="いいね合計" value={totalLikes.toLocaleString()} />
        <KpiCard label="保存数合計" value={totalSaves.toLocaleString()} />
        <KpiCard label="フォロー獲得" value={totalFollows.toLocaleString()} />
      </div>

      {(() => {
        const feedHeaders = ['投稿日', 'タイトル', 'タイプ', '閲覧数', 'リーチ', 'いいね', '保存', 'シェア', 'フォロー', 'リポスト']
        const feedRows = data.map(d => [
          formatDateLong(d['投稿日']), { content: d['内容'] }, d['メディアタイプ'],
          d['閲覧数'] || 0, d['リーチ'] || 0, d['いいね'] || 0,
          d['保存数'] || 0, d['シェア'] || 0, d['フォロー数'] || 0,
          d['リポスト数'] || 0,
        ])
        return (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <SectionTitle>投稿一覧</SectionTitle>
              <CsvExportPanel headers={feedHeaders} rows={feedRows} filename="通常投稿" titleMap={titleMap} />
            </div>
            <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: 16 }}>
              <TitledDataTable
                headers={feedHeaders}
                rows={feedRows}
                titleMap={titleMap}
                onSaveTitle={onSaveTitle}
              />
            </div>
          </>
        )
      })()}
    </div>
  )
}


// ── リール用データテーブル（フォロワー数編集対応） ──

const ReelsDataTable = ({ data, titleMap, onSaveTitle, onSaveFollowers, perPage = 100 }) => {
  const [page, setPage] = useState(1)
  const headers = ['投稿日', 'タイトル', '閲覧数', 'リーチ', 'いいね', '保存', 'シェア', '平均視聴(秒)', 'フォロワー', 'シェア率(%)', 'いいね率(%)', '保存率(%)', 'スキップ率(%)', 'クロスポスト再生', 'リポスト']
  const followersColIndex = 8
  const titleColIndex = 1

  const rows = data.map(d => [
    formatDateLong(d['投稿日']), { content: d['内容'] },
    d['閲覧数'] || 0, d['リーチ'] || 0, d['いいね'] || 0,
    d['保存数'] || 0, d['シェア'] || 0, +((d['平均視聴時間(秒)'] || 0) / 1000).toFixed(2),
    { mediaId: d['メディアID'], value: d['獲得フォロワー数'] },
    rateOf(d['シェア'], d['リーチ']), rateOf(d['いいね'], d['リーチ']), rateOf(d['保存数'], d['リーチ']),
    d['スキップ率(%)'] || 0, d['クロスポスト再生数'] || 0, d['リポスト数'] || 0,
  ])

  const { sortedRows, sortCol, sortDir, handleSort } = useSortableTable(rows)
  const sortable = headers.map((_, i) => i !== titleColIndex && i !== followersColIndex && isSortableColumn(rows, i))

  const totalPages = Math.max(1, Math.ceil(sortedRows.length / perPage))
  const safePage = Math.min(page, totalPages)
  const pageRows = sortedRows.slice((safePage - 1) * perPage, safePage * perPage)

  return (
    <div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
          <thead>
            <tr>
              {headers.map((h, i) => (
                <th key={i} onClick={() => sortable[i] && handleSort(i)} style={{
                  textAlign: i === 0 || i === titleColIndex ? 'left' : 'right',
                  padding: '8px 10px', color: sortCol === i ? C.accent : C.textMuted, fontWeight: 600,
                  borderBottom: `2px solid ${C.cardBorder}`, whiteSpace: 'nowrap',
                  cursor: sortable[i] ? 'pointer' : 'default', userSelect: 'none',
                }}>
                  {h}{sortCol === i && <SortIndicator direction={sortDir} />}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {pageRows.map((row, i) => (
              <tr key={i} style={{ borderBottom: `1px solid ${C.cardBorder}` }}>
                {row.map((cell, j) => (
                  <td key={j} style={{
                    textAlign: j === 0 || j === titleColIndex ? 'left' : 'right',
                    padding: '8px 10px', color: j <= titleColIndex ? C.text : C.textSub,
                    fontWeight: j <= titleColIndex ? 600 : 400,
                    maxWidth: j === titleColIndex ? 220 : 'none',
                    overflow: j === titleColIndex ? 'visible' : 'hidden',
                    textOverflow: 'ellipsis', whiteSpace: 'nowrap',
                  }}>
                    {j === titleColIndex ? (
                      <EditableTitle content={cell.content} title={titleMap[cell.content]} onSave={onSaveTitle} />
                    ) : j === followersColIndex ? (
                      <EditableNumber value={cell.value} onSave={(val) => onSaveFollowers(cell.mediaId, val)} />
                    ) : (
                      typeof cell === 'number' ? cell.toLocaleString() : cell
                    )}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <Pagination currentPage={safePage} totalPages={totalPages} onPageChange={setPage} />
    </div>
  )
}


// ── リールタブ ──

function ReelsTab({ data, titleMap, onSaveTitle, onSaveFollowers }) {
  if (!data || data.length === 0) return <ErrorMsg message="リールのデータがまだありません" />

  const totalViews = data.reduce((s, d) => s + (d['閲覧数'] || 0), 0)
  const totalReach = data.reduce((s, d) => s + (d['リーチ'] || 0), 0)
  const totalSaves = data.reduce((s, d) => s + (d['保存数'] || 0), 0)
  const totalShares = data.reduce((s, d) => s + (d['シェア'] || 0), 0)
  const totalLikes = data.reduce((s, d) => s + (d['いいね'] || 0), 0)

  // アルゴリズム重要指標: 全リール合算のリーチに対する比率（規模差を正規化した平均率）
  const shareRate = rateOf(totalShares, totalReach)
  const likeRate = rateOf(totalLikes, totalReach)
  const saveRate = rateOf(totalSaves, totalReach)

  const avgWatchTimes = data.filter(d => d['平均視聴時間(秒)'] > 0)
  const overallAvgWatch = avgWatchTimes.length > 0
    ? (avgWatchTimes.reduce((s, d) => s + d['平均視聴時間(秒)'], 0) / avgWatchTimes.length / 1000).toFixed(2)
    : '—'

  const sorted = [...data].sort((a, b) => (b['閲覧数'] || 0) - (a['閲覧数'] || 0))

  // リーチ棒グラフ
  const chartData = sorted.slice(0, 10).map(d => ({
    name: (titleMap[d['内容']] || (d['内容'] || '').substring(0, 15)),
    views: d['閲覧数'] || 0,
    reach: d['リーチ'] || 0,
  }))

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="リール数" value={data.length} accent />
        <KpiCard label="閲覧数合計" value={totalViews.toLocaleString()} />
        <KpiCard label="リーチ合計" value={totalReach.toLocaleString()} />
        <KpiCard label="保存数合計" value={totalSaves.toLocaleString()} />
        <KpiCard label="シェア合計" value={totalShares.toLocaleString()} />
        <KpiCard label="平均視聴時間" value={`${overallAvgWatch}秒`} />
      </div>

      <SectionTitle>アルゴリズム重要指標（リーチ比・高いほど拡散されやすい）</SectionTitle>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="シェア率" value={`${shareRate}%`} accent />
        <KpiCard label="いいね率" value={`${likeRate}%`} />
        <KpiCard label="保存率" value={`${saveRate}%`} />
      </div>

      <SectionTitle>閲覧数・リーチ TOP10</SectionTitle>
      <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: '16px 12px 8px' }}>
        <ResponsiveContainer width="100%" height={300}>
          <BarChart data={chartData} layout="vertical" margin={{ left: 80 }}>
            <CartesianGrid strokeDasharray="3 3" stroke={C.cardBorder} horizontal={false} />
            <XAxis type="number" tick={{ fontSize: 10, fill: C.textMuted }} tickFormatter={v => `${(v / 1000).toFixed(0)}K`} />
            <YAxis type="category" dataKey="name" tick={{ fontSize: 10, fill: C.textSub }} width={80} />
            <Tooltip content={<ChartTooltip />} />
            <Legend wrapperStyle={{ fontSize: 11 }} />
            <Bar dataKey="views" name="閲覧数" fill={C.accentLight} radius={[0, 4, 4, 0]} barSize={14} />
            <Bar dataKey="reach" name="リーチ" fill={C.blue} radius={[0, 4, 4, 0]} barSize={14} />
          </BarChart>
        </ResponsiveContainer>
      </div>

      {(() => {
        const reelsHeaders = ['投稿日', 'タイトル', '閲覧数', 'リーチ', 'いいね', '保存', 'シェア', '平均視聴(秒)', 'フォロワー', 'シェア率(%)', 'いいね率(%)', '保存率(%)', 'スキップ率(%)', 'クロスポスト再生', 'リポスト']
        const reelsRows = data.map(d => [
          formatDateLong(d['投稿日']), { content: d['内容'] },
          d['閲覧数'] || 0, d['リーチ'] || 0, d['いいね'] || 0,
          d['保存数'] || 0, d['シェア'] || 0, +((d['平均視聴時間(秒)'] || 0) / 1000).toFixed(2),
          { mediaId: d['メディアID'], value: d['獲得フォロワー数'] },
          rateOf(d['シェア'], d['リーチ']), rateOf(d['いいね'], d['リーチ']), rateOf(d['保存数'], d['リーチ']),
          d['スキップ率(%)'] || 0, d['クロスポスト再生数'] || 0, d['リポスト数'] || 0,
        ])
        return (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <SectionTitle>リール一覧</SectionTitle>
              <CsvExportPanel headers={reelsHeaders} rows={reelsRows} filename="リール" titleMap={titleMap} />
            </div>
            <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: 16 }}>
              <ReelsDataTable
                data={data}
                titleMap={titleMap}
                onSaveTitle={onSaveTitle}
                onSaveFollowers={onSaveFollowers}
              />
            </div>
          </>
        )
      })()}
    </div>
  )
}


// ── ストーリーズタブ ──

function StoriesTab({ data }) {
  if (!data || data.length === 0) return <ErrorMsg message="ストーリーズのデータがまだありません（24時間以内に公開されたものが対象）" />

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="ストーリー数" value={data.length} accent />
        <KpiCard label="閲覧数合計" value={data.reduce((s, d) => s + (d['閲覧数'] || 0), 0).toLocaleString()} />
        <KpiCard label="リーチ合計" value={data.reduce((s, d) => s + (d['リーチ'] || 0), 0).toLocaleString()} />
      </div>

      {(() => {
        const stHeaders = ['投稿日', '内容', '閲覧数', 'リーチ', 'シェア', 'フォロー', 'ナビゲーション', 'リンククリック']
        const stRows = data.map(d => [
          formatDateLong(d['投稿日']), d['内容'],
          d['閲覧数'] || 0, d['リーチ'] || 0, d['シェア'] || 0,
          d['フォロー数'] || 0, d['ナビゲーション'] || 0,
          d['リンククリック数'] || 0,
        ])
        return (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <SectionTitle>ストーリーズ一覧</SectionTitle>
              <CsvExportPanel headers={stHeaders} rows={stRows} filename="ストーリーズ" />
            </div>
            <div style={{ background: C.card, borderRadius: 12, border: `1px solid ${C.cardBorder}`, padding: 16 }}>
              <DataTable headers={stHeaders} rows={stRows} />
            </div>
          </>
        )
      })()}
    </div>
  )
}


// ── ハッシュタグタブ（UGC紹介候補） ──

const HASHTAG_STATUSES = ['', '候補', '紹介済み', '対象外']
const HASHTAG_STATUS_COLORS = { '候補': C.blue, '紹介済み': C.accent, '対象外': C.textMuted }
const HASHTAG_MEDIA_LABELS = { IMAGE: '静止画', CAROUSEL_ALBUM: 'カルーセル', VIDEO: '動画' }
const HASHTAG_PER_PAGE = 24

const HashtagThumb = ({ row }) => {
  const [failed, setFailed] = useState(false)
  const driveId = row['サムネイルDriveID']
  const src = driveId ? `https://drive.google.com/thumbnail?id=${driveId}&sz=w400` : row['画像URL']
  if (!src || failed) {
    return (
      <div style={{
        aspectRatio: '1 / 1', display: 'flex', alignItems: 'center', justifyContent: 'center',
        background: C.cardBorder, color: C.textMuted, fontSize: 11,
      }}>{row['メディアタイプ'] === 'VIDEO' ? '🎬 動画' : '画像なし'}</div>
    )
  }
  return (
    <img src={src} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setFailed(true)}
      style={{ width: '100%', aspectRatio: '1 / 1', objectFit: 'cover', display: 'block' }} />
  )
}

function HashtagTab({ data, onSaveStatus }) {
  const [sort, setSort] = useState('new')
  const [statusFilter, setStatusFilter] = useState('all')
  const [tagFilter, setTagFilter] = useState('all')
  const [page, setPage] = useState(1)

  if (!data || data.length === 0) {
    return <ErrorMsg message="ハッシュタグのデータがまだありません（GASの設定シート HASHTAGS を設定し、収集を実行してください）" />
  }

  const tags = [...new Set(data.map(d => d['ハッシュタグ']).filter(Boolean))]
  const countBy = (status) => data.filter(d => (d['ステータス'] || '') === status).length

  const filtered = data
    .filter(d => statusFilter === 'all' || (d['ステータス'] || '') === statusFilter)
    .filter(d => tagFilter === 'all' || d['ハッシュタグ'] === tagFilter)
    .sort((a, b) => sort === 'likes'
      ? (Number(b['いいね']) || 0) - (Number(a['いいね']) || 0)
      : (parseDate(b['投稿日時'])?.getTime() || 0) - (parseDate(a['投稿日時'])?.getTime() || 0))

  const totalPages = Math.max(1, Math.ceil(filtered.length / HASHTAG_PER_PAGE))
  const safePage = Math.min(page, totalPages)
  const pageRows = filtered.slice((safePage - 1) * HASHTAG_PER_PAGE, safePage * HASHTAG_PER_PAGE)

  const selectStyle = {
    padding: '6px 10px', border: `1px solid ${C.cardBorder}`, borderRadius: 6,
    background: C.bg, fontSize: 12, color: C.textSub,
  }
  const onFilter = (setter) => (e) => { setter(e.target.value); setPage(1) }

  return (
    <div>
      <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
        <KpiCard label="収集した投稿" value={data.length.toLocaleString()} accent />
        <KpiCard label="未選定" value={countBy('').toLocaleString()} />
        <KpiCard label="候補" value={countBy('候補').toLocaleString()} />
        <KpiCard label="紹介済み" value={countBy('紹介済み').toLocaleString()} />
      </div>

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <SectionTitle>ハッシュタグ投稿（{filtered.length.toLocaleString()}件）</SectionTitle>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          {tags.length > 1 && (
            <select aria-label="ハッシュタグで絞り込み" value={tagFilter} onChange={onFilter(setTagFilter)} style={selectStyle}>
              <option value="all">すべてのタグ</option>
              {tags.map(t => <option key={t} value={t}>#{t}</option>)}
            </select>
          )}
          <select aria-label="ステータスで絞り込み" value={statusFilter} onChange={onFilter(setStatusFilter)} style={selectStyle}>
            <option value="all">すべての状態</option>
            {HASHTAG_STATUSES.map(st => <option key={st} value={st}>{st || '未選定'}</option>)}
          </select>
          <select aria-label="並び順" value={sort} onChange={onFilter(setSort)} style={selectStyle}>
            <option value="new">新着順</option>
            <option value="likes">いいね順</option>
          </select>
        </div>
      </div>

      {filtered.length === 0 ? (
        <div style={{ padding: 32, textAlign: 'center', color: C.textMuted, fontSize: 13 }}>条件に合う投稿がありません</div>
      ) : (
        <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(190px, 1fr))', gap: 12 }}>
          {pageRows.map(row => {
            const status = row['ステータス'] || ''
            return (
              <div key={row['URL'] || row['メディアID']} style={{
                background: C.bg, border: `1px solid ${C.cardBorder}`, borderRadius: 10, overflow: 'hidden',
                borderTop: `3px solid ${HASHTAG_STATUS_COLORS[status] || C.cardBorder}`,
                opacity: status === '対象外' ? 0.55 : 1,
              }}>
                <a href={row['URL']} target="_blank" rel="noopener noreferrer" title="Instagramで開く" style={{ display: 'block', textDecoration: 'none' }}>
                  <HashtagThumb row={row} />
                </a>
                <div style={{ padding: '8px 10px 10px' }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 11, color: C.textMuted }}>
                    <span>{formatDateLong(row['投稿日時'])}</span>
                    <span>{HASHTAG_MEDIA_LABELS[row['メディアタイプ']] || row['メディアタイプ']}</span>
                  </div>
                  <div style={{ fontSize: 12, color: C.textSub, fontWeight: 600, margin: '4px 0' }}>
                    ♥ {(Number(row['いいね']) || 0).toLocaleString()}　💬 {(Number(row['コメント']) || 0).toLocaleString()}
                  </div>
                  <div style={{
                    fontSize: 11, color: C.textSub, lineHeight: 1.5, height: '3em', overflow: 'hidden',
                    display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical',
                  }}>{row['キャプション'] || '（キャプションなし）'}</div>
                  <select aria-label="ステータス" value={status}
                    onChange={(e) => onSaveStatus(row['URL'], e.target.value)}
                    style={{ ...selectStyle, width: '100%', marginTop: 8, fontWeight: 600, color: HASHTAG_STATUS_COLORS[status] || C.textSub }}>
                    {HASHTAG_STATUSES.map(st => <option key={st} value={st}>{st || '未選定'}</option>)}
                  </select>
                </div>
              </div>
            )
          })}
        </div>
      )}
      <Pagination currentPage={safePage} totalPages={totalPages} onPageChange={setPage} />
      <div style={{ marginTop: 12, fontSize: 10, color: C.textMuted }}>
        ※ Instagram APIの仕様上、投稿者のユーザー名は取得できません。画像をクリックして投稿を開いて確認してください。
      </div>
    </div>
  )
}


// ── メインApp ──

export default function App() {
  const [tab, setTab] = useState('account')
  const [data, setData] = useState({})
  const [titleMap, setTitleMap] = useState({})
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(null)
  const [refreshing, setRefreshing] = useState(false)
  const [lastUpdated, setLastUpdated] = useState(null)

  const [stale, setStale] = useState(false)

  const fetchData = useCallback(async () => {
    // 前回のデータがあれば即表示し、最新は裏で取得する
    const cached = loadCache()
    if (cached?.data) {
      setData(cached.data)
      setTitleMap(cached.titleMap || {})
      setLastUpdated(new Date(cached.savedAt))
      setLoading(false)
    } else {
      setLoading(true)
    }
    setRefreshing(true)
    setError(null)
    try {
      // ハッシュタグは別リクエスト（GAS側が未対応・未設定でも他のタブは表示する）
      const [json, hashtagJson] = await Promise.all([
        fetch(`${API_URL}?type=all`).then(r => r.json()),
        fetch(`${API_URL}?type=hashtag`).then(r => r.json()).catch(() => null),
      ])
      if (json.error) throw new Error(json.error)
      const nextData = {
        account: json.account?.data || [],
        feed: json.feed?.data || [],
        reels: json.reels?.data || [],
        stories: json.stories?.data || [],
        hashtag: hashtagJson?.data || [],
      }
      const nextTitles = json.titles?.data || {}
      const now = new Date()
      setData(nextData)
      setTitleMap(nextTitles)
      setLastUpdated(now)
      setStale(false)
      saveCache({ data: nextData, titleMap: nextTitles, savedAt: now.toISOString() })
    } catch (e) {
      if (cached?.data) setStale(true) // 前回のデータは表示したまま、古いことだけ知らせる
      else setError(`データの取得に失敗しました: ${e.message}`)
    } finally {
      setLoading(false)
      setRefreshing(false)
    }
  }, [])

  const handleSaveTitle = useCallback(async (contentKey, title) => {
    let previous
    setTitleMap(prev => { previous = prev[contentKey]; return { ...prev, [contentKey]: title } })
    const ok = await apiWrite({ action: 'setTitle', key: contentKey, title })
    if (!ok) setTitleMap(prev => ({ ...prev, [contentKey]: previous })) // 保存失敗時は元に戻す
  }, [])

  const handleSaveFollowers = useCallback(async (mediaId, value) => {
    const patch = (v) => setData(prev => ({
      ...prev,
      reels: prev.reels.map(r =>
        String(r['メディアID']) === String(mediaId) ? { ...r, '獲得フォロワー数': v } : r
      ),
    }))
    let previous
    setData(prev => {
      previous = prev.reels.find(r => String(r['メディアID']) === String(mediaId))?.['獲得フォロワー数']
      return prev
    })
    patch(value) // ローカル状態を即時更新
    const ok = await apiWrite({ action: 'setReelFollowers', mediaId, value: String(value) })
    if (!ok) patch(previous)
  }, [])

  const handleSaveHashtagStatus = useCallback(async (url, status) => {
    const patch = (v) => setData(prev => ({
      ...prev,
      hashtag: (prev.hashtag || []).map(h => h['URL'] === url ? { ...h, 'ステータス': v } : h),
    }))
    let previous
    setData(prev => {
      previous = (prev.hashtag || []).find(h => h['URL'] === url)?.['ステータス'] || ''
      return prev
    })
    patch(status)
    const ok = await apiWrite({ action: 'setHashtagStatus', url, status })
    if (!ok) patch(previous)
  }, [])

  const handleEditKey = useCallback(() => {
    const entered = window.prompt('編集キーを入力してください（空欄で削除）', getWriteKey())
    if (entered !== null) setWriteKey(entered.trim())
  }, [])

  useEffect(() => { fetchData() }, [fetchData])

  const tabs = [
    { key: 'account', label: 'アカウント概要', icon: '📊' },
    { key: 'feed', label: '通常投稿', icon: '🏔' },
    { key: 'reels', label: 'リール', icon: '🎬' },
    { key: 'stories', label: 'ストーリーズ', icon: '📱' },
    { key: 'hashtag', label: 'ハッシュタグ', icon: '#️⃣' },
  ]

  return (
    <div style={{ maxWidth: 1100, margin: '0 auto', padding: '0 16px 40px' }}>
      {/* ヘッダー */}
      <header style={{ padding: '24px 0 16px', borderBottom: `3px solid ${C.accent}`, marginBottom: 20 }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-end' }}>
          <div>
            <div style={{ fontSize: 11, color: C.accentLight, letterSpacing: 2, fontWeight: 600, marginBottom: 2 }}>
              ASOSTAGRAM INSIGHTS DASHBOARD
            </div>
            <h1 style={{ fontSize: 22, fontWeight: 800, color: C.text }}>
              asostagram インサイトダッシュボード
            </h1>
          </div>
          <div style={{ textAlign: 'right', fontSize: 11, color: C.textMuted }}>
            {lastUpdated && <div>最終取得: {lastUpdated.toLocaleString('ja-JP')}{refreshing && '（更新中…）'}</div>}
            {stale && <div style={{ color: C.red }}>最新データを取得できませんでした。前回のデータを表示しています</div>}
            <button onClick={handleEditKey} style={{
              marginTop: 4, marginRight: 6, padding: '4px 12px', border: `1px solid ${C.cardBorder}`,
              borderRadius: 6, background: C.bg, fontSize: 11, cursor: 'pointer', color: C.textSub,
            }}>🔑 編集キー</button>
            <button onClick={fetchData} disabled={refreshing} style={{
              marginTop: 4, padding: '4px 12px', border: `1px solid ${C.cardBorder}`,
              borderRadius: 6, background: C.bg, fontSize: 11, cursor: refreshing ? 'default' : 'pointer', color: C.textSub,
            }}>↻ 更新</button>
          </div>
        </div>
      </header>

      {/* タブ */}
      <nav style={{ display: 'flex', gap: 4, marginBottom: 20, background: C.bg, padding: 4, borderRadius: 10, border: `1px solid ${C.cardBorder}` }}>
        {tabs.map(t => (
          <button key={t.key} onClick={() => setTab(t.key)} style={{
            flex: 1, padding: '10px 16px', border: 'none', borderRadius: 7, cursor: 'pointer',
            fontSize: 13, fontWeight: 600, transition: 'all 0.2s',
            background: tab === t.key ? C.accent : 'transparent',
            color: tab === t.key ? '#fff' : C.textMuted,
          }}>
            {t.icon} {t.label}
            {data[t.key] && <span style={{
              marginLeft: 6, fontSize: 10, opacity: 0.8,
              background: tab === t.key ? 'rgba(255,255,255,0.2)' : C.accentBg,
              padding: '1px 6px', borderRadius: 10,
              color: tab === t.key ? '#fff' : C.accent,
            }}>{data[t.key].length}</span>}
          </button>
        ))}
      </nav>

      {/* コンテンツ */}
      {loading ? <Loading /> : error ? <ErrorMsg message={error} onRetry={fetchData} /> : (
        <>
          {tab === 'account' && <AccountTab data={data.account} />}
          {tab === 'feed' && <FeedTab data={data.feed} titleMap={titleMap} onSaveTitle={handleSaveTitle} />}
          {tab === 'reels' && <ReelsTab data={data.reels} titleMap={titleMap} onSaveTitle={handleSaveTitle} onSaveFollowers={handleSaveFollowers} />}
          {tab === 'stories' && <StoriesTab data={data.stories} />}
          {tab === 'hashtag' && <HashtagTab data={data.hashtag} onSaveStatus={handleSaveHashtagStatus} />}
        </>
      )}

      {/* フッター */}
      <footer style={{ marginTop: 40, paddingTop: 16, borderTop: `1px solid ${C.cardBorder}`, fontSize: 10, color: C.textMuted, textAlign: 'center' }}>
        asostagram（@asostagram）インサイトダッシュボード ｜ データはInstagram Graph API経由で自動取得
      </footer>
    </div>
  )
}
