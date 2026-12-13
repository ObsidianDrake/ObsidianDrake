"""From the repository root, edit data/travel.json and run python3 scripts/update-travel-map.py.

Each list contains three-letter country codes matching the map, for example "JPN".
"""
import json
from pathlib import Path
from xml.etree import ElementTree as ET

ROOT = Path(__file__).resolve().parents[1]
NS = "http://www.w3.org/2000/svg"
ET.register_namespace("", NS)
COLORS = {"想去": "#c17b22", "去過": "#087887"}


def render(svg, trips):
    root = ET.fromstring(svg)
    countries = {path.attrib["id"]: path for path in root.findall(".//{*}path[@id]")}
    if set(trips) != set(COLORS):
        raise ValueError("清單需要「想去」與「去過」兩欄")
    assigned = {}
    for status, color in COLORS.items():
        if not isinstance(trips[status], list):
            raise ValueError(f"「{status}」必須是國家代碼清單")
        for code in trips[status]:
            if code not in countries:
                raise ValueError(f"底圖沒有這個國家代碼：{code}")
            if code in assigned:
                raise ValueError(f"{code} 重複出現，請只留在一個清單中")
            assigned[code] = color

    for code, path in countries.items():
        path.attrib.pop("fill", None)
        if code in assigned:
            path.set("fill", assigned[code])
    for status in COLORS:
        label = root.find(f".//{{*}}text[@id='{status}']")
        label_name = "Want to visit" if status == "想去" else "Visited"
        label.text = f"{label_name} ({len(trips[status])})"
    return ET.tostring(root, encoding="unicode") + "\n"


if __name__ == "__main__":
    path = ROOT / "assets/travel-map.svg"
    trips = json.loads((ROOT / "data/travel.json").read_text())
    path.write_text(render(path.read_text(), trips))
