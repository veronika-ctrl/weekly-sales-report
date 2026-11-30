import {
  describeApiFetchFailure,
  describeHttpError,
  isTransientApiError,
  withApiCredentials,
} from './api-fetch'

export { describeApiFetchFailure, describeHttpError, isTransientApiError } from './api-fetch'

/** Default when NEXT_PUBLIC_API_URL is unset (avoids IPv6 `localhost` quirks vs uvicorn on 127.0.0.1). */
const DEFAULT_LOCAL_API = 'http://127.0.0.1:8000'

/** Resolved API origin: explicit env wins, else local default. */
export function getApiBaseUrl(): string {
  if (typeof process === 'undefined') return DEFAULT_LOCAL_API
  const explicit = String(process.env.NEXT_PUBLIC_API_URL || '').trim()
  if (explicit === 'same-origin' || explicit === '/') return ''
  return explicit || DEFAULT_LOCAL_API
}

const API_BASE_URL = getApiBaseUrl()

/** Table 1 / Qlik path can read very large exports; 2+ min is common on first request. */
const HEAVY_METRICS_TIMEOUT_MS = 600_000
/** Short calls (periods, health-style). */
const LIGHT_REQUEST_TIMEOUT_MS = 60_000

async function fetchWithTimeout(
  input: string,
  init?: RequestInit,
  timeoutMs: number = LIGHT_REQUEST_TIMEOUT_MS,
): Promise<Response> {
  const controller = new AbortController()
  const id = setTimeout(() => controller.abort(), timeoutMs)
  try {
    return await fetch(input, withApiCredentials({ ...init, signal: controller.signal }))
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error(
        `Request timed out after ${timeoutMs / 1000}s (${API_BASE_URL}). ` +
          'If nothing is listening, start: venv/bin/python -m uvicorn weekly_report.api.routes:app --reload --host 0.0.0.0 --port 8000. ' +
          'If the API is running, large Excel/Qlik exports can take several minutes—check the server terminal for progress.',
      )
    }
    throw new Error(describeApiFetchFailure(e, { timeoutMs }))
  } finally {
    clearTimeout(id)
  }
}

async function fetchJsonWithTimeout<T>(url: string, timeoutMs: number, endpoint: string): Promise<T> {
  try {
    const response = await fetchWithTimeout(url, undefined, timeoutMs)
    if (!response.ok) {
      const t = await response.text()
      throw new Error(describeHttpError(response.status, t))
    }
    return response.json() as Promise<T>
  } catch (e: unknown) {
    throw new Error(describeApiFetchFailure(e, { endpoint, timeoutMs }))
  }
}

/** Render 502 / Failed to fetch / timeout: ping health and retry. Do not re-upload. */
const TRANSIENT_RETRY_WINDOW_MS = 90_000
const HEALTH_PING_TIMEOUT_MS = 15_000
const TRANSIENT_RETRY_PAUSE_MS = 4_000

