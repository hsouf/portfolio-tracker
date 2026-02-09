import { useEffect, useMemo, useState } from 'react'

const STORAGE_KEY = 'portfolio-tracker:assets:v1'

const ASSET_DEFS = [
  { symbol: 'BTC', name: 'Bitcoin' },
  { symbol: 'ETH', name: 'Ethereum' },
  { symbol: 'PAXG', name: 'PAX Gold' },
]

const KRAKEN_BASES = {
  BTC: ['XBT', 'BTC'],
  ETH: ['ETH'],
  PAXG: ['PAXG'],
}

const currencyFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  maximumFractionDigits: 2,
})

const priceFormatter = new Intl.NumberFormat('en-US', {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 8,
})

const timeFormatter = new Intl.DateTimeFormat('en-US', {
  hour: 'numeric',
  minute: '2-digit',
})

const parseNumericInput = (value) => {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  const parsed = Number(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

const formatPrice = (value) => {
  if (value == null) return 'N/A'
  return priceFormatter.format(value)
}

const formatMoney = (value) => {
  if (value == null) return 'N/A'
  return currencyFormatter.format(value)
}

const formatTime = (date) => {
  if (!date) return 'Not fetched yet'
  return timeFormatter.format(date)
}

const sanitizeSymbol = (value) =>
  typeof value === 'string' ? value.trim().toUpperCase() : ''

const sanitizeName = (value, fallback) => {
  if (typeof value === 'string' && value.trim()) return value.trim()
  return fallback
}

const coerceText = (value) => {
  if (typeof value === 'string') return value
  if (value == null) return ''
  return String(value)
}

const buildAsset = (asset, overrides = {}) => ({
  ...asset,
  amount: '',
  useLive: true,
  livePrice: null,
  manualPrice: '',
  source: '',
  lastUpdated: null,
  error: '',
  isCustom: false,
  ...overrides,
})

const readStoredAssets = () => {
  if (typeof window === 'undefined') return []
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch (error) {
    return []
  }
}

const buildInitialAssets = () => {
  const defaults = ASSET_DEFS.map((asset) => buildAsset(asset))
  const stored = readStoredAssets()
  const assetMap = new Map()

  defaults.forEach((asset) => {
    assetMap.set(asset.symbol, asset)
  })

  stored.forEach((storedAsset) => {
    const symbol = sanitizeSymbol(storedAsset?.symbol)
    if (!symbol) return

    const base = assetMap.get(symbol)
    const normalized = {
      amount: coerceText(storedAsset?.amount),
      manualPrice: coerceText(storedAsset?.manualPrice),
      useLive:
        typeof storedAsset?.useLive === 'boolean'
          ? storedAsset.useLive
          : true,
    }

    if (base) {
      assetMap.set(symbol, { ...base, ...normalized })
      return
    }

    assetMap.set(
      symbol,
      buildAsset(
        {
          symbol,
          name: sanitizeName(storedAsset?.name, symbol),
        },
        { ...normalized, isCustom: true },
      ),
    )
  })

  return Array.from(assetMap.values())
}

const fetchCoinbasePrice = async (symbol) => {
  const url = `https://api.coinbase.com/v2/prices/${symbol}-USD/spot`
  const response = await fetch(url)
  if (!response.ok) {
    return { ok: false, error: `Coinbase ${response.status}` }
  }

  const payload = await response.json()
  if (payload?.data?.amount) {
    const price = Number(payload.data.amount)
    if (Number.isFinite(price)) {
      return { ok: true, price, source: 'Coinbase' }
    }
  }

  if (payload?.errors?.length) {
    return { ok: false, error: payload.errors[0]?.message || 'Coinbase error' }
  }

  return { ok: false, error: 'Coinbase price unavailable' }
}

const fetchCoinbasePrices = async (symbols) => {
  const entries = await Promise.all(
    symbols.map(async (symbol) => {
      try {
        const result = await fetchCoinbasePrice(symbol)
        return [symbol, result]
      } catch (error) {
        return [symbol, { ok: false, error: 'Coinbase request failed' }]
      }
    }),
  )

  return Object.fromEntries(entries)
}

const fetchKrakenPrices = async (symbols) => {
  if (!symbols.length) return {}

  let pairData
  try {
    const response = await fetch(
      'https://api.kraken.com/0/public/AssetPairs?info=info',
    )
    if (!response.ok) {
      return Object.fromEntries(
        symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken unavailable' }]),
      )
    }
    pairData = await response.json()
  } catch (error) {
    return Object.fromEntries(
      symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken request failed' }]),
    )
  }

  if (pairData?.error?.length) {
    return Object.fromEntries(
      symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken error' }]),
    )
  }

  const pairEntries = Object.entries(pairData?.result || {})
  const altnameMap = new Map()
  const wsnameMap = new Map()

  for (const [pairId, info] of pairEntries) {
    if (info?.altname) {
      altnameMap.set(info.altname.toUpperCase(), pairId)
    }
    if (info?.wsname) {
      wsnameMap.set(info.wsname.toUpperCase(), pairId)
    }
  }

  const symbolToPair = {}
  const missingSymbols = []

  for (const symbol of symbols) {
    const candidates = KRAKEN_BASES[symbol] || [symbol]
    let pairId = null

    for (const base of candidates) {
      const alt = `${base}USD`.toUpperCase()
      if (altnameMap.has(alt)) {
        pairId = altnameMap.get(alt)
        break
      }

      const ws = `${base}/USD`.toUpperCase()
      if (wsnameMap.has(ws)) {
        pairId = wsnameMap.get(ws)
        break
      }
    }

    if (pairId) {
      symbolToPair[symbol] = pairId
    } else {
      missingSymbols.push(symbol)
    }
  }

  if (!Object.keys(symbolToPair).length) {
    return Object.fromEntries(
      symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken pair not found' }]),
    )
  }

  let tickerData
  const pairList = [...new Set(Object.values(symbolToPair))].join(',')
  try {
    const tickerResponse = await fetch(
      `https://api.kraken.com/0/public/Ticker?pair=${pairList}`,
    )
    if (!tickerResponse.ok) {
      return Object.fromEntries(
        symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken ticker error' }]),
      )
    }
    tickerData = await tickerResponse.json()
  } catch (error) {
    return Object.fromEntries(
      symbols.map((symbol) => [symbol, { ok: false, error: 'Kraken request failed' }]),
    )
  }

  const results = {}

  for (const [symbol, pairId] of Object.entries(symbolToPair)) {
    const ticker = tickerData?.result?.[pairId]
    const price = ticker?.c?.[0]
    const numericPrice = Number(price)
    if (Number.isFinite(numericPrice)) {
      results[symbol] = { ok: true, price: numericPrice, source: 'Kraken' }
    } else {
      results[symbol] = { ok: false, error: 'Kraken price unavailable' }
    }
  }

  for (const symbol of missingSymbols) {
    results[symbol] = { ok: false, error: 'Kraken pair not found' }
  }

  return results
}

export default function App() {
  const [assets, setAssets] = useState(buildInitialAssets)
  const [isFetching, setIsFetching] = useState(false)
  const [lastFetch, setLastFetch] = useState(null)
  const [adminOpen, setAdminOpen] = useState(false)
  const [newSymbol, setNewSymbol] = useState('')
  const [newName, setNewName] = useState('')
  const [adminError, setAdminError] = useState('')

  const portfolioTotal = useMemo(() => {
    return assets.reduce((sum, asset) => {
      const amount = parseNumericInput(asset.amount) || 0
      const price = asset.useLive
        ? asset.livePrice
        : parseNumericInput(asset.manualPrice)

      if (!Number.isFinite(price)) return sum
      return sum + price * amount
    }, 0)
  }, [assets])

  const handleAmountChange = (symbol, value) => {
    setAssets((prev) =>
      prev.map((asset) =>
        asset.symbol === symbol ? { ...asset, amount: value } : asset,
      ),
    )
  }

  const handleManualPriceChange = (symbol, value) => {
    setAssets((prev) =>
      prev.map((asset) =>
        asset.symbol === symbol ? { ...asset, manualPrice: value } : asset,
      ),
    )
  }

  const togglePriceMode = (symbol) => {
    setAssets((prev) =>
      prev.map((asset) => {
        if (asset.symbol !== symbol) return asset
        if (asset.useLive) {
          return {
            ...asset,
            useLive: false,
            manualPrice:
              asset.manualPrice ||
              (asset.livePrice != null ? String(asset.livePrice) : ''),
          }
        }
        return { ...asset, useLive: true }
      }),
    )
  }

  const resetAllToLive = () => {
    setAssets((prev) => prev.map((asset) => ({ ...asset, useLive: true })))
  }

  const persistAssets = (nextAssets) => {
    if (typeof window === 'undefined') return
    try {
      const payload = nextAssets.map((asset) => ({
        symbol: asset.symbol,
        name: asset.name,
        amount: asset.amount,
        manualPrice: asset.manualPrice,
        useLive: asset.useLive,
        isCustom: asset.isCustom,
      }))
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(payload))
    } catch (error) {
      // Ignore persistence errors (storage full, unavailable, etc.)
    }
  }

  const handleAddAsset = (event) => {
    event.preventDefault()
    const symbol = sanitizeSymbol(newSymbol)
    const name = sanitizeName(newName, symbol)

    if (!symbol) {
      setAdminError('Enter a symbol like BTC or SOL.')
      return
    }

    if (!/^[A-Z0-9.-]{2,12}$/.test(symbol)) {
      setAdminError('Symbols can use A-Z, 0-9, dot, and dash only.')
      return
    }

    if (!name) {
      setAdminError('Enter a display name.')
      return
    }

    setAdminError('')
    setAssets((prev) => {
      if (prev.some((asset) => asset.symbol === symbol)) {
        setAdminError('That symbol already exists in your list.')
        return prev
      }
      return [
        ...prev,
        buildAsset({ symbol, name }, { isCustom: true, useLive: true }),
      ]
    })

    setNewSymbol('')
    setNewName('')
  }

  const fetchPrices = async () => {
    setIsFetching(true)
    const symbols = assets.map((asset) => asset.symbol)
    const now = new Date()

    let coinbaseResults = {}
    let krakenResults = {}

    try {
      coinbaseResults = await fetchCoinbasePrices(symbols)
      const missingSymbols = symbols.filter(
        (symbol) => !coinbaseResults[symbol]?.ok,
      )
      if (missingSymbols.length) {
        krakenResults = await fetchKrakenPrices(missingSymbols)
      }
    } catch (error) {
      // If something unexpected happened, keep existing prices.
    }

    setAssets((prev) =>
      prev.map((asset) => {
        const coinbase = coinbaseResults[asset.symbol]
        if (coinbase?.ok) {
          return {
            ...asset,
            livePrice: coinbase.price,
            source: coinbase.source,
            lastUpdated: now,
            error: '',
          }
        }

        const kraken = krakenResults[asset.symbol]
        if (kraken?.ok) {
          return {
            ...asset,
            livePrice: kraken.price,
            source: kraken.source,
            lastUpdated: now,
            error: '',
          }
        }

        if (coinbase?.error || kraken?.error) {
          return {
            ...asset,
            error: coinbase?.error || kraken?.error || 'Price unavailable',
          }
        }

        return asset
      }),
    )

    setLastFetch(now)
    setIsFetching(false)
  }

  useEffect(() => {
    fetchPrices()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    persistAssets(assets)
  }, [assets])

  return (
    <div className="page">
      <header className="hero">
        <div>
          <p className="eyebrow">Portfolio simulator</p>
          <h1>Track and simulate BTC, ETH, and PAXG.</h1>
          <p className="lead">
            Update your amounts, switch between live and manual pricing, and
            compare totals instantly. Live prices use public endpoints from
            Coinbase with Kraken fallback. No API key required.
          </p>
        </div>
        <div className="stats">
          <div>
            <span className="label">Portfolio total</span>
            <span className="value">{formatMoney(portfolioTotal)}</span>
          </div>
          <div>
            <span className="label">Last fetch</span>
            <span className="value">{formatTime(lastFetch)}</span>
          </div>
        </div>
      </header>

      <section className="panel">
        <div className="panel-header">
          <div>
            <h2>Assets</h2>
            <p>
              Enter your holdings, simulate new prices, or refresh the latest
              quotes in USD.
            </p>
          </div>
          <div className="actions">
            <button className="button" onClick={fetchPrices} disabled={isFetching}>
              {isFetching ? 'Fetching prices...' : 'Fetch latest prices'}
            </button>
            <button className="button ghost" onClick={resetAllToLive}>
              Reset all to live
            </button>
            <button
              className="button ghost"
              onClick={() => setAdminOpen((prev) => !prev)}
            >
              {adminOpen ? 'Close admin' : 'Admin: add assets'}
            </button>
          </div>
        </div>

        <div className="table-wrap">
          <table>
            <thead>
              <tr>
                <th>Asset</th>
                <th>Amount</th>
                <th>Price (USD)</th>
                <th>Total value</th>
                <th>Mode</th>
              </tr>
            </thead>
            <tbody>
              {assets.map((asset) => {
                const amount = parseNumericInput(asset.amount) || 0
                const price = asset.useLive
                  ? asset.livePrice
                  : parseNumericInput(asset.manualPrice)
                const total =
                  Number.isFinite(price) && Number.isFinite(amount)
                    ? price * amount
                    : null

                return (
                  <tr key={asset.symbol}>
                    <td>
                      <div className="asset-id">
                        <span className="symbol">{asset.symbol}</span>
                        <span className="name">{asset.name}</span>
                        {asset.isCustom ? (
                          <span className="badge custom">Custom</span>
                        ) : null}
                      </div>
                    </td>
                    <td>
                      <input
                        type="number"
                        inputMode="decimal"
                        step="any"
                        value={asset.amount}
                        onChange={(event) =>
                          handleAmountChange(asset.symbol, event.target.value)
                        }
                        placeholder="0"
                        aria-label={`${asset.symbol} amount`}
                      />
                    </td>
                    <td>
                      {asset.useLive ? (
                        <div className="price-stack">
                          <div className="price-line">
                            <span className="price">
                              {formatPrice(asset.livePrice)}
                            </span>
                            <span className="badge live">Live</span>
                          </div>
                          <div className="meta">
                            <span>
                              {asset.source ? `Source: ${asset.source}` : 'Waiting for source'}
                            </span>
                            <span>
                              {asset.lastUpdated
                                ? `Updated ${formatTime(asset.lastUpdated)}`
                                : 'Not updated'}
                            </span>
                          </div>
                          {asset.error ? (
                            <div className="error">{asset.error}</div>
                          ) : null}
                        </div>
                      ) : (
                        <div className="price-stack">
                          <input
                            type="number"
                            inputMode="decimal"
                            step="any"
                            value={asset.manualPrice}
                            onChange={(event) =>
                              handleManualPriceChange(
                                asset.symbol,
                                event.target.value,
                              )
                            }
                            placeholder="Enter price"
                            aria-label={`${asset.symbol} manual price`}
                          />
                          <div className="meta">
                            <span>Simulated price</span>
                            <span>{asset.livePrice != null ? `Live: ${formatPrice(asset.livePrice)}` : 'Live: N/A'}</span>
                          </div>
                        </div>
                      )}
                    </td>
                    <td>
                      <div className="total">
                        {total != null ? formatMoney(total) : 'N/A'}
                      </div>
                    </td>
                    <td>
                      <button
                        className="button secondary"
                        onClick={() => togglePriceMode(asset.symbol)}
                      >
                        {asset.useLive ? 'Simulate' : 'Use live'}
                      </button>
                    </td>
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>

        <div className="footer-row">
          <div>
            <span className="label">Portfolio total</span>
            <span className="value">{formatMoney(portfolioTotal)}</span>
          </div>
          <div>
            <span className="label">Last fetch</span>
            <span className="value">{formatTime(lastFetch)}</span>
          </div>
        </div>

        {adminOpen ? (
          <section className="admin">
            <div>
              <h3>Admin: add assets</h3>
              <p>
                Assets are stored locally in your browser, so your list persists
                between visits.
              </p>
            </div>
            <form className="admin-form" onSubmit={handleAddAsset}>
              <label>
                <span>Symbol</span>
                <input
                  type="text"
                  value={newSymbol}
                  onChange={(event) => setNewSymbol(event.target.value)}
                  placeholder="e.g. SOL"
                  aria-label="Asset symbol"
                />
              </label>
              <label>
                <span>Name</span>
                <input
                  type="text"
                  value={newName}
                  onChange={(event) => setNewName(event.target.value)}
                  placeholder="Solana"
                  aria-label="Asset name"
                />
              </label>
              <button className="button" type="submit">
                Add asset
              </button>
            </form>
            {adminError ? <div className="error">{adminError}</div> : null}
          </section>
        ) : null}
      </section>
    </div>
  )
}
