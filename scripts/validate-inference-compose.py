#!/usr/bin/env python3
import json
import os
import shutil
import subprocess
import time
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


STUB_DOCKER = """#!/bin/sh
printf 'docker %s OLLAMA_URL=%s\n' "$*" "${OLLAMA_URL-unset}" >> "$STUB_CALLS"
case "$1" in
  network) exit 0 ;;
  ps) cut -d'|' -f1 "$STUB_CONTAINERS" ;;
  inspect)
    for last; do :; done
    while IFS='|' read -r cid name project running; do
      if [ "$cid" = "$last" ]; then
        printf '/%s|%s|%s\n' "$name" "$project" "$running"
      fi
    done < "$STUB_CONTAINERS"
    ;;
  compose)
    case "$*" in
      *"exec -T backend"*) echo "172.17.0.1 host.docker.internal" ;;
    esac
    exit 0
    ;;
esac
exit 0
"""


def run_up_fixture(tmp, containers, extra_env=None, pid_file=None):
    fixture = Path(tmp) / "akho"
    if fixture.exists():
        shutil.rmtree(fixture)
    (fixture / "scripts").mkdir(parents=True)
    (fixture / "bin").mkdir()
    shutil.copy(ROOT / "scripts" / "up.sh", fixture / "scripts" / "up.sh")
    (fixture / ".env").write_text("AKHO_TOKEN=validate-only\n")
    if pid_file is not None:
        (fixture / ".akho-ollama-forwarder.pid").write_text(str(pid_file))
    containers_file = Path(tmp) / "containers.txt"
    containers_file.write_text("".join(
        f"{cid}|{name}|{project}|{running}\n"
        for cid, name, project, running in containers
    ))
    calls_file = Path(tmp) / "calls.log"
    calls_file.write_text("")
    docker = fixture / "bin" / "docker"
    docker.write_text(STUB_DOCKER)
    docker.chmod(0o755)
    curl = fixture / "bin" / "curl"
    curl.write_text("#!/bin/sh\nexit 0\n")
    curl.chmod(0o755)
    env = {
        **os.environ,
        "PATH": f"{fixture / 'bin'}:" + os.environ["PATH"],
        "WORKSPACE_DIR": str(Path(tmp) / "workspace"),
        "AKHO_GH_CONFIG": str(Path(tmp) / "gh"),
        "STUB_CONTAINERS": str(containers_file),
        "STUB_CALLS": str(calls_file),
    }
    for key in ("OLLAMA_URL", "AKHO_LEGACY_OLLAMA", "AKHO_INFERENCE_NETWORK",
                "AKHO_STOP_LEGACY_OLLAMA_FORWARDER", "COMPOSE_PROJECT_NAME",
                "AKHO_UP_VALIDATE_ENV", "AKHO_ENV_FILE"):
        env.pop(key, None)
    if extra_env:
        env.update(extra_env)
    result = subprocess.run(
        ["sh", "scripts/up.sh"], cwd=fixture, env=env, text=True,
        capture_output=True, check=False, timeout=60,
    )
    if result.returncode:
        raise RuntimeError(result.stderr.strip() or "up.sh fixture failed")
    return result, calls_file.read_text()


def validate_forwarder_orphans(tmp):
    running = [("run1", "akho-ollama-forwarder-1", "akho", "true")]
    result, calls = run_up_fixture(tmp, running)
    check("still running" in result.stderr and "does not stop it" in result.stderr
          and "AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1 make up" in result.stderr,
          "default up warns on running legacy forwarder and does not stop it silently")
    check("docker stop" not in calls and "docker rm" not in calls,
          "default up issues no stop or rm for a running legacy forwarder")
    check("docker compose up -d --build OLLAMA_URL=\n" in calls
          and "legacy-ollama" not in calls,
          "default up loads no Ollama and starts no legacy profile")
    result, calls = run_up_fixture(
        tmp, running, {"AKHO_STOP_LEGACY_OLLAMA_FORWARDER": "1"})
    check("docker stop run1" in calls and "docker rm run1" in calls
          and "because AKHO_STOP_LEGACY_OLLAMA_FORWARDER=1" in result.stdout,
          "explicit stop flag stops and removes this project running forwarder")
    stopped = [("stop1", "akho-ollama-forwarder-1", "akho", "false")]
    result, calls = run_up_fixture(tmp, stopped)
    check("docker rm stop1" in calls and "docker stop" not in calls
          and "removed stopped legacy ollama-forwarder orphan" in result.stdout,
          "default up removes and reports a stopped orphan from this project")
    other = [("other-run", "other-ollama-forwarder-1", "other", "true"),
             ("other-stop", "other-ollama-forwarder-2", "other", "false")]
    result, calls = run_up_fixture(tmp, other)
    check("ollama-forwarder container" not in result.stderr
          and "docker stop" not in calls and "docker rm" not in calls,
          "default up ignores forwarders from other Compose projects")
    custom = [("custom1", "custom-ollama-forwarder-1", "custom", "true"),
              ("akho1", "akho-ollama-forwarder-1", "akho", "false")]
    result, calls = run_up_fixture(
        tmp, custom, {"COMPOSE_PROJECT_NAME": "custom"})
    check("Compose project custom is still running" in result.stderr
          and "docker stop" not in calls and "docker rm" not in calls,
          "orphan handling follows the effective Compose project, not a hardcoded name")
    for script in ("up.sh", "down.sh"):
        text = (ROOT / "scripts" / script).read_text()
        check('kill "$(cat' not in text and "not a verified ollama-forwarder" in text,
              f"{script} never kills a pid file process without verification")
    sleeper = subprocess.Popen(["sleep", "30"])
    try:
        result, calls = run_up_fixture(
            tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file=sleeper.pid)
        check(sleeper.poll() is None
              and "not a verified ollama-forwarder process, not killing it" in result.stderr,
              "legacy up leaves an unverified pid file process alive")
    finally:
        sleeper.kill()
        sleeper.wait()
    verified = subprocess.Popen(
        ["bash", "-c", "exec -a ollama-forwarder-fixture sleep 30"])
    try:
        result, calls = run_up_fixture(
            tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file=verified.pid)
        deadline = time.time() + 5
        while verified.poll() is None and time.time() < deadline:
            time.sleep(0.1)
        check(verified.poll() is not None
              and "stopped verified legacy ollama-forwarder host process" in result.stdout,
              "legacy up stops only a verified ollama-forwarder host process")
    finally:
        if verified.poll() is None:
            verified.kill()
            verified.wait()


def main():
    check(not (ROOT / "compose.inference.yaml").exists(),
          "temporary compose.inference.yaml override is gone, canonical compose.yaml stands alone")
    for doc in ("README.md", "docs/architecture.md", "docs/development.md",
                "compose.yaml", "Makefile", "scripts/up.sh", "scripts/down.sh"):
        check("compose.inference.yaml" not in (ROOT / doc).read_text(),
              f"{doc} does not rely on a temporary compose override")
    for files in (["compose.yaml"],):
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
    with tempfile.TemporaryDirectory() as tmp:
        validate_forwarder_orphans(tmp)
    legacy = render(["compose.yaml"], profile="legacy-ollama")
    check("ollama-forwarder" in legacy["services"], "legacy-ollama profile explicitly adds ollama-forwarder")
    print("PASS absent external network is created empty by scripts/up.sh, config render stays isolated")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
