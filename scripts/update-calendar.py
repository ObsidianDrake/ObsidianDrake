"""Render the public GitHub contribution calendar into the profile animation."""
from base64 import b64encode
from datetime import date, timedelta
from html.parser import HTMLParser
from math import pi, sin
from pathlib import Path
import sys

ROOT = Path(__file__).resolve().parents[1]
MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split()
COLORS = ["#e4f0f7", "#abcfe4", "#68abcf", "#327fa8", "#155576"]


class Calendar(HTMLParser):
    def __init__(self):
        super().__init__()
        self.days = {}

    def handle_starttag(self, tag, attrs):
        attrs = dict(attrs)
        if tag == "td" and "data-date" in attrs and "data-level" in attrs:
            day = date.fromisoformat(attrs["data-date"])
            level = int(attrs["data-level"])
            if level not in range(len(COLORS)):
                raise ValueError(f"Unexpected contribution level for {day}")
            self.days[day] = level


def height(x):
    return 143 + 6 * sin(x * pi / 200)


def render(days):
    if not 365 <= len(days) <= 371:
        raise ValueError("Expected a full year of contribution cells")
    first, last = min(days), max(days)
    if (last - first).days + 1 != len(days):
        raise ValueError("Contribution calendar has missing dates")
    sunday = first - timedelta(days=(first.weekday() + 1) % 7)
    grid = []
    months = []
    for day, level in sorted(days.items()):
        week, weekday = divmod((day - sunday).days, 7)
        x, y = 32 + week * 16, 48 + weekday * 16
        if day.day == 1 or (day == first and (first + timedelta(days=14)).month == first.month):
            months.append(f'<text x="{x}" y="179">{MONTHS[day.month - 1]}</text>')
        box = f'x="{x}" y="{y}" width="12" height="12" rx="3"'
        grid.append(f'<rect {box} fill="{COLORS[level]}"/>')
        if abs(y + 6 - height(x)) < 13:
            delay = (x + 66) / 102 - 10
            spark_box = f'x="{x - 1}" y="{y - 1}" width="14" height="14" rx="3"'
            grid.append(f'<rect class="spark" style="animation-delay:{delay:.3f}s" {spark_box} fill="#ffffff"/>')

    slide = []
    for percent in range(101):
        x = -60 + 10.2 * percent
        slide.append(f'{percent}% {{transform:translate({x:.1f}px,{height(x):.1f}px)}}')
    template = (ROOT / "scripts/contribution-drake.svg.in").read_text()
    rider_png = b64encode((ROOT / "assets/snowboarder.png").read_bytes()).decode("ascii")
    return (template.replace("{{slide}}", "\n".join(slide))
            .replace("{{rider_png}}", rider_png)
            .replace("{{grid}}", "\n".join(grid))
            .replace("{{months}}", "\n".join(months)))


if __name__ == "__main__":
    calendar = Calendar()
    calendar.feed(Path(sys.argv[1]).read_text())
    calendar.close()
    (ROOT / "assets/contribution-drake.svg").write_text(render(calendar.days))
