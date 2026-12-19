"""Render README screenshots of a running EnterpriseGrid with a real Chromium (Qt WebEngine).

Usage (needs PyQt6 + PyQt6-WebEngine and a display; xvfb-run works):
  QTWEBENGINE_CHROMIUM_FLAGS="--no-sandbox --disable-gpu" xvfb-run -a python scripts/screenshots.py http://127.0.0.1:8790 docs/screenshots

It signs in as the fictional demo users, visits each page, waits for data, and saves PNGs.
JavaScript console errors are printed and make the script exit non-zero, so it doubles as a smoke test.
"""
import sys
from pathlib import Path

from PyQt6.QtCore import QSize, QTimer, QUrl
from PyQt6.QtWebEngineCore import QWebEnginePage, QWebEngineProfile
from PyQt6.QtWebEngineWidgets import QWebEngineView
from PyQt6.QtWidgets import QApplication

BASE = sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8790"
OUT = Path(sys.argv[2] if len(sys.argv) > 2 else "docs/screenshots")
OUT.mkdir(parents=True, exist_ok=True)

# (file, user, path, js to run after load, wait ms, theme)
SHOTS = [
    ("signin.png", None, "/signin", "", 1500, "light"),
    ("overview.png", "ravi", "/overview", "", 2500, "light"),
    ("assets.png", "ravi", "/assets", "document.querySelector('.tree button')?.click()", 2000, "light"),
    ("orders.png", "ravi", "/maintenance", "", 2000, "light"),
    ("order-inspection.png", "meera", "/maintenance", "OPEN_IN_PROGRESS", 3500, "light"),
    ("planner.png", "ravi", "/planner", "document.querySelector('.plan button')?.click()", 2500, "light"),
    ("telemetry.png", "ravi", "/telemetry", "", 3000, "light"),
    ("telemetry-dark.png", "ravi", "/telemetry", "", 3000, "dark"),
    ("reports.png", "ravi", "/reports", "", 2500, "light"),
    ("admin.png", "asha", "/admin", "", 2500, "light"),
    ("overview-hindi.png", "ravi", "/overview", "HINDI", 2500, "light"),
]

OPEN_IN_PROGRESS = """
(async () => {
  const r = await fetch('/api/v1/sites/RVB/orders');
  const list = await r.json();
  let o = list.find(x => x.status === 'IN_PROGRESS' && x.assignee === 'meera');
  if (!o) {
    // Start one of Meera's assigned orders so the editable inspection form shows.
    o = list.find(x => x.status === 'ASSIGNED' && x.assignee === 'meera');
    if (o) await fetch('/api/v1/sites/RVB/orders/' + o.id + '/start', { method: 'POST', headers: { 'content-type': 'application/json', 'X-EG-CSRF': '1', 'If-Match': String(o.version) }, body: '{}' });
  }
  if (o) { history.pushState({}, '', '/maintenance/orders/' + o.id); dispatchEvent(new PopStateEvent('popstate')); }
})();
"""


class Page(QWebEnginePage):
    errors: list[str] = []

    def javaScriptConsoleMessage(self, level, message, line, source):  # noqa: N802
        if level == QWebEnginePage.JavaScriptConsoleMessageLevel.ErrorMessageLevel:
            Page.errors.append(f"{source}:{line} {message}")
            print("console error:", message, file=sys.stderr)


app = QApplication(sys.argv)
profile = QWebEngineProfile("eg-shots")
view = QWebEngineView()
page = Page(profile, view)
view.setPage(page)
view.resize(QSize(1440, 900))
view.show()
queue = list(SHOTS)
state = {"user": "", "step": 0}


def run_js(js: str, then=None):
    page.runJavaScript(js, 0, then or (lambda _r: None))


def next_shot():
    if not queue:
        print(f"saved {len(SHOTS)} screenshots to {OUT}; console errors: {len(Page.errors)}")
        app.exit(1 if Page.errors else 0)
        return
    name, user, path, js, wait, theme = queue[0]
    prep = f"localStorage.setItem('eg.theme','{theme}'); localStorage.setItem('eg.site','RVB'); localStorage.setItem('eg.locale','{'hi' if js == 'HINDI' else 'en'}');"
    if user and state["user"] != user:
        body = '{"user":"%s"}' % user
        login = f"fetch('/api/v1/session',{{method:'POST',headers:{{'content-type':'application/json','X-EG-CSRF':'1'}},body:'{body}'}})"
        run_js(prep + login + ".then(()=>1)", lambda _r: QTimer.singleShot(600, lambda: go(user)))
    else:
        run_js(prep, lambda _r: go(user))


def go(user):
    state["user"] = user or state["user"]
    name, _u, path, js, wait, _t = queue[0]
    view.load(QUrl(BASE + path))

    def loaded(_ok):
        page.loadFinished.disconnect(loaded)
        script = OPEN_IN_PROGRESS if js == "OPEN_IN_PROGRESS" else ("" if js == "HINDI" else js)
        QTimer.singleShot(1200, lambda: run_js(script, lambda _r: QTimer.singleShot(wait, snap)))

    page.loadFinished.connect(loaded)


def snap():
    name = queue.pop(0)[0]
    view.grab().save(str(OUT / name))
    print("saved", name)
    next_shot()


view.load(QUrl(BASE + "/signin"))
page.loadFinished.connect(lambda _ok: None)
QTimer.singleShot(1500, next_shot)
sys.exit(app.exec())
