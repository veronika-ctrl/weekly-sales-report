import pandas as pd

from weekly_report.src.transform import pos_retail


def _setup(tmp_path, monkeypatch, text):
    folder = tmp_path / "pos_orders"
    folder.mkdir()
    (folder / "London_POS_orders_W51.csv").write_text(text, encoding="utf-8")
    monkeypatch.setenv("DATA_ROOT", str(tmp_path))
    pos_retail._cache.update(token=None, ids=frozenset())


def test_pos_orders_move_to_retail(tmp_path, monkeypatch):
    _setup(tmp_path, monkeypatch, "Name,Created at,Source,Location\n#100296615,2026-12-16,pos,UK Retail\n")
    qlik = pd.DataFrame(
        {
            "Order No": ["SHP100296615", "SHP100296615", "SHP100000001"],
            "Sales Channel": ["Online", "Online", "Online"],
            "Country": [None, "United Kingdom", "Sweden"],
            "Net Revenue": [10.0, 5.0, 7.0],
        }
    )
    out = pos_retail.reclassify_pos_orders(qlik)
    assert out["Sales Channel"].tolist() == ["Retail", "Retail", "Online"]
    assert out["Country"].tolist() == ["United Kingdom", "United Kingdom", "Sweden"]
    assert out["Net Revenue"].tolist() == [10.0, 5.0, 7.0]


def test_web_orders_in_export_are_ignored(tmp_path, monkeypatch):
    _setup(tmp_path, monkeypatch, "Name,Source,Location\n#1,web,\n#2,pos,UK Retail\n#2,,\n")
    assert pos_retail.load_pos_order_numbers() == frozenset({"2"})


def test_streaming_filter_sees_retail(tmp_path, monkeypatch):
    _setup(tmp_path, monkeypatch, "Name\n#100296615\n")
    keep_online = lambda row: row["Sales Channel"] == "Online"
    keep = pos_retail.pos_aware_keep_row(keep_online, pos_retail.load_pos_order_numbers())
    assert keep({"Order No": "SHP100296615", "Sales Channel": "Online", "Country": None}) is False
    assert keep({"Order No": "SHP1", "Sales Channel": "Online", "Country": "Sweden"}) is True


def test_no_files_is_a_no_op(tmp_path, monkeypatch):
    monkeypatch.setenv("DATA_ROOT", str(tmp_path))
    pos_retail._cache.update(token=None, ids=frozenset())
    qlik = pd.DataFrame({"Order No": ["SHP1"], "Sales Channel": ["Online"], "Country": ["Sweden"]})
    assert pos_retail.reclassify_pos_orders(qlik) is qlik
