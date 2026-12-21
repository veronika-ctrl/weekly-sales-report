"""CSV adapters for loading data from different sources."""

import csv
import gc
import hashlib
import struct
import threading
from pathlib import Path
from typing import Callable, Dict, Iterable, List, Optional, Sequence, Tuple

import pandas as pd
from loguru import logger

from weekly_report.src.adapters.csv_util import NA_VALUES, read_csv_auto
from weekly_report.src.cache.manager import raw_data_cache
from weekly_report.src.transform.uk_vat_adjustment import (
    QLIK_MATCH_COLUMNS,
    adjust_qlik,
    adjustment_active,
    adjustment_cache_token,
    is_order_id_header,
)
from weekly_report.src.transform.pos_retail import (
    load_pos_order_numbers,
    pos_aware_keep_row,
    pos_cache_token,
    reclassify_pos_orders,
)

# One Qlik workbook in memory at a time. Render is 2GB. A second read while
# the first frame is still alive restarts the instance, and the browser then
# stays on Failed to fetch. RLock so a caller can hold the lock for the whole
# time it keeps the frame, including the nested read below.
_qlik_read_lock = threading.RLock()


def qlik_resident_section() -> threading.RLock:
    """Hold this while a Qlik frame is still referenced.

    load_qlik_columns releases the lock when the read returns. Summary retries
    and the startup warm were opening the same workbook again before that
    frame was freed.
    """
    return _qlik_read_lock


# Columns the category and gender slides aggregate. Reading just these avoids
# loading Dema, Shopify, and the rest of the Qlik export into memory.
CATEGORY_QLIK_COLUMNS: Sequence[str] = (
    "Date",
    "Sales Channel",
    "Gender",
    "Product Category",
    "Gross Revenue",
)


def load_csv_files(source_path: Path, source_name: str) -> pd.DataFrame:
    """Load all CSV files from a source directory (with Parquet optimization)."""
    if not source_path.exists():
        raise FileNotFoundError(
            f"{source_name} data directory not found: {source_path}\n"
            f"Expected structure: data/raw/{{WEEK}}/{source_name}/\n"
            f"Please place your CSV files in: {source_path}"
        )
    
    # OPTIMIZATION: Try Parquet first (10-100x faster)
    parquet_files = list(source_path.glob("**/*.parquet"))
    if parquet_files:
        logger.info(f"Loading Parquet file: {parquet_files[0].name}")
        df = pd.read_parquet(parquet_files[0])
        logger.debug(f"Loaded Parquet {parquet_files[0].name}: {df.shape}")
        return df
    
    # Fallback to Excel/CSV (slower)
    logger.info(f"No Parquet found, loading Excel/CSV files...")
    
    # Look for CSV and Excel files
    csv_files = list(source_path.glob("*.csv")) + list(source_path.glob("*.xlsx"))
    if not csv_files:
        raise FileNotFoundError(
            f"No CSV/Excel files found in {source_path}\n"
            f"Expected CSV/Excel files in: {source_path}/*.csv or {source_path}/*.xlsx"
        )
    
    logger.info(f"Found {len(csv_files)} files in {source_name}: {[f.name for f in csv_files]}")
    
    dataframes = []
    for file_path in csv_files:
        try:
            if file_path.suffix.lower() == '.xlsx':
                # Load Excel file
                df = pd.read_excel(file_path, na_values=NA_VALUES)
                logger.debug(f"Loaded Excel {file_path.name}: {df.shape}")
            else:
                df = read_csv_auto(file_path, na_values=NA_VALUES)
                logger.debug(f"Loaded CSV {file_path.name}: {df.shape}")
            
            # Add source file metadata
            df['_source_file'] = file_path.name
            df['_source_type'] = source_name
            
            dataframes.append(df)
            
        except Exception as e:
            logger.error(f"Failed to load {file_path}: {e}")
            raise
    
    # Combine all dataframes
    if len(dataframes) == 1:
        combined_df = dataframes[0]
    else:
        combined_df = pd.concat(dataframes, ignore_index=True)
    
    logger.info(f"Combined {source_name} data: {combined_df.shape}")
    return combined_df


def _resolve_qlik_dir(raw_data_path: Path) -> Path:
    """Week folder qlik/ first, then the legacy data/raw/qlik/ layout."""
    source_path = raw_data_path / "qlik"
    if source_path.exists():
        return source_path
    fallback_path = raw_data_path.parent / "qlik"
    if fallback_path.exists():
        logger.info(f"Using fallback path: {fallback_path}")
        return fallback_path
    return source_path


