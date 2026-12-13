"""Run the assembled processor against an isolated RabbitMQ and PostgreSQL."""
import argparse
import base64
import json
import os
from pathlib import Path
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.parse
import urllib.request
from uuid import uuid4


def poll(check, seconds, failure, interval=1):
    until = time.monotonic() + seconds
    while time.monotonic() < until:
        if result := check():
            return result
        time.sleep(interval)
    raise AssertionError(failure)


def main(args):
    prefix = f"load-{uuid4().hex[:10]}"
    machines = (f"{prefix}-a", f"{prefix}-b")
    inputs = [f"scada.classify.{machine}" for machine in machines]
    timeline, decisions = f"{prefix}-timeline", f"{prefix}-decisions"
    login = os.environ["SCADA_HISTORY_TEST_STOMP_LOGIN"]
    password = os.environ["SCADA_HISTORY_TEST_STOMP_PASSCODE"]
    auth = base64.b64encode(f"{login}:{password}".encode()).decode()

    def api(method, path, data=None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{args.management_port}/api/queues/%2F/{urllib.parse.quote(path, safe='/')}",
            data=json.dumps(data).encode() if data is not None else None,
            headers={"Authorization": f"Basic {auth}", "Content-Type": "application/json"}, method=method,
        )
        with urllib.request.urlopen(request, timeout=10) as response:
            body = response.read()
        return json.loads(body) if body else None

    def publish(samples):
        with socket.create_connection(("127.0.0.1", args.stomp_port), timeout=20) as connection:
            connection.settimeout(120)
            with connection.makefile("rb") as replies:
                def receive(command):
                    frame = bytearray()
                    while (part := replies.read(1)) != b"\0":
                        assert part, f"Disconnected while waiting for {command}"
                        frame.extend(part)
                    assert bytes(frame).lstrip().startswith(command + b"\n"), frame.decode(errors="replace")
                    return bytes(frame)

                connection.sendall(
                    f"CONNECT\naccept-version:1.2\nhost:/\nlogin:{login}\npasscode:{password}\nheart-beat:0,0\n\n\0".encode()
                )
                receive(b"CONNECTED")
                frames = []
                batch_id = 0

                def flush():
                    nonlocal batch_id
                    if not frames:
                        return
                    batch_id += 1
                    receipt = f"batch-{batch_id}".encode()
                    headers, separator, payload = frames[-1].partition(b"\n\n")
                    frames[-1] = headers + b"\nreceipt:" + receipt + separator + payload
                    connection.sendall(b"".join(frames))
                    assert b"receipt-id:" + receipt in receive(b"RECEIPT")
                    frames.clear()

                for queue, timestamp, value in samples:
                    body = json.dumps({"eventId": f"{queue}/{timestamp}", "ts": timestamp, "value": value}).encode()
                    frames.append(
                        f"SEND\ndestination:/queue/{queue}\nscada-route:fixture/power\npersistent:true\n"
                        f"content-type:application/json\ncontent-length:{len(body)}\n\n".encode() + body + b"\0"
                    )
                    if len(frames) == 1024:
                        flush()
                flush()
                connection.sendall(b"DISCONNECT\nreceipt:sent\n\n\0")
                assert b"receipt-id:sent" in receive(b"RECEIPT")

    def config():
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        return port, {
            "mqtt": {"host": "127.0.0.1", "port": 1883, "client-id": prefix},
            "rabbitmq": {
                "address": {"host": "127.0.0.1", "port": args.stomp_port},
                "vhost": "/", "credentials": {"login": login, "passcode": password},
                "destinations": {"user-decisions": f"/queue/{decisions}"},
            },
            "history": {"lease-url": os.environ["SCADA_SATURATION_LEASE_URL"]},
            "health": {"port": port},
            "routing": {"aliases": {machine: [{"topic": "fixture/power", "metric": "power"}] for machine in machines}},
            "machines": [
                {"id": machine, "window": 15, "segments": [
                    {"name": name, "condition": {condition: {"param": "power", "threshold": 5}}}
                    for name, condition in (("running", "above"), ("idle", "below"))
                ]}
                for machine in machines
            ],
        }

    def input_stats():
        return [api("GET", queue) for queue in inputs]

    def pending():
        counts = [stats.get("messages") for stats in input_stats()]
        return sum(counts) if None not in counts else None

    def collect(rows):
        while events := api("POST", f"{timeline}/get",
                           {"count": 256, "ackmode": "ack_requeue_false", "encoding": "auto"}):
            for event in events:
                entry = json.loads(event["payload"])
                rows[(entry["machine"], entry["start"])] = entry

    java_opts = ("-Xmx384m", "-XX:ActiveProcessorCount=2", "-XX:+ExitOnOutOfMemoryError")
    base = 1_720_000_000_000
    size = args.messages
    live = base + (size + 120) * 1000
    queues = (*inputs, timeline, decisions)
    for queue in queues:
        api("PUT", queue, {"durable": True})

    with tempfile.TemporaryDirectory(prefix="scada-saturation-") as directory:
        folder = Path(directory)
        port, settings = config()
        conf = folder / "application.json"
        conf.write_text(json.dumps(settings))
        env = {"CLASSIFY_GROUP": ",".join(machines), "SUPERVISOR_SEGMENT_COMMAND_DESTINATION": f"/amq/queue/{timeline}"}
        if args.native:
            executable = Path(os.environ["JAVA_HOME"]) / "bin/java" if os.environ.get("JAVA_HOME") else "java"
            command = [str(executable), *java_opts, "-jar", str(args.jar.resolve()), str(conf)]
        else:
            command = [
                "docker", "create", "--name", prefix, "--network", "host", "--cpus", "1",
                "--memory", "768m", "--memory-swap", "768m", "--restart", "no",
                *[arg for key, value in env.items() for arg in ("-e", f"{key}={value}")],
                "eclipse-temurin:21-jre", "java", *java_opts, "-jar", "/tmp/worker.jar", "/tmp/application.json",
            ]
        worker = None
        log_path = folder / "worker.log"
        peak_rss_kib = 0

        def start():
            with log_path.open("ab") as logs:
                if args.native:
                    return subprocess.Popen(command, env=os.environ | env, stdout=logs, stderr=subprocess.STDOUT)
                subprocess.run(command, check=True, stdout=logs, stderr=subprocess.STDOUT, timeout=120)
                try:
                    # Transfer files explicitly when the Docker daemon has a different filesystem.
                    for source, target in ((args.jar.resolve(), "worker.jar"), (conf, "application.json")):
                        subprocess.run(["docker", "cp", str(source), f"{prefix}:/tmp/{target}"],
                                       check=True, stdout=logs, stderr=subprocess.STDOUT, timeout=30)
                    return subprocess.Popen(["docker", "start", "-a", prefix], stdout=logs, stderr=subprocess.STDOUT)
                except BaseException:
                    subprocess.run(["docker", "rm", "-f", prefix], stdout=logs, stderr=subprocess.STDOUT, timeout=30)
                    raise

        def stop():
            nonlocal worker
            if worker is not None:
                if not args.native:
                    subprocess.run(["docker", "stop", "--time", "3", prefix], stdout=subprocess.DEVNULL, check=True, timeout=60)
                    subprocess.run(["docker", "rm", prefix], stdout=subprocess.DEVNULL, check=True, timeout=60)
                elif worker.poll() is None:
                    worker.terminate()
                worker.wait(timeout=30)
                worker = None

        def healthy():
            nonlocal peak_rss_kib
            assert worker.poll() is None, f"Processor exited with {worker.returncode}"
            if args.native:
                rss = int(subprocess.check_output(["ps", "-o", "rss=", "-p", str(worker.pid)], text=True).strip())
                peak_rss_kib = max(peak_rss_kib, rss)
            try:
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/health", timeout=5) as response:
                    return response.status == 200
            except urllib.error.URLError:
                return False

        rows = {}
        try:
            publish((queue, base + index * 1000, 10) for queue in inputs for index in range(3))
            worker = start()
            poll(healthy, 90, "Initial processor never became healthy")
            poll(lambda: (collect(rows), len(rows) == len(machines))[1], 60, "Initial phases missing")
            poll(lambda: pending() == 0, 30, "Initial deliveries not acknowledged")
            stop()

            def backlog():
                for index in range(size):
                    for queue in inputs:
                        yield queue, base + (index + 3) * 1000, 10 if index < size // 2 else 0
                        if index % 4 == 0:
                            yield queue, live + (index // 4) * 1000, 10 if index < size // 2 else 0

            publish(backlog())
            total = len(inputs) * (size + size // 4)
            poll(lambda: pending() == total, 90, "Backlog was not persisted in RabbitMQ")
            started = time.monotonic()
            worker = start()
            poll(healthy, 90, "Restarted processor never became healthy")

            def drained():
                assert healthy(), "Processor became unavailable while draining"
                collect(rows)
                return all(stats.get("messages") == 0 and
                           stats.get("message_stats", {}).get("ack") == 3 + size + size // 4
                           for stats in input_stats())

            poll(drained, args.timeout, "Processor failed to drain the backlog")
            for machine in machines:
                old_stop = base + (size // 2 + 3) * 1000
                live_stop = live + (size // 8) * 1000
                expected = [
                    (base, old_stop - 1000, "running", "completed"),
                    (old_stop, base + (size + 2) * 1000, "idle", "completed"),
                    (live, live_stop - 1000, "running", "completed"),
                    (live_stop, live + (size // 4 - 1) * 1000, "idle", "pending"),
                ]
                actual = sorted((entry["start"], entry["end"], entry["name"], entry["status"]) for entry in rows.values()
                                if entry["machine"] == machine)
                assert actual == expected, (machine, expected, actual)
            if not args.native:
                result = subprocess.check_output(
                    ["docker", "inspect", "--format", "{{.RestartCount}} {{.State.OOMKilled}}", prefix], text=True
                ).strip()
                assert result == "0 false", result
            else:
                assert peak_rss_kib < 768 * 1024, f"Peak sampled RSS was {peak_rss_kib / 1024:.0f} MiB"
                print(f"Peak sampled processor RSS: {peak_rss_kib / 1024:.0f} MiB")
            print(f"PASS: {total} observations drained in {time.monotonic() - started:.1f}s, "
                  "exact phase boundaries, process stayed healthy")
        except Exception:
            if log_path.exists():
                print(log_path.read_text(errors="replace"))
            raise
        finally:
            stop()
            for queue in queues:
                api("DELETE", queue)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--jar", type=Path, required=True)
    parser.add_argument("--stomp-port", type=int, required=True)
    parser.add_argument("--management-port", type=int, required=True)
    parser.add_argument("--messages", type=int, default=32768)
    parser.add_argument("--timeout", type=int, default=300)
    parser.add_argument("--native", action="store_true", help="JVM limits only, without container CPU and RAM limits")
    options = parser.parse_args()
    if options.messages <= 0 or options.messages % 8:
        parser.error("--messages must be a positive multiple of eight")
    main(options)
