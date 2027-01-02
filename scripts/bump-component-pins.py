#!/usr/bin/env python3
import argparse
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMPOSE_IMAGES = {"backend": "akho-backend", "frontend": "akho-frontend", "editor": "akho-code-editor"}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("pins", nargs="+", help="component=full-40-char-sha")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    components = (ROOT / "components.yaml").read_text()
    compose = (ROOT / "compose.yaml").read_text()
    for item in args.pins:
        name, _, sha = item.partition("=")
        if not re.fullmatch(r"[0-9a-f]{40}", sha):
            print(f"FAIL {item}: pin must be a full 40 character commit SHA", file=sys.stderr)
            return 1
        pattern = re.compile(r"(  " + re.escape(name) + r":\n(?:.*\n)*?    ref: )([0-9a-f]{40})")
        match = pattern.search(components)
        if not match:
            print(f"FAIL {name}: no ref pin found in components.yaml", file=sys.stderr)
            return 1
        old = match.group(2)
        components = components[:match.start(2)] + sha + components[match.end(2):]
        if name in COMPOSE_IMAGES:
            if old not in compose:
                print(f"FAIL {name}: compose.yaml does not carry components.yaml pin {old}", file=sys.stderr)
                return 1
            compose = compose.replace(old, sha)
            compose = re.sub(r"(image: " + re.escape(COMPOSE_IMAGES[name]) + r":)[0-9a-f]{7}",
                             r"\g<1>" + sha[:7], compose)
        print(f"{name}: {old} -> {sha}")
    if args.dry_run:
        print("dry-run: no files written")
        return 0
    (ROOT / "components.yaml").write_text(components)
    (ROOT / "compose.yaml").write_text(compose)
    print("pins updated in components.yaml and compose.yaml together; run: python3 scripts/check-component-pins.py --verify-remote")
    return 0


if __name__ == "__main__":
    sys.exit(main())
