"""Summarize HarmonyOS window redraws captured by the QA-only frame probe."""

import json
import math
import statistics
import sys
from pathlib import Path


def p95(values):
    return (
        round(sorted(values)[math.ceil(len(values) * 0.95) - 1], 3) if values else None
    )


def metrics(path):
    rows = json.loads(path.read_text())
    if not rows or len(rows) < 2:
        raise ValueError("No frame measurements available")
    times = [r[0] / 1e6 for r in rows]
    deltas = [b - a for a, b in zip(times, times[1:]) if b > a]
    if not deltas:
        raise ValueError("Vsync timestamps are not increasing")
    spans = [d for d in deltas if d <= 100]
    return dict(
        scenario=path.stem,
        redraws=len(rows),
        wall_ms=round(times[-1] - times[0], 2),
        median_interval_ms=round(statistics.median(deltas), 3),
        p95_interval_ms=p95(deltas),
        intervals_over_25ms=sum(d > 25 for d in deltas),
        intervals_over_100ms=len(deltas) - len(spans),
        active_redraws_per_s=round(len(spans) * 1000 / sum(spans), 1)
        if spans
        else None,
        p95_input_ms=p95([r[1] / 1e6 for r in rows]),
        p95_layout_ms=p95([r[2] / 1e6 for r in rows]),
    )


if __name__ == "__main__":
    for arg in sys.argv[1:]:
        print(json.dumps(metrics(Path(arg)), ensure_ascii=False))
