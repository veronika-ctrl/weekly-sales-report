"""Table 1 metrics calculation module."""

import gc
import hashlib
import json
import threading
from pathlib import Path
from typing import Any, Dict, Optional

import pandas as pd
from loguru import logger

from weekly_report.src.adapters import qlik, dema, dema_gm2, shopify
from weekly_report.src.metrics.discounts_sales import _normalize_customer_segment
from weekly_report.src.periods.calculator import (
    get_week_date_range,
    get_ytd_periods_for_week,
    get_mtd_periods_for_week,
    get_periods_for_week,
)
from weekly_report.src.cache.manager import raw_data_cache

# Render is 2GB. Two overlapping Qlik Excel loads OOM the service and every
# browser tab then shows TypeError: Failed to fetch until it restarts.
_raw_data_load_lock = threading.Lock()

# Columns Table 1 actually sums. The rest of the Qlik export (product text,
# Shopify, a second cached week) is what pushed the 2GB instance over its limit.
TABLE1_QLIK_COLUMNS = (
    "Date",
    "Sales Channel",
    "Gross Revenue",
    "Net Revenue",
    "Returns",
    "Country",
    "New/Returning Customer",
    "Customer E-mail",
)

# Audience / contribution / country pages still call load_all_raw_data. They
# must not pd.read_excel the full ~100MB xlsx — that restarts Render (502) and
# then Settings uploads fail with Failed to fetch.
ALL_RAW_QLIK_COLUMNS = (
    "Date",
    "Sales Channel",
    "Country",
    "Gender",
    "Product Category",
    "Product",
    "Color",
    "Gross Revenue",
    "Net Revenue",
    "Returns",
    "Sales Qty",
    "New/Returning Customer",
    "Customer E-mail",
    "Order No",
)


def _online_segment_net_revenue(qlik_df: pd.DataFrame, cust_seg: pd.Series) -> tuple[float, float]:
    """Online net revenue for new vs returning customers. Returns (new_net, returning_net)."""
    if qlik_df is None or qlik_df.empty:
        return 0.0, 0.0
    if "Sales Channel" not in qlik_df.columns or "Net Revenue" not in qlik_df.columns:
        return 0.0, 0.0
    online = qlik_df["Sales Channel"].astype(str).str.strip().str.lower().eq("online")
    net = pd.to_numeric(qlik_df["Net Revenue"], errors="coerce").fillna(0.0)
    new_net = float(net.loc[online & cust_seg.eq("new")].sum())
    ret_net = float(net.loc[online & cust_seg.eq("returning")].sum())
    return new_net, ret_net