def load_data(raw_data_path: Path) -> pd.DataFrame:
    """Load Qlik data from CSV/Excel files."""
    with _qlik_read_lock:
        frame = load_csv_files(_resolve_qlik_dir(raw_data_path), "qlik")
        return reclassify_pos_orders(adjust_qlik(frame))


def _read_varint(buf: bytes, index: int) -> Tuple[int, int]:
    shift = 0
    result = 0
    while index < len(buf) and shift <= 63:
        byte = buf[index]
        index += 1
        result |= (byte & 0x7F) << shift
        if not byte & 0x80:
            return result, index
        shift += 7
    raise ValueError("truncated parquet footer varint")


def _read_zigzag(buf: bytes, index: int) -> Tuple[int, int]:
    value, index = _read_varint(buf, index)
    return (value >> 1) ^ -(value & 1), index


def _read_list_header(buf: bytes, index: int) -> Tuple[int, int, int]:
    byte = buf[index]
    index += 1
    element_type = byte & 0x0F
    size = byte >> 4
    if size == 15:
        size, index = _read_varint(buf, index)
    return element_type, size, index


def _skip_value(buf: bytes, index: int, field_type: int) -> int:
    """Skip one Thrift compact value. Used only to walk a parquet footer."""
    if field_type in (1, 2):
        return index
    if field_type in (3, 4, 5, 6):
        _, index = _read_varint(buf, index)
        return index
    if field_type == 7:
        return index + 8
    if field_type == 8:
        length, index = _read_varint(buf, index)
        return index + length
    if field_type in (9, 10):
        element_type, size, index = _read_list_header(buf, index)
        for _ in range(size):
            index = _skip_value(buf, index, element_type)
        return index
    if field_type == 11:
        byte = buf[index]
        index += 1
        key_type = byte & 0x0F
        value_type = byte >> 4
        size, index = _read_varint(buf, index)
        for _ in range(size):
            index = _skip_value(buf, index, key_type)
            index = _skip_value(buf, index, value_type)
        return index
    if field_type == 12:
        return _skip_struct(buf, index)
    raise ValueError(f"unsupported parquet footer type {field_type}")


def _skip_struct(buf: bytes, index: int) -> int:
    last_id = 0
    while index < len(buf):
        byte = buf[index]
        index += 1
        field_type = byte & 0x0F
        delta = byte >> 4
        if field_type == 0:
            return index
        if delta == 0:
            field_id, index = _read_zigzag(buf, index)
        else:
            field_id = last_id + delta
        last_id = field_id
        index = _skip_value(buf, index, field_type)
    raise ValueError("truncated parquet footer struct")


def _schema_element(buf: bytes, index: int) -> Tuple[Optional[str], Optional[int], int]:
    """One parquet SchemaElement: name, num_children, and the next offset."""
    last_id = 0
    name: Optional[str] = None
    num_children: Optional[int] = None
    while index < len(buf):
        byte = buf[index]
        index += 1
        field_type = byte & 0x0F
        delta = byte >> 4
        if field_type == 0:
            return name, num_children, index
        if delta == 0:
            field_id, index = _read_zigzag(buf, index)
        else:
            field_id = last_id + delta
        last_id = field_id
        if field_id == 4 and field_type == 8:
            length, index = _read_varint(buf, index)
            name = buf[index : index + length].decode("utf-8", errors="replace")
            index += length
        elif field_id == 5 and field_type in (3, 4, 5, 6):
            num_children, index = _read_zigzag(buf, index)
        else:
            index = _skip_value(buf, index, field_type)
    raise ValueError("truncated parquet schema element")


def _schema_names_from_footer(footer: bytes) -> Optional[List[str]]:
    """Leaf column names from a parquet FileMetaData footer."""
    index = 0
    last_id = 0
    while index < len(footer):
        byte = footer[index]
        index += 1
        field_type = byte & 0x0F
        delta = byte >> 4
        if field_type == 0:
            return None
        if delta == 0:
            field_id, index = _read_zigzag(footer, index)
        else:
            field_id = last_id + delta
        last_id = field_id
        if field_id == 2 and field_type in (9, 10):
            element_type, size, index = _read_list_header(footer, index)
            if element_type != 12:
                return None
            leaves: List[str] = []
            for _ in range(size):
                name, num_children, index = _schema_element(footer, index)
                if name and not num_children:
                    leaves.append(name)
            return leaves
        index = _skip_value(footer, index, field_type)
        if field_id > 2:
            return None
    return None