async function fetchJsonWithHealthRetry<T>(
  url: string,
  timeoutMs: number,
  endpoint: string,
  retryWindowMs: number = TRANSIENT_RETRY_WINDOW_MS,
): Promise<T> {
  const deadline = Date.now() + retryWindowMs
  let lastError: unknown
  while (true) {
    try {
      return await fetchJsonWithTimeout<T>(url, timeoutMs, endpoint)
    } catch (err) {
      lastError = err
      const message = err instanceof Error ? err.message : String(err)
      if (!isTransientApiError(message)) throw err
      const remaining = deadline - Date.now()
      if (remaining <= 0) break
      try {
        await fetchWithTimeout(`${API_BASE_URL}/api/health`, undefined, HEALTH_PING_TIMEOUT_MS)
      } catch {
        /* API may still be waking after a deploy or Qlik OOM restart */
      }
      await new Promise((resolve) => setTimeout(resolve, Math.min(TRANSIENT_RETRY_PAUSE_MS, remaining)))
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`Failed to load ${endpoint}`)
}

/**
 * When true, the app may call the Python API (uploads, metrics, file metadata).
 * - Production: only if NEXT_PUBLIC_API_URL is set (Supabase-only deploys stay off).
 * - Development: true even without env, using getApiBaseUrl() → local default.
 */
export const hasBackend = Boolean(
  typeof process !== 'undefined' &&
    (Boolean(String(process.env.NEXT_PUBLIC_API_URL || '').trim()) || process.env.NODE_ENV === 'development')
)

import { getPeriodsFromBaseWeek } from './periods'

type CacheEntry = { expiresAt: number; value: unknown }
const responseCache = new Map<string, CacheEntry>()
const inFlightCache = new Map<string, Promise<unknown>>()
const FAST_TTL_MS = 45_000

async function withShortCache<T>(key: string, loader: () => Promise<T>, ttlMs: number = FAST_TTL_MS): Promise<T> {
  const now = Date.now()
  const hit = responseCache.get(key)
  if (hit && hit.expiresAt > now) return hit.value as T

  const inFlight = inFlightCache.get(key)
  if (inFlight) return inFlight as Promise<T>

  const p = loader()
    .then((value) => {
      responseCache.set(key, { expiresAt: Date.now() + ttlMs, value })
      return value
    })
    .finally(() => {
      inFlightCache.delete(key)
    })
  inFlightCache.set(key, p as Promise<unknown>)
  return p
}

export interface PeriodsResponse {
  actual: string
  last_week: string
  last_year: string
  year_2023: string
  date_ranges: Record<string, {
    start: string
    end: string
    display: string
  }>
  ytd_periods: Record<string, {
    start: string
    end: string
  }>
}

export interface MetricsResponse {
  periods: Record<string, Record<string, number>>
}

export interface MetricsMtdResponse {
  periods: Record<string, Record<string, number>>
  date_ranges: Record<string, { start: string; end: string; display: string }>
}

export interface MarketsResponse {
  markets: Array<{
    country: string
    weeks: Record<string, number>
    average: number
  }>
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface MarketNetPeriodBlock {
  actual: number
  last_year: number
  budget: number | null
  yoy_pct: number | null
  vs_budget: number | null
}

export interface TopMarketsNetMtdResponse {
  markets: Array<{
    country: string
    week: MarketNetPeriodBlock
    month: MarketNetPeriodBlock
    ytd: MarketNetPeriodBlock
  }>
  period_info: Record<string, string>
  date_ranges: Record<string, Record<string, string>>
  /** file_per_market when budget CSV has Market; else mix_allocation */
  budget_source?: string | null
  /** How Week / Month / YTD group and per-market budgets were derived */
  budget_explanation?: string[] | null
}

export interface OnlineKPIsResponse {
  kpis: Array<{
    week: string
    aov_new_customer: number
    aov_returning_customer: number
    cos: number
    marketing_spend: number
    net_revenue?: number
    /** Online gross revenue (Qlik); optional extra KPI field. */
    gross_revenue?: number
    /** Sum of Net Revenue for online + New customers; aMER on Audience Total = this ÷ marketing_spend. */
    new_customers_net_revenue?: number
    conversion_rate: number
    new_customers: number
    returning_customers: number
    sessions: number
    new_customer_cac: number
    total_orders: number
    return_rate_pct?: number
    return_rate_new_pct?: number
    return_rate_returning_pct?: number
    last_year: {
      week: string
      aov_new_customer: number
      aov_returning_customer: number
      cos: number
      marketing_spend: number
      net_revenue?: number
      gross_revenue?: number
      new_customers_net_revenue?: number
      conversion_rate: number
      new_customers: number
      returning_customers: number
      sessions: number
      new_customer_cac: number
      total_orders: number
      return_rate_pct?: number
      return_rate_new_pct?: number
      return_rate_returning_pct?: number
    } | null
  }>
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ContributionData {
  week: string
  gross_revenue_new: number
  gross_revenue_returning: number
  contribution_new: number
  contribution_returning: number
  contribution_total: number
  last_year: {
    week: string
    gross_revenue_new: number
    gross_revenue_returning: number
    contribution_new: number
    contribution_returning: number
    contribution_total: number
  } | null
}

export interface ContributionResponse {
  contributions: ContributionData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface GenderSalesData {
  week: string
  men_unisex_sales: number
  women_sales: number
  total_sales: number
  last_year: {
    week: string
    men_unisex_sales: number
    women_sales: number
    total_sales: number
  } | null
}

export interface GenderSalesResponse {
  gender_sales: GenderSalesData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface MenCategorySalesData {
  week: string
  categories: Record<string, number>
  last_year: {
    week: string
    categories: Record<string, number>
  } | null
}

export interface MenCategorySalesResponse {
  men_category_sales: MenCategorySalesData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface WomenCategorySalesData {
  week: string
  categories: Record<string, number>
  last_year: {
    week: string
    categories: Record<string, number>
  } | null
}

export interface WomenCategorySalesResponse {
  women_category_sales: WomenCategorySalesData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface CategorySalesData {
  week: string
  categories: Record<string, number>
  last_year: {
    week: string
    categories: Record<string, number>
  } | null
}

export interface CategorySalesResponse {
  category_sales: CategorySalesData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface GeneratePDFResponse {
  success: boolean
  file_path: string
  download_url: string
}

export async function generatePDF(baseWeek: string, periods: string[]): Promise<GeneratePDFResponse> {
  const response = await fetch(`${API_BASE_URL}/api/generate/pdf`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ base_week: baseWeek, periods }),
  })
  if (!response.ok) {
    const text = await response.text()
    throw new Error(text || `Failed to generate PDF: ${response.statusText}`)
  }
  return response.json()
}

export function getDownloadUrl(filename: string): string {
  return `${API_BASE_URL}/api/download/${encodeURIComponent(filename)}`
}

export async function getPeriods(baseWeek: string): Promise<PeriodsResponse> {
  if (!hasBackend) {
    return getPeriodsFromBaseWeek(baseWeek) as PeriodsResponse
  }
  const response = await fetchWithTimeout(`${API_BASE_URL}/api/periods?base_week=${baseWeek}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch periods: ${response.statusText}`)
  }
  return response.json()
}

export async function getTable1Metrics(baseWeek: string, periods: string[], includeYtd: boolean = true): Promise<MetricsResponse> {
  const periodsParam = periods.join(',')
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/metrics/table1?base_week=${baseWeek}&periods=${periodsParam}&include_ytd=${includeYtd}`,
    undefined,
    HEAVY_METRICS_TIMEOUT_MS,
  )
  if (!response.ok) {
    const errBody = await response.json().catch(() => ({}))
    const detail = typeof errBody?.detail === 'string' ? errBody.detail : response.statusText
    throw new Error(detail)
  }
  return response.json()
}

export async function getTable1Mtd(baseWeek: string): Promise<MetricsMtdResponse> {
  const key = `table1-mtd:${baseWeek}`
  const endpoint = `/api/metrics/table1-mtd?base_week=${encodeURIComponent(baseWeek)}`
  return withShortCache(key, () =>
    fetchJsonWithTimeout<MetricsMtdResponse>(
      `${API_BASE_URL}${endpoint}`,
      HEAVY_METRICS_TIMEOUT_MS,
      '/api/metrics/table1-mtd',
    ),
  )
}

export async function getTopMarkets(
  baseWeek: string,
  numWeeks: number = 8,
  recalculate: boolean = false
): Promise<MarketsResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    num_weeks: String(numWeeks),
    ...(recalculate && { recalculate: 'true' }),
  })
  return fetchJsonWithHealthRetry<MarketsResponse>(
    `${API_BASE_URL}/api/markets/top?${params}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/markets/top',
  )
}

export async function getTopMarketsNetMtd(
  baseWeek: string,
  numWeeks: number = 8
): Promise<TopMarketsNetMtdResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    num_weeks: String(numWeeks),
  })
  return fetchJsonWithHealthRetry<TopMarketsNetMtdResponse>(
    `${API_BASE_URL}/api/markets/top-net-mtd?${params}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/markets/top-net-mtd',
  )
}

export async function getOnlineKPIs(
  baseWeek: string,
  numWeeks: number = 8,
  country?: string
): Promise<OnlineKPIsResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    num_weeks: String(numWeeks),
  })
  if (country) params.set('country', country)
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/online-kpis?${params.toString()}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/online-kpis',
  )
}

export async function getContribution(baseWeek: string, numWeeks: number = 8): Promise<ContributionResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/contribution?base_week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/contribution',
  )
}

export async function getGenderSales(baseWeek: string, numWeeks: number = 8): Promise<GenderSalesResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/gender-sales?base_week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/gender-sales',
  )
}

export async function getMenCategorySales(baseWeek: string, numWeeks: number = 8): Promise<MenCategorySalesResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/men-category-sales?base_week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/men-category-sales',
  )
}

export async function getWomenCategorySales(baseWeek: string, numWeeks: number = 8): Promise<WomenCategorySalesResponse> {
  const url = `${API_BASE_URL}/api/women-category-sales?base_week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`
  // The live Qlik file is a large Excel export. The first request after a
  // restart can lose the connection while the API finishes and saves the
  // result. Stay on the loading state and retry until that save answers.
  const deadline = Date.now() + 180_000
  let lastError: unknown
  while (Date.now() < deadline) {
    try {
      return await fetchJsonWithTimeout(url, 90_000, '/api/women-category-sales')
    } catch (err) {
      lastError = err
      const message = err instanceof Error ? err.message : String(err)
      if (!/failed to fetch|could not reach|networkerror|network request failed|load failed|timed out/i.test(message)) {
        throw err
      }
      await new Promise((resolve) => setTimeout(resolve, 2000))
    }
  }
  throw lastError instanceof Error ? lastError : new Error('Failed to load women category sales')
}

export interface MonthlyTrendPoint {
  month: string
  label: string
  start: string
  end: string
  gross_revenue: number
  sales_qty: number
  last_year_gross_revenue: number
  last_year_sales_qty: number
  yoy_pct: number | null
}

export interface MonthlyProductRow {
  rank: number
  gender: string
  category: string
  product: string
  color: string
  gross_revenue: number
  sales_qty: number
  last_year_gross_revenue: number
  last_year_sales_qty: number
  yoy_pct: number | null
  sob: number
}

export interface MonthlyTotals {
  gross_revenue: number
  sales_qty: number
  sob: number
  last_year_gross_revenue: number
  last_year_sales_qty: number
  yoy_pct: number | null
}

export interface WomenMonthlyResponse {
  base_week: string
  focus_month: string
  focus_label: string
  focus_start: string
  focus_end: string
  note: string
  headline: {
    gross_revenue: number
    sales_qty: number
    last_year_gross_revenue: number
    last_year_sales_qty: number
    yoy_pct: number | null
    online_share_pct: number
    online_gross_revenue: number
  }
  trend: MonthlyTrendPoint[]
  categories: Array<{
    category: string
    gross_revenue: number
    sales_qty: number
    last_year_gross_revenue: number
    last_year_sales_qty: number
    yoy_pct: number | null
    share_pct: number
  }>
  top_products: MonthlyProductRow[]
  top_total: MonthlyTotals
  grand_total: MonthlyTotals
}

export interface TopProductsMonthlyResponse {
  base_week: string
  gender_filter: 'men' | 'women' | string
  focus_month: string
  focus_label: string
  focus_start: string
  focus_end: string
  note: string
  trend: MonthlyTrendPoint[]
  products: MonthlyProductRow[]
  top_total: MonthlyTotals
  grand_total: MonthlyTotals
}

export async function getWomenMonthly(baseWeek: string, months: number = 13, topN: number = 15): Promise<WomenMonthlyResponse> {
  return fetchJsonWithHealthRetry(
    `${API_BASE_URL}/api/women-monthly?base_week=${encodeURIComponent(baseWeek)}&months=${months}&top_n=${topN}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/women-monthly',
  )
}

export async function getCategorySales(baseWeek: string, numWeeks: number = 8): Promise<CategorySalesResponse> {
  const response = await fetch(`${API_BASE_URL}/api/category-sales?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Category Sales data: ${response.statusText}`)
  }
  return response.json()
}

export interface ProductData {
  rank: number
  gender: string
  category: string
  product: string
  color: string
  gross_revenue: number
  sales_qty: number
}

export interface TopProductsData {
  week: string
  products: ProductData[]
  top_total: {
    gross_revenue: number
    sales_qty: number
    sob: number
  }
  grand_total: {
    gross_revenue: number
    sales_qty: number
    sob: number
  }
}