def calculate_table1_metrics(
    qlik_df: pd.DataFrame, 
    dema_spend_df: pd.DataFrame, 
    dema_gm2_df: pd.DataFrame, 
    period_week: str
) -> Dict[str, Any]:
    """
    Calculate all 13 metrics for Table 1 from Qlik and Dema data.
    
    Args:
        qlik_df: Qlik data DataFrame
        dema_spend_df: Dema spend data DataFrame  
        dema_gm2_df: Dema GM2 data DataFrame
        period_week: ISO week string like '2025-42'
        
    Returns:
        Dictionary with all 13 metrics:
        {
            'online_gross_revenue': 1145000,
            'returns': 24000,
            'return_rate_pct': 2.1,
            'online_net_revenue': 1121000,
            'retail_concept_store': 55000,
            'retail_popups_outlets': 0,
            'retail_net_revenue': 55000,
            'wholesale_net_revenue': 0,
            'total_net_revenue': 1176000,
            'returning_customers': 418,
            'returning_customers_net_revenue': 800000,
            'new_customers': 189,
            'new_customers_net_revenue': 321000,
            'marketing_spend': 359000,
            'online_cost_of_sale_3': 99000
        }
    """
    
    logger.info(f"Calculating Table 1 metrics for period {period_week}")
    
    # Get date range for filtering
    date_range = get_week_date_range(period_week)
    start_date = pd.to_datetime(date_range['start'])
    end_date = pd.to_datetime(date_range['end'])
    
    # Normalize column names and critical fields to avoid locale/whitespace issues
    qlik_df = qlik_df.copy()
    qlik_df.columns = qlik_df.columns.str.strip()
    if 'Sales Channel' in qlik_df.columns:
        qlik_df['Sales Channel'] = qlik_df['Sales Channel'].astype(str).str.strip()
    if 'Country' in qlik_df.columns:
        qlik_df['Country'] = qlik_df['Country'].astype(str).str.strip()

    # Pre-parse dates once to avoid repeated conversions and handle invalids
    if 'Date' in qlik_df.columns:
        qlik_df['Date'] = pd.to_datetime(qlik_df['Date'], errors='coerce')
    
    # Filter Qlik data to the specific week
    qlik_filtered = qlik_df[
        (qlik_df['Date'] >= start_date) & 
        (qlik_df['Date'] <= end_date)
    ].copy()
    
    logger.debug(f"Filtered Qlik data to {len(qlik_filtered)} records for {period_week}")
    
    # Filter Dema data to the specific week
    dema_spend_df = dema_spend_df.copy()
    dema_spend_df.columns = dema_spend_df.columns.str.strip()
    spend_date_col = _dema_date_column(dema_spend_df)
    if spend_date_col:
        dema_spend_df[spend_date_col] = pd.to_datetime(dema_spend_df[spend_date_col], errors='coerce')
        dema_spend_filtered = dema_spend_df[
            (dema_spend_df[spend_date_col] >= start_date) &
            (dema_spend_df[spend_date_col] <= end_date)
        ].copy()
    else:
        dema_spend_filtered = dema_spend_df.iloc[0:0].copy()
    
    dema_gm2_df = dema_gm2_df.copy()
    dema_gm2_df.columns = dema_gm2_df.columns.str.strip()
    gm2_date_col = _dema_date_column(dema_gm2_df)
    if gm2_date_col:
        dema_gm2_df[gm2_date_col] = pd.to_datetime(dema_gm2_df[gm2_date_col], errors='coerce')
        dema_gm2_filtered = dema_gm2_df[
            (dema_gm2_df[gm2_date_col] >= start_date) &
            (dema_gm2_df[gm2_date_col] <= end_date)
        ].copy()
    else:
        dema_gm2_filtered = dema_gm2_df.iloc[0:0].copy()
    
    logger.debug(f"Filtered Dema spend data to {len(dema_spend_filtered)} records")
    logger.debug(f"Filtered Dema GM2 data to {len(dema_gm2_filtered)} records")
    
    metrics = {}
    
    # 1. Online Gross Revenue = SUM(Gross Revenue WHERE Sales Channel = 'Online')
    # Guard against missing columns
    if 'Sales Channel' in qlik_filtered.columns and 'Gross Revenue' in qlik_filtered.columns:
        online_gross_revenue = qlik_filtered[
            qlik_filtered['Sales Channel'] == 'Online'
        ]['Gross Revenue'].sum()
    else:
        online_gross_revenue = 0.0
    metrics['online_gross_revenue'] = float(online_gross_revenue)
    
    # 4. Online Net Revenue = SUM(Net Revenue WHERE Sales Channel = 'Online')
    if 'Sales Channel' in qlik_filtered.columns and 'Net Revenue' in qlik_filtered.columns:
        online_net_revenue = qlik_filtered[
            qlik_filtered['Sales Channel'] == 'Online'
        ]['Net Revenue'].sum()
    else:
        online_net_revenue = 0.0
    metrics['online_net_revenue'] = float(online_net_revenue)

    # 2. Returns = Gross - Net when Net Revenue exists; else SUM(Returns) column
    if 'Sales Channel' in qlik_filtered.columns and 'Net Revenue' in qlik_filtered.columns:
        returns = max(0.0, float(online_gross_revenue - online_net_revenue))
    else:
        returns = qlik_filtered['Returns'].sum() if 'Returns' in qlik_filtered.columns else 0.0
    metrics['returns'] = float(returns)

    # 3. Return Rate % = (Returns / Online Gross Revenue) * 100 (returns as share of gross, typically 5–6%)
    if online_gross_revenue > 0:
        return_rate_pct = (returns / online_gross_revenue) * 100
    else:
        return_rate_pct = 0.0
    metrics['return_rate_pct'] = round(return_rate_pct, 1)
    
    # 5. Retail Concept Store = SUM(Net Revenue WHERE Sales Channel = 'Retail' AND Country != 'Outlet')
    if 'Sales Channel' in qlik_filtered.columns and 'Country' in qlik_filtered.columns and 'Net Revenue' in qlik_filtered.columns:
        retail_concept_store = qlik_filtered[
            (qlik_filtered['Sales Channel'] == 'Retail') & 
            (qlik_filtered['Country'] != 'Outlet')
        ]['Net Revenue'].sum()
    else:
        retail_concept_store = 0.0
    metrics['retail_concept_store'] = float(retail_concept_store)
    
    # 6. Retail Pop-ups, Outlets = SUM(Net Revenue WHERE Sales Channel = 'Retail' AND Country = 'Outlet')
    retail_popups_outlets = qlik_filtered[
        (qlik_filtered['Sales Channel'] == 'Retail') & 
        (qlik_filtered['Country'] == 'Outlet')
    ]['Net Revenue'].sum()
    metrics['retail_popups_outlets'] = float(retail_popups_outlets)
    
    # 7. Retail Net Revenue = Retail Concept Store + Retail Pop-ups
    retail_net_revenue = retail_concept_store + retail_popups_outlets
    metrics['retail_net_revenue'] = float(retail_net_revenue)
    
    # 8. Wholesale Net Revenue = SUM(Net Revenue WHERE Sales Channel = 'Wholesale')
    wholesale_net_revenue = qlik_filtered[
        qlik_filtered['Sales Channel'] == 'Wholesale'
    ]['Net Revenue'].sum()
    metrics['wholesale_net_revenue'] = float(wholesale_net_revenue)
    
    # 9. Total Net Revenue = Online Net Revenue + Retail Net Revenue + Wholesale
    total_net_revenue = online_net_revenue + retail_net_revenue + wholesale_net_revenue
    metrics['total_net_revenue'] = float(total_net_revenue)
    
    # 10–11. Customer segments: normalize labels (Swedish "ny", casing) like Online KPIs / Audience
    _cust_seg = (
        qlik_filtered['New/Returning Customer'].map(_normalize_customer_segment)
        if 'New/Returning Customer' in qlik_filtered.columns
        else pd.Series(pd.NA, index=qlik_filtered.index, dtype=object)
    )
    # Online customers only: London POS orders are Retail after load.
    _online_rows = (
        qlik_filtered['Sales Channel'].astype(str).str.strip().eq('Online')
        if 'Sales Channel' in qlik_filtered.columns
        else pd.Series(True, index=qlik_filtered.index)
    )
    returning_customers = qlik_filtered.loc[_online_rows & _cust_seg.eq('returning'), 'Customer E-mail'].nunique()
    metrics['returning_customers'] = int(returning_customers)
    new_customers = qlik_filtered.loc[_online_rows & _cust_seg.eq('new'), 'Customer E-mail'].nunique()
    metrics['new_customers'] = int(new_customers)

    # Segment net sales = SUM(Net Revenue WHERE Sales Channel = 'Online' AND New/Returning Customer)
    new_customers_net_sales, returning_customers_net_sales = _online_segment_net_revenue(
        qlik_filtered, _cust_seg
    )
    metrics['new_customers_net_revenue'] = new_customers_net_sales
    metrics['returning_customers_net_revenue'] = returning_customers_net_sales
    
    # 12. Marketing Spend = SUM(Marketing spend från dema_spend)
    marketing_spend = dema_spend_filtered['Marketing spend'].sum()
    metrics['marketing_spend'] = float(marketing_spend)
    
    # 13. Online Cost of Sale(3) = (Marketing Spend / Online Gross Revenue) * 100
    if online_gross_revenue > 0:
        online_cost_of_sale_3 = (marketing_spend / online_gross_revenue) * 100
    else:
        online_cost_of_sale_3 = 0.0
    metrics['online_cost_of_sale_3'] = round(online_cost_of_sale_3, 1)

    # 14. eMER = New customers net sales / Marketing spend (effective Marketing Efficiency Ratio)
    if marketing_spend > 0:
        emer = new_customers_net_sales / marketing_spend
    else:
        emer = 0.0
    metrics['emer'] = round(emer, 1)
    
    logger.info(f"Calculated {len(metrics)} metrics for {period_week}")
    logger.debug(f"Sample metrics: {dict(list(metrics.items())[:3])}")
    
    return metrics