def _parquet_footer_column_names(path: Path) -> Optional[List[str]]:
    """Column names from the parquet footer. Does not import pyarrow or numpy."""
    try:
        with path.open("rb") as handle:
            handle.seek(0, 2)
            size = handle.tell()
            if size < 12:
                return None
            handle.seek(-8, 2)
            footer_len, magic = struct.unpack("<I4s", handle.read(8))
            if magic != b"PAR1" or footer_len <= 0 or footer_len + 8 > size:
                return None
            handle.seek(-(8 + footer_len), 2)
            footer = handle.read(footer_len)
        return _schema_names_from_footer(footer)
    except Exception as exc:
        logger.debug(f"Parquet footer schema unread for {path.name}: {exc}")
        return None


def _parquet_column_names(path: Path) -> Optional[List[str]]:
    """Column names without reading row groups.

    pyarrow's schema API needs a working pyarrow build. When that import fails
    (numpy 2 mismatch, or pyarrow not installed) the footer is parsed directly
    so projection can still be requested from whichever engine can read data.
    """
    try:
        import pyarrow.parquet as pq

        return [str(name) for name in pq.ParquetFile(path).schema_arrow.names]
    except Exception:
        pass
    try:
        from fastparquet import ParquetFile

        return [str(name) for name in ParquetFile(str(path)).columns]
    except Exception:
        pass
    return _parquet_footer_column_names(path)


def _header_requested(name: str, wanted: set) -> bool:
    """Requested metric columns, plus any order-id header the VAT match needs."""
    text = str(name).strip()
    return bool(text) and (text in wanted or is_order_id_header(text))


def _csv_usecol_indexes(path: Path, columns: Sequence[str], encoding: str, sep: str) -> List[int]:
    """Column positions to keep. A repeated header (two ``Order No`` fields) is kept twice.

    A callable ``usecols`` drops the second copy, so the Shopify order name in that
    column never reaches the VAT match. ``Order Number`` is kept even when the
    caller only asked for ``Order No``.
    """
    wanted = {str(col).strip() for col in columns}
    with path.open("r", encoding=encoding, newline="") as handle:
        header = next(csv.reader(handle, delimiter=sep), None)
    if not header:
        return []
    return [index for index, name in enumerate(header) if _header_requested(str(name), wanted)]


def _read_csv_columns(path: Path, columns: Sequence[str]) -> pd.DataFrame:
    """Read a CSV without pulling the unused Qlik columns into memory."""
    last_error: Optional[BaseException] = None
    for encoding in ("utf-8-sig", "utf-8", "cp1252", "latin-1"):
        for sep in (",", ";", "\t", "|"):
            try:
                indexes = _csv_usecol_indexes(path, columns, encoding, sep)
            except Exception as exc:
                last_error = exc
                continue
            if not indexes:
                continue
            try:
                frame = pd.read_csv(
                    path,
                    sep=sep,
                    encoding=encoding,
                    usecols=indexes,
                    na_values=NA_VALUES,
                    low_memory=False,
                )
            except Exception as exc:
                last_error = exc
                continue
            frame.columns = [str(col).strip() for col in frame.columns]
            if frame.shape[1] == 0:
                continue
            return frame
    logger.warning(f"Column CSV read failed for {path.name} ({last_error}); reading full file")
    wide = read_csv_auto(path, na_values=NA_VALUES)
    return _take_columns(wide, columns)


def _header_cells(header: Iterable[object]) -> List[str]:
    return ["" if cell is None else str(cell).strip() for cell in header]


def _selected_columns(header: Iterable[object], columns: Sequence[str]) -> List[Tuple[str, int]]:
    """Every matching header, including a repeated name. The second copy is ``Name.1``."""
    wanted = {str(column).strip() for column in columns}
    seen: Dict[str, int] = {}
    chosen: List[Tuple[str, int]] = []
    for index, name in enumerate(_header_cells(header)):
        if not _header_requested(name, wanted):
            continue
        seen[name] = seen.get(name, 0) + 1
        label = name if seen[name] == 1 else f"{name}.{seen[name] - 1}"
        chosen.append((label, index))
    return chosen