export interface TopProductsResponse {
  top_products: TopProductsData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface SessionsPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface SessionsPerCountryResponse {
  sessions_per_country: SessionsPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ConversionPerCountryData {
  week: string
  countries: Record<string, {
    conversion_rate: number
    orders: number
    sessions: number
  }>
  last_year?: {
    week: string
    countries: Record<string, {
      conversion_rate: number
      orders: number
      sessions: number
    }>
  } | null
}

export interface ConversionPerCountryResponse {
  conversion_per_country: ConversionPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface NewCustomersPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface NewCustomersPerCountryResponse {
  new_customers_per_country: NewCustomersPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ReturningCustomersPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface ReturningCustomersPerCountryResponse {
  returning_customers_per_country: ReturningCustomersPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface AOVNewCustomersPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface AOVNewCustomersPerCountryResponse {
  aov_new_customers_per_country: AOVNewCustomersPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface AOVReturningCustomersPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface AOVReturningCustomersPerCountryResponse {
  aov_returning_customers_per_country: AOVReturningCustomersPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface MarketingSpendPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface MarketingSpendPerCountryResponse {
  marketing_spend_per_country: MarketingSpendPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface nCACPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface nCACPerCountryResponse {
  ncac_per_country: nCACPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ContributionNewPerCountryData {
  week: string
  countries: Record<string, number>
  last_year?: {
    week: string
    countries: Record<string, number>
  } | null
}

export interface ContributionNewPerCountryResponse {
  contribution_new_per_country: ContributionNewPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ContributionNewTotalPerCountryResponse {
  contribution_new_total_per_country: ContributionNewPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ContributionReturningPerCountryResponse {
  contribution_returning_per_country: ContributionNewPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface ContributionReturningTotalPerCountryResponse {
  contribution_returning_total_per_country: ContributionNewPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

export interface TotalContributionPerCountryResponse {
  total_contribution_per_country: ContributionNewPerCountryData[]
  period_info: {
    latest_week: string
    latest_dates: string
  }
}

/** Budget general: aggregated by month (same shape as /api/budget-general). */
export interface BudgetGeneralResponse {
  week: string
  months: string[]
  metrics: string[]
  table: Record<string, Record<string, number>>
  totals: Record<string, number>
  ytd_totals: Record<string, number>
  customer_by_metric?: Record<string, string>
  display_name_by_metric?: Record<string, string>
  error?: string
}

/** Actuals general: same shape as budget-general when implemented. */
export interface ActualsGeneralResponse {
  week?: string
  months?: string[]
  metrics?: string[]
  table?: Record<string, Record<string, number>>
  totals?: Record<string, number>
  ytd_totals?: Record<string, number>
  error?: string
}

export interface CustomerQualityScorecardResponse {
  window_days: number
  baseline_months: number
  latest: any | null
  baseline: Record<string, any>
  trend: any[]
  meta?: Record<string, any>
  diagnostics?: Record<string, any>
}

export interface CustomerQualityDiscountDepthResponse {
  window_days: number
  buckets: Array<{
    bucket: string
    customers: number
    repeat_rate: number
    net_sales_per_customer: number
    full_price_revenue_share: number | null
    discount_cost_rate: number | null
  }>
  meta?: Record<string, any>
}

export interface CustomerQualitySegmentsResponse {
  window_days: number
  segments: Array<Record<string, any>>
  value_metric: string
  meta?: Record<string, any>
}

export interface CustomerQualityPathwaysResponse {
  window_days: number
  trend: Array<Record<string, any>>
  baseline: Record<string, any>
  meta?: Record<string, any>
}

export async function getTopProducts(baseWeek: string, numWeeks: number = 1, topN: number = 30, customerType: 'new' | 'returning' = 'new'): Promise<TopProductsResponse> {
  const response = await fetch(`${API_BASE_URL}/api/top-products?base_week=${baseWeek}&num_weeks=${numWeeks}&top_n=${topN}&customer_type=${customerType}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Top Products data: ${response.statusText}`)
  }
  return response.json()
}

export async function getTopProductsByGender(baseWeek: string, numWeeks: number = 1, topN: number = 30, genderFilter: 'men' | 'women' = 'men'): Promise<TopProductsResponse> {
  const key = `top-products-gender:${baseWeek}:${numWeeks}:${topN}:${genderFilter}`
  return withShortCache(key, async () => {
    const response = await fetch(`${API_BASE_URL}/api/top-products-gender?base_week=${baseWeek}&num_weeks=${numWeeks}&top_n=${topN}&gender_filter=${genderFilter}`)
    if (!response.ok) {
      throw new Error(`Failed to fetch Top Products by Gender data: ${response.statusText}`)
    }
    return response.json()
  })
}

export async function getTopProductsMonthly(
  baseWeek: string,
  genderFilter: 'men' | 'women' = 'men',
  months: number = 13,
  topN: number = 30,
): Promise<TopProductsMonthlyResponse> {
  return fetchJsonWithHealthRetry(
    `${API_BASE_URL}/api/top-products-monthly?base_week=${encodeURIComponent(baseWeek)}&gender_filter=${genderFilter}&months=${months}&top_n=${topN}`,
    HEAVY_METRICS_TIMEOUT_MS,
    '/api/top-products-monthly',
  )
}

export async function getSessionsPerCountry(baseWeek: string, numWeeks: number = 8): Promise<SessionsPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/sessions-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Sessions per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getConversionPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ConversionPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/conversion-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Conversion per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getNewCustomersPerCountry(baseWeek: string, numWeeks: number = 8): Promise<NewCustomersPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/new-customers-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch New Customers per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getReturningCustomersPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ReturningCustomersPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/returning-customers-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Returning Customers per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getAOVNewCustomersPerCountry(baseWeek: string, numWeeks: number = 8): Promise<AOVNewCustomersPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/aov-new-customers-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch AOV New Customers per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getAOVReturningCustomersPerCountry(baseWeek: string, numWeeks: number = 8): Promise<AOVReturningCustomersPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/aov-returning-customers-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch AOV Returning Customers per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getMarketingSpendPerCountry(baseWeek: string, numWeeks: number = 8): Promise<MarketingSpendPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/marketing-spend-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Marketing Spend per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getNCACPerCountry(baseWeek: string, numWeeks: number = 8): Promise<nCACPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/ncac-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch nCAC per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getContributionNewPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ContributionNewPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/contribution-new-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Contribution New per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getContributionNewTotalPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ContributionNewTotalPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/contribution-new-total-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Contribution New Total per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getContributionReturningPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ContributionReturningPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/contribution-returning-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Contribution Returning per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getContributionReturningTotalPerCountry(baseWeek: string, numWeeks: number = 8): Promise<ContributionReturningTotalPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/contribution-returning-total-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Contribution Returning Total per Country data: ${response.statusText}`)
  }
  return response.json()
}

export async function getTotalContributionPerCountry(baseWeek: string, numWeeks: number = 8): Promise<TotalContributionPerCountryResponse> {
  const response = await fetch(`${API_BASE_URL}/api/total-contribution-per-country?base_week=${baseWeek}&num_weeks=${numWeeks}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Total Contribution per Country data: ${response.statusText}`)
  }
  return response.json()
}

export interface BatchMetricsResponse {
  periods: PeriodsResponse
  metrics: MetricsResponse
  markets: MarketsResponse
  kpis: OnlineKPIsResponse
  contribution: ContributionResponse
  gender_sales: GenderSalesResponse
  men_category_sales: MenCategorySalesResponse
  women_category_sales: WomenCategorySalesResponse
  category_sales: any
  products_new: any
  products_gender: any
  sessions_per_country: SessionsPerCountryResponse
  conversion_per_country: ConversionPerCountryResponse
  new_customers_per_country: NewCustomersPerCountryResponse
  returning_customers_per_country: ReturningCustomersPerCountryResponse
  aov_new_customers_per_country: AOVNewCustomersPerCountryResponse
  aov_returning_customers_per_country: AOVReturningCustomersPerCountryResponse
  marketing_spend_per_country: MarketingSpendPerCountryResponse
  ncac_per_country: nCACPerCountryResponse
  contribution_new_per_country: ContributionNewPerCountryResponse
  contribution_new_total_per_country: ContributionNewTotalPerCountryResponse
  contribution_returning_per_country: ContributionReturningPerCountryResponse
  contribution_returning_total_per_country: ContributionReturningTotalPerCountryResponse
  total_contribution_per_country: TotalContributionPerCountryResponse
}

/** Batch compute can be slow; without a timeout the UI sits at ~5% forever if the API is down. */
/** Same order of magnitude as Table 1: batch recomputes all metrics from raw files. */
const BATCH_METRICS_TIMEOUT_MS = 600_000

export type UploadWeeksInfo = {
  weeks: string[]
  qlikWeeks: string[]
  latestQlikWeek: string | null
}

export async function getUploadWeeksInfo(): Promise<UploadWeeksInfo> {
  const empty: UploadWeeksInfo = { weeks: [], qlikWeeks: [], latestQlikWeek: null }
  if (!hasBackend) return empty
  try {
    const response = await fetchWithTimeout(`${API_BASE_URL}/api/weeks-with-uploads`)
    if (!response.ok) return empty
    const body = (await response.json()) as {
      weeks?: string[]
      qlik_weeks?: string[]
      latest_qlik_week?: string | null
    }
    const weeks = Array.isArray(body.weeks) ? body.weeks.filter((w) => typeof w === 'string') : []
    const qlikWeeks = Array.isArray(body.qlik_weeks)
      ? body.qlik_weeks.filter((w) => typeof w === 'string')
      : weeks
    return {
      weeks,
      qlikWeeks,
      latestQlikWeek: body.latest_qlik_week || qlikWeeks[0] || weeks[0] || null,
    }
  } catch {
    return empty
  }
}

export async function getWeeksWithUploads(): Promise<string[]> {
  const info = await getUploadWeeksInfo()
  return info.weeks
}

export type DiskUsageFile = {
  path: string
  bytes: number
  ignored?: boolean
}

export interface DiskUsageResponse {
  data_root: string
  total_bytes: number
  used_bytes: number
  free_bytes: number
  used_pct: number | null
  raw_bytes: number
  ignored_bytes: number
  ignored_count: number
  stale_weeks?: string[]
  stale_week_bytes?: number
  stale_week_count?: number
  old_weeks?: string[]
  old_week_bytes?: number
  old_week_count?: number
  kept_weeks?: string[]
  qlik_weeks?: string[]
  latest_qlik_week?: string | null
  cache_bytes?: number
  near_full: boolean
  largest: DiskUsageFile[]
  ignored_files: DiskUsageFile[]
}

export async function getDiskUsage(): Promise<DiskUsageResponse> {
  return fetchJsonWithTimeout(`${API_BASE_URL}/api/disk-usage`, LIGHT_REQUEST_TIMEOUT_MS, '/api/disk-usage')
}

export interface UkVatWeekRemoval {
  week: string
  orders: number
  gross_removed: number
}

export interface UkVatAdjustmentSummary {
  enabled: boolean
  qlik_adjusted: boolean
  order_count: number
  gross_removed: number
  weeks: UkVatWeekRemoval[]
  source: string
  note: string
  reference?: {
    expected_orders: number
    expected_gross_reduction_usd: number
    expected_net_reduction_usd: number
  }
}

export async function getUkVatAdjustment(): Promise<UkVatAdjustmentSummary> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/uk-vat-adjustment`,
    LIGHT_REQUEST_TIMEOUT_MS,
    '/api/uk-vat-adjustment',
  )
}

export async function setUkVatAdjustment(enabled: boolean): Promise<UkVatAdjustmentSummary> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/uk-vat-adjustment`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled }),
    },
    LIGHT_REQUEST_TIMEOUT_MS,
  )
  if (!response.ok) {
    const text = await response.text()
    throw new Error(describeHttpError(response.status, text))
  }
  return response.json() as Promise<UkVatAdjustmentSummary>
}

export async function deleteIgnoredPricingFiles(): Promise<{
  deleted: string[]
  count: number
  bytes_freed: number
  errors: string[]
  disk: DiskUsageResponse
}> {
  const response = await fetchWithTimeout(`${API_BASE_URL}/api/disk/delete-ignored-pricing-files`, {
    method: 'POST',
  })
  if (!response.ok) {
    const t = await response.text()
    throw new Error(describeHttpError(response.status, t))
  }
  return response.json()
}

export async function deleteWeeks36To40(): Promise<{
  deleted: string[]
  moved: string[]
  count: number
  bytes_freed: number
  shelter_week: string
  errors: string[]
  disk: DiskUsageResponse
}> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/disk/delete-weeks-36-to-40`,
    { method: 'POST' },
    180_000,
  )
  if (!response.ok) {
    const t = await response.text()
    throw new Error(describeHttpError(response.status, t))
  }
  return response.json()
}

export async function deleteOldWeeklyFiles(): Promise<{
  deleted: string[]
  moved: string[]
  count: number
  bytes_freed: number
  kept_weeks: string[]
  shelter_week: string
  errors: string[]
  disk: DiskUsageResponse
}> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/disk/delete-old-weekly-files`,
    { method: 'POST' },
    180_000,
  )
  if (!response.ok) {
    const t = await response.text()
    throw new Error(describeHttpError(response.status, t))
  }
  return response.json()
}

export async function getBatchMetrics(baseWeek: string, numWeeks: number = 8): Promise<BatchMetricsResponse> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), BATCH_METRICS_TIMEOUT_MS)
  const url = `${API_BASE_URL}/api/batch/all-metrics?base_week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`
  try {
    const response = await fetch(url, withApiCredentials({ signal: controller.signal }))
    if (!response.ok) {
      const errBody = await response.json().catch(() => ({}))
      const detail = typeof errBody?.detail === 'string' ? errBody.detail : response.statusText
      throw new Error(detail)
    }
    return response.json()
  } catch (e) {
    if (e instanceof Error && e.name === 'AbortError') {
      throw new Error(
        `Batch metrics timed out after ${BATCH_METRICS_TIMEOUT_MS / 1000}s. Is the API running at ${API_BASE_URL}?`
      )
    }
    throw e
  } finally {
    clearTimeout(timeoutId)
  }
}

export async function getBudgetGeneral(week: string): Promise<BudgetGeneralResponse> {
  const response = await fetch(`${API_BASE_URL}/api/budget-general?week=${encodeURIComponent(week)}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || `Failed to fetch budget general: ${response.statusText}`)
  }
  return response.json()
}

export async function getActualsGeneral(week: string): Promise<ActualsGeneralResponse> {
  const response = await fetch(`${API_BASE_URL}/api/actuals-general?week=${encodeURIComponent(week)}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || `Failed to fetch actuals general: ${response.statusText}`)
  }
  return response.json()
}

export async function getBudgetRaw(week: string): Promise<{ week: string; columns: string[]; row_count: number; sample_data: Record<string, unknown>[]; error?: string }> {
  const response = await fetch(`${API_BASE_URL}/api/budget-data?week=${encodeURIComponent(week)}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || err?.error || `Failed to fetch budget data: ${response.statusText}`)
  }
  return response.json()
}

export async function getActualsMarkets(week: string): Promise<{ columns: string[]; sample_data: Record<string, unknown>[] }> {
  const response = await fetch(`${API_BASE_URL}/api/actuals-markets?week=${encodeURIComponent(week)}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || err?.error || `Failed to fetch actuals markets: ${response.statusText}`)
  }
  return response.json()
}

export async function getActualsMarketsDetailed(week: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${API_BASE_URL}/api/actuals-markets-detailed?week=${encodeURIComponent(week)}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || err?.error || `Failed to fetch actuals markets detailed: ${response.statusText}`)
  }
  return response.json()
}

export interface AudienceMetricsCountryData {
  total_aov: number
  total_customers: number
  total_orders: number
  new_customers: number
  returning_customers: number
  /** Net revenue ÷ unique customers in segment (same as Online KPIs). */
  aov_new_customer?: number
  aov_returning_customer?: number
  return_rate_pct: number
  return_rate_new_pct?: number
  return_rate_returning_pct?: number
  cos_pct: number
  cac: number
  /** Online new-customer net revenue ÷ DEMA marketing spend (same formula as summary slide 1). */
  amer?: number
  last_year?: {
    total_aov: number
    total_customers: number
    total_orders: number
    new_customers: number
    returning_customers: number
    aov_new_customer?: number
    aov_returning_customer?: number
    return_rate_pct: number
    return_rate_new_pct?: number
    return_rate_returning_pct?: number
    cos_pct: number
    cac: number
    amer?: number
  } | null
}

export interface AudienceMetricsPerCountryResponse {
  audience_metrics_per_country: Array<{
    week: string
    countries: Record<string, AudienceMetricsCountryData>
  }>
  period_info: { latest_week: string; latest_dates: string }
}

export async function getAudienceMetricsPerCountry(
  week: string,
  numWeeks: number = 8
): Promise<AudienceMetricsPerCountryResponse> {
  const key = `audience-metrics-per-country:${week}:${numWeeks}`
  return withShortCache(key, () => {
    const params = new URLSearchParams({ base_week: week, num_weeks: String(numWeeks) })
    return fetchJsonWithHealthRetry<AudienceMetricsPerCountryResponse>(
      `${API_BASE_URL}/api/audience-metrics-per-country?${params}`,
      HEAVY_METRICS_TIMEOUT_MS,
      '/api/audience-metrics-per-country',
    )
  })
}

/** Server-resolved audience chart budget (wide + long-format budget CSV). */
export interface AudienceBudgetSeriesResponse {
  base_week: string
  num_weeks: number
  weeks: Array<{ week: string; budget: Record<string, number> | null }>
  budget_general_error?: string | null
}

export async function getAudienceBudgetSeries(
  baseWeek: string,
  numWeeks: number = 8
): Promise<AudienceBudgetSeriesResponse> {
  // No short-lived cache: this payload changes with budget logic fixes and must match client-side proration.
  const params = new URLSearchParams({ base_week: baseWeek, num_weeks: String(numWeeks) })
  const response = await fetch(`${API_BASE_URL}/api/audience-budget-series?${params}`)
  if (!response.ok) {
    const err = await response.json().catch(() => ({}))
    throw new Error(err?.detail || `Failed to fetch audience budget series: ${response.statusText}`)
  }
  return response.json()
}

/** Verify Supabase connection (env, client, query). Returns exact status for each step – no guesswork. */
export async function verifySupabase(): Promise<{
  env_file_loaded: boolean
  SUPABASE_URL: string
  SUPABASE_SERVICE_ROLE_KEY: string
  key_length: number
  client_created: boolean
  client_error: string | null
  query_ok: boolean
  query_error: string | null
  table_row_count: number | null
}> {
  if (!hasBackend) {
    return {
      env_file_loaded: false,
      SUPABASE_URL: 'not_set',
      SUPABASE_SERVICE_ROLE_KEY: 'not_set',
      key_length: 0,
      client_created: false,
      client_error: 'Backend not configured. Set NEXT_PUBLIC_API_URL for sync and verify.',
      query_ok: false,
      query_error: null,
      table_row_count: null,
    }
  }
  const response = await fetch(
    `${API_BASE_URL}/api/supabase/verify`,
    withApiCredentials({ cache: 'no-store' })
  )
  if (!response.ok) throw new Error(`Verify failed: ${response.statusText}`)
  return response.json()
}

/** Sync precomputed metrics for the given week to Supabase (backend computes and saves). Call when user clicks "Refresh all data". */
export async function syncSupabase(
  baseWeek: string,
  numWeeks: number = 8
): Promise<{ success: boolean; week: string; row_counts?: Record<string, number>; elapsed_seconds?: number; sync_id?: string; error?: string }> {
  if (!hasBackend) {
    throw new Error(
      'Backend not configured. Sync is only available when NEXT_PUBLIC_API_URL is set. Run sync locally and data will appear in production from Supabase.'
    )
  }
  const response = await fetch(
    `${API_BASE_URL}/api/sync-supabase?week=${encodeURIComponent(baseWeek)}&num_weeks=${numWeeks}`,
    { method: 'POST' }
  )
  const data = await response.json().catch(() => ({}))
  if (!response.ok) {
    throw new Error(data?.detail || data?.error || `Sync failed: ${response.statusText}`)
  }
  return data
}

export interface DiscountsMonthlyResponse {
  months: string[]
  current: Record<string, Record<string, number>> | null
  last_year: Record<string, Record<string, number>> | null
}

export interface DiscountLevelPointYoY {
  discounted_sales: number
  full_price_sales: number
  total_sales: number
  discounted_share_pct: number
  discount_amount: number
  discount_level_pct: number
}

export interface DiscountLevelPoint extends DiscountLevelPointYoY {
  last_year?: { week: string } & DiscountLevelPointYoY
}

export interface DiscountLevelResponse {
  base_week: string
  num_weeks: number
  markets: string[]
  weeks: Array<{
    week: string
    total: DiscountLevelPoint
    markets: Record<string, DiscountLevelPoint>
  }>
}

export async function getDiscountsSalesYoY(
  baseWeek: string,
  numWeeks: number = 8,
  segment: 'all' | 'new' | 'returning' = 'all',
  expanded: boolean = false
): Promise<any> {
  const response = await fetch(
    `${API_BASE_URL}/api/discounts/sales-yoy?base_week=${baseWeek}&num_weeks=${numWeeks}&segment=${segment}&expanded=${expanded}`
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch Discounts YoY: ${response.statusText}`)
  }
  return response.json()
}

export interface FullPriceVsSaleWeek {
  week: string
  full_price: number
  discounted: number
  total: number
  full_price_pct: number | null
  discount_amount: number | null
  weighted_discount_pct: number | null
  last_year: {
    week: string
    full_price: number
    discounted: number
    total: number
    full_price_pct: number | null
    discount_amount: number | null
    weighted_discount_pct: number | null
  }
  yoy_total_pct: number | null
  yoy_full_price_pct: number | null
  full_price_pct_delta: number | null
}

export interface FullPriceVsSaleFx {
  applied: boolean
  source_currency?: string
  target_currency?: string
  provider?: string
  sample_rate?: number
  error?: string | null
}

export interface FullPriceVsSaleResponse {
  base_week: string
  num_weeks: number
  source: string
  has_last_year: boolean
  has_discount: boolean
  currency?: string
  fx?: FullPriceVsSaleFx | null
  files_used: string[]
  history_range?: { start: string; end: string }
  weeks: FullPriceVsSaleWeek[]
}

const FULL_PRICE_TIMEOUT_MS = 180_000

export async function getFullPriceVsSale(
  baseWeek: string,
  numWeeks: number = 8,
): Promise<FullPriceVsSaleResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    num_weeks: String(numWeeks),
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/full-price-vs-sale?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/full-price-vs-sale',
  )
}

interface FullPriceVsSaleBucket {
  full_price: number
  discounted: number
  total: number
  full_price_pct: number | null
  discount_amount: number | null
  weighted_discount_pct: number | null
}

export interface FullPriceVsSaleMonth extends FullPriceVsSaleBucket {
  month: string
  last_year: FullPriceVsSaleBucket & { month: string }
  two_years_ago: FullPriceVsSaleBucket & { month: string }
  yoy_total_pct: number | null
  yoy_full_price_pct: number | null
  full_price_pct_delta: number | null
}

export interface FullPriceVsSaleYtd extends FullPriceVsSaleBucket {
  label: string
  fy_start: string
  end: string
  last_year: FullPriceVsSaleBucket
  two_years_ago: FullPriceVsSaleBucket
  yoy_total_pct: number | null
  yoy_full_price_pct: number | null
  full_price_pct_delta: number | null
}

export interface FullPriceVsSaleMonthlyResponse {
  base_week: string
  months: number
  granularity: string
  source: string
  has_last_year: boolean
  has_discount: boolean
  currency?: string
  fx?: FullPriceVsSaleFx | null
  files_used: string[]
  history_range?: { start: string; end: string }
  months_data: FullPriceVsSaleMonth[]
  ytd: FullPriceVsSaleYtd | null
}

export async function getFullPriceVsSaleMonthly(
  baseWeek: string,
  months: number = 12,
): Promise<FullPriceVsSaleMonthlyResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    granularity: 'month',
    months: String(months),
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/full-price-vs-sale?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/full-price-vs-sale?granularity=month',
  )
}

