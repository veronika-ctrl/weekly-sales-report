'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import ReportLoadState from '@/components/ReportLoadState'
import { getClaims, hasBackend, type ClaimsBucket, type ClaimsResponse } from '@/lib/api'
import {
  hasNonZeroAmount,
  visibleClaimsTableColumns,
  type ClaimsTableColumn,
} from '@/lib/claims-columns'

function sek(value: number | null | undefined): string {
  if (value == null || Number.isNaN(Number(value))) return '—'
  return `${Number(value).toLocaleString('sv-SE', { maximumFractionDigits: 0 })} SEK`
}

function count(value: number | null | undefined): string {
  if (value == null || Number.isNaN(Number(value))) return '—'
  return Number(value).toLocaleString('sv-SE')
}

function Kpi({ title, value, hint }: { title: string; value: string; hint?: string }) {
  return (
    <Card>
      <CardHeader className="pb-2">
        <CardTitle className="text-sm font-medium text-gray-700">{title}</CardTitle>
      </CardHeader>
      <CardContent>
        <div className="text-2xl font-semibold text-gray-900">{value}</div>
        {hint ? <p className="text-xs text-muted-foreground mt-1">{hint}</p> : null}
      </CardContent>
    </Card>
  )
}

function moneyCell(column: ClaimsTableColumn, row: ClaimsBucket): string {
  if (column.id === 'orders') return count(row.orders)
  if (column.id === 'units') return count(row.units)
  if (column.id === 'product_cost_sek') return sek(row.product_cost_sek)
  if (column.id === 'freight_sek') return sek(row.freight_sek)
  if (column.id === 'handling_sek') return sek(row.handling_sek)
  return sek(row.discount_sek)
}