def _narrow_dema(df: pd.DataFrame) -> pd.DataFrame:
    """Keep the date and marketing-spend columns and attach iso_week."""
    if df is None or df.empty:
        return df
    renamed = df.copy()
    renamed.columns = renamed.columns.astype(str).str.strip()
    keep = [col for col in renamed.columns if col in {"Days", "Day", "Marketing spend"}]
    slim = renamed.loc[:, keep].copy() if keep else renamed.iloc[0:0].copy()
    del renamed
    date_col = _dema_date_column(slim)
    if date_col:
        slim[date_col] = pd.to_datetime(slim[date_col], errors="coerce")
        iso_cal = slim[date_col].dt.isocalendar()
        slim["iso_week"] = iso_cal["year"].astype(str) + "-" + iso_cal["week"].astype(str).str.zfill(2)
    return slim


def load_summary_frames(data_path: Path) -> Dict[str, pd.DataFrame]:
    """Qlik columns and Dema files for Summary.

    Shopify is not an input to these metrics, so it is not read. The frames
    are not put in raw_data_cache; callers drop them after the metric dict exists.
    """
    logger.info(f"Loading summary frames from {data_path}")
    qlik_df = qlik.load_qlik_columns(data_path, TABLE1_QLIK_COLUMNS)
    dema_spend = _narrow_dema(dema.load_data(data_path))
    dema_gm2_df = _narrow_dema(dema_gm2.load_data(data_path))
    gc.collect()
    return {"qlik": qlik_df, "dema_spend": dema_spend, "dema_gm2": dema_gm2_df}


def load_all_raw_data(data_path: Path) -> Dict[str, pd.DataFrame]:
    """
    Load all raw data files ONCE for efficient reuse across multiple periods.
    Uses in-memory cache to avoid reloading large Excel files.
    
    Args:
        data_path: Path to raw data directory (e.g., data/raw/2025-42)
        
    Returns:
        Dictionary with loaded DataFrames:
        {
            'qlik': DataFrame,
            'dema_spend': DataFrame,
            'dema_gm2': DataFrame
        }
    """
    data_path_str = str(data_path)

    cached_data = raw_data_cache.get(data_path_str)
    if cached_data:
        return cached_data

    with _raw_data_load_lock:
        cached_data = raw_data_cache.get(data_path_str)
        if cached_data:
            return cached_data

        return _load_all_raw_data_uncached(data_path, data_path_str)


def _load_all_raw_data_uncached(data_path: Path, data_path_str: str) -> Dict[str, pd.DataFrame]:
    # Drop any previously cached week before pandas allocates the next export.
    raw_data_cache.clear()
    gc.collect()
    logger.info(f"Loading all raw data from {data_path}")

    data_sources = {}
    
    # Load Qlik data
    try:
        data_sources['qlik'] = qlik.load_qlik_columns(data_path, ALL_RAW_QLIK_COLUMNS)
        logger.info(f"Loaded Qlik columns: {data_sources['qlik'].shape}")
    except FileNotFoundError as e:
        logger.error(f"Qlik data not found: {e}")
        raise
    
    # Load Dema spend data
    try:
        data_sources['dema_spend'] = dema.load_data(data_path)
        logger.info(f"Loaded Dema spend data: {data_sources['dema_spend'].shape}")
    except FileNotFoundError as e:
        logger.error(f"Dema spend data not found: {e}")
        raise
    
    # Load Dema GM2 data
    try:
        data_sources['dema_gm2'] = dema_gm2.load_data(data_path)
        logger.info(f"Loaded Dema GM2 data: {data_sources['dema_gm2'].shape}")
    except FileNotFoundError as e:
        logger.error(f"Dema GM2 data not found: {e}")
        raise
    
    # Load Shopify data
    try:
        data_sources['shopify'] = shopify.load_data(data_path)
        logger.info(f"Loaded Shopify data: {data_sources['shopify'].shape}")
    except FileNotFoundError as e:
        logger.warning(f"Shopify data not found: {e}")
        data_sources['shopify'] = pd.DataFrame()
    
    # Pre-calculate ISO weeks for all dataframes to optimize repeated access
    # This avoids repeated datetime calculations in each metric function
    logger.info("Pre-calculating ISO weeks for all dataframes...")
    
    # Add ISO week to Qlik data if Date column exists
    if not data_sources['qlik'].empty and 'Date' in data_sources['qlik'].columns:
        data_sources['qlik']['Date'] = pd.to_datetime(data_sources['qlik']['Date'], errors='coerce')
        iso_cal = data_sources['qlik']['Date'].dt.isocalendar()
        data_sources['qlik']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
        logger.info("Added iso_week column to Qlik data")
    
    # Add ISO week to Dema spend data if Days/Day column exists
    spend_date_col = _dema_date_column(data_sources['dema_spend'])
    if not data_sources['dema_spend'].empty and spend_date_col:
        data_sources['dema_spend'][spend_date_col] = pd.to_datetime(
            data_sources['dema_spend'][spend_date_col], errors='coerce'
        )
        iso_cal = data_sources['dema_spend'][spend_date_col].dt.isocalendar()
        data_sources['dema_spend']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
        logger.info("Added iso_week column to Dema spend data")
    
    # Add ISO week to Dema GM2 data if Days/Day column exists
    gm2_date_col = _dema_date_column(data_sources['dema_gm2'])
    if not data_sources['dema_gm2'].empty and gm2_date_col:
        data_sources['dema_gm2'][gm2_date_col] = pd.to_datetime(
            data_sources['dema_gm2'][gm2_date_col], errors='coerce'
        )
        iso_cal = data_sources['dema_gm2'][gm2_date_col].dt.isocalendar()
        data_sources['dema_gm2']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
        logger.info("Added iso_week column to Dema GM2 data")
    
    # Add ISO week to Shopify data (Day / Dag / Date — prefer Day for native Shopify exports)
    if not data_sources['shopify'].empty:
        if 'Day' in data_sources['shopify'].columns:
            data_sources['shopify']['Day'] = pd.to_datetime(data_sources['shopify']['Day'], errors='coerce')
            iso_cal = data_sources['shopify']['Day'].dt.isocalendar()
            data_sources['shopify']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
            logger.info("Added iso_week column to Shopify data (Day)")
        elif 'Dag' in data_sources['shopify'].columns:
            data_sources['shopify']['Dag'] = pd.to_datetime(data_sources['shopify']['Dag'], errors='coerce')
            iso_cal = data_sources['shopify']['Dag'].dt.isocalendar()
            data_sources['shopify']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
            logger.info("Added iso_week column to Shopify data (Dag)")
        elif 'Date' in data_sources['shopify'].columns:
            data_sources['shopify']['Date'] = pd.to_datetime(data_sources['shopify']['Date'], errors='coerce')
            iso_cal = data_sources['shopify']['Date'].dt.isocalendar()
            data_sources['shopify']['iso_week'] = iso_cal['year'].astype(str) + '-' + iso_cal['week'].astype(str).str.zfill(2)
            logger.info("Added iso_week column to Shopify data (Date)")
    
    # Cache the loaded data
    raw_data_cache.set(data_path_str, data_sources)
    
    logger.info(f"Successfully loaded and cached all raw data sources with pre-calculated ISO weeks")
    return data_sources


