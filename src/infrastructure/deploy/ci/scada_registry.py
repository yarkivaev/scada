"""OCI manifest inspection and polling with caller-supplied registry access."""

import base64
import json
import ssl
import time
import urllib.error
import urllib.parse
import urllib.request


MANIFEST_ACCEPT = (
    "application/vnd.docker.distribution.manifest.v2+json, "
    "application/vnd.docker.distribution.manifest.list.v2+json, "
    "application/vnd.oci.image.manifest.v1+json, "
    "application/vnd.oci.image.index.v1+json"
)


class Registry:
    def __init__(self, *, scheme="https", jwt_url=None, jwt_service=None, user="",
                 password="", tls_verify=True, emit=print):
        self.scheme = scheme
        self.jwt_url = jwt_url
        self.jwt_service = jwt_service
        self.user = user
        self.password = password
        self.context = ssl.create_default_context() if tls_verify else ssl._create_unverified_context()
        self.emit = emit

    def open(self, request):
        return urllib.request.urlopen(request, timeout=30, context=self.context)

    def bearer_token(self, name):
        if not self.jwt_url or not self.jwt_service:
            raise ValueError("Registry JWT URL and service are required with credentials")
        auth = base64.b64encode(f"{self.user}:{self.password}".encode()).decode("ascii")
        query = urllib.parse.urlencode(
            {"service": self.jwt_service, "scope": f"repository:{name}:pull"}
        )
        url = urllib.parse.urlsplit(self.jwt_url)
        url = url._replace(query="&".join(filter(None, (url.query, query)))).geturl()
        request = urllib.request.Request(url, headers={"Authorization": f"Basic {auth}"})
        with self.open(request) as response:
            payload = json.load(response)
        token = payload.get("token") or payload.get("access_token")
        if not token:
            raise RuntimeError("registry jwt response missing token")
        return token

    def inspect(self, image_ref):
        if "/" not in image_ref or ":" not in image_ref.rsplit("/", 1)[-1]:
            raise RuntimeError(f"unexpected image ref {image_ref}")
        host, remainder = image_ref.split("/", 1)
        name, tag = remainder.rsplit(":", 1)
        url = f"{self.scheme}://{host}/v2/{name}/manifests/{tag}"
        headers = {"Accept": MANIFEST_ACCEPT}
        if self.user and self.password:
            try:
                headers["Authorization"] = f"Bearer {self.bearer_token(name)}"
            except Exception as error:
                raise RuntimeError(f"registry jwt failed for {image_ref}: {error}") from error
        request = urllib.request.Request(url, headers=headers, method="GET")
        try:
            with self.open(request) as response:
                return 200 <= response.status < 300
        except urllib.error.HTTPError as error:
            with error:
                if error.code == 404:
                    return False
                raise RuntimeError(
                    f"registry inspect failed for {image_ref} status={error.code}"
                ) from error
        except urllib.error.URLError as error:
            self.emit(f"registry inspect unreachable for {image_ref}: {error}")
            return False

    def wait(self, image_ref, *, timeout=2700, interval=15):
        if interval <= 0 or timeout < 0:
            raise ValueError("Registry interval must be positive and timeout cannot be negative")
        self.emit(f"waiting for image {image_ref} timeout={timeout}s")
        start = time.monotonic()
        while True:
            if self.inspect(image_ref):
                self.emit(f"image ready {image_ref} after {int(time.monotonic() - start)}s")
                return True
            elapsed = time.monotonic() - start
            self.emit(f"image not ready {image_ref} elapsed={int(elapsed)}s")
            if elapsed >= timeout:
                return False
            time.sleep(min(interval, timeout - elapsed))