function MoneyTable({
  title,
  description,
  rows,
  firstColumn,
}: {
  title: string
  description?: string
  rows: ClaimsBucket[]
  firstColumn: string
}) {
  const columns = visibleClaimsTableColumns(rows)
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">{title}</CardTitle>
        {description ? <CardDescription>{description}</CardDescription> : null}
      </CardHeader>
      <CardContent className="overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-muted-foreground border-b">
              <th className="py-2 pr-3">{firstColumn}</th>
              {columns.map((column, index) => (
                <th
                  key={column.id}
                  className={`py-2 text-right${index < columns.length - 1 ? ' pr-3' : ''}`}
                >
                  {column.header}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key || row.label} className="border-b last:border-0">
                <td className="py-2 pr-3">{row.label}</td>
                {columns.map((column, index) => (
                  <td
                    key={column.id}
                    className={`py-2 text-right${index < columns.length - 1 ? ' pr-3' : ''}`}
                  >
                    {moneyCell(column, row)}
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </CardContent>
    </Card>
  )
}

export default function ClaimsPage() {
  const [data, setData] = useState<ClaimsResponse | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(true)
  const [reloadToken, setReloadToken] = useState(0)

  useEffect(() => {
    if (!hasBackend) {
      setLoading(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setError(null)
    getClaims()
      .then((payload) => {
        if (!cancelled) {
          setData(payload)
          setError(null)
        }
      })
      .catch((err: unknown) => {
        if (!cancelled) setError(err instanceof Error ? err.message : 'Failed to load claims')
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [reloadToken])

  if (!hasBackend) {
    return (
      <Card>
        <CardHeader>
          <CardTitle>Claims · Cin7</CardTitle>
          <CardDescription>Configure the API URL to load this report.</CardDescription>
        </CardHeader>
      </Card>
    )
  }

  if (loading || error) {
    return (
      <ReportLoadState
        loading={loading}
        error={error}
        empty={false}
        onRetry={() => setReloadToken((n) => n + 1)}
        loadingTitle="Loading Cin7 claim orders"
        loadingHint="This page does not read Qlik. If the API is restarting, wait — claim files stay on the server. You do not need to re-upload."
        emptyHint=""
      />
    )
  }

  const totals = data?.totals
  const showShippingKpi = hasNonZeroAmount([totals], 'freight_sek')
  const showDiscountKpi = hasNonZeroAmount([totals], 'discount_sek')
  const showHandlingKpi = hasNonZeroAmount([totals], 'handling_sek')
  const showOrderShipping = hasNonZeroAmount(data?.orders ?? [], 'freight_sek')
  const showOrderDiscount = hasNonZeroAmount(data?.orders ?? [], 'discount_sek')
  const showOrderHandling = hasNonZeroAmount(data?.orders ?? [], 'handling_sek')
  const fees = data?.warehouse_handling

  return (
    <div className="space-y-8">
      <div>
        <h2 className="text-lg font-semibold text-gray-900">Claims · Cin7</h2>
        <p className="text-sm text-muted-foreground mt-1 max-w-3xl">
          Claim orders created in Cin7. They are not part of Shopify. A later export replaces an order that is already loaded.
        </p>
        {data?.files_used?.length ? (
          <p className="text-xs text-muted-foreground mt-1">Files: {data.files_used.join(', ')}</p>
        ) : null}
      </div>

      {(data?.notes ?? []).map((note) => (
        <div key={note} className="text-sm text-amber-950 bg-amber-50 border border-amber-200 rounded p-3">
          {note}
        </div>
      ))}

      {data && !data.available ? (
        <Card>
          <CardHeader>
            <CardTitle>No claim orders loaded</CardTitle>
            <CardDescription>
              Upload the Cin7 orders export on{' '}
              <Link href="/settings" className="underline font-medium">
                Settings
              </Link>
              , in Claims orders — Cin7.
            </CardDescription>
          </CardHeader>
        </Card>
      ) : null}

      {totals && data?.available ? (
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
          <Kpi title="Claim orders" value={count(totals.orders)} hint={`${count(totals.units)} replacement units`} />
          <Kpi title="Total loss" value={sek(totals.recorded_cost_sek)} hint="Landed cost, shipping, warehouse handling and discounts" />
          <Kpi title="Landed cost" value={sek(totals.product_cost_sek)} hint="Replacement cost in SEK" />
          {showShippingKpi ? (
            <Kpi title="Shipping cost" value={sek(totals.freight_sek)} hint="2026 carrier price, converted to SEK" />
          ) : null}
          {showHandlingKpi ? (
            <Kpi
              title="Warehouse handling"
              value={sek(totals.handling_sek)}
              hint={fees ? `€${fees.per_order_eur.toFixed(2)} per claim order, converted to SEK` : 'Once per claim order'}
            />
          ) : null}
          {showDiscountKpi ? (
            <Kpi title="Extra discounts" value={sek(totals.discount_sek)} hint="Order and line discounts" />
          ) : null}
        </div>
      ) : null}

      {fees && data?.available ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Warehouse handling fees</CardTitle>
            <CardDescription>
              Applied once per claim order, not per line. €{fees.per_order_eur.toFixed(2)} converted with the same
              ECB EUR to SEK rate as shipping
              {fees.rates_sek_per_eur['2026-09'] != null
                ? ` (${fees.rates_sek_per_eur['2026-09']} SEK per EUR in September 2026, ${fees.rates_sek_per_eur['2026-10']} in October 2026, ${fees.rates_sek_per_eur.default} otherwise)`
                : ''}
              .
            </CardDescription>
          </CardHeader>
          <CardContent>
            <table className="w-full text-sm max-w-md">
              <thead>
                <tr className="text-left text-muted-foreground border-b">
                  <th className="py-2 pr-3">Fee</th>
                  <th className="py-2 text-right">EUR per order</th>
                </tr>
              </thead>
              <tbody>
                {fees.fees.map((fee) => (
                  <tr key={fee.label} className="border-b last:border-0">
                    <td className="py-2 pr-3">{fee.label}</td>
                    <td className="py-2 text-right">€{fee.eur.toFixed(2)}</td>
                  </tr>
                ))}
                <tr>
                  <td className="py-2 pr-3 font-medium">Total</td>
                  <td className="py-2 text-right font-medium">€{fees.per_order_eur.toFixed(2)}</td>
                </tr>
              </tbody>
            </table>
          </CardContent>
        </Card>
      ) : null}

      {data?.reasons?.length ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Claim reasons</CardTitle>
            <CardDescription>
              One row per reason. Sent claims are orders. Total loss is landed cost, shipping, warehouse handling and discounts, in SEK.
              Lost order, missing item, and product claim, matched from Internal Comments (close wording counts). Customer PO number is used only when Internal Comments is empty. Anything else is Other / unspecified.
            </CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground border-b">
                  <th className="py-2 pr-3">Reason</th>
                  <th className="py-2 pr-3 text-right">Sent claims</th>
                  <th className="py-2 text-right">Total loss</th>
                </tr>
              </thead>
              <tbody>
                {data.reasons.map((row) => (
                  <tr key={row.key || row.label} className="border-b last:border-0">
                    <td className="py-2 pr-3">{row.label}</td>
                    <td className="py-2 pr-3 text-right">{count(row.orders)}</td>
                    <td className="py-2 text-right">{sek(row.loss_sek)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      ) : null}

      {data?.months?.length ? (
        <MoneyTable title="Claims by month" firstColumn="Month" rows={data.months} />
      ) : null}

      <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
        {data?.categories?.length ? (
          <MoneyTable
            title="Replacement product"
            description="An order with two product types is counted in each type."
            firstColumn="Product"
            rows={data.categories}
          />
        ) : null}
        {data?.countries?.length ? <MoneyTable title="Destination country" firstColumn="Country" rows={data.countries} /> : null}
      </div>

      {data?.carriers?.length ? (
        <MoneyTable title="Shipping method" firstColumn="Method" rows={data.carriers} />
      ) : null}

      {data?.orders?.length ? (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">Orders</CardTitle>
            <CardDescription>Customer names, emails and addresses are not shown.</CardDescription>
          </CardHeader>
          <CardContent className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead>
                <tr className="text-left text-muted-foreground border-b">
                  <th className="py-2 pr-3">Order</th>
                  <th className="py-2 pr-3">Date</th>
                  <th className="py-2 pr-3">Country</th>
                  <th className="py-2 pr-3">Type</th>
                  <th className="py-2 pr-3">Shipping</th>
                  <th className="py-2 pr-3 text-right">Units</th>
                  <th
                    className={`py-2 text-right${showOrderShipping || showOrderHandling || showOrderDiscount ? ' pr-3' : ''}`}
                  >
                    Landed cost
                  </th>
                  {showOrderShipping ? (
                    <th className={`py-2 text-right${showOrderHandling || showOrderDiscount ? ' pr-3' : ''}`}>
                      Shipping cost
                    </th>
                  ) : null}
                  {showOrderHandling ? (
                    <th className={`py-2 text-right${showOrderDiscount ? ' pr-3' : ''}`}>Warehouse handling</th>
                  ) : null}
                  {showOrderDiscount ? <th className="py-2 text-right">Discount</th> : null}
                </tr>
              </thead>
              <tbody>
                {data.orders.map((row) => (
                  <tr key={row.order_ref} className="border-b last:border-0 align-top">
                    <td className="py-2 pr-3">
                      {row.order_ref}
                      <span className="block text-xs text-muted-foreground">{row.items}</span>
                    </td>
                    <td className="py-2 pr-3 whitespace-nowrap">{row.created}</td>
                    <td className="py-2 pr-3">{row.country}</td>
                    <td className="py-2 pr-3">{row.reason}</td>
                    <td className="py-2 pr-3">{row.freight_method}</td>
                    <td className="py-2 pr-3 text-right">{count(row.units)}</td>
                    <td
                      className={`py-2 text-right${showOrderShipping || showOrderHandling || showOrderDiscount ? ' pr-3' : ''}`}
                    >
                      {sek(row.product_cost_sek)}
                    </td>
                    {showOrderShipping ? (
                      <td className={`py-2 text-right${showOrderHandling || showOrderDiscount ? ' pr-3' : ''}`}>
                        {sek(row.freight_sek)}
                      </td>
                    ) : null}
                    {showOrderHandling ? (
                      <td className={`py-2 text-right${showOrderDiscount ? ' pr-3' : ''}`}>
                        {sek(row.handling_sek)}
                      </td>
                    ) : null}
                    {showOrderDiscount ? (
                      <td className="py-2 text-right">{sek(row.discount_sek)}</td>
                    ) : null}
                  </tr>
                ))}
              </tbody>
            </table>
          </CardContent>
        </Card>
      ) : null}
    </div>
  )
}
