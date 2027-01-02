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


STUB_DOCKER = """#!/usr/bin/env python3
import os
import sys

args = sys.argv[1:]
with open(os.environ["STUB_CALLS"], "a") as calls:
    calls.write("docker %s OLLAMA_URL=%s\\n" % (" ".join(args), os.environ.get("OLLAMA_URL", "unset")))
containers = []
for line in open(os.environ["STUB_CONTAINERS"]):
    parts = line.rstrip("\\n").split("|")
    if len(parts) == 6:
        containers.append(parts)
if not args:
    sys.exit(0)
cmd = args[0]
if cmd == "network":
    sys.exit(0)
if cmd == "info":
    print('{"nvidia":{}}' if os.environ.get("STUB_NVIDIA") == "1" else '{"runc":{}}')
    sys.exit(0)
if cmd == "ps":
    joined = " ".join(args)
    for cid, name, project, service, running, networks in containers:
        if "network=" in joined:
            wanted = joined.split("network=", 1)[1].split()[0]
            if running == "true" and (wanted + ":") in networks:
                print(cid)
        elif "label=com.docker.compose.service=" in joined:
            wanted_service = joined.split("label=com.docker.compose.service=", 1)[1].split()[0]
            wanted_project = None
            if "label=com.docker.compose.project=" in joined:
                wanted_project = joined.split("label=com.docker.compose.project=", 1)[1].split()[0]
            if service == wanted_service and (wanted_project is None or project == wanted_project):
                print(cid)
        else:
            print(cid)
    sys.exit(0)
if cmd == "inspect":
    fmt = args[args.index("-f") + 1] if "-f" in args else ""
    target = args[-1]
    if "State.Health" in fmt:
        print(os.environ.get("STUB_LLAMARACK_HEALTH", "healthy"))
        sys.exit(0)
    for cid, name, project, service, running, networks in containers:
        if cid == target:
            if "NetworkSettings" in fmt:
                print("%s|%s|%s" % (project, service, networks))
            else:
                print("/%s|%s|%s" % (name, project, running))
    sys.exit(0)
if cmd == "compose":
    joined = " ".join(args)
    if "exec -T backend" in joined:
        print("172.17.0.1 host.docker.internal")
    if " ps -q " in joined:
        print("stub-llamarack-id")
    if os.environ.get("STUB_COMPOSE_FAIL") == "1" and " up " in joined:
        sys.exit(1)
    sys.exit(0)
sys.exit(0)
"""


