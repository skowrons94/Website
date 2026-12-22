#!/usr/bin/env python3
"""The CV as a PDF, in both languages: public/cv.pdf and public/cv-it.pdf.

Prints the site's own /cv and /publications pages with Chrome and joins them,
so the PDF says what the site says.  Starts a local `next dev` for it.  Needs
Google Chrome (or CHROME=<path>) and pypdf.  Run it after a change to the CV or
the publications, and commit the two files.
"""

import os
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request

from pypdf import PdfReader, PdfWriter

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
CHROME = os.environ.get("CHROME", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome")
PORT = 3219
TITLES = {"cv.pdf": ("", "Jakub Skowronski: curriculum vitae"),
          "cv-it.pdf": ("/it", "Jakub Skowronski: curriculum vitae (italiano)")}


def main():
    env = dict(os.environ, SITE_URL="https://jskowron.eu")
    server = subprocess.Popen(["npx", "next", "dev", "-p", str(PORT)], cwd=ROOT, env=env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            for out, (prefix, title) in TITLES.items():
                pdf = PdfWriter()
                for page in ("cv", "publications"):
                    url = f"http://localhost:{PORT}{prefix}/{page}"
                    for _ in range(60):  # until the page is compiled
                        try:
                            urllib.request.urlopen(url, timeout=120).read()
                            break
                        except OSError:
                            time.sleep(1)
                    else:
                        sys.exit(f"{url} does not answer")
                    part = os.path.join(tmp, f"{page}.pdf")
                    subprocess.run([CHROME, "--headless=new", f"--user-data-dir={tmp}/chrome", "--no-pdf-header-footer",
                                    "--virtual-time-budget=15000", f"--print-to-pdf={part}", url],
                                   check=True, stderr=subprocess.DEVNULL, timeout=120)
                    for sheet in PdfReader(part).pages:
                        if sheet.extract_text().strip():  # Chrome may end with an empty page
                            pdf.add_page(sheet)
                pdf.add_metadata({"/Title": title, "/Author": "Jakub Skowronski"})
                pdf.compress_identical_objects()
                pdf.write(os.path.join(ROOT, "public", out))
                print(f"public/{out}: {len(pdf.pages)} pages")
    finally:
        os.killpg(server.pid, signal.SIGTERM)


if __name__ == "__main__":
    main()