/** Direct API URL to download Full Price vs Sale Excel (YTD + monthly + weekly). */
export function getFullPriceVsSaleExcelUrl(
  baseWeek: string,
  months: number = 13,
  numWeeks: number = 8
): string {
  const params = new URLSearchParams({
    base_week: baseWeek,
    months: String(months),
    num_weeks: String(numWeeks),
  })
  return `${API_BASE_URL}/api/discounts/full-price-vs-sale/excel?${params.toString()}`
}

export interface FullPriceExclComparison {
  full_price_share_incl_pct: number | null
  full_price_share_excl_pct: number | null
  full_price_share_pp_diff: number | null
  discounted_share_incl_pct?: number | null
  discounted_share_excl_pct?: number | null
  discounted_share_pp_diff?: number | null
  discount_rate_incl_pct?: number | null
  discount_rate_excl_pct?: number | null
  discount_rate_pp_diff?: number | null
  full_incl?: number | null
  full_excl?: number
  discounted_incl?: number | null
  discounted_excl?: number
  total_incl: number | null
  total_excl: number
  discount_incl: number | null
  discount_excl: number
  exchange_gross_share_pct: number | null
  exchange_discount_share_pct: number | null
  promotional_discount_share_pct?: number | null
  non_exchange_gross_est: number
  gross_context: number
  /** excl. Total + Exchange Gross Value. Three sales-mix %s use this denom. */
  sales_mix_denom?: number | null
  sales_mix_full_price_pct?: number | null
  sales_mix_exchange_pct?: number | null
  sales_mix_promo_pct?: number | null
}

