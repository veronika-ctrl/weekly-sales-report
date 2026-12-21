"""Move London store (Shopify POS) orders out of online in the Qlik data.

Qlik labels Shopify POS orders as ``Sales Channel = Online`` with normal SHP
order numbers, so the London store was counted as online revenue, online
customers and UK/blank-country market revenue.

The "London POS orders" upload slot (``DATA_ROOT/pos_orders``) holds one or
more Shopify order exports filtered to the Point of Sale channel. Every Qlik
row whose order number is in those files is relabelled ``Sales Channel =
Retail`` and ``Country = United Kingdom``. Online metrics then leave it out, and
the Summary slide shows it under Retail.

Runs at Qlik load, after the UK VAT adjustment (which it does not touch).
Revenue amounts are never changed here, only the two labels.
"""

from __future__ import annotations

import csv
import io
import os
import re
from pathlib import Path
from typing import Callable, Dict, FrozenSet, List, Optional, Tuple

import pandas as pd
from loguru import logger

POS_ORDERS_TYPE = "pos_orders"
RETAIL_CHANNEL = "Retail"
RETAIL_COUNTRY = "United Kingdom"

# Order number columns, Shopify export first.
_ORDER_HEADERS = ("name", "order", "order name", "order no", "order number", "order_name", "ordernummer")
# Optional columns in a Shopify orders export that mark a POS order.
_SOURCE_HEADERS = ("source", "source name", "source_name", "sales channel", "channel")
_LOCATION_HEADERS = ("location", "retail location", "pos location")
_QLIK_ORDER_COLUMNS = ("Order No", "Order No.", "Order Ref", "Order Id", "Order name")

_cache: dict = {"token": None, "ids": frozenset()}


def pos_orders_dir(data_root: Optional[Path] = None) -> Path:
    root = Path(data_root) if data_root is not None else Path(os.getenv("DATA_ROOT", "data"))
    return root / POS_ORDERS_TYPE


def _files(data_root: Optional[Path] = None) -> List[Path]:
    folder = pos_orders_dir(data_root)
    if not folder.is_dir():
        return []
    return sorted(p for p in folder.glob("*.csv") if p.is_file())


def pos_cache_token(data_root: Optional[Path] = None) -> str:
    """Changes cache keys whenever a POS orders file is added, replaced or removed."""
    parts = []
    for path in _files(data_root):
        stat = path.stat()
        parts.append(f"{path.name}:{stat.st_size}:{getattr(stat, 'st_mtime_ns', int(stat.st_mtime * 1e9))}")
    return "pos:v1:" + ("|".join(parts) if parts else "none")


def normalize_order_number(value: object) -> str:
    """``#100296615``, ``SHP100296615``, ``100296615`` and ``100296615.0`` share one key."""
    if value is None:
        return ""
    text = str(value).strip()
    if not text or text.lower() in {"nan", "none", "<na>", "-"}:
        return ""
    text = re.sub(r"\.0+$", "", text)
    digits = re.sub(r"\D", "", text)
    return digits.lstrip("0")


def _pick(headers: List[str], wanted: Tuple[str, ...]) -> Optional[int]:
    norm = [h.strip().strip('"').lower() for h in headers]
    for name in wanted:
        if name in norm:
            return norm.index(name)
    return None


def _read_text(path: Path) -> str:
    raw = path.read_bytes()
    for enc in ("utf-8-sig", "utf-8", "latin-1"):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return raw.decode("utf-8", errors="replace")


def read_pos_order_numbers(path: Path) -> FrozenSet[str]:
    """Order numbers in one POS export. Rows from another channel are skipped."""
    text = _read_text(path)
    try:
        dialect = csv.Sniffer().sniff(text[:4096], delimiters=",;\t")
    except csv.Error:
        dialect = csv.excel
    rows = list(csv.reader(io.StringIO(text), dialect))
    if not rows:
        return frozenset()
    header = rows[0]
    order_idx = _pick(header, _ORDER_HEADERS)
    if order_idx is None:
        logger.warning(f"POS orders file {path.name}: no order number column in {header[:10]}")
        return frozenset()
    source_idx = _pick(header, _SOURCE_HEADERS)
    location_idx = _pick(header, _LOCATION_HEADERS)
    ids = set()
    for row in rows[1:]:
        if order_idx >= len(row):
            continue
        if source_idx is not None and source_idx < len(row):
            source = row[source_idx].strip().lower()
            # Shopify's orders export repeats the order on every line item and
            # fills Source only on the first one, so a blank is not a reject.
            if source and source not in {"pos", "point of sale", "retail"}:
                if not (location_idx is not None and location_idx < len(row) and row[location_idx].strip()):
                    continue
        key = normalize_order_number(row[order_idx])
        if key:
            ids.add(key)
    return frozenset(ids)


def load_pos_order_numbers(data_root: Optional[Path] = None) -> FrozenSet[str]:
    token = pos_cache_token(data_root)
    if _cache["token"] == token:
        return _cache["ids"]
    ids = set()
    for path in _files(data_root):
        try:
            ids |= read_pos_order_numbers(path)
        except Exception as exc:  # a broken file must not stop the report
            logger.error(f"Could not read POS orders file {path}: {exc}")
    frozen = frozenset(ids)
    _cache.update(token=token, ids=frozen)
    if frozen:
        logger.info(f"London POS orders loaded: {len(frozen)} order numbers")
    return frozen


def _qlik_order_column(df: pd.DataFrame) -> Optional[str]:
    for name in _QLIK_ORDER_COLUMNS:
        if name in df.columns:
            return name
    for col in df.columns:
        if str(col).strip().lower().startswith("order no"):
            return col
    return None


def reclassify_pos_orders(df: pd.DataFrame, data_root: Optional[Path] = None) -> pd.DataFrame:
    """Relabel London POS orders in a Qlik frame as Retail / United Kingdom."""
    if df is None or df.empty:
        return df
    ids = load_pos_order_numbers(data_root)
    if not ids:
        return df
    order_col = _qlik_order_column(df)
    if order_col is None:
        return df
    keys = df[order_col].map(normalize_order_number)
    mask = keys.isin(ids)
    if not bool(mask.any()):
        return df
    out = df.copy()
    if "Sales Channel" in out.columns:
        out.loc[mask, "Sales Channel"] = RETAIL_CHANNEL
    if "Country" in out.columns:
        out.loc[mask, "Country"] = RETAIL_COUNTRY
    logger.info(f"Moved {int(keys[mask].nunique())} London POS orders from Online to Retail")
    return out


def pos_aware_keep_row(
    keep_row: Optional[Callable[[Dict[str, object]], bool]],
    ids: FrozenSet[str],
) -> Optional[Callable[[Dict[str, object]], bool]]:
    """Relabel a streamed Qlik row in place when it is a London POS order, then filter."""
    if keep_row is None or not ids:
        return keep_row

    def keep(values: Dict[str, object]) -> bool:
        if normalize_order_number(values.get("Order No")) in ids:
            if "Sales Channel" in values:
                values["Sales Channel"] = RETAIL_CHANNEL
            if "Country" in values:
                values["Country"] = RETAIL_COUNTRY
        return keep_row(values)

    return keep