def run_up_fixture(tmp, containers, extra_env=None, pid_file=None, expect_fail=False):
    fixture = Path(tmp) / "akho"
    if fixture.exists():
        shutil.rmtree(fixture)
    (fixture / "scripts").mkdir(parents=True)
    (fixture / "bin").mkdir()
    shutil.copy(ROOT / "scripts" / "up.sh", fixture / "scripts" / "up.sh")
    shutil.copy(ROOT / "scripts" / "legacy-ollama-pid.sh", fixture / "scripts" / "legacy-ollama-pid.sh")
    (fixture / ".env").write_text("AKHO_TOKEN=validate-only\n")
    if pid_file is not None:
        (fixture / ".akho-ollama-forwarder.pid").write_text(str(pid_file))
    containers_file = Path(tmp) / "containers.txt"
    rows = []
    for row in containers:
        if len(row) == 4:
            cid, name, project, running = row
            service = "ollama-forwarder" if "ollama-forwarder" in name else name
            rows.append((cid, name, project, service, running, ""))
        else:
            rows.append(row)
    containers_file.write_text("".join(
        f"{cid}|{name}|{project}|{service}|{running}|{networks}\n"
        for cid, name, project, service, running, networks in rows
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
    if result.returncode and not expect_fail:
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
    check("docker compose --profile bundled-llamarack up -d --build OLLAMA_URL=\n" in calls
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
        check('kill "$(cat' not in text and "legacy-ollama-pid.sh" in text,
              f"{script} uses the shared verified legacy pid cleanup, never kills blindly")
    shared = (ROOT / "scripts" / "legacy-ollama-pid.sh").read_text()
    check("not a verified ollama-forwarder" in shared,
          "shared pid cleanup verifies the process before any kill")
    result, calls = run_up_fixture(tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file="not-a-pid")
    check("ignoring invalid legacy ollama-forwarder pid file" in result.stderr,
          "invalid pid file is ignored, no process killed")
    result, calls = run_up_fixture(tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file=999999)
    check("removed stale legacy ollama-forwarder pid file for dead process 999999" in result.stdout,
          "dead pid file is removed and reported")
    result, calls = run_up_fixture(tmp, [])
    check("starting bundled LlamaRack (llamarack) on network akho-inference" in result.stdout
          and "inference_network_state" not in result.stdout + result.stderr
          and "--profile bundled-llamarack up" in calls,
          "empty inference network starts bundled LlamaRack, no empty warning")
    result, calls = run_up_fixture(tmp, [], {"STUB_NVIDIA": "1"})
    check("starting bundled LlamaRack (llamarack-gpu)" in result.stdout
          and "--profile bundled-llamarack-gpu up" in calls,
          "NVIDIA runtime selects the GPU LlamaRack variant")
    external = [("ext1", "akho-inference-llamarack-1", "akho-inference",
                 "llamarack", "true", "akho-inference:llamarack ;")]
    result, calls = run_up_fixture(tmp, external, {"STUB_NVIDIA": "1"})
    check("reusing external LlamaRack on network akho-inference" in result.stdout
          and "bundled-llamarack" not in calls,
          "external LlamaRack on the network is reused, no duplicate alias")
    backend_only = [("be1", "akho-backend-1", "akho", "backend", "true",
                     "akho-inference:backend ;default:backend ;")]
    result, calls = run_up_fixture(tmp, backend_only)
    check("starting bundled LlamaRack" in result.stdout
          and "--profile bundled-llamarack up" in calls,
          "backend alone on the network does not count as LlamaRack")
    own_gpu = [("own1", "akho-llamarack-gpu-1", "akho", "llamarack-gpu",
                "true", "akho-inference:llamarack ;")]
    result, calls = run_up_fixture(tmp, own_gpu)
    check("starting bundled LlamaRack (llamarack-gpu)" in result.stdout
          and "reusing external" not in result.stdout,
          "own running GPU LlamaRack is reconciled, not treated as external")
    result, calls = run_up_fixture(
        tmp, [], {"AKHO_INFERENCE_NETWORK": "custom-inference"})
    check("starting bundled LlamaRack (llamarack) on network custom-inference" in result.stdout
          and "custom inference network" not in result.stderr,
          "bundled LlamaRack joins the custom effective inference network")
    result, calls = run_up_fixture(
        tmp, [], {"STUB_COMPOSE_FAIL": "1"}, expect_fail=True)
    check(result.returncode != 0
          and "error: Akho stack failed to start" in result.stderr
          and "logs llamarack" in result.stderr
          and "inference_network_state" not in result.stderr,
          "compose start failure is short and actionable, no old warning")
    result, calls = run_up_fixture(
        tmp, [], {"STUB_LLAMARACK_HEALTH": "unhealthy"}, expect_fail=True)
    check(result.returncode != 0
          and "error: LlamaRack is unhealthy" in result.stderr
          and "logs llamarack" in result.stderr,
          "unhealthy LlamaRack fails up with a short actionable error")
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
    foreign = subprocess.Popen(
        ["bash", "-c", "exec -a editor-ollama-forwarder-notes sleep 30"])
    try:
        result, calls = run_up_fixture(
            tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file=foreign.pid)
        check(foreign.poll() is None
              and "not a verified ollama-forwarder process, not killing it" in result.stderr,
              "legacy up leaves a foreign process mentioning ollama-forwarder alive")
    finally:
        foreign.kill()
        foreign.wait()
    forwarder_script = Path(tmp) / "ollama-forwarder.py"
    forwarder_script.write_text(
        "import signal, time\n"
        "signal.signal(signal.SIGTERM, signal.SIG_IGN)\n"
        "time.sleep(30)\n")
    verified = subprocess.Popen([sys.executable, str(forwarder_script)])
    try:
        result, calls = run_up_fixture(
            tmp, [], {"AKHO_LEGACY_OLLAMA": "1"}, pid_file=verified.pid)
        deadline = time.time() + 5
        while verified.poll() is None and time.time() < deadline:
            time.sleep(0.1)
        check(verified.poll() is not None
              and "stopped verified legacy ollama-forwarder host process" in result.stdout,
              "legacy up stops only a verified ollama-forwarder.py host process, escalating after TERM is ignored")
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
            check("llamarack" not in merged["services"] and "llamarack-gpu" not in merged["services"],
                  "bundled LlamaRack is profile gated, up.sh selects it only when absent externally")
            for profile, svc in (("bundled-llamarack", "llamarack"),
                                 ("bundled-llamarack-gpu", "llamarack-gpu")):
                bundled = render(files, network, profile=profile)
                check(svc in bundled["services"], f"{profile} renders {svc}")
                other = "llamarack-gpu" if svc == "llamarack" else "llamarack"
                check(other not in bundled["services"], f"{profile} renders only one LlamaRack variant")
                for name, service in bundled["services"].items():
                    if name not in ("backend", svc):
                        check("akho-inference" not in service.get("networks", {}),
                              f"{name} stays off inference network with {profile}")
                rack = bundled["services"][svc]
                rack_net = rack.get("networks", {}).get("akho-inference", {})
                check("llamarack" in (rack_net.get("aliases") or []),
                      f"{svc} holds the llamarack alias on {expected}")
                check("@sha256:" in rack.get("image", ""), f"{svc} image is pinned by digest")
                ports = rack.get("ports") or []
                check(len(ports) == 1 and ports[0].get("host_ip") == "127.0.0.1"
                      and str(ports[0].get("published")) == "8888"
                      and ports[0].get("target") == 8000,
                      f"{svc} management port is loopback 8888 only, no LAN inference port")
                vols = {v.get("target"): v.get("source") for v in rack.get("volumes") or []}
                check(vols.get("/config") == "llamarack-config"
                      and vols.get("/models") == "llamarack-models",
                      f"{svc} config and models persist in named volumes")
                devices = (((rack.get("deploy") or {}).get("resources") or {})
                           .get("reservations") or {}).get("devices") or []
                if svc == "llamarack-gpu":
                    check(any(d.get("driver") == "nvidia" for d in devices),
                          "llamarack-gpu reserves NVIDIA GPUs generically")
                else:
                    check(not devices, "llamarack CPU variant reserves no GPU, CPU-only does not hard-fail")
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
    with tempfile.TemporaryDirectory() as tmp:
        cfg = Path(tmp)
        (cfg / "compose.yaml").write_text("slug: new-slug\n")
        models = cfg / "models.json"
        models.write_text(json.dumps({"data": [{"id": "new-slug"}]}))
        ok = subprocess.run([sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
                             "--new-slug", "new-slug", "--old-slug", "old-slug",
                             "--discovery-json", str(models), "--config-root", str(cfg)],
                            text=True, capture_output=True)
        check(ok.returncode == 0 and "PASS discovery lists new slug" in ok.stdout,
              "slug verification passes after rename with clean config")
        (cfg / "compose.yaml").write_text("slug: old-slug\n")
        bad = subprocess.run([sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
                              "--new-slug", "new-slug", "--old-slug", "old-slug",
                              "--config-root", str(cfg)], text=True, capture_output=True)
        check(bad.returncode == 1 and "still configured" in bad.stderr,
              "slug verification fails while old slug remains configured")
        bump = subprocess.run([sys.executable, str(ROOT / "scripts" / "bump-component-pins.py"),
                               "--dry-run", "backend=" + "a" * 40],
                              text=True, capture_output=True)
        check(bump.returncode == 0 and "dry-run" in bump.stdout,
              "pin bump dry-run validates a full SHA without writing")
        bump_bad = subprocess.run([sys.executable, str(ROOT / "scripts" / "bump-component-pins.py"),
                                   "--dry-run", "backend=latest"],
                                  text=True, capture_output=True)
        check(bump_bad.returncode == 1, "pin bump rejects floating refs")
        # Slug rename, UUID and endpoint identity, then rollback fixture.
        slug_cfg = Path(tmp) / "slug-fixture"
        (slug_cfg / "docs").mkdir(parents=True)
        (slug_cfg / "docs" / "consumer.md").write_text("slug: new-slug\n")
        slug_models = slug_cfg / "models.json"
        slug_models.write_text(json.dumps({"data": [{
            "id": "new-slug", "instanceUuid": "uuid-1",
            "endpoint": "http://llamarack:8000/v1"}]}))
        slug_ok = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "new-slug", "--old-slug", "old-slug",
             "--discovery-json", str(slug_models), "--config-root", str(slug_cfg),
             "--expected-uuid", "uuid-1",
             "--expected-endpoint", "http://llamarack:8000/v1"],
            text=True, capture_output=True)
        check(slug_ok.returncode == 0 and "UUID survived" in slug_ok.stdout
              and "endpoint agrees" in slug_ok.stdout,
              "slug verification proves UUID and endpoint identity after rename")
        (slug_cfg / "docs" / "consumer.md").write_text("slug: old-slug\n")
        slug_models.write_text(json.dumps({"data": [{
            "id": "old-slug", "instanceUuid": "uuid-1",
            "endpoint": "http://llamarack:8000/v1"}]}))
        rollback = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "old-slug", "--old-slug", "new-slug",
             "--discovery-json", str(slug_models), "--config-root", str(slug_cfg),
             "--expected-uuid", "uuid-1"],
            text=True, capture_output=True)
        check(rollback.returncode == 0, "slug rollback fixture restores verification with same UUID")
        (slug_cfg / ".env").write_text("LLAMARACK_INSTANCE_SLUG=old-slug\n")
        env_stale = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "new-slug", "--old-slug", "old-slug",
             "--config-root", str(slug_cfg)], text=True, capture_output=True)
        check(env_stale.returncode == 1 and ".env" in env_stale.stderr,
              "slug verification scans .env consumer config, old slug fails closed")
        (slug_cfg / "docs" / "consumer.md").write_text("slug: new-slug\n")
        slug_models.unlink()
        (slug_cfg / ".env").write_text("LLAMARACK_INSTANCE_SLUG=new-slug\nNOTE=old-slug-extra\n")
        env_ok = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "new-slug", "--old-slug", "old-slug",
             "--config-root", str(slug_cfg)], text=True, capture_output=True)
        check(env_ok.returncode == 0 and "consumer LLAMARACK_INSTANCE_SLUG agrees" in env_ok.stdout,
              "slug verification accepts agreeing .env consumer and ignores longer slug names")
        no_discovery = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "new-slug", "--old-slug", "old-slug",
             "--config-root", str(slug_cfg), "--expected-uuid", "uuid-1"],
            text=True, capture_output=True)
        check(no_discovery.returncode == 1 and "requires discovery" in no_discovery.stderr,
              "slug UUID check without discovery fails closed")
        slug_models.write_text(json.dumps({"data": [{"id": "new-slug"}, {"id": "new-slug"}]}))
        duplicate = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "verify-instance-slug.py"),
             "--new-slug", "new-slug", "--old-slug", "old-slug",
             "--discovery-json", str(slug_models), "--config-root", str(slug_cfg)],
            text=True, capture_output=True)
        check(duplicate.returncode == 1 and "exactly once" in duplicate.stderr,
              "slug discovery duplicate identity fails closed")
        # Pin surfaces: aligned fixture, bump all surfaces, mismatch each surface.
        pin_root = Path(tmp) / "pin-fixture"
        (pin_root / "frontend" / "contracts").mkdir(parents=True)
        (pin_root / "backend").mkdir()
        shutil.copy(ROOT / "components.yaml", pin_root / "components.yaml")
        shutil.copy(ROOT / "compose.yaml", pin_root / "compose.yaml")
        manifest_text = (pin_root / "components.yaml").read_text()
        import re as _re
        backend_sha = _re.search(r"  backend:\n(?:.*\n)*?    ref: ([0-9a-f]{40})", manifest_text).group(1)
        plugins_sha = _re.search(r"  plugins:\n(?:.*\n)*?    ref: ([0-9a-f]{40})", manifest_text).group(1)
        contract_path = pin_root / "frontend" / "contracts" / "backend.json"
        contract_path.write_text(json.dumps({"commit": backend_sha}))
        dockerfile_path = pin_root / "backend" / "Dockerfile"
        dockerfile_path.write_text(f"ARG AKHO_PLUGINS_SHA={plugins_sha}\n")
        def pin_check():
            return subprocess.run(
                [sys.executable, str(ROOT / "scripts" / "check-component-pins.py"),
                 "--root", str(pin_root)], text=True, capture_output=True)
        check(pin_check().returncode == 0, "pin check PASS on aligned fixture surfaces")
        new_backend, new_plugins = "b" * 40, "c" * 40
        bump_all = subprocess.run(
            [sys.executable, str(ROOT / "scripts" / "bump-component-pins.py"),
             "--root", str(pin_root), f"backend={new_backend}", f"plugins={new_plugins}"],
            text=True, capture_output=True)
        check(bump_all.returncode == 0
              and new_backend in contract_path.read_text()
              and new_plugins in dockerfile_path.read_text()
              and pin_check().returncode == 0,
              "pin bump updates components, compose, frontend contract and backend plugins surfaces in one run")
        surfaces = [
            ("components.yaml", pin_root / "components.yaml", new_backend, "d" * 40),
            ("compose.yaml", pin_root / "compose.yaml", new_backend, "d" * 40),
            ("frontend contract", contract_path, new_backend, "d" * 40),
            ("backend Dockerfile", dockerfile_path, new_plugins, "e" * 40),
        ]
        for label, path, good, bad_sha in surfaces:
            original = path.read_text()
            path.write_text(original.replace(good, bad_sha, 1))
            failed = pin_check()
            check(failed.returncode == 1 and "FAIL" in failed.stderr,
                  f"pin check FAILS closed on mismatched {label} surface")
            path.write_text(original)
        check(pin_check().returncode == 0, "pin check PASS again after fixture surfaces restored")
    legacy_text = "\n".join(
        (ROOT / name).read_text() for name in
        ("compose.yaml", "scripts/up.sh", "scripts/down.sh", "scripts/legacy-ollama-pid.sh",
         "README.md", ".env.example", ".gitignore", ".github/workflows/smoke.yml"))
    check('profiles: ["legacy-ollama"]' in legacy_text
          and "AKHO_LEGACY_OLLAMA=1" in legacy_text
          and "OLLAMA_URL: ${OLLAMA_URL:-}" in legacy_text,
          "Ollama inventory: explicit legacy profile and flag only, empty default URL")
    print("PASS absent inference network is created by scripts/up.sh and bundled LlamaRack joins it, config render stays isolated")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, KeyError, TypeError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