export interface FullPriceExclMetrics {
  full_price: number
  compare_at_price_sale: number
  discount_code_auto: number
  subscription_discount?: number
  both: number
  price_drop_sale: number
  discounted?: number
  total: number
  discount_amount: number
  markdown_amount?: number
  all_orders_discount?: number
  full_price_share_pct: number | null
  exchange_orders: number
  exchange_gross_value: number
  exchange_discount: number
  exchange_net_revenue: number
  comparison: FullPriceExclComparison
}

export interface FullPriceExclDay extends FullPriceExclMetrics {
  date: string
  week: string
}

export interface FullPriceExclWeek extends FullPriceExclMetrics {
  week: string
}

export interface FullPriceExclMonth extends FullPriceExclMetrics {
  month: string
  start: string
  end: string
}

export interface FullPriceExclPeriod extends FullPriceExclMetrics {
  label: string
  start: string
  end: string
}

export interface FullPriceExclExchangesResponse {
  base_week: string
  num_weeks: number
  months: number
  granularity: string
  source: string
  files_used: string[]
  currency?: string
  fx?: FullPriceVsSaleFx | null
  all_orders_files_used?: string[]
  history_range?: { start: string; end: string } | null
  days: FullPriceExclDay[]
  weeks: FullPriceExclWeek[]
  months_data: FullPriceExclMonth[]
  period: FullPriceExclPeriod | null
}

export async function getFullPriceVsSaleExclExchanges(
  baseWeek: string,
  numWeeks: number = 8,
): Promise<FullPriceExclExchangesResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    num_weeks: String(numWeeks),
    granularity: 'week',
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/full-price-vs-sale-excl-exchanges?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/full-price-vs-sale-excl-exchanges',
  )
}

export async function getFullPriceVsSaleExclExchangesMonthly(
  baseWeek: string,
  months: number = 13,
): Promise<FullPriceExclExchangesResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    granularity: 'month',
    months: String(months),
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/full-price-vs-sale-excl-exchanges?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/full-price-vs-sale-excl-exchanges?granularity=month',
  )
}

export interface ExclExchangesHistoryInfo {
  files: { name: string; week: string; uploaded_at: string }[]
  count: number
  matched_files: string[]
  range: { start: string; end: string } | null
  currency?: string
  fx?: FullPriceVsSaleFx | null
}