def _dema_date_column(df: pd.DataFrame) -> Optional[str]:
    """Return the date column name in a DEMA frame (Days or Day)."""
    if "Days" in df.columns:
        return "Days"
    if "Day" in df.columns:
        return "Day"
    return None


def _slice_iso_week(df: pd.DataFrame, period_week: str, date_col: Optional[str]) -> pd.DataFrame:
    """Rows for one ISO week. Does not copy the rest of the frame or mutate it."""
    if "iso_week" in df.columns:
        mask = df["iso_week"].astype(str) == period_week
    else:
        if not date_col or date_col not in df.columns:
            raise ValueError(f"Cannot filter data for {period_week}")
        dates = pd.to_datetime(df[date_col], errors="coerce")
        iso = dates.dt.isocalendar()
        week = iso["year"].astype(str) + "-" + iso["week"].astype(str).str.zfill(2)
        mask = week == period_week
    return df.loc[mask].copy()


def filter_data_for_period(all_data: Dict[str, pd.DataFrame], period_week: str) -> Dict[str, pd.DataFrame]:
    """
    Filter pre-loaded data for specific ISO week.
    
    Args:
        all_data: Dictionary with all raw DataFrames
        period_week: ISO week string like '2025-42'
        
    Returns:
        Dictionary with filtered DataFrames for the period
    """
    logger.info(f"Filtering data for period {period_week}")
    
    filtered_data = {}
    
    qlik_data = all_data['qlik']
    if 'iso_week' not in qlik_data.columns and 'Date' not in qlik_data.columns:
        logger.error(f"No Date column found in Qlik data for filtering")
        raise ValueError(f"Cannot filter Qlik data for {period_week}")
    filtered_data['qlik'] = _slice_iso_week(qlik_data, period_week, 'Date')
    logger.info(f"Filtered Qlik data for {period_week}: {filtered_data['qlik'].shape}")
    
    dema_spend_data = all_data['dema_spend']
    spend_date_col = _dema_date_column(dema_spend_data)
    if 'iso_week' not in dema_spend_data.columns and not spend_date_col:
        logger.error(f"No Days/Day column found in Dema spend data for filtering")
        raise ValueError(f"Cannot filter Dema spend data for {period_week}")
    filtered_data['dema_spend'] = _slice_iso_week(dema_spend_data, period_week, spend_date_col)
    logger.info(f"Filtered Dema spend data for {period_week}: {filtered_data['dema_spend'].shape}")
    
    dema_gm2_data = all_data['dema_gm2']
    gm2_date_col = _dema_date_column(dema_gm2_data)
    if 'iso_week' not in dema_gm2_data.columns and not gm2_date_col:
        logger.error(f"No Days/Day column found in Dema GM2 data for filtering")
        raise ValueError(f"Cannot filter Dema GM2 data for {period_week}")
    filtered_data['dema_gm2'] = _slice_iso_week(dema_gm2_data, period_week, gm2_date_col)
    logger.info(f"Filtered Dema GM2 data for {period_week}: {filtered_data['dema_gm2'].shape}")
    
    logger.info(f"Successfully filtered all data for {period_week}")
    return filtered_data


def filter_data_for_date_range(all_data: Dict[str, pd.DataFrame], start_date: str, end_date: str) -> Dict[str, pd.DataFrame]:
    """
    Filter pre-loaded data for specific date range (for YTD calculations).
    
    Args:
        all_data: Dictionary with all raw DataFrames
        start_date: Start date string like '2025-04-01'
        end_date: End date string like '2025-10-19'
        
    Returns:
        Dictionary with filtered DataFrames for the date range
    """
    logger.info(f"Filtering data for date range {start_date} to {end_date}")
    
    filtered_data = {}
    start_dt = pd.to_datetime(start_date)
    end_dt = pd.to_datetime(end_date)

    def _slice_dates(df: pd.DataFrame, date_col: str) -> pd.DataFrame:
        dates = pd.to_datetime(df[date_col], errors='coerce')
        return df.loc[(dates >= start_dt) & (dates <= end_dt)].copy()
    
    # Filter Qlik data by date range
    qlik_data = all_data['qlik']
    if 'Date' in qlik_data.columns:
        filtered_data['qlik'] = _slice_dates(qlik_data, 'Date')
        logger.info(f"Filtered Qlik data for date range: {filtered_data['qlik'].shape}")
    else:
        logger.error(f"No Date column found in Qlik data for filtering")
        raise ValueError(f"Cannot filter Qlik data for date range {start_date} to {end_date}")
    
    # Filter Dema spend data by date range
    dema_spend_data = all_data['dema_spend']
    spend_date_col = _dema_date_column(dema_spend_data)
    if spend_date_col:
        filtered_data['dema_spend'] = _slice_dates(dema_spend_data, spend_date_col)
        logger.info(f"Filtered Dema spend data for date range: {filtered_data['dema_spend'].shape}")
    else:
        logger.error(f"No Days/Day column found in Dema spend data for filtering")
        raise ValueError(f"Cannot filter Dema spend data for date range {start_date} to {end_date}")
    
    # Filter Dema GM2 data by date range
    dema_gm2_data = all_data['dema_gm2']
    gm2_date_col = _dema_date_column(dema_gm2_data)
    if gm2_date_col:
        filtered_data['dema_gm2'] = _slice_dates(dema_gm2_data, gm2_date_col)
        logger.info(f"Filtered Dema GM2 data for date range: {filtered_data['dema_gm2'].shape}")
    else:
        logger.error(f"No Days/Day column found in Dema GM2 data for filtering")
        raise ValueError(f"Cannot filter Dema GM2 data for date range {start_date} to {end_date}")
    
    logger.info(f"Successfully filtered all data for date range {start_date} to {end_date}")
    return filtered_data


