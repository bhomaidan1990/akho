#!/usr/bin/env python3
"""Forward the Compose bridge gateway port to host loopback Ollama.

Consumer: the ollama-forwarder Compose service. Binds only the bridge gateway address given as
argv[1], so Ollama stays unreachable from the LAN while containers on
the Compose bridge can use the default host.docker.internal endpoint.
"""
import ipaddress
import os
import socket
import sys
import threading
import time
from pathlib import Path


def pump(src, dst, done):
    try:
        while True:
            data = src.recv(65536)
            if not data:
                break
            dst.sendall(data)
    except OSError:
        pass
    try:
        dst.shutdown(socket.SHUT_WR)
    except OSError:
        pass
    # Close both sockets once both directions finish, otherwise every
    # forwarded connection leaks two file descriptors until accept
    # fails with EMFILE and local models disappear.
    with done["lock"]:
        done["count"] += 1
        last = done["count"] == 2
    if last:
        for sock in (src, dst):
            try:
                sock.close()
            except OSError:
                pass


def main():
    if len(sys.argv) != 5:
        raise SystemExit("usage: ollama-forwarder.py BIND_HOST BIND_PORT TARGET_HOST TARGET_PORT")
    bind_host, bind_port = sys.argv[1], int(sys.argv[2])
    target_host, target_port = sys.argv[3], int(sys.argv[4])
    bind_ip = ipaddress.ip_address(bind_host)
    target_ip = ipaddress.ip_address(target_host)
    if bind_ip.is_unspecified or not (bind_ip.is_private or bind_ip.is_loopback):
        raise SystemExit(f"refusing non-private bind address: {bind_host}")
    if not target_ip.is_loopback:
        raise SystemExit(f"refusing non-loopback target address: {target_host}")
    if not (1 <= bind_port <= 65535 and 1 <= target_port <= 65535):
        raise SystemExit("ports must be between 1 and 65535")
    # After a reboot this container can start before the bridge gateway
    # address exists, and a legacy host forwarder may still hold the
    # port during migration. Retry the bind instead of exiting, so the
    # restart policy is a backstop, not the mechanism.
    last_error = None
    while True:
        server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        server.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            server.bind((bind_host, bind_port))
            server.listen(64)
            break
        except OSError as error:
            server.close()
            if str(error) != last_error:
                last_error = str(error)
                print(
                    f"waiting to bind {bind_host}:{bind_port}: {error}",
                    flush=True,
                )
            time.sleep(2)
    ready_file = os.environ.get("AKHO_FORWARDER_READY_FILE")
    if ready_file:
        Path(ready_file).write_text(f"{bind_host}:{bind_port}\n")
    print(
        f"forwarding {bind_host}:{bind_port} to {target_host}:{target_port}",
        flush=True,
    )
    while True:
        client, _ = server.accept()
        try:
            upstream = socket.create_connection((target_host, target_port))
        except OSError:
            client.close()
            continue
        done = {"count": 0, "lock": threading.Lock()}
        threading.Thread(
            target=pump, args=(client, upstream, done), daemon=True
        ).start()
        threading.Thread(
            target=pump, args=(upstream, client, done), daemon=True
        ).start()


if __name__ == "__main__":
    main()