export async function getExclExchangesHistoryInfo(baseWeek: string): Promise<ExclExchangesHistoryInfo> {
  const response = await fetch(
    `${API_BASE_URL}/api/discounts/full-price-vs-sale-excl-exchanges/history-info?base_week=${baseWeek}`
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch excl-exchanges history info: ${response.statusText}`)
  }
  return response.json()
}

export interface CommercialFullPriceBucket {
  full_price: number
  discounted: number
  total: number
  full_price_pct: number | null
  discount_amount: number | null
  weighted_discount_pct: number | null
  klaviyo_discount?: number
  customer_care_discount?: number
  internal_discount?: number
}

export interface CommercialFullPricePeriod extends CommercialFullPriceBucket {
  key: string
  week?: string
  month?: string
  start: string
  end: string
  last_year?: (CommercialFullPriceBucket & { week?: string; month?: string }) | null
  yoy_total_pct: number | null
  yoy_full_price_pct: number | null
  full_price_pct_delta: number | null
}

export interface CommercialFullPriceResponse {
  base_week: string
  granularity: 'week' | 'month'
  note: string
  currency?: string
  has_last_year: boolean
  has_discount: boolean
  files_used: string[]
  history_range?: { start: string; end: string } | null
  discount_range?: { start: string; end: string } | null
  discount_files?: string[]
  periods: CommercialFullPricePeriod[]
}

export async function getCommercialFullPrice(
  baseWeek: string,
  granularity: 'week' | 'month',
  numWeeks: number = 8,
  months: number = 13,
): Promise<CommercialFullPriceResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    granularity,
    num_weeks: String(numWeeks),
    months: String(months),
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/commercial-full-price?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/commercial-full-price',
  )
}

export interface DiscountsHistoryInfo {
  files: { name: string; week: string; uploaded_at: string }[]
  count: number
  matched_files: string[]
  range: { start: string; end: string } | null
  has_discount: boolean
  currency?: string
  fx?: FullPriceVsSaleFx | null
  latest_file_inspection?: {
    file?: string
    columns?: string[]
    discount_column?: string | null
    discount_source?: string | null
    expected_column?: string
    has_discount_depth?: boolean
  }
}

export async function getDiscountsHistoryInfo(baseWeek: string): Promise<DiscountsHistoryInfo> {
  const response = await fetch(`${API_BASE_URL}/api/discounts/history-info?base_week=${baseWeek}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch discounts history info: ${response.statusText}`)
  }
  return response.json()
}

export interface DiscountTypeBucket {
  id: string
  label: string
  discount_amount: number
  orders: number
  share_of_discounts_pct: number | null
  pct_of_gross_sales: number | null
  is_free_shipping: boolean
  subgroups?: DiscountTypeBucket[]
}

export interface DiscountTypesPeriod {
  key: string
  week?: string
  month?: string
  start: string
  end: string
  gross_sales: number
  discount_amount: number
  orders: number
  discount_of_gross_pct: number | null
  groups: DiscountTypeBucket[]
  last_year?: {
    gross_sales: number
    discount_amount: number
    orders: number
    discount_of_gross_pct: number | null
    groups: DiscountTypeBucket[]
  }
}

export interface DiscountTypesUnknownCode {
  code_or_title: string
  orders: number
  discount_amount: number
}

export interface ShopifyDiscountStatus {
  configured: boolean
  connected?: boolean
  shop?: string | null
  api_version?: string
  error?: string | null
  env_vars?: string[]
}

export interface ShopifyDiscountFetchResult {
  ok: boolean
  reason?: string
  week?: string
  start?: string
  end?: string
  rows?: number
  unknown_codes?: string[]
  file?: string
  error?: string
}

export interface DiscountTypesResponse {
  base_week: string
  granularity: string
  note: string
  files_used: string[]
  currency?: string
  fx?: FullPriceVsSaleFx | null
  history_range?: { start: string; end: string } | null
  unknown_codes?: DiscountTypesUnknownCode[]
  shopifyql?: {
    configured?: boolean
    ok?: boolean
    reason?: string
    error?: string
    file?: string
  }
  periods: DiscountTypesPeriod[]
}

export async function getDiscountTypes(
  baseWeek: string,
  granularity: 'week' | 'month' = 'week',
  numWeeks: number = 8,
  months: number = 13,
): Promise<DiscountTypesResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    granularity,
    num_weeks: String(numWeeks),
    months: String(months),
  })
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/discounts/discount-types?${params}`,
    FULL_PRICE_TIMEOUT_MS,
    '/api/discounts/discount-types',
  )
}

export async function getShopifyDiscountStatus(): Promise<ShopifyDiscountStatus> {
  const response = await fetchWithTimeout(`${API_BASE_URL}/api/discounts/shopify-status`)
  if (!response.ok) {
    const t = await response.text()
    throw new Error(describeHttpError(response.status, t))
  }
  return response.json()
}

export async function fetchShopifyDiscountTypes(baseWeek: string): Promise<ShopifyDiscountFetchResult> {
  const response = await fetchWithTimeout(
    `${API_BASE_URL}/api/discounts/fetch-shopify-discount-types?base_week=${encodeURIComponent(baseWeek)}`,
    {
      method: 'POST',
    },
    120_000,
  )
  const body = await response.text()
  if (!response.ok) {
    throw new Error(describeHttpError(response.status, body))
  }
  return JSON.parse(body) as ShopifyDiscountFetchResult
}

export async function resetDiscountsHistory(baseWeek: string): Promise<{ deleted: string[]; count: number }> {
  const response = await fetch(`${API_BASE_URL}/api/discounts/reset-history?base_week=${baseWeek}`, {
    method: 'POST',
  })
  if (!response.ok) {
    throw new Error(`Failed to reset discounts history: ${response.statusText}`)
  }
  return response.json()
}

export async function getDiscountsLevel(
  baseWeek: string,
  numWeeks: number = 8
): Promise<DiscountLevelResponse> {
  const response = await fetch(
    `${API_BASE_URL}/api/discounts/level?base_week=${baseWeek}&num_weeks=${numWeeks}`
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch discount level: ${response.statusText}`)
  }
  return response.json()
}

export async function getDiscountsMonthlyMetrics(
  baseWeek: string,
  months: number = 12,
  segment: 'all' | 'new' | 'returning' = 'all'
): Promise<DiscountsMonthlyResponse> {
  const response = await fetch(
    `${API_BASE_URL}/api/discounts/monthly-metrics?base_week=${baseWeek}&months=${months}&segment=${segment}`
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch Discounts monthly metrics: ${response.statusText}`)
  }
  return response.json()
}

export async function getDiscountsSummaryMetrics(baseWeek: string, includeYtd: boolean = true): Promise<any> {
  const response = await fetch(`${API_BASE_URL}/api/discounts/summary?base_week=${baseWeek}&include_ytd=${includeYtd}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Discounts summary: ${response.statusText}`)
  }
  return response.json()
}

export async function getDiscountsLtmMetrics(baseWeek: string): Promise<any> {
  const response = await fetch(`${API_BASE_URL}/api/discounts/ltm?base_week=${baseWeek}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch Discounts LTM: ${response.statusText}`)
  }
  return response.json()
}

export async function getDiscountsProducts(
  baseWeek: string,
  numWeeks: number = 8,
  segment: 'all' | 'new' | 'returning' = 'all',
  granularity: 'week' | 'month' = 'week',
  months: number = 12
): Promise<any> {
  const response = await fetch(
    `${API_BASE_URL}/api/discounts/products?base_week=${baseWeek}&num_weeks=${numWeeks}&segment=${segment}&granularity=${granularity}&months=${months}`
  )
  if (!response.ok) {
    throw new Error(`Failed to fetch Discounts products: ${response.statusText}`)
  }
  return response.json()
}

export interface DiscountsCustomersResponse {
  window?: { start?: string; end?: string }
  segments_overall?: Array<{
    segment: string
    customers: number
    orders: number
    revenue: number
    aov: number
    rev_per_customer: number
    orders_per_customer: number
  }>
  first_purchase?: Array<{
    first_segment: string
    customers: number
    repeat_customers: number
    repeat_rate_pct: number
    repeat_full_price: number
    repeat_sale: number
    repeat_mixed: number
    no_repeat: number
  }>
}

export async function getDiscountsCustomers(
  baseWeek: string,
  months: number = 12,
  segment: 'all' | 'new' | 'returning' = 'all'
): Promise<DiscountsCustomersResponse> {
  // Stub: no backend endpoint yet – return empty structure so UI renders
  return { window: {}, segments_overall: [], first_purchase: [] }
}

export async function getCustomerQualityScorecard(
  baseWeek: string,
  windowDays: number = 180,
  asOfDate?: string,
  baselineMonths: number = 24
): Promise<CustomerQualityScorecardResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    window_days: String(windowDays),
    baseline_months: String(baselineMonths),
  })
  if (asOfDate) params.set('as_of_date', asOfDate)
  const response = await fetch(`${API_BASE_URL}/api/customer-quality/scorecard?${params.toString()}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch customer quality scorecard: ${response.statusText}`)
  }
  return response.json()
}

export async function getCustomerQualityDiscountDepth(
  baseWeek: string,
  windowDays: number = 180,
  asOfDate?: string
): Promise<CustomerQualityDiscountDepthResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    window_days: String(windowDays),
  })
  if (asOfDate) params.set('as_of_date', asOfDate)
  const response = await fetch(`${API_BASE_URL}/api/customer-quality/discount-depth?${params.toString()}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch customer quality discount depth: ${response.statusText}`)
  }
  return response.json()
}

export async function getCustomerQualitySegments(
  baseWeek: string,
  windowDays: number = 180,
  asOfDate: string | undefined,
  thresholdLow: number,
  thresholdHigh: number
): Promise<CustomerQualitySegmentsResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    window_days: String(windowDays),
    threshold_low: String(thresholdLow),
    threshold_high: String(thresholdHigh),
  })
  if (asOfDate) params.set('as_of_date', asOfDate)
  const response = await fetch(`${API_BASE_URL}/api/customer-quality/segments?${params.toString()}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch customer quality segments: ${response.statusText}`)
  }
  return response.json()
}

export async function getCustomerQualityPathways(
  baseWeek: string,
  windowDays: number = 180,
  asOfDate: string | undefined,
  thresholdLow: number,
  thresholdHigh: number,
  baselineMonths: number = 24
): Promise<CustomerQualityPathwaysResponse> {
  const params = new URLSearchParams({
    base_week: baseWeek,
    window_days: String(windowDays),
    threshold_low: String(thresholdLow),
    threshold_high: String(thresholdHigh),
    baseline_months: String(baselineMonths),
  })
  if (asOfDate) params.set('as_of_date', asOfDate)
  const response = await fetch(`${API_BASE_URL}/api/customer-quality/pathways?${params.toString()}`)
  if (!response.ok) {
    throw new Error(`Failed to fetch customer quality pathways: ${response.statusText}`)
  }
  return response.json()
}

