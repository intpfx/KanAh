"""Read the public GD developer API using an ephemeral Linux WebKit view."""
import json
import sys
from urllib.parse import urlsplit

import gi

gi.require_version("Gtk", "3.0")
gi.require_version("WebKit2", "4.1")
from gi.repository import GLib, Gtk, WebKit2

LIMIT = 512 * 1024


def is_gd_url(url):
    parts = urlsplit(url)
    return (parts.scheme, parts.netloc, parts.path, parts.fragment) == (
        "https", "music-api.gdstudio.xyz", "/api.php", ""
    )


def read_batch(urls):
    results = [None] * len(urls)
    index = 0
    error = None
    view = WebKit2.WebView.new_with_context(WebKit2.WebContext.new_ephemeral())
    window = Gtk.Window()
    window.add(view)
    window.show_all()

    def advance(value=None, failure=None):
        nonlocal index, error
        if index == 0 and failure:
            error = failure
            Gtk.main_quit()
            return
        results[index] = value
        index += 1
        while index < len(urls) and urls[index] is None:
            index += 1
        if index == len(urls):
            Gtk.main_quit()
        else:
            GLib.idle_add(lambda: (view.load_uri(urls[index]), False)[1])

    def received(resource, task, *_):
        try:
            raw = resource.get_data_finish(task)
            body = bytes(raw[0] if isinstance(raw, tuple) else raw)
            if len(body) > LIMIT:
                raise ValueError("oversize response")
            value = json.loads(body)
            if not isinstance(value, (list, dict)):
                raise ValueError("unexpected response")
        except Exception:
            advance(failure="GD 音乐台未返回有效的 API 数据")
            return
        advance(value)

    def loaded(webview, event):
        if event != WebKit2.LoadEvent.FINISHED or webview.get_uri() != urls[index]:
            return
        resource = webview.get_main_resource()
        response = resource.get_response() if resource else None
        if not response:
            advance(failure="GD 音乐台没有返回响应")
            return
        status = response.get_status_code()
        headers = response.get_http_headers()
        if headers and headers.get_one("cf-mitigated") == "challenge":
            advance(failure=f"GD 音乐台的 API 要求网站验证（HTTP {status}）")
        elif not 200 <= status < 300:
            advance(failure=f"GD 音乐台返回 HTTP {status}，请稍后重试")
        elif response.get_mime_type() not in ("application/json", "text/plain"):
            advance(failure="GD 音乐台未返回有效的 API 数据")
        elif response.get_content_length() > LIMIT:
            advance(failure="GD 音乐台返回的数据过大")
        else:
            resource.get_data(None, received, None)

    def failed(_view, _event, uri, _error):
        if uri == urls[index]:
            advance(failure="无法连接 GD 音乐台，请稍后重试")
        return True

    def navigation(_view, decision, kind):
        if kind == WebKit2.PolicyDecisionType.NAVIGATION_ACTION:
            request = decision.get_navigation_action().get_request()
            if request.get_uri() != urls[index]:
                decision.ignore()
                return True
        return False

    def timeout():
        nonlocal error
        if index == 0:
            error = "GD 音乐台连接超时"
        Gtk.main_quit()
        return False

    view.connect("load-changed", loaded)
    view.connect("load-failed", failed)
    view.connect("decide-policy", navigation)
    GLib.timeout_add_seconds(18, timeout)
    view.load_uri(urls[0])
    Gtk.main()
    window.destroy()
    return {"error": error} if error else {"results": results}


urls = json.loads(sys.stdin.read(32769))
if not isinstance(urls, list) or not 1 <= len(urls) <= 3 or not urls[0] or not all(
    url is None or isinstance(url, str) and is_gd_url(url) for url in urls
):
    raise SystemExit(2)
print(json.dumps(read_batch(urls), ensure_ascii=False))
