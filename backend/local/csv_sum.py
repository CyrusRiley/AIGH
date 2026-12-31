"""Sum a selected integer column from a UTF-8 CSV stream."""

import csv
import json
import re
import sys


def run(release, column, multiplier):
    sys.stdin.reconfigure(encoding="utf-8-sig", newline="")
    reader = csv.reader(sys.stdin, strict=True)
    headings = next(reader, [])
    if release == "trim-headers":
        headings = [heading.strip() for heading in headings]
    if len(headings) != len(set(headings)) or column not in headings:
        raise ValueError("CSV must have unique column names and include the selected column")
    position = headings.index(column)
    total = rows = 0
    for row in reader:
        if len(row) != len(headings) or not re.fullmatch(r"[+-]?[0-9]{1,10}", row[position]):
            raise ValueError(f"Invalid integer or column count at CSV line {reader.line_num}")
        rows += 1
        total += int(row[position]) * multiplier
    if rows > 9_007_199_254_740_991 or abs(total) > 9_007_199_254_740_991:
        raise ValueError("Result exceeds the safe integer range")
    with open("result.csv", "x", encoding="utf-8", newline="") as output:
        writer = csv.writer(output, lineterminator="\n")
        writer.writerow(("rows", "total"))
        writer.writerow((rows, total))
    print(json.dumps({"rows": rows, "total": total}))


if __name__ == "__main__":
    try:
        run(sys.argv[1], sys.argv[2], int(sys.argv[3]))
    except (csv.Error, UnicodeError, ValueError, OSError) as error:
        print(error, file=sys.stderr)
        sys.exit(2)
