#!/usr/bin/env python3
"""Read-only authenticated smoke checks for the private Akho inference network.

Run inside the akho-inference Docker network via validate-inference-auth.sh.
No request invokes inference or changes swarm state.
"""
import json
import os
import sys
import urllib.error
import urllib.request


PROTOCOL_VERSION = "2025-03-26"
REQUIRED_TOOLS = {
    "health_check",
    "list_backends",
    "delegate_task",
    "spawn_task",
    "task_status",
    "wait_task",
    "cancel_task",
    "list_tasks",
}
WITHHELD_TOOLS = {"spawn_agent_task", "list_available_agent_tools"}


def fail(message):
    print(f"FAIL {message}", file=sys.stderr)
    raise SystemExit(1)


def request(url, *, method="GET", token=None, payload=None, session_id=None,
            protocol_version=None, timeout=15):
    headers = {"Accept": "application/json, text/event-stream"}
    data = None
    if payload is not None:
        headers["Content-Type"] = "application/json"
        data = json.dumps(payload).encode("utf-8")
    if token:
        headers["Authorization"] = f"Bearer {token}"
    if session_id:
        headers["MCP-Session-Id"] = session_id
    if protocol_version:
        headers["MCP-Protocol-Version"] = protocol_version

    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as response:
            return response.status, response.headers, response.read()
    except urllib.error.HTTPError as error:
        fail(f"request to {url.rsplit('/', 1)[-1]} returned HTTP {error.code}")
    except (urllib.error.URLError, TimeoutError) as error:
        fail(f"request to {url.rsplit('/', 1)[-1]} failed ({type(error).__name__})")


def json_rpc_payload(body, content_type, expected_id):
    if not body:
        fail("MCP server returned an empty JSON-RPC response")
    if "text/event-stream" in content_type.lower():
        candidates = [
            line[5:].strip()
            for line in body.decode("utf-8", errors="replace").splitlines()
            if line.startswith("data:")
        ]
        for candidate in candidates:
            try:
                payload = json.loads(candidate)
            except json.JSONDecodeError:
                continue
            if payload.get("id") == expected_id:
                return payload
        fail("MCP event stream did not contain the expected JSON-RPC response")
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        fail("MCP server returned invalid JSON")
    if payload.get("id") != expected_id:
        fail("MCP server returned a mismatched JSON-RPC response id")
    return payload


def check_llamarack():
    key = os.environ.get("LLAMARACK_INFERENCE_API_KEY", "").strip()
    slug = os.environ.get("LLAMARACK_INSTANCE_SLUG", "").strip()
    if not key or not slug:
        fail("LLAMARACK_INFERENCE_API_KEY and LLAMARACK_INSTANCE_SLUG are required")

    base = os.environ.get("LLAMARACK_API_BASE", "http://llamarack:8000/v1").rstrip("/")
    status, headers, body = request(f"{base}/models", token=key)
    try:
        payload = json.loads(body)
    except json.JSONDecodeError:
        fail("LlamaRack /models returned invalid JSON")
    models = payload if isinstance(payload, list) else payload.get("data", [])
    if not isinstance(models, list):
        fail("LlamaRack /models response has no model list")
    ids = {item.get("id") for item in models if isinstance(item, dict)}
    if slug not in ids:
        fail("configured LLAMARACK_INSTANCE_SLUG was not returned by authenticated model discovery")
    print(f"PASS LlamaRack authenticated model discovery ({len(ids)} models; configured slug present)")


def check_local_swarm():
    key = os.environ.get("LOCAL_SWARM_API_KEY", "").strip()
    if not key:
        fail("LOCAL_SWARM_API_KEY is required")

    url = os.environ.get("LOCAL_SWARM_MCP_URL", "http://local-swarm-mcp:8090/mcp")
    initialize = {
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": PROTOCOL_VERSION,
            "capabilities": {},
            "clientInfo": {"name": "akho-meta-inference-smoke", "version": "1"},
        },
    }
    status, headers, body = request(url, method="POST", token=key, payload=initialize)
    response = json_rpc_payload(body, headers.get("Content-Type", ""), 1)
    if "error" in response:
        fail("local-swarm-mcp rejected authenticated MCP initialize")
    result = response.get("result")
    if not isinstance(result, dict) or not result.get("protocolVersion"):
        fail("local-swarm-mcp initialize response omitted the negotiated protocol version")

    session_id = headers.get("Mcp-Session-Id")
    notification = {
        "jsonrpc": "2.0",
        "method": "notifications/initialized",
        "params": {},
    }
    notify_status, _, _ = request(
        url, method="POST", token=key, payload=notification,
        session_id=session_id, protocol_version=result["protocolVersion"],
    )
    if notify_status not in (200, 202, 204):
        fail(f"local-swarm-mcp initialized notification returned HTTP {notify_status}")

    tools_request = {
        "jsonrpc": "2.0",
        "id": 2,
        "method": "tools/list",
        "params": {},
    }
    _, tools_headers, tools_body = request(
        url, method="POST", token=key, payload=tools_request,
        session_id=session_id, protocol_version=result["protocolVersion"],
    )
    tools_response = json_rpc_payload(
        tools_body, tools_headers.get("Content-Type", ""), 2
    )
    if "error" in tools_response:
        fail("local-swarm-mcp rejected authenticated tools/list")
    tools = tools_response.get("result", {}).get("tools")
    if not isinstance(tools, list):
        fail("local-swarm-mcp tools/list response omitted tools")
    names = {tool.get("name") for tool in tools if isinstance(tool, dict)}
    missing = sorted(REQUIRED_TOOLS - names)
    withheld = sorted(WITHHELD_TOOLS & names)
    if missing:
        fail("local-swarm-mcp is missing required tools: " + ", ".join(missing))
    if withheld:
        fail("local-swarm-mcp exposed withheld tools: " + ", ".join(withheld))
    print(
        "PASS local-swarm-mcp authenticated initialize/tools/list "
        f"({len(names)} tools; required tools present; withheld tools absent)"
    )


if __name__ == "__main__":
    check_llamarack()
    check_local_swarm()
