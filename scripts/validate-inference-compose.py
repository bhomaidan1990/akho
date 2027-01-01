#!/usr/bin/env python3
import json
import os
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]


def render(files, network=None, profile=None, env_file=None, extra_env=None):
    env = {**os.environ, "AKHO_TOKEN": "validate-only"}
    for key in ("OLLAMA_URL", "AKHO_LLAMARACK_URL", "AKHO_LEGACY_OLLAMA"):
        env.pop(key, None)
    if extra_env:
        env.update(extra_env)
    if network is None:
        env.pop("AKHO_INFERENCE_NETWORK", None)
    else:
        env["AKHO_INFERENCE_NETWORK"] = network
    args = ["docker", "compose"]
    if env_file:
        args += ["--env-file", env_file]
    args += [arg for f in files for arg in ("-f", f)]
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


def validate_env(env_file, extra_env=None):
    env = {**os.environ, "AKHO_UP_VALIDATE_ENV": "1", "AKHO_ENV_FILE": str(env_file)}
    for key in ("OLLAMA_URL", "AKHO_LEGACY_OLLAMA", "AKHO_INFERENCE_NETWORK"):
        env.pop(key, None)
    if extra_env:
        env.update(extra_env)
    result = subprocess.run(
        ["sh", "scripts/up.sh"], cwd=ROOT, env=env, text=True,
        capture_output=True, check=False,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "up.sh validate env failed")
    return result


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
    with tempfile.TemporaryDirectory() as tmp:
        stale = Path(tmp) / "stale.env"
        stale.write_text("AKHO_TOKEN=validate-only\nOLLAMA_URL=http://host.docker.internal:11434\n")
        result = validate_env(stale)
        check(result.stdout.strip() == "legacy_ollama=0 ollama_url_set=0 inference_network=akho-inference", "stale OLLAMA_URL in .env ignored without legacy flag, default network")
        check("ignoring stale OLLAMA_URL" in result.stderr, "stale OLLAMA_URL warning is clear")
        rendered = render(["compose.yaml"], env_file=str(stale), extra_env={"OLLAMA_URL": ""})
        check(not rendered["services"]["backend"]["environment"].get("OLLAMA_URL"), "stale OLLAMA_URL does not reach backend render")
        legacy_env = Path(tmp) / "legacy.env"
        legacy_env.write_text("AKHO_TOKEN=validate-only\nAKHO_LEGACY_OLLAMA=1\nOLLAMA_URL=http://host.docker.internal:11434\n")
        result = validate_env(legacy_env)
        check(result.stdout.strip() == "legacy_ollama=1 ollama_url_set=1 inference_network=akho-inference", ".env legacy flag is deliberate and honored")
        check("ignoring stale" not in result.stderr, "legacy .env has no stale warning")
        result = validate_env(legacy_env, {"AKHO_LEGACY_OLLAMA": "0"})
        check(result.stdout.strip() == "legacy_ollama=0 ollama_url_set=0 inference_network=akho-inference", "environment legacy flag wins over .env")
        check("ignoring stale OLLAMA_URL" in result.stderr, "environment legacy off warns on stale URL")
        custom_env = Path(tmp) / "custom-network.env"
        custom_env.write_text("AKHO_INFERENCE_NETWORK=custom-from-env\n")
        result = validate_env(custom_env)
        check(result.stdout.strip().endswith("inference_network=custom-from-env"), "up.sh reads custom AKHO_INFERENCE_NETWORK from .env, not only exported")
        result = validate_env(custom_env, {"AKHO_INFERENCE_NETWORK": "custom-from-export"})
        check(result.stdout.strip().endswith("inference_network=custom-from-export"), "exported AKHO_INFERENCE_NETWORK wins over .env")
        rendered = render(["compose.yaml"], env_file=str(custom_env))
        check(rendered["networks"]["akho-inference"].get("name") == "custom-from-env", "compose renders .env custom network that up.sh creates")
    legacy = render(["compose.yaml"], profile="legacy-ollama")
    check("ollama-forwarder" in legacy["services"], "legacy-ollama profile explicitly adds ollama-forwarder")
    print("PASS absent external network is created empty by scripts/up.sh, config render stays isolated")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
