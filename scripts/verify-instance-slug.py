#!/usr/bin/env python3
import argparse
import json
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SKIP_DIRS = {".git", "__pycache__"}
SKIP_FILES = {".env"}
UUID_KEYS = ("instanceUuid", "instance_uuid", "instanceId", "instance_id", "uuid")
ENDPOINT_KEYS = ("endpoint", "baseUrl", "base_url", "url")


def config_files(root):
    for path in sorted(root.rglob("*")):
        if not path.is_file() or path.name in SKIP_FILES:
            continue
        if any(part in SKIP_DIRS for part in path.relative_to(root).parts):
            continue
        yield path


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--new-slug", required=True)
    parser.add_argument("--old-slug", required=True)
    parser.add_argument("--discovery-json", help="file with /v1/models JSON, or - for stdin")
    parser.add_argument("--discovery-url", help="live /v1/models URL to fetch")
    parser.add_argument("--expected-uuid", help="Instance UUID that must survive the rename")
    parser.add_argument("--expected-endpoint", help="endpoint that discovery metadata must report")
    parser.add_argument("--config-root", default=str(ROOT))
    args = parser.parse_args()
    if args.new_slug == args.old_slug:
        print("FAIL new and old slug are identical", file=sys.stderr)
        return 1
    root = Path(args.config_root)
    stale = []
    for path in config_files(root):
        try:
            text = path.read_text(errors="strict")
        except (OSError, UnicodeDecodeError):
            continue
        if args.old_slug in text:
            stale.append(str(path.relative_to(root)))
    if stale:
        print(f"FAIL old slug {args.old_slug} still configured in: {', '.join(stale)}", file=sys.stderr)
        return 1
    print(f"PASS no old slug {args.old_slug} in deployment config files")
    raw = None
    if args.discovery_url:
        with urllib.request.urlopen(args.discovery_url, timeout=15) as response:
            raw = response.read().decode("utf-8")
    elif args.discovery_json:
        raw = sys.stdin.read() if args.discovery_json == "-" else Path(args.discovery_json).read_text()
    if raw is not None:
        payload = json.loads(raw)
        models = payload if isinstance(payload, list) else payload.get("data", [])
        models = [item for item in models if isinstance(item, dict)]
        ids = {item.get("id") for item in models}
        if args.new_slug not in ids:
            print(f"FAIL new slug {args.new_slug} absent from discovery ids {sorted(str(i) for i in ids)}", file=sys.stderr)
            return 1
        if args.old_slug in ids:
            print(f"FAIL old slug {args.old_slug} still present in discovery", file=sys.stderr)
            return 1
        print(f"PASS discovery lists new slug {args.new_slug} and not old slug {args.old_slug}")
        selected = next(item for item in models if item.get("id") == args.new_slug)
        if args.expected_uuid:
            found = next((str(selected[key]) for key in UUID_KEYS if selected.get(key)), None)
            if found != args.expected_uuid:
                print(f"FAIL discovery UUID {found} does not match expected Instance UUID {args.expected_uuid}", file=sys.stderr)
                return 1
            print("PASS discovery Instance UUID survived the rename")
        if args.expected_endpoint:
            found = next((str(selected[key]) for key in ENDPOINT_KEYS if selected.get(key)), None)
            if found != args.expected_endpoint:
                print(f"FAIL discovery endpoint {found} does not match expected endpoint {args.expected_endpoint}", file=sys.stderr)
                return 1
            print("PASS discovery endpoint agrees with the renamed Instance")
    print("Restart consumers that cache the slug (backend, swarm) after a rename, then rerun this check. Rollback: rename back in akho-inference, restart the same consumers, rerun with --new-slug and --old-slug swapped.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
