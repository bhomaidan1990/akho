#!/usr/bin/env python3
import argparse
import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
CONFIG_FILES = (".env.example", "compose.yaml", "components.yaml", "README.md")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--new-slug", required=True)
    parser.add_argument("--old-slug", required=True)
    parser.add_argument("--discovery-json", help="file with /v1/models JSON, or - for stdin")
    parser.add_argument("--config-root", default=str(ROOT))
    args = parser.parse_args()
    if args.new_slug == args.old_slug:
        print("FAIL new and old slug are identical", file=sys.stderr)
        return 1
    root = Path(args.config_root)
    stale = []
    for name in CONFIG_FILES:
        path = root / name
        if path.exists() and args.old_slug in path.read_text(errors="ignore"):
            stale.append(name)
    if stale:
        print(f"FAIL old slug {args.old_slug} still configured in: {', '.join(stale)}", file=sys.stderr)
        return 1
    print(f"PASS no old slug {args.old_slug} in deployment config files")
    if args.discovery_json:
        raw = sys.stdin.read() if args.discovery_json == "-" else Path(args.discovery_json).read_text()
        payload = json.loads(raw)
        models = payload if isinstance(payload, list) else payload.get("data", [])
        ids = {item.get("id") for item in models if isinstance(item, dict)}
        if args.new_slug not in ids:
            print(f"FAIL new slug {args.new_slug} absent from discovery ids {sorted(str(i) for i in ids)}", file=sys.stderr)
            return 1
        if args.old_slug in ids:
            print(f"FAIL old slug {args.old_slug} still present in discovery", file=sys.stderr)
            return 1
        print(f"PASS discovery lists new slug {args.new_slug} and not old slug {args.old_slug}")
    print("Restart consumers that cache the slug (backend, swarm) after a rename, then rerun this check. Rollback: rename back in akho-inference, restart the same consumers, rerun with --new-slug and --old-slug swapped.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
