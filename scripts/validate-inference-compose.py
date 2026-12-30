#!/usr/bin/env python3
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def render(files, network=None):
    env = {**os.environ, "AKHO_TOKEN": "validate-only"}
    if network is None:
        env.pop("AKHO_INFERENCE_NETWORK", None)
    else:
        env["AKHO_INFERENCE_NETWORK"] = network
    result = subprocess.run(
        ["docker", "compose", *[arg for f in files for arg in ("-f", f)], "config", "--format", "json"],
        cwd=ROOT, env=env, text=True, capture_output=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "docker compose config failed")
    return json.loads(result.stdout)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)
    print(f"PASS {message}")


def main():
    base = render(["compose.yaml"])
    check("akho-inference" not in base.get("networks", {}), "base stack has no inference network")
    for network in (None, "custom-inference"):
        expected = network or "akho-inference"
        merged = render(["compose.yaml", "compose.inference.yaml"], network)
        external = merged["networks"]["akho-inference"]
        check(external.get("external") is True, f"{expected} network is external")
        check(external.get("name") == expected, f"{expected} network name is effective")
        backend = merged["services"]["backend"].get("networks", {})
        check(set(backend) == {"default", "akho-inference"}, "backend joins default and inference networks")
        for name, service in merged["services"].items():
            if name != "backend":
                check("akho-inference" not in service.get("networks", {}), f"{name} stays off inference network")
    print("PASS absent external network is documented to fail at compose up, config render stays isolated")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