def calculate_table1_metrics_for_date_range(
    qlik_df: pd.DataFrame, 
    dema_spend_df: pd.DataFrame, 
    dema_gm2_df: pd.DataFrame, 
    start_date: str,
    end_date: str
) -> Dict[str, Any]:
    """
    Calculate all 13 metrics for Table 1 from Qlik and Dema data for a date range.
    
    Args:
        qlik_df: Qlik data DataFrame
        dema_spend_df: Dema spend data DataFrame  
        dema_gm2_df: Dema GM2 data DataFrame
        start_date: Start date string like '2025-04-01'
        end_date: End date string like '2025-10-19'
        
    Returns:
        Dictionary with all 13 metrics
    """
    
    logger.info(f"Calculating Table 1 metrics for date range {start_date} to {end_date}")
    
    metrics = {}
    
    # 1. Online Gross Revenue = SUM(Gross Revenue WHERE Sales Channel = 'Online')
    online_gross_revenue = qlik_df[
        qlik_df['Sales Channel'] == 'Online'
    ]['Gross Revenue'].sum()
    metrics['online_gross_revenue'] = float(online_gross_revenue)

    # 4. Online Net Revenue = SUM(Net Revenue WHERE Sales Channel = 'Online')
    online_net_revenue = qlik_df[
        qlik_df['Sales Channel'] == 'Online'
    ]['Net Revenue'].sum()
    metrics['online_net_revenue'] = float(online_net_revenue)

    # 2. Returns = Gross - Net (returns as share of gross, typically 5–6%)
    returns = max(0.0, float(online_gross_revenue - online_net_revenue))
    metrics['returns'] = float(returns)

    # 3. Return Rate % = (Returns / Online Gross Revenue) * 100
    if online_gross_revenue > 0:
        return_rate_pct = (returns / online_gross_revenue) * 100
    else:
        return_rate_pct = 0.0
    metrics['return_rate_pct'] = round(return_rate_pct, 1)
    
    # 5. Retail Concept Store = SUM(Net Revenue WHERE Sales Channel = 'Retail' AND Country != 'Outlet')
    retail_concept_store = qlik_df[
        (qlik_df['Sales Channel'] == 'Retail') & 
        (qlik_df['Country'] != 'Outlet')
    ]['Net Revenue'].sum()
    metrics['retail_concept_store'] = float(retail_concept_store)
    
    # 6. Retail Pop-ups, Outlets = SUM(Net Revenue WHERE Sales Channel = 'Retail' AND Country = 'Outlet')
    retail_popups_outlets = qlik_df[
        (qlik_df['Sales Channel'] == 'Retail') & 
        (qlik_df['Country'] == 'Outlet')
    ]['Net Revenue'].sum()
    metrics['retail_popups_outlets'] = float(retail_popups_outlets)
    
    # 7. Retail Net Revenue = Retail Concept Store + Retail Pop-ups
    retail_net_revenue = retail_concept_store + retail_popups_outlets
    metrics['retail_net_revenue'] = float(retail_net_revenue)
    
    # 8. Wholesale Net Revenue = SUM(Net Revenue WHERE Sales Channel = 'Wholesale')
    wholesale_net_revenue = qlik_df[
        qlik_df['Sales Channel'] == 'Wholesale'
    ]['Net Revenue'].sum()
    metrics['wholesale_net_revenue'] = float(wholesale_net_revenue)
    
    # 9. Total Net Revenue = Online Net Revenue + Retail Net Revenue + Wholesale
    total_net_revenue = online_net_revenue + retail_net_revenue + wholesale_net_revenue
    metrics['total_net_revenue'] = float(total_net_revenue)
    
    _cust_seg_dr = (
        qlik_df['New/Returning Customer'].map(_normalize_customer_segment)
        if 'New/Returning Customer' in qlik_df.columns
        else pd.Series(pd.NA, index=qlik_df.index, dtype=object)
    )
    _online_rows_dr = (
        qlik_df['Sales Channel'].astype(str).str.strip().eq('Online')
        if 'Sales Channel' in qlik_df.columns
        else pd.Series(True, index=qlik_df.index)
    )
    returning_customers = qlik_df.loc[_online_rows_dr & _cust_seg_dr.eq('returning'), 'Customer E-mail'].nunique()
    metrics['returning_customers'] = int(returning_customers)
    new_customers = qlik_df.loc[_online_rows_dr & _cust_seg_dr.eq('new'), 'Customer E-mail'].nunique()
    metrics['new_customers'] = int(new_customers)

    new_customers_net_sales, returning_customers_net_sales = _online_segment_net_revenue(
        qlik_df, _cust_seg_dr
    )
    metrics['new_customers_net_revenue'] = new_customers_net_sales
    metrics['returning_customers_net_revenue'] = returning_customers_net_sales
    
    # 12. Marketing Spend = SUM(Marketing spend från dema_spend)
    marketing_spend = dema_spend_df['Marketing spend'].sum()
    metrics['marketing_spend'] = float(marketing_spend)
    
    # 13. Online Cost of Sale(3) = (Marketing Spend / Online Gross Revenue) * 100
    if online_gross_revenue > 0:
        online_cost_of_sale_3 = (marketing_spend / online_gross_revenue) * 100
    else:
        online_cost_of_sale_3 = 0.0
    metrics['online_cost_of_sale_3'] = round(online_cost_of_sale_3, 1)

    # 14. eMER = New customers net sales / Marketing spend (effective Marketing Efficiency Ratio)
    if marketing_spend > 0:
        emer = new_customers_net_sales / marketing_spend
    else:
        emer = 0.0
    metrics['emer'] = round(emer, 1)
    
    logger.info(f"Calculated {len(metrics)} metrics for date range {start_date} to {end_date}")
    logger.debug(f"Sample metrics: {dict(list(metrics.items())[:3])}")
    
    return metrics


def _summary_input_signature(raw_week: Path) -> str:
    """Changes when the Qlik workbook or the Dema files for this week change."""
    parts = [qlik.qlik_source_signature(raw_week)]
    for slot in ("dema_spend", "dema_gm2"):
        folder = raw_week / slot
        if not folder.is_dir():
            parts.append(f"{slot}:missing")
            continue
        files = sorted(path for path in folder.iterdir() if path.is_file() and not path.name.startswith("."))
        if not files:
            parts.append(f"{slot}:empty")
            continue
        for path in files:
            stat = path.stat()
            mtime = getattr(stat, "st_mtime_ns", int(stat.st_mtime * 1e9))
            parts.append(f"{slot}/{path.name}:{stat.st_size}:{mtime}")
    return hashlib.sha256("|".join(parts).encode()).hexdigest()[:20]


