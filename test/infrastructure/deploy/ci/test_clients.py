import http.server
import json
import threading
import unittest
import urllib.parse

import scada_gitlab as gitlab
import scada_registry as registry


class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def reply(self, data, status=200):
        self.send_response(status)
        self.end_headers()
        self.wfile.write(json.dumps(data).encode())

    def do_GET(self):
        parsed = urllib.parse.urlsplit(self.path)
        params = urllib.parse.parse_qs(parsed.query)
        if parsed.path.endswith("/pipelines"):
            self.server.pipeline_query = params
            self.reply(self.server.pipelines)
        elif parsed.path.endswith("/jobs"):
            self.server.job_pages.append(params["page"])
            self.reply(self.server.jobs[int(params["page"][0]) - 1])
        elif parsed.path == "/authorize":
            self.server.auth = (params, self.headers.get("Authorization"))
            self.reply({"access_token": "fictional-token"})
        else:
            self.server.manifest = self.headers
            status = {"/missing": 404, "/restricted": 401}.get("/" + parsed.path.rsplit("/", 1)[-1], 200)
            self.reply({}, status)

    def do_POST(self):
        form = self.rfile.read(int(self.headers["Content-Length"])).decode()
        self.server.trigger = (self.path, urllib.parse.parse_qs(form))
        self.reply({"id": 42})


class ClientsTest(unittest.TestCase):
    def setUp(self):
        server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.server = server
        self.host = "127.0.0.1:" + str(server.server_port)
        self.origin = "http://" + self.host
        self.client = gitlab.GitLab(self.origin, "example/plant-project")

    def test_latest_exact_ref_and_sha_requires_every_paginated_job(self):
        self.server.pipelines = [
            {"id": 10, "ref": "release", "sha": "abc", "status": "success"},
            {"id": 11, "ref": "other", "sha": "abc", "status": "success"},
            {"id": 12, "ref": "release", "sha": "other", "status": "success"},
        ]
        self.server.jobs = [[{"name": f"runner-{i}", "status": "success"} for i in range(100)],
                            [{"name": "mandatory", "status": "success"}]]
        self.server.job_pages = []
        self.assertEqual(self.client.wait_for_verified_pipeline("release", "abc", ["mandatory"]), 10)
        self.assertEqual(self.server.job_pages, [["1"], ["2"]])
        self.assertEqual(self.server.pipeline_query["sha"], ["abc"])
        self.server.pipelines.append({"id": 13, "ref": "release", "sha": "abc", "status": "success"})
        self.server.jobs[1][0]["status"] = "skipped"
        with self.assertRaisesRegex(RuntimeError, "mandatory"):
            self.client.wait_for_verified_pipeline("release", "abc", ["mandatory"])

    def test_trigger_uses_supplied_ref_project_and_variables(self):
        self.assertEqual(self.client.trigger("candidate", "sample-token", {"REGION": "north"}), {"id": 42})
        self.assertEqual(self.server.trigger,
                         ("/projects/example%2Fplant-project/trigger/pipeline",
                          {"token": ["sample-token"], "ref": ["candidate"], "variables[REGION]": ["north"]}))

    def test_manifest_sends_oci_media_types_and_explicit_auth(self):
        image = registry.Registry(
            scheme="http", jwt_url=self.origin + "/authorize", jwt_service="sample-registry",
            user="sample", password="password", tls_verify=True,
        )
        self.assertTrue(image.inspect(self.host + "/example/controller:1.0.0"))
        self.assertEqual(self.server.manifest["Authorization"], "Bearer fictional-token")
        self.assertIn("application/vnd.oci.image.index.v1+json", self.server.manifest["Accept"])
        self.assertEqual(self.server.auth[0],
                         {"service": ["sample-registry"], "scope": ["repository:example/controller:pull"]})
        self.assertTrue(self.server.auth[1].startswith("Basic "))
        self.assertFalse(image.inspect(self.host + "/example/controller:missing"))
        with self.assertRaisesRegex(RuntimeError, "status=401"):
            image.inspect(self.host + "/example/controller:restricted")


if __name__ == "__main__":
    unittest.main()
