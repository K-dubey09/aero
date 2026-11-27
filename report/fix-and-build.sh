#!/usr/bin/env bash
# Fix float-option corruption and rebuild the report in one shot.
set -e
cd "$(dirname "$0")"

python3 - <<'PYEOF'
from pathlib import Path
import re
for name in ['part2.tex', 'main.tex']:
    p = Path(name)
    data = p.read_text()
    fixed = re.sub(r'(\\begin\{table\})tbp\]', r'\1[htbp]', data)
    fixed = re.sub(r'(\\begin\{figure\})tbp\]', r'\1[htbp]', fixed)
    if fixed != data:
        p.write_text(fixed)
        print(name, 'FIXED', len(re.findall(r'tbp\]', data)), 'floats')
    else:
        print(name, 'already ok')
PYEOF

echo "--- state after fix (raw) ---"
grep -n "begin{table}\[htbp\]" part2.tex | wc -l
grep -nE "begin\{(table|figure)\}tbp" part2.tex main.tex | wc -l

PDF_SKILL_DIR="/home/z/my-project/skills/pdf"
python3 "$PDF_SKILL_DIR/scripts/pdf.py" convert.latex main.tex --runs 2 2>&1 | tail -5
