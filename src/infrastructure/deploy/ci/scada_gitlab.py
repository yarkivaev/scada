"""GitLab pipeline operations for release jobs running on Python alone."""

import json
import time
import urllib.error
import urllib.parse
import urllib.request


def verified(pipeline, jobs, ref, sha, required):
    statuses = {job["name"]: job["status"] for job in jobs}
    return (pipeline.get("ref") == ref and pipeline.get("sha") == sha
            and pipeline.get("status") == "success"
            and all(statuses.get(name) == "success" for name in required))


class GitLab:
    def __init__(self, api_url, project, headers=None):
        self.base = api_url.rstrip("/") + "/projects/" + urllib.parse.quote(project, safe="")
        self.headers = dict(headers or {})

    def get(self, path):
        request = urllib.request.Request(self.base + path, headers=self.headers)
        with urllib.request.urlopen(request, timeout=30) as response:
            return json.load(response)

    def jobs(self, pipeline_id):
        page = 1
        result = []
        while True:
            batch = self.get(f"/pipelines/{pipeline_id}/jobs?per_page=100&page={page}")
            result.extend(batch)
            if len(batch) < 100:
                return result
            page += 1

    def wait_for_verified_pipeline(self, ref, sha, required, *, timeout=480, interval=10, waiting=None):
        deadline = time.monotonic() + timeout
        query = urllib.parse.urlencode({
            "ref": ref, "sha": sha, "per_page": 100, "order_by": "id", "sort": "desc",
        })
        while True:
            pipelines = self.get("/pipelines?" + query)
            # A previous green pipeline must never hide a newer failure.
            candidates = [p for p in pipelines if p.get("ref") == ref and p.get("sha") == sha]
            latest = max(candidates, key=lambda p: p["id"], default=None)
            if latest and verified(latest, self.jobs(latest["id"]), ref, sha, required):
                return latest["id"]
            if latest and latest["status"] in ("failed", "canceled", "skipped", "success"):
                raise RuntimeError(f"Latest {ref} pipeline failed or lacks successful mandatory suites")
            if time.monotonic() >= deadline:
                raise RuntimeError(f"No fully tested successful {ref} pipeline for release SHA")
            if waiting:
                waiting()
            time.sleep(interval)

    def trigger(self, ref, token, variables):
        form = {"token": token, "ref": ref}
        form.update({f"variables[{key}]": value for key, value in variables.items()})
        data = urllib.parse.urlencode(form).encode("utf-8")
        path = "/trigger/pipeline"
        request = urllib.request.Request(
            self.base + path, data=data, method="POST",
            headers={**self.headers, "Content-Type": "application/x-www-form-urlencoded"},
        )
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                body = response.read()
                return json.loads(body) if body else {}
        except urllib.error.HTTPError as error:
            with error:
                detail = error.read().decode("utf-8", errors="replace")
            raise RuntimeError(
                f"GitLab API POST {request.selector} failed status={error.code} body={detail}"
            ) from error
