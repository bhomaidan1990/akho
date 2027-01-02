#!/usr/bin/env python3
import argparse
import base64
import hashlib
import json
import os
import re
import sys
import urllib.error
import urllib.parse
import urllib.request
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
API = "https://api.github.com"


def request_json(url):
    headers = {"Accept": "application/vnd.github+json", "User-Agent": "akho-component-pin-check"}
    token = os.environ.get("GITHUB_TOKEN")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    request = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(request, timeout=20) as response:
        return json.load(response)


def remote_file(repo, path, ref):
    encoded = urllib.parse.quote(path, safe="/")
    item = request_json(f"{API}/repos/{repo}/contents/{encoded}?ref={urllib.parse.quote(ref)}")
    if item.get("encoding") != "base64":
        raise RuntimeError(f"{repo}/{path}@{ref}: expected base64 file content")
    return base64.b64decode(item["content"]).decode("utf-8")


def check(condition, message):
    if not condition:
        raise RuntimeError(message)
    print(f"PASS {message}")


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--verify-remote", action="store_true")
    parser.add_argument("--root", default=str(ROOT), help="meta checkout or fixture root")
    args = parser.parse_args()

    root = Path(args.root)
    manifest = yaml.safe_load((root / "components.yaml").read_text())
    compose = yaml.safe_load((root / "compose.yaml").read_text())
    components = manifest.get("components", {})
    required = ("backend", "frontend", "editor", "plugins", "extension", "inference")
    for name in required:
        item = components.get(name, {})
        repo = item.get("repo", "")
        ref = item.get("ref", "")
        check(bool(re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repo)), f"{name} repository is declared")
        check(bool(re.fullmatch(r"[0-9a-f]{40}", ref)), f"{name} pin is a full commit SHA")
        if args.verify_remote:
            commit = request_json(f"{API}/repos/{repo}/commits/{ref}")
            check(commit.get("sha") == ref, f"{name} pinned commit exists: {ref[:7]}")

    for name in ("backend", "frontend", "editor"):
        item = components[name]
        service = compose["services"][name]
        expected_context = f"https://github.com/{item['repo']}.git#{item['ref']}"
        check(service["build"]["context"] == expected_context, f"Compose {name} build context matches components.yaml")
        check(service["image"].endswith(f":{item['ref'][:7]}"), f"Compose {name} image tag matches its pinned SHA")

    llamarack_image = components["inference"].get("llamarack_image", "")
    check(bool(re.fullmatch(r"ghcr\.io/brantje/llamarack:[A-Za-z0-9_.-]+@sha256:[0-9a-f]{64}", llamarack_image)), "bundled LlamaRack image is pinned by digest")
    check(compose["services"]["llamarack"]["image"] == llamarack_image, "Compose bundled LlamaRack image matches components.yaml")
    if args.verify_remote:
        inference_compose = remote_file(components["inference"]["repo"], "docker-compose.yml", components["inference"]["ref"])
        check(llamarack_image in inference_compose, "bundled LlamaRack image matches the pinned akho-inference deployment")

    gateway_image = components["gateway"]["image"]
    check(bool(re.fullmatch(r"caddy:[A-Za-z0-9_.-]+@sha256:[0-9a-f]{64}", gateway_image)), "gateway image is pinned by digest")
    check(gateway_image.startswith("caddy:" + components["gateway"]["version"] + "-alpine@sha256:"), "gateway image tag matches its declared version")
    check(compose["services"]["gateway"]["image"] == gateway_image, "Compose gateway image matches components.yaml")

    contract_path = root / "frontend" / "contracts" / "backend.json"
    if contract_path.exists():
        local_contract = json.loads(contract_path.read_text())
        check(local_contract.get("commit") == components["backend"]["ref"],
              f"frontend vendored contract commit {local_contract.get('commit')} matches components.yaml backend pin {components['backend']['ref']}")
    dockerfile_path = root / "backend" / "Dockerfile"
    if dockerfile_path.exists():
        local_dockerfile = dockerfile_path.read_text()
        local_shas = re.findall(r"^ARG AKHO_PLUGINS_SHA=(.+)$", local_dockerfile, re.MULTILINE)
        check(bool(local_shas) and set(local_shas) == {components["plugins"]["ref"]},
              f"backend Dockerfile plugins pin {local_shas} matches components.yaml plugins pin {components['plugins']['ref']}")
    if not args.verify_remote:
        print("PASS all local pin surfaces agree")
        return 0

    plugins = components["plugins"]
    plugin_manifest = json.loads(remote_file(plugins["repo"], "plugin.json", plugins["ref"]))
    registry = json.loads(remote_file(plugins["repo"], "registry.json", plugins["ref"]))
    release = plugins.get("release")
    check(plugin_manifest.get("version") == release == registry.get("version"), "plugin release matches plugin.json and registry.json")

    backend = components["backend"]
    dockerfile = remote_file(backend["repo"], "Dockerfile", backend["ref"])
    versions = re.findall(r"^ARG AKHO_PLUGINS_VERSION=(.+)$", dockerfile, re.MULTILINE)
    shas = re.findall(r"^ARG AKHO_PLUGINS_SHA=(.+)$", dockerfile, re.MULTILINE)
    check(bool(versions) and set(versions) == {release}, "pinned backend Dockerfile consumes the declared plugin release")
    check(bool(shas) and set(shas) == {plugins["ref"]}, "pinned backend Dockerfile fetches the declared plugin commit")
    check("test \"$(git -C /plugins/akho rev-parse HEAD)\" = \"$AKHO_PLUGINS_SHA\"" in dockerfile, "backend verifies the fetched plugin commit")
    check("COPY --from=build /plugins/akho ./plugins/akho" in dockerfile, "backend image includes the pinned plugin package")

    frontend = components["frontend"]
    contract = json.loads(remote_file(frontend["repo"], "contracts/backend.json", frontend["ref"]))
    check(contract.get("repository") == backend["repo"],
          f"frontend vendored contract repository {contract.get('repository')} matches components.yaml backend {backend['repo']}")
    contract_commit = contract.get("commit")
    hashes_match = True
    for filename in ("protocol.json", "fixtures.json"):
        backend_content = remote_file(backend["repo"], f"contracts/{filename}", backend["ref"])
        frontend_content = remote_file(frontend["repo"], f"contracts/{filename}", frontend["ref"])
        backend_hash = hashlib.sha256(backend_content.encode()).hexdigest()
        frontend_hash = hashlib.sha256(frontend_content.encode()).hexdigest()
        expected_hash = contract.get("files", {}).get(filename)
        hashes_match = hashes_match and backend_hash == frontend_hash == expected_hash
        check(backend_hash == frontend_hash == expected_hash, f"frontend {filename} matches the pinned backend protocol contract")
    check(contract_commit == backend["ref"] or hashes_match, f"frontend vendored contract commit {contract_commit} matches backend pin or protocol content is unchanged at {backend['ref']}")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, urllib.error.URLError, KeyError, ValueError) as error:
        print(f"FAIL {error}", file=sys.stderr)
        sys.exit(1)