def _summary_cache_path(data_root: Path, kind: str, base_week: str, signature: str, extra: str = "") -> Path:
    suffix = ""
    if extra:
        suffix = "__" + hashlib.sha256(extra.encode()).hexdigest()[:10]
    safe_week = base_week.replace("/", "-")
    return Path(data_root) / "cache" / kind / f"{safe_week}__{signature}{suffix}.json"


def _summary_cache_file(data_root: Path, kind: str, base_week: str, extra: str = "") -> Optional[Path]:
    raw_week = Path(data_root) / "raw" / base_week
    try:
        signature = _summary_input_signature(raw_week)
    except FileNotFoundError:
        return None
    return _summary_cache_path(Path(data_root), kind, base_week, signature, extra)


def _read_summary_cache(path: Optional[Path], kind: str, base_week: str) -> Optional[Dict[str, Any]]:
    if path is None or not path.is_file():
        return None
    try:
        payload = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, json.JSONDecodeError) as exc:
        logger.warning(f"{kind} disk cache unreadable ({exc})")
        return None
    if not isinstance(payload, dict):
        return None
    logger.info(f"{kind} disk cache hit {base_week}")
    return payload


def _write_summary_cache(path: Optional[Path], kind: str, payload: Dict[str, Any]) -> None:
    if path is None:
        return
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".json.tmp")
        temporary.write_text(json.dumps(payload), encoding="utf-8")
        temporary.replace(path)
    except (OSError, TypeError, ValueError) as exc:
        logger.warning(f"{kind} disk cache not written ({exc})")


def calculate_table1_for_periods_with_ytd(periods: Dict[str, str], data_root: Path) -> Dict[str, Dict[str, Any]]:
    """
    Calculate Table 1 metrics for multiple periods INCLUDING YTD columns.
    
    Args:
        periods: Dictionary with period mappings (from get_periods_for_week)
        data_root: Root data directory
        
    Returns:
        Dictionary with metrics for each period including YTD:
        {
            'actual': {metrics...},
            'last_week': {metrics...},
            'last_year': {metrics...},
            'year_2023': {metrics...},
            'ytd_actual': {metrics...},
            'ytd_last_year': {metrics...},
            'ytd_2023': {metrics...}
        }
    """
    
    logger.info(f"Calculating Table 1 metrics for {len(periods)} periods + YTD")
    
    # Get base week from periods
    base_week = periods['actual']
    
    # Load all raw data for the base week
    latest_data_path = data_root / "raw" / base_week
    cache_path = _summary_cache_file(
        data_root, "table1-ytd", base_week, json.dumps(periods, sort_keys=True)
    )
    cached = _read_summary_cache(cache_path, "table1-ytd", base_week)
    if cached is not None:
        return cached

    # Hold the Qlik lock until every frame from this call is dropped.
    # The context exit runs after the finally block, so a Summary retry
    # cannot open the workbook beside the last YTD slice.
    with qlik.qlik_resident_section():
        cached = _read_summary_cache(cache_path, "table1-ytd", base_week)
        if cached is not None:
            return cached
        all_raw_data = None
        filtered_data = None
        try:
            try:
                logger.info(f"Loading summary frames for week {base_week} from {latest_data_path}...")
                all_raw_data = load_summary_frames(latest_data_path)
                logger.info("Successfully loaded summary frames")
            except Exception as e:
                logger.error(f"Failed to load raw data: {e}")
                raise

            results = {}

            # Calculate regular periods
            for period_name, period_week in periods.items():
                logger.info(f"Processing {period_name}: {period_week}")

                try:
                    filtered_data = filter_data_for_period(all_raw_data, period_week)
                    metrics = calculate_table1_metrics(
                        filtered_data['qlik'],
                        filtered_data['dema_spend'],
                        filtered_data['dema_gm2'],
                        period_week
                    )
                    results[period_name] = metrics
                except Exception as e:
                    logger.warning(f"Failed to process {period_name} ({period_week}): {e}")
                    results[period_name] = _get_zero_metrics()

            # Calculate YTD periods
            try:
                ytd_periods = get_ytd_periods_for_week(base_week)

                for ytd_name, date_range in ytd_periods.items():
                    logger.info(f"Processing {ytd_name}: {date_range['start']} to {date_range['end']}")

                    try:
                        filtered_data = filter_data_for_date_range(
                            all_raw_data,
                            date_range['start'],
                            date_range['end']
                        )

                        metrics = calculate_table1_metrics_for_date_range(
                            filtered_data['qlik'],
                            filtered_data['dema_spend'],
                            filtered_data['dema_gm2'],
                            date_range['start'],
                            date_range['end']
                        )

                        results[ytd_name] = metrics
                    except Exception as e:
                        logger.warning(f"Failed to process {ytd_name}: {e}")
                        results[ytd_name] = _get_zero_metrics()
            except Exception as e:
                logger.error(f"Failed to calculate YTD periods: {e}")

            logger.info(f"Completed metrics calculation for {len(results)} periods")
            _write_summary_cache(cache_path, "table1-ytd", results)
            return results
        finally:
            filtered_data = None
            if all_raw_data is not None:
                all_raw_data.clear()
            gc.collect()


def calculate_table1_mtd_and_ytd(base_week: str, data_root: Path) -> Dict[str, Any]:
    """
    Calculate Table 1 metrics for MTD (month-to-date) and YTD (actual + last year only).
    Also includes "actual" = latest week only (same as original Summary dashboard).
    Returns dict with keys: periods (actual, mtd_actual, mtd_last_year, mtd_last_month, ytd_actual, ytd_last_year),
    and date_ranges for each (for display).
    """
    cache_path = _summary_cache_file(data_root, "table1-mtd", base_week)
    cached = _read_summary_cache(cache_path, "table1-mtd", base_week)
    if cached is not None:
        return cached
    with qlik.qlik_resident_section():
        cached = _read_summary_cache(cache_path, "table1-mtd", base_week)
        if cached is not None:
            return cached
        all_raw_data = None
        try:
            try:
                all_raw_data = load_summary_frames(data_root / "raw" / base_week)
            except Exception as e:
                logger.error(f"Failed to load raw data for MTD/YTD: {e}")
                raise

            payload = _table1_mtd_and_ytd_from_frames(base_week, all_raw_data)
            _write_summary_cache(cache_path, "table1-mtd", payload)
            return payload
        finally:
            if all_raw_data is not None:
                all_raw_data.clear()
            gc.collect()


