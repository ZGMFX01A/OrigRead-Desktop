"""Refresh site/en/index.html from the bilingual copy in site/index.html."""

import argparse
from html import escape
from html.parser import HTMLParser
from pathlib import Path
import re


SITE = Path(__file__).resolve().parents[1] / "site"
URL = "https://zgmfx01a.github.io/OrigRead-Desktop/"
TITLE = "OrigRead Desktop — Open-source RSS Reader for Windows, macOS & Linux"
DESCRIPTION = (
    "A desktop RSS reader with RSSHub and site discovery, verifiable AI citations, "
    "translation, Markdown export, and local or remote MCP. Free and open source."
)
SOCIAL = "OrigRead Desktop · Read what matters to you. Stay close to the source."
LABELS = {
    "OrigRead 示例工作台": "OrigRead sample workbench",
    "切换至纸感暖白": "Switch to warm paper",
    "复制为 Markdown": "Copy as Markdown",
    "调整 AI 面板宽度": "Resize the AI panel",
    "停靠到左侧": "Dock on the left",
    "查看引用 1": "Check citation 1",
    "查看引用 2": "Check citation 2",
    "AI 阅读演示": "AI reading demo",
    "播放 TTS 波形演示": "Play the TTS waveform demo",
    "关闭": "Close",
}
SHOTS = {
    "ai-citations": (2142, 1341, "OrigRead screenshots: article and AI citations side by side"),
    "source-discovery": (2142, 1341, "Discover a source: choose an RSSHub channel or a page rule"),
    "settings": (2141, 1340, "Reader settings: fonts, backgrounds, spacing and width"),
}


def attr(raw, name, value):
    pattern = rf'\s{re.escape(name)}="[^"]*"'
    replacement = f' {name}="{escape(value, quote=True)}"'
    return re.sub(pattern, lambda _: replacement, raw, count=1)


class TranslateBody(HTMLParser):
    """Translate text-bearing elements while preserving the HTML and inline SVG."""

    def __init__(self):
        super().__init__(convert_charrefs=False)
        self.chunks = []
        self.replacing = None

    def handle_starttag(self, tag, attrs):
        if self.replacing:
            if tag != "br" and not (self.replacing == "language" and tag == "span"):
                raise ValueError(f"Translated copy must be plain text or line breaks; found {tag}")
            return
        raw = self.get_starttag_text()
        attrs = dict(attrs)
        if attrs.get("id") == "language-toggle":
            raw = attr(raw, "href", "../")
            raw = attr(raw, "aria-label", "切换到简体中文")
            raw = attr(raw, "lang", "zh-CN")
            raw = attr(raw, "hreflang", "zh-CN")
            self.chunks.extend([raw, "中 <span>/ EN</span>"])
            self.replacing = "language"
            return
        for name in ("aria-label", "title"):
            if attrs.get(name) in LABELS:
                raw = attr(raw, name, LABELS[attrs[name]])
        for name in ("src", "href"):
            value = attrs.get(name, "")
            if value.startswith("assets/"):
                raw = attr(raw, name, "../" + value.replace("assets/zh-CN/", "assets/en-US/"))
            elif "/USER_GUIDE-zh-CN.md" in value:
                path, _, anchor = value.partition("#")
                raw = attr(raw, name, path.replace("USER_GUIDE-zh-CN.md", "USER_GUIDE.md") + ("#installation-and-updates" if anchor else ""))
        if attrs.get("data-image") in SHOTS:
            width, height, alt = SHOTS[attrs["data-image"]]
            for name, value in [("width", str(width)), ("height", str(height)), ("alt", alt)]:
                raw = attr(raw, name, value)
        self.chunks.append(raw)
        if "data-en" in attrs:
            self.chunks.append(escape(attrs["data-en"]).replace(r"\n", "\n"))
            self.replacing = tag

    def handle_startendtag(self, tag, attrs):
        if not self.replacing:
            self.chunks.append(self.get_starttag_text())

    def handle_endtag(self, tag):
        if self.replacing == "language":
            if tag != "a":
                return
            self.replacing = None
        elif self.replacing:
            if tag != self.replacing:
                raise ValueError(f"Unexpected closing tag in translated copy: {tag}")
            self.replacing = None
        self.chunks.append(f"</{tag}>")

    def handle_data(self, data):
        if not self.replacing:
            self.chunks.append(data)

    def handle_entityref(self, name):
        self.handle_data(f"&{name};")

    def handle_charref(self, name):
        self.handle_data(f"&#{name};")

    def handle_comment(self, data):
        self.handle_data(f"<!--{data}-->")


def english_page(source):
    head, body = source.split("<body>", 1)
    head = head.replace('lang="zh-CN"', 'lang="en"', 1)
    head = re.sub(r"<title>.*?</title>", f"<title>{escape(TITLE)}</title>", head)
    for kind, name, value in (
        ("name", "description", DESCRIPTION),
        ("property", "og:title", SOCIAL),
        ("property", "og:description", DESCRIPTION),
        ("property", "og:locale", "en_US"),
        ("property", "og:locale:alternate", "zh_CN"),
        ("property", "og:url", URL + "en/"),
        ("name", "twitter:title", SOCIAL),
        ("name", "twitter:description", DESCRIPTION),
    ):
        pattern = rf'(<meta {kind}="{re.escape(name)}" content=")[^"]*'
        head = re.sub(pattern, lambda match: match[1] + escape(value, quote=True), head)
    head = head.replace(f'rel="canonical" href="{URL}"', f'rel="canonical" href="{URL}en/"')
    head = head.replace('href="assets/', 'href="../assets/').replace('href="styles.css"', 'href="../styles.css"').replace('src="app.js"', 'src="../app.js"')
    translator = TranslateBody()
    translator.feed(body)
    translator.close()
    return head + "<body>" + "".join(translator.chunks)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--check", action="store_true", help="Fail if the static English page is stale")
    flags = parser.parse_args()
    source = (SITE / "index.html").read_text(encoding="utf-8")
    target = SITE / "en/index.html"
    content = english_page(source)
    if flags.check:
        if not target.is_file() or content != target.read_text(encoding="utf-8"):
            parser.error("Run python scripts/update-site-locale.py to refresh site/en/index.html.")
        print("Static English page is current.")
    else:
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content, encoding="utf-8", newline="\n")


if __name__ == "__main__":
    main()
