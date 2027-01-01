#!/usr/bin/env python3
import json
import os
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def render(files, network=None, profile=None):
    env = {**os.environ, "AKHO_TOKEN": "validate-only"}
    for key in ("OLLAMA_URL", "AKHO_LLAMARACK_URL", "AKHO_LEGACY_OLLAMA"):
        env.pop(key, None)
    if network is None:
        env.pop("AKHO_INFERENCE_NETWORK", None)
    else:
        env["AKHO_INFERENCE_NETWORK"] = network
    args = ["docker", "compose", *[arg for f in files for arg in ("-f", f)]]
    if profile:
        args += ["--profile", profile]
    args += ["config", "--format", "json"]
    result = subprocess.run(
        args, cwd=ROOT, env=env, text=True, capture_output=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "docker compose config failed")
    return json.loads(result.stdout)


def check(condition, message):
    if not condition:
        raise RuntimeError(message)
    print(f"PASS {message}")


def main():
    for files in (["compose.yaml"], ["compose.yaml", "compose.inference.yaml"]):
        for network in (None, "custom-inference"):
            expected = network or "akho-inference"
            merged = render(files, network)
            external = merged["networks"]["akho-inference"]
            check(external.get("external") is True, f"{expected} network is external by default")
            check(external.get("name") == expected, f"{expected} network name is effective")
            backend = merged["services"]["backend"].get("networks", {})
            check(set(backend) == {"default", "akho-inference"}, "backend joins default and inference networks by default")
            for name, service in merged["services"].items():
                if name != "backend":
                    check("akho-inference" not in service.get("networks", {}), f"{name} stays off inference network")
            check("ollama-forwarder" not in merged["services"], "legacy ollama-forwarder absent by default")
            env = merged["services"]["backend"].get("environment", {})
            check(env.get("AKHO_LLAMARACK_URL") == "http://llamarack:8000/v1", "LlamaRack endpoint is the default")
            check(not env.get("OLLAMA_URL"), "OLLAMA_URL empty by default, legacy explicit only")
    legacy = render(["compose.yaml"], profile="legacy-ollama")
    check("ollama-forwarder" in legacy["services"], "legacy-ollama profile explicitly adds ollama-forwarder")
    print("PASS absent external network is created empty by scripts/up.sh, config render stays isolated")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