def _table1_mtd_and_ytd_from_frames(base_week: str, all_raw_data: Dict[str, pd.DataFrame]) -> Dict[str, Any]:
    results: Dict[str, Dict[str, Any]] = {}
    date_ranges: Dict[str, Dict[str, str]] = {}

    # Actual = latest week only (same as original Summary dashboard)
    try:
        filtered_week = filter_data_for_period(all_raw_data, base_week)
        week_metrics = calculate_table1_metrics(
            filtered_week["qlik"],
            filtered_week["dema_spend"],
            filtered_week["dema_gm2"],
            base_week,
        )
        results["actual"] = week_metrics
        week_range = get_week_date_range(base_week)
        date_ranges["actual"] = week_range
    except Exception as e:
        logger.warning(f"Failed to process actual week {base_week}: {e}")
        results["actual"] = _get_zero_metrics()
        date_ranges["actual"] = {"start": "", "end": "", "display": base_week}

    # Same ISO week, prior year (for Summary MTD "Week" block)
    try:
        ly_week = get_periods_for_week(base_week)["last_year"]
        filtered_wly = filter_data_for_period(all_raw_data, ly_week)
        wly_metrics = calculate_table1_metrics(
            filtered_wly["qlik"],
            filtered_wly["dema_spend"],
            filtered_wly["dema_gm2"],
            ly_week,
        )
        results["week_last_year"] = wly_metrics
        date_ranges["week_last_year"] = get_week_date_range(ly_week)
    except Exception as e:
        logger.warning(f"Failed to process week_last_year for {base_week}: {e}")
        results["week_last_year"] = _get_zero_metrics()
        date_ranges["week_last_year"] = {"start": "", "end": "", "display": ""}

    # MTD periods
    mtd_periods = get_mtd_periods_for_week(base_week)
    for mtd_name, date_range in mtd_periods.items():
        date_ranges[mtd_name] = date_range
        try:
            filtered = filter_data_for_date_range(
                all_raw_data,
                date_range["start"],
                date_range["end"],
            )
            metrics = calculate_table1_metrics_for_date_range(
                filtered["qlik"],
                filtered["dema_spend"],
                filtered["dema_gm2"],
                date_range["start"],
                date_range["end"],
            )
            results[mtd_name] = metrics
        except Exception as e:
            logger.warning(f"Failed to process {mtd_name}: {e}")
            results[mtd_name] = _get_zero_metrics()

    # YTD actual and YTD last year only
    ytd_periods = get_ytd_periods_for_week(base_week)
    for ytd_name in ("ytd_actual", "ytd_last_year"):
        if ytd_name not in ytd_periods:
            continue
        date_range = ytd_periods[ytd_name]
        date_ranges[ytd_name] = {
            "start": date_range["start"],
            "end": date_range["end"],
            "display": f"{date_range['start']} to {date_range['end']}",
        }
        try:
            filtered = filter_data_for_date_range(
                all_raw_data,
                date_range["start"],
                date_range["end"],
            )
            metrics = calculate_table1_metrics_for_date_range(
                filtered["qlik"],
                filtered["dema_spend"],
                filtered["dema_gm2"],
                date_range["start"],
                date_range["end"],
            )
            results[ytd_name] = metrics
        except Exception as e:
            logger.warning(f"Failed to process {ytd_name}: {e}")
            results[ytd_name] = _get_zero_metrics()

    payload = {"periods": results, "date_ranges": date_ranges}
    all_raw_data.clear()
    del all_raw_data
    gc.collect()
    return payload


def _get_zero_metrics() -> Dict[str, Any]:
    """Return a dictionary with all metrics set to zero."""
    return {
        'online_gross_revenue': 0.0,
        'returns': 0.0,
        'return_rate_pct': 0.0,
        'online_net_revenue': 0.0,
        'retail_concept_store': 0.0,
        'retail_popups_outlets': 0.0,
        'retail_net_revenue': 0.0,
        'wholesale_net_revenue': 0.0,
        'total_net_revenue': 0.0,
        'returning_customers': 0,
        'returning_customers_net_revenue': 0.0,
        'new_customers': 0,
        'new_customers_net_revenue': 0.0,
        'marketing_spend': 0.0,
        'online_cost_of_sale_3': 0.0,
        'emer': 0.0
    }