// Discounts Categories API functions
export async function getDiscountsCategories(
  baseWeek: string,
  isoWeek: string,
  segment: string = 'all'
): Promise<any> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30000) // 30 second timeout
  
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/discounts/categories?base_week=${baseWeek}&iso_week=${isoWeek}&segment=${segment}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    
    if (!response.ok) {
      throw new Error(`Failed to fetch Discounts Categories: ${response.statusText}`)
    }
    return response.json()
  } catch (error: any) {
    clearTimeout(timeoutId)
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new Error('Request timeout. The calculation is taking longer than expected.')
    }
    throw error
  }
}

export async function getDiscountsCategoriesMonthly(
  baseWeek: string,
  month: string,
  segment: string = 'all'
): Promise<any> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30000) // 30 second timeout
  
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/discounts/categories-monthly?base_week=${baseWeek}&month=${month}&segment=${segment}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    
    if (!response.ok) {
      throw new Error(`Failed to fetch Discounts Categories Monthly: ${response.statusText}`)
    }
    return response.json()
  } catch (error: any) {
    clearTimeout(timeoutId)
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new Error('Request timeout. The calculation is taking longer than expected.')
    }
    throw error
  }
}

export async function getDiscountsCategorySeries(
  baseWeek: string,
  category: string,
  segment: string = 'all',
  expanded: boolean = false
): Promise<any> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30000) // 30 second timeout
  
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/discounts/category-series?base_week=${baseWeek}&category=${category}&segment=${segment}&expanded=${expanded}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    
    if (!response.ok) {
      throw new Error(`Failed to fetch Discounts Category Series: ${response.statusText}`)
    }
    return response.json()
  } catch (error: any) {
    clearTimeout(timeoutId)
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new Error('Request timeout. The calculation is taking longer than expected.')
    }
    throw error
  }
}

export async function getDiscountsCategoryCountries(
  baseWeek: string,
  isoWeek: string,
  category: string,
  segment: string = 'all'
): Promise<any> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30000) // 30 second timeout
  
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/discounts/category-countries?base_week=${baseWeek}&iso_week=${isoWeek}&category=${category}&segment=${segment}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    
    if (!response.ok) {
      throw new Error(`Failed to fetch Discounts Category Countries: ${response.statusText}`)
    }
    return response.json()
  } catch (error: any) {
    clearTimeout(timeoutId)
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new Error('Request timeout. The calculation is taking longer than expected.')
    }
    throw error
  }
}

export async function getDiscountsCategoryCountriesMonthly(
  baseWeek: string,
  month: string,
  category: string,
  segment: string = 'all'
): Promise<any> {
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), 30000) // 30 second timeout
  
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/discounts/category-countries-monthly?base_week=${baseWeek}&month=${month}&category=${category}&segment=${segment}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    
    if (!response.ok) {
      throw new Error(`Failed to fetch Discounts Category Countries Monthly: ${response.statusText}`)
    }
    return response.json()
  } catch (error: any) {
    clearTimeout(timeoutId)
    if (error.name === 'AbortError' || error.name === 'TimeoutError') {
      throw new Error('Request timeout. The calculation is taking longer than expected.')
    }
    throw error
  }
}

export interface MonthlyVeronikaKpisResponse {
  year_month: string
  base_week: string
  date_range: { start: string; end: string }
  definitions: Record<string, string>
  kpis: Record<string, number | null | undefined>
  supporting: Record<string, number | string>
  notes: string[]
  /** From uploaded budget CSV (same month column as Table 1 MTD), when the file loads. */
  budget_plan?: { cos_pct: number | null; amer: number | null } | null
  /** Set when the budget file is missing or could not be parsed. */
  budget_error?: string | null
}

export async function getMonthlyVeronikaKpis(
  yearMonth: string,
  baseWeek: string
): Promise<MonthlyVeronikaKpisResponse> {
  // Monthly endpoint loads full Qlik/Dema/Shopify; large Excel can take several minutes.
  const timeoutMs = 300_000
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/monthly-veronika-kpis?year_month=${encodeURIComponent(yearMonth)}&base_week=${encodeURIComponent(baseWeek)}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    if (!response.ok) {
      const t = await response.text()
      throw new Error(t || response.statusText)
    }
    return response.json()
  } catch (e: any) {
    clearTimeout(timeoutId)
    if (e?.name === 'AbortError') {
      throw new Error(
        'Request timed out after 5 minutes. The API may still be loading a very large export, or it is not reachable. Confirm Uvicorn is running and NEXT_PUBLIC_API_URL in frontend/.env.local matches it (e.g. http://127.0.0.1:8000).'
      )
    }
    throw e
  }
}

/** Direct API URL to download the one-page Veronika monthly PDF. */
export function getMonthlyVeronikaPdfUrl(yearMonth: string, baseWeek: string): string {
  return `${API_BASE_URL}/api/monthly-veronika-kpis/pdf?year_month=${encodeURIComponent(yearMonth)}&base_week=${encodeURIComponent(baseWeek)}`
}

export interface QuarterlyBoardMetric {
  key: string
  label: string
  value: number | null
  last_year: number | null
  yoy_pct: number | null
  yoy_pp: number | null
  format: 'integer' | 'currency' | 'pct' | 'ratio'
}

export interface QuarterlyVeronikaBoardResponse {
  year_quarter: string
  base_week: string
  date_range: { start: string; end: string; quarter_end: string; is_partial: boolean }
  last_year_date_range: { start: string; end: string }
  definitions: Record<string, string>
  metrics: QuarterlyBoardMetric[]
  full_price: {
    share_pct?: number | null
    share_pct_last_year?: number | null
    share_pp_delta?: number | null
    full_price_net?: number | null
    discounted_net?: number | null
    total_net?: number | null
    full_price_net_last_year?: number | null
    discounted_net_last_year?: number | null
    yoy_full_price_net_pct?: number | null
    yoy_discounted_net_pct?: number | null
  }
  supporting: Record<string, number | null | undefined>
  notes: string[]
}

export async function getQuarterlyVeronikaBoard(
  yearQuarter: string,
  baseWeek: string
): Promise<QuarterlyVeronikaBoardResponse> {
  const timeoutMs = 300_000
  const controller = new AbortController()
  const timeoutId = setTimeout(() => controller.abort(), timeoutMs)
  try {
    const response = await fetch(
      `${API_BASE_URL}/api/quarterly-veronika-board?year_quarter=${encodeURIComponent(yearQuarter)}&base_week=${encodeURIComponent(baseWeek)}`,
      { signal: controller.signal }
    )
    clearTimeout(timeoutId)
    if (!response.ok) {
      const t = await response.text()
      throw new Error(t || response.statusText)
    }
    return response.json()
  } catch (e: unknown) {
    clearTimeout(timeoutId)
    const err = e as { name?: string }
    if (err?.name === 'AbortError') {
      throw new Error(
        'Request timed out after 5 minutes. Confirm Uvicorn is running and the API URL in frontend/.env.local is correct.'
      )
    }
    throw e
  }
}

export interface AdjustedAmerWarning {
  code: string
  message: string
}

export interface AdjustedAmerHeadline {
  paidRevenue: number
  paidRevenueMTA?: number
  organicRevenue: number
  unattributedRevenue: number
  otherRevenue: number
  totalRevenue: number
  newCustomerPaidRevenue: number
  paidSpend: number
  unattributedSpend?: number
  blendedMER: number | null
  adjustedAMER: number | null
  adjustedAMERMTA?: number | null
  newCustomerAdjustedAMER: number | null
  newCustomerShareOfMtaAMER?: number | null
  organicRevShare: number | null
  paidRevShare: number | null
  unattributedShare: number | null
  otherRevShare: number | null
  netGM2: number | null
  netGrossProfit2: number
  netSales: number
  gp3: number
  provisional: boolean
  as_of: string
  period_end: string
  year_month?: string
}

export interface AdjustedAmerChannelMonth {
  year_month: string
  channel: string
  channel_group: string
  bucket: string
  revenue_cfa: number
  revenue_new_mta: number
  paidSpend: number
  adjustedAMER: number | null
  newCustomerAdjustedAMER: number | null
  provisional: boolean
  as_of: string
}

export interface AdjustedAmerGroupMonth {
  year_month: string
  channel_group: string
  bucket: string
  channels: string[]
  revenue_cfa: number
  revenue_new_mta: number
  paidSpend: number
  adjustedAMER: number | null
  newCustomerAdjustedAMER: number | null
  netGM2?: number | null
  gp3?: number
  provisional: boolean
  as_of: string
}

export interface AdjustedAmerReconciliation {
  kind: string
  key: string
  label: string
  net_sales: number | null
  marketing_spend: number | null
  expected_net_sales: number | null
  expected_marketing_spend: number | null
  registered?: boolean
  can_register?: boolean
  match: boolean
  files: string[]
}