def _frame_from_selected_rows(
    header: Iterable[object],
    rows: Iterable[object],
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Keep only the requested cells. The rest of each row is discarded immediately."""
    chosen = _selected_columns(header, columns)
    if not chosen:
        return pd.DataFrame()
    buckets: Dict[str, List[object]] = {name: [] for name, _index in chosen}
    for row in rows:
        values: Dict[str, object] = {}
        for name, index in chosen:
            if row is None or index >= len(row):
                values[name] = None
            else:
                values[name] = row[index]
        if keep_row is not None and not keep_row(values):
            continue
        for name, value in values.items():
            buckets[name].append(value)
    frame = pd.DataFrame(buckets, columns=[name for name, _index in chosen])
    del buckets
    objects = [col for col in frame.columns if frame[col].dtype == object]
    if objects:
        frame[objects] = frame[objects].replace(NA_VALUES, float("nan"))
    return frame


def _stream_calamine_columns(
    path: Path,
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Stream a sheet through calamine and retain only the requested columns.

    pandas' calamine engine calls ``to_python()`` on the whole sheet before
    ``usecols`` runs. That second copy of every cell is what exceeds 2GB.
    """
    from python_calamine import CalamineWorkbook

    workbook = CalamineWorkbook.from_path(str(path))
    try:
        sheet = workbook.get_sheet_by_index(0)
        row_iter = sheet.iter_rows()
        header = next(row_iter, None)
        if header is None:
            return pd.DataFrame()
        return _frame_from_selected_rows(header, row_iter, columns, keep_row=keep_row)
    finally:
        close = getattr(workbook, "close", None)
        if close is not None:
            close()


def _stream_openpyxl_columns(
    path: Path,
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Stream with openpyxl's read-only mode when calamine is unavailable."""
    from openpyxl import load_workbook

    workbook = load_workbook(filename=path, read_only=True, data_only=True, keep_links=False)
    try:
        worksheet = workbook.worksheets[0]
        row_iter = worksheet.iter_rows(values_only=True)
        header = next(row_iter, None)
        if header is None:
            return pd.DataFrame()
        return _frame_from_selected_rows(header, row_iter, columns, keep_row=keep_row)
    finally:
        workbook.close()


def _read_excel_columns(
    path: Path,
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Read an Excel export by column.

    The live week file is a ~100MB xlsx. Building the full sheet in Python
    (calamine ``to_python`` or ``pandas.read_excel`` without a column projection)
    restarts the 2GB Render instance. This refuses that fallback.
    """
    last_error: Optional[BaseException] = None
    for engine, reader in (
        ("calamine", _stream_calamine_columns),
        ("openpyxl", _stream_openpyxl_columns),
    ):
        try:
            frame = reader(path, columns, keep_row=keep_row)
        except Exception as exc:
            last_error = exc
            logger.warning(f"Column Excel read via {engine} failed for {path.name}: {exc}")
            continue
        if frame.shape[1] == 0:
            last_error = ValueError(f"{engine} found none of the requested columns in {path.name}")
            continue
        logger.info(f"Loaded Excel columns from {path.name} via {engine}: {frame.shape}")
        return frame
    raise RuntimeError(
        f"Could not read {path.name} by column without loading the full sheet ({last_error}). "
        "The full-sheet fallback is disabled because it exceeds the 2GB instance."
    )


def _projected_cache_file(raw_data_path: Path, source: Path, columns: Sequence[str]) -> Path:
    """Disk cache of one slim column projection. Not an uploaded week file."""
    stat = source.stat()
    mtime = getattr(stat, "st_mtime_ns", int(stat.st_mtime * 1e9))
    key = hashlib.sha256(
        f"{source.resolve()}:{stat.st_size}:{mtime}|{'|'.join(str(col) for col in columns)}".encode()
    ).hexdigest()[:24]
    if raw_data_path.parent.name == "raw":
        root = raw_data_path.parent.parent
    else:
        root = raw_data_path
    return root / "cache" / "qlik-columns" / f"{key}.pkl"


def _read_projected_cache(path: Path) -> Optional[pd.DataFrame]:
    if not path.is_file():
        return None
    try:
        frame = pd.read_pickle(path)
    except Exception as exc:
        logger.warning(f"Qlik column cache unreadable ({exc})")
        return None
    if not isinstance(frame, pd.DataFrame) or frame.shape[1] == 0:
        return None
    return frame


def _write_projected_cache(path: Path, frame: pd.DataFrame) -> None:
    try:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix(".pkl.tmp")
        frame.to_pickle(temporary)
        temporary.replace(path)
    except Exception as exc:
        logger.warning(f"Qlik column cache not written ({exc})")


def _filter_frame_rows(
    frame: pd.DataFrame,
    keep_row: Optional[Callable[[Dict[str, object]], bool]],
) -> pd.DataFrame:
    if keep_row is None or frame is None or frame.empty:
        return frame
    mask = [bool(keep_row(row)) for row in frame.to_dict(orient="records")]
    return frame.loc[mask].copy()


def _load_excel_projected(
    raw_data_path: Path,
    path: Path,
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Return the slim frame, from disk when this projection was already saved.

    Row filters skip the unfiltered pickle — a 9-column all-history cache is
    what restarts the 2GB instance on Women’s monthly.
    """
    if keep_row is None:
        cache_path = _projected_cache_file(raw_data_path, path, columns)
        cached = _read_projected_cache(cache_path)
        if cached is not None:
            logger.info(f"Qlik column cache hit {path.name}: {cached.shape}")
            return cached
        frame = _read_excel_columns(path, columns)
        _write_projected_cache(cache_path, frame)
        return frame
    return _read_excel_columns(path, columns, keep_row=keep_row)


def _take_columns(frame: pd.DataFrame, wanted: Sequence[str]) -> pd.DataFrame:
    """Own a copy of the requested columns, plus a repeated order id (``Order No.1``)."""
    frame.columns = [str(col).strip() for col in frame.columns]
    wanted_set = {str(col).strip() for col in wanted}
    keep: List[str] = []
    for col in frame.columns:
        if col in wanted_set or is_order_id_header(col):
            keep.append(col)
            continue
        base = col.split(".")[0].strip()
        if base in wanted_set and base.lower().startswith("order"):
            keep.append(col)
    if not keep:
        return frame
    return frame.loc[:, keep].copy()


def _read_parquet_columns(path: Path, columns: Sequence[str]) -> pd.DataFrame:
    """Read a parquet file, projecting to the requested columns when possible.

    If the engine cannot project, the full file is read and unused columns are
    dropped before any other work. The wide frame is not returned.
    """
    wanted = [str(col).strip() for col in columns]
    names = _parquet_column_names(path)
    selected: Optional[List[str]] = None
    if names is not None:
        by_name = {str(name).strip(): name for name in names}
        selected = [by_name[col] for col in wanted if col in by_name]
        chosen = {str(item).strip() for item in selected}
        for name in names:
            text = str(name).strip()
            base = text.split(".")[0].strip()
            repeated_order = base in set(wanted) and base.lower().startswith("order")
            if text not in chosen and (is_order_id_header(text) or repeated_order):
                selected.append(name)
                chosen.add(text)
        if not selected:
            raise ValueError(f"None of {wanted} found in {path.name}")
    try:
        projected = pd.read_parquet(path, columns=selected or wanted)
    except Exception as exc:
        logger.warning(
            f"Column projection failed for {path.name} ({exc}); reading full file and dropping unused columns"
        )
        wide = pd.read_parquet(path)
        slim = _take_columns(wide, wanted)
        del wide
        gc.collect()
        return slim
    projected.columns = [str(col).strip() for col in projected.columns]
    keep = [col for col in wanted if col in projected.columns]
    if keep and list(projected.columns) != keep:
        slim = _take_columns(projected, wanted)
        del projected
        gc.collect()
        return slim
    return projected


def _attach_iso_week(frame: pd.DataFrame) -> pd.DataFrame:
    """Same ISO-week column load_all_raw_data adds before metrics run.

    Adds the column on the frame that was already narrowed. Does not copy the
    wide export.
    """
    if frame.empty or "iso_week" in frame.columns or "Date" not in frame.columns:
        return frame
    dates = pd.to_datetime(frame["Date"], errors="coerce")
    iso_cal = dates.dt.isocalendar()
    frame["Date"] = dates
    frame["iso_week"] = iso_cal["year"].astype(str) + "-" + iso_cal["week"].astype(str).str.zfill(2)
    return frame


def load_qlik_columns(
    raw_data_path: Path,
    columns: Sequence[str],
    keep_row: Optional[Callable[[Dict[str, object]], bool]] = None,
) -> pd.DataFrame:
    """Load selected Qlik columns for one week folder.

    Parquet and CSV read only those columns. Excel is streamed to those columns
    and then reused from ``data/cache/qlik-columns`` so the next page does not
    open the workbook again. There is no full-sheet Excel fallback. Does not
    load Dema or Shopify. Drops any cached full raw week first so this read
    does not sit beside it. Callers that keep the frame must already hold
    ``qlik_resident_section`` so a second page waits.

    ``keep_row`` drops rows while streaming Excel so Women’s monthly does not
    materialize Product/Color for retail and out-of-window dates.
    """
    read_columns: Sequence[str] = columns
    if adjustment_active():
        # Order id and country are required to match affected orders. Callers that
        # only sum revenue still receive adjusted money; the extra keys are dropped.
        read_columns = list(dict.fromkeys([*columns, *QLIK_MATCH_COLUMNS]))
    pos_ids = load_pos_order_numbers()
    if pos_ids:
        # London POS orders are relabelled Retail before any online-only row filter,
        # so Markets / Audience do not keep them while streaming.
        read_columns = list(dict.fromkeys([*read_columns, "Order No", "Sales Channel", "Country"]))
        keep_row = pos_aware_keep_row(keep_row, pos_ids)
    with _qlik_read_lock:
        raw_data_cache.clear()
        gc.collect()
        source = _resolve_qlik_dir(raw_data_path)
        parquet_files = list(source.glob("**/*.parquet"))
        if parquet_files:
            path = parquet_files[0]
            logger.info(f"Loading Qlik columns from Parquet {path.name}: {list(read_columns)}")
            frame = _filter_frame_rows(_read_parquet_columns(path, read_columns), keep_row)
        else:
            files = list(source.glob("*.csv")) + list(source.glob("*.xlsx"))
            if not files:
                raise FileNotFoundError(
                    f"No CSV/Excel files found in {source}\n"
                    f"Expected CSV/Excel files in: {source}/*.csv or {source}/*.xlsx"
                )
            frames = [
                _load_excel_projected(raw_data_path, path, read_columns, keep_row=keep_row)
                if path.suffix.lower() == ".xlsx"
                else _filter_frame_rows(_read_csv_columns(path, read_columns), keep_row)
                for path in files
            ]
            frame = frames[0] if len(frames) == 1 else pd.concat(frames, ignore_index=True)
        frame = reclassify_pos_orders(adjust_qlik(_attach_iso_week(frame)))
        return _drop_match_columns(frame, columns)


def load_category_qlik(raw_data_path: Path) -> pd.DataFrame:
    """Qlik slice used by the gender and category sales slides."""
    return load_qlik_columns(raw_data_path, CATEGORY_QLIK_COLUMNS)


def qlik_source_files(raw_data_path: Path) -> List[Path]:
    """Files load_qlik_columns would read. Raises FileNotFoundError when none exist."""
    source = _resolve_qlik_dir(raw_data_path)
    if not source.exists():
        raise FileNotFoundError(f"Qlik data directory not found: {source}")
    parquet_files = list(source.glob("**/*.parquet"))
    if parquet_files:
        return [parquet_files[0]]
    files = list(source.glob("*.csv")) + list(source.glob("*.xlsx"))
    if not files:
        raise FileNotFoundError(f"No CSV/Excel files found in {source}")
    return files


def _drop_match_columns(frame: pd.DataFrame, requested: Sequence[str]) -> pd.DataFrame:
    """Keep the caller's columns plus vat_adjusted. Match keys were only for the load."""
    if frame is None or frame.empty:
        return frame
    keep = [col for col in requested if col in frame.columns]
    if "vat_adjusted" in frame.columns and "vat_adjusted" not in keep:
        keep.append("vat_adjusted")
    if "iso_week" in frame.columns and "iso_week" not in keep:
        keep.append("iso_week")
    if not keep:
        return frame
    return frame.loc[:, keep].copy()


def qlik_source_signature(raw_data_path: Path) -> str:
    """Changes when the Qlik file or the UK VAT adjustment inputs change."""
    parts = []
    for path in qlik_source_files(raw_data_path):
        stat = path.stat()
        parts.append(f"{path.name}:{stat.st_size}:{getattr(stat, 'st_mtime_ns', int(stat.st_mtime * 1e9))}")
    parts.append(adjustment_cache_token())
    parts.append(pos_cache_token())
    return hashlib.sha256("|".join(parts).encode()).hexdigest()[:20]


def resolve_existing_qlik_week(base_week: str, data_root: Path) -> str:
    """Prefer the selected ISO week; if it has no Qlik, use the newest week that does.

    Monday of a new ISO week (2026-45) must not 500. Audience and Top Markets
    still read last week's file.
    """
    try:
        qlik_source_files(Path(data_root) / "raw" / base_week)
        return base_week
    except FileNotFoundError:
        pass
    from weekly_report.src.storage.disk import list_qlik_weeks

    weeks = list_qlik_weeks(data_root)
    if weeks:
        logger.info("no Qlik in %s, using latest week %s", base_week, weeks[0])
        return weeks[0]
    return base_week