def load_data_for_period(period_week: str, data_root: Path) -> Dict[str, pd.DataFrame]:
    """
    Load all required data for a specific period.
    
    Args:
        period_week: ISO week string like '2025-42'
        data_root: Root data directory
        
    Returns:
        Dictionary with loaded DataFrames:
        {
            'qlik': DataFrame,
            'dema_spend': DataFrame,
            'dema_gm2': DataFrame
        }
    """
    
    raw_data_path = data_root / "raw" / period_week
    
    logger.info(f"Loading data for period {period_week} from {raw_data_path}")
    
    data_sources = {}
    
    try:
        # Load Qlik data
        data_sources['qlik'] = qlik.load_qlik_columns(raw_data_path, ALL_RAW_QLIK_COLUMNS)
        logger.info(f"Loaded Qlik columns: {data_sources['qlik'].shape}")
    except FileNotFoundError as e:
        logger.warning(f"Qlik data not found for {period_week}: {e}")
        # Try to load from the week-specific directory
        try:
            latest_data_path = data_root / "raw" / period_week
            all_qlik_data = qlik.load_qlik_columns(latest_data_path, ALL_RAW_QLIK_COLUMNS)
            logger.info(f"Loading from latest data and filtering for {period_week}")
            
            # Filter data by ISO week
            if 'Date' in all_qlik_data.columns:
                # Convert Date column to datetime and filter by ISO week
                all_qlik_data['Date'] = pd.to_datetime(all_qlik_data['Date'], errors='coerce')
                
                # Get ISO week from date
                all_qlik_data['ISO_Week'] = all_qlik_data['Date'].dt.isocalendar().week
                all_qlik_data['ISO_Year'] = all_qlik_data['Date'].dt.isocalendar().year
                all_qlik_data['ISO_Week_Str'] = all_qlik_data['ISO_Year'].astype(str) + '-' + all_qlik_data['ISO_Week'].astype(str).str.zfill(2)
                
                # Filter for the specific period
                period_data = all_qlik_data[all_qlik_data['ISO_Week_Str'] == period_week]
                data_sources['qlik'] = period_data.drop(['ISO_Week', 'ISO_Year', 'ISO_Week_Str'], axis=1)
                logger.info(f"Filtered Qlik data for {period_week}: {data_sources['qlik'].shape}")
            else:
                logger.error(f"No Date column found in Qlik data for filtering")
                raise FileNotFoundError(f"No data available for {period_week}")
        except Exception as filter_error:
            logger.error(f"Failed to filter data for {period_week}: {filter_error}")
            raise FileNotFoundError(f"No data available for {period_week}")
    
    try:
        # Load Dema spend data
        data_sources['dema_spend'] = dema.load_data(raw_data_path)
        logger.info(f"Loaded Dema spend data: {data_sources['dema_spend'].shape}")
    except FileNotFoundError as e:
        logger.warning(f"Dema spend data not found for {period_week}: {e}")
        # Try to load from week-specific directory
        try:
            latest_data_path = data_root / "raw" / period_week
            all_dema_data = dema.load_data(latest_data_path)
            
            if 'Days' in all_dema_data.columns:
                all_dema_data['Days'] = pd.to_datetime(all_dema_data['Days'], errors='coerce')
                all_dema_data['ISO_Week'] = all_dema_data['Days'].dt.isocalendar().week
                all_dema_data['ISO_Year'] = all_dema_data['Days'].dt.isocalendar().year
                all_dema_data['ISO_Week_Str'] = all_dema_data['ISO_Year'].astype(str) + '-' + all_dema_data['ISO_Week'].astype(str).str.zfill(2)
                
                period_data = all_dema_data[all_dema_data['ISO_Week_Str'] == period_week]
                data_sources['dema_spend'] = period_data.drop(['ISO_Week', 'ISO_Year', 'ISO_Week_Str'], axis=1)
                logger.info(f"Filtered Dema spend data for {period_week}: {data_sources['dema_spend'].shape}")
            else:
                logger.error(f"No Days column found in Dema data for filtering")
                raise FileNotFoundError(f"No data available for {period_week}")
        except Exception as filter_error:
            logger.error(f"Failed to filter Dema data for {period_week}: {filter_error}")
            raise FileNotFoundError(f"No data available for {period_week}")
    
    try:
        # Load Dema GM2 data
        data_sources['dema_gm2'] = dema_gm2.load_data(raw_data_path)
        logger.info(f"Loaded Dema GM2 data: {data_sources['dema_gm2'].shape}")
    except FileNotFoundError as e:
        logger.warning(f"Dema GM2 data not found for {period_week}: {e}")
        # Try to load from week-specific directory
        try:
            latest_data_path = data_root / "raw" / period_week
            all_dema_gm2_data = dema_gm2.load_data(latest_data_path)
            
            if 'Days' in all_dema_gm2_data.columns:
                all_dema_gm2_data['Days'] = pd.to_datetime(all_dema_gm2_data['Days'], errors='coerce')
                all_dema_gm2_data['ISO_Week'] = all_dema_gm2_data['Days'].dt.isocalendar().week
                all_dema_gm2_data['ISO_Year'] = all_dema_gm2_data['Days'].dt.isocalendar().year
                all_dema_gm2_data['ISO_Week_Str'] = all_dema_gm2_data['ISO_Year'].astype(str) + '-' + all_dema_gm2_data['ISO_Week'].astype(str).str.zfill(2)
                
                period_data = all_dema_gm2_data[all_dema_gm2_data['ISO_Week_Str'] == period_week]
                data_sources['dema_gm2'] = period_data.drop(['ISO_Week', 'ISO_Year', 'ISO_Week_Str'], axis=1)
                logger.info(f"Filtered Dema GM2 data for {period_week}: {data_sources['dema_gm2'].shape}")
            else:
                logger.error(f"No Days column found in Dema GM2 data for filtering")
                raise FileNotFoundError(f"No data available for {period_week}")
        except Exception as filter_error:
            logger.error(f"Failed to filter Dema GM2 data for {period_week}: {filter_error}")
            raise FileNotFoundError(f"No data available for {period_week}")
    
    return data_sources


def calculate_table1_for_periods(
    periods: Dict[str, str], 
    data_root: Path
) -> Dict[str, Dict[str, Any]]:
    """
    Calculate Table 1 metrics for multiple periods (OPTIMIZED VERSION).
    
    Loads raw data ONCE and filters for each period, instead of loading 4 times.
    
    Args:
        periods: Dictionary with period mappings (from get_periods_for_week)
        data_root: Root data directory
        
    Returns:
        Dictionary with metrics for each period:
        {
            'actual': {metrics...},
            'last_week': {metrics...},
            'last_year': {metrics...},
            'year_2023': {metrics...}
        }
    """
    
    logger.info(f"Calculating Table 1 metrics for {len(periods)} periods")
    
    # Get base week from periods
    base_week = periods['actual']
    
    # Load all raw data for the base week
    latest_data_path = data_root / "raw" / base_week
    cache_path = _summary_cache_file(
        data_root, "table1", base_week, json.dumps(periods, sort_keys=True)
    )
    cached = _read_summary_cache(cache_path, "table1", base_week)
    if cached is not None:
        return cached

    with qlik.qlik_resident_section():
        cached = _read_summary_cache(cache_path, "table1", base_week)
        if cached is not None:
            return cached
        all_raw_data = None
        filtered_data = None
        try:
            try:
                logger.info(f"Loading summary frames for week {base_week} from {latest_data_path}...")
                all_raw_data = load_summary_frames(latest_data_path)
                logger.info("Successfully loaded summary frames - now filtering for each period")
            except Exception as e:
                logger.error(f"Failed to load raw data: {e}")
                raise

            results = {}

            for period_name, period_week in periods.items():
                logger.info(f"Processing {period_name}: {period_week}")

                try:
                    # OPTIMIZATION: Filter pre-loaded data instead of loading again
                    filtered_data = filter_data_for_period(all_raw_data, period_week)

                    # Calculate metrics using filtered data
                    metrics = calculate_table1_metrics(
                        filtered_data['qlik'],
                        filtered_data['dema_spend'],
                        filtered_data['dema_gm2'],
                        period_week
                    )

                    results[period_name] = metrics

                except Exception as e:
                    logger.warning(f"Failed to process {period_name} ({period_week}): {e}")
                    results[period_name] = _get_zero_metrics()

            logger.info(f"Completed metrics calculation for {len(results)} periods")
            _write_summary_cache(cache_path, "table1", results)
            return results
        finally:
            filtered_data = None
            if all_raw_data is not None:
                all_raw_data.clear()
            gc.collect()