export interface AdjustedAmerResponse {
  base_week: string
  week_range: { start: string; end: string; display: string }
  as_of: string
  trend_months?: string[]
  warnings: AdjustedAmerWarning[]
  missing_files: Record<string, boolean>
  files: Record<string, Array<{ filename: string; uploaded_at: string }>>
  ratio_grain?: string
  taxonomy: {
    paid_groups: string[]
    organic_groups: string[]
    unattributed_groups: string[]
    observed_groups: Array<{ group: string; bucket: string; channels: string[] }>
    notes: string
  }
  reconciliation?: AdjustedAmerReconciliation[]
  week: AdjustedAmerHeadline | null
  monthly: AdjustedAmerHeadline[]
  monthly_by_channel: AdjustedAmerChannelMonth[]
  monthly_by_group?: AdjustedAmerGroupMonth[]
  recruited_vs_dropped: {
    available: boolean
    deferred?: boolean
    message: string | null
    months: Array<{ year_month: string; recruited: number; dropped: number; net: number }>
    order_count?: number
    customer_count?: number
    as_of?: string | null
    files?: Array<{ filename: string; uploaded_at: string }>
  }
  footnotes: string[]
}

export interface RetentionChannelRow {
  channel_group: string
  is_backfilled: boolean
  is_total: boolean
  customers: number
  repeat_rate_180d: number | null
  net_sales_per_customer_180d: number | null
  full_price_share_lifetime: number | null
  median_days_to_second_order: number | null
  repeaters_180d: number
  full_price_share_n: number
  second_order_n: number
}

export interface RetentionByChannelResponse {
  available: boolean
  message: string | null
  attribution: string
  filter: string
  channels: RetentionChannelRow[]
  total: RetentionChannelRow | null
  files: Array<{ filename: string; uploaded_at: string }>
  customer_count: number
  eligible_count: number
  cohort_min: string | null
  cohort_max: string | null
  acquisition_min?: string | null
  acquisition_max?: string | null
  as_of: string | null
  footnotes: string[]
  warnings: Array<{ code: string; message: string }>
}

export interface CacPaybackChannelRow {
  channel_group: string
  spend: number | null
  new_customers: number | null
  cac: number | null
  gp2_first_order: number | null
  gp2_180d: number | null
  payback_first_order: number | null
  payback_180d: number | null
  payback_low: number | null
  payback_high: number | null
}

export interface CacPaybackSegmentRow {
  channel_group: string
  segment: string
  segment_label: string
  indicative: boolean
  horizon: string
  spend: number | null
  new_customers: number | null
  repeat_rate: number | null
  cac: number | null
  cac_newshare: number | null
  gp2_per_customer: number | null
  payback: number | null
  payback_newshare: number | null
}

export interface CacPaybackHorizonRow {
  channel_group: string
  segment: string
  segment_label: string
  is_channel_total: boolean
  new_customers_180: number | null
  cac_180: number | null
  gp2_180: number | null
  gp2_365: number | null
  gp2_uplift_pct: number | null
  payback_180: number | null
  payback_365: number | null
}

export interface CacPaybackResponse {
  available: boolean
  message: string | null
  attribution: string
  period_min: string | null
  period_max: string | null
  channels: CacPaybackChannelRow[]
  segments: CacPaybackSegmentRow[]
  horizon: CacPaybackHorizonRow[]
  files: {
    groups: Array<{ filename: string; uploaded_at: string }>
    segments: Array<{ filename: string; uploaded_at: string }>
    horizon: Array<{ filename: string; uploaded_at: string }>
  }
  missing_files: { groups: boolean; segments: boolean; horizon: boolean }
  as_of: string | null
  caveats: string[]
  footnotes: string[]
  warnings: Array<{ code: string; message: string }>
}

export async function getCacPayback(baseWeek: string): Promise<CacPaybackResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/cac-payback?base_week=${encodeURIComponent(baseWeek)}`,
    180_000,
    '/api/cac-payback',
  )
}

export interface KlaviyoEmailRow {
  kind: string
  name: string
  recipients: number
  unique_converters: number
  conversions: number | null
  conversion_rate: number | null
  revenue_usd: number
  revenue_sek: number | null
  campaign_count: number | null
  is_newsletter: boolean
}

export interface KlaviyoEmailResponse {
  available: boolean
  message: string | null
  source: string
  header_note: string
  timeframe: string
  flows: KlaviyoEmailRow[]
  newsletter: KlaviyoEmailRow | null
  total: {
    recipients: number
    unique_converters: number
    conversion_rate: number | null
    revenue_usd: number
    revenue_sek: number | null
  } | null
  fx: {
    applied: boolean
    source_currency?: string
    target_currency?: string
    provider?: string | null
    sample_rate?: number | null
    rate_date?: string | null
    error?: string | null
  }
  klaviyo: { key_configured: boolean; connected: boolean }
  files: Array<{ filename: string; uploaded_at: string }>
  as_of: string | null
  footnotes: string[]
  warnings: Array<{ code: string; message: string }>
}

export interface KlaviyoStatusResponse {
  configured: boolean
  connected: boolean
  error: string | null
  scopes_needed: string[]
}

export async function getKlaviyoEmail(baseWeek: string): Promise<KlaviyoEmailResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/klaviyo-email?base_week=${encodeURIComponent(baseWeek)}`,
    180_000,
    '/api/klaviyo-email',
  )
}

export async function getKlaviyoStatus(): Promise<KlaviyoStatusResponse> {
  const response = await fetchWithTimeout(`${API_BASE_URL}/api/klaviyo-status`)
  if (!response.ok) {
    const t = await response.text()
    throw new Error(describeHttpError(response.status, t))
  }
  return response.json()
}

export async function getRetentionByChannel(baseWeek: string): Promise<RetentionByChannelResponse> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/retention-by-channel?base_week=${encodeURIComponent(baseWeek)}`,
    180_000,
    '/api/retention-by-channel',
  )
}

export async function getAdjustedAmer(
  baseWeek: string,
  opts?: { includeCustomers?: boolean }
): Promise<AdjustedAmerResponse> {
  const params = new URLSearchParams({ base_week: baseWeek })
  if (opts?.includeCustomers === false) params.set('include_customers', 'false')
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/adjusted-amer?${params.toString()}`,
    180_000,
    '/api/adjusted-amer',
  )
}

export async function getAdjustedAmerRecruited(
  baseWeek: string
): Promise<AdjustedAmerResponse['recruited_vs_dropped']> {
  return fetchJsonWithTimeout(
    `${API_BASE_URL}/api/adjusted-amer/recruited-vs-dropped?base_week=${encodeURIComponent(baseWeek)}`,
    180_000,
    '/api/adjusted-amer/recruited-vs-dropped',
  )
}

export async function registerAdjustedAmerExpected(params: {
  baseWeek: string
  kind: string
  key: string
  netSales?: number
  marketingSpend?: number
}): Promise<AdjustedAmerResponse> {
  const body: Record<string, unknown> = {
    base_week: params.baseWeek,
    kind: params.kind,
    key: params.key,
  }
  if (params.netSales != null && params.marketingSpend != null) {
    body.net_sales = params.netSales
    body.marketing_spend = params.marketingSpend
  }
  try {
    const response = await fetchWithTimeout(
      `${API_BASE_URL}/api/adjusted-amer/validate-period`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
      180_000,
    )
    if (!response.ok) {
      const t = await response.text()
      try {
        const parsed = JSON.parse(t) as { detail?: unknown }
        if (typeof parsed.detail === 'string' && parsed.detail.trim()) {
          throw new Error(parsed.detail)
        }
      } catch (inner) {
        if (inner instanceof Error && inner.message && inner.message !== t) throw inner
      }
      throw new Error(describeHttpError(response.status, t))
    }
    return response.json() as Promise<AdjustedAmerResponse>
  } catch (e: unknown) {
    throw new Error(
      describeApiFetchFailure(e, { endpoint: '/api/adjusted-amer/validate-period', timeoutMs: 180_000 }),
    )
  }
}

export interface ClaimsBucket {
  label: string
  orders: number
  units: number
  product_cost_sek: number
  freight_sek: number
  discount_sek: number
  handling_sek?: number
  loss_sek?: number
  key?: string
}

export interface ClaimsOrderRow {
  order_ref: string
  created: string
  month: string
  country: string
  currency: string
  carrier: string
  freight_method: string
  reason: string
  units: number
  product_cost_sek: number
  freight_sek: number
  discount_sek: number
  handling_sek?: number
  handling_eur?: number
  handling_rate?: number
  items: string
}

export interface ClaimsResponse {
  available: boolean
  files_used: string[]
  notes: string[]
  totals: {
    orders: number
    units: number
    product_cost_sek: number
    freight_sek: number
    discount_sek: number
    surcharge_sek: number
    handling_sek?: number
    recorded_cost_sek: number
  }
  warehouse_handling?: {
    per_order_eur: number
    fees: { label: string; eur: number }[]
    rates_sek_per_eur: Record<string, number>
  }
  months: ClaimsBucket[]
  reasons: ClaimsBucket[]
  categories: ClaimsBucket[]
  countries: ClaimsBucket[]
  carriers: ClaimsBucket[]
  orders: ClaimsOrderRow[]
}

export async function getClaims(): Promise<ClaimsResponse> {
  // Claims is a small Cin7 CSV. A single Failed to fetch usually means Render
  // is 502 / restarting from a Qlik read on another page — retry like uploads.
  return fetchJsonWithHealthRetry<ClaimsResponse>(`${API_BASE_URL}/api/claims`, 20_000, '/api/claims')
}
