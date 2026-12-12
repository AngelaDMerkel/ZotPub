"""Fetch a public attachment without credentials, pinning DNS on each redirect."""
import http.client
from email.message import Message
from email.utils import collapse_rfc2231_value
from html.parser import HTMLParser
import ipaddress
import json
import re
import socket
import sys
from urllib.parse import quote, urljoin, urlsplit

LIMIT = 128 * 1024 * 1024


def public_address(address):
    ip = ipaddress.ip_address(address)
    if ip.version == 6:
        if ip.ipv4_mapped:
            return public_address(str(ip.ipv4_mapped))
        if ip not in ipaddress.ip_network('2000::/3') or ip.sixtofour or ip.teredo:
            return False
    return ip.is_global and not ip.is_multicast and not ip.is_reserved


def response_filename(header):
    if not header:
        return None
    disposition = Message()
    disposition['Content-Disposition'] = header
    names = [value for key, value in disposition.get_params(header='content-disposition') or [] if key.lower() == 'filename']
    extended = next((v for v in names if isinstance(v, tuple)), None)
    name = collapse_rfc2231_value(extended) if extended else disposition.get_filename()
    return name if name and len(name.encode('utf-8', errors='replace')) <= 255 else None


class PDFLocation(HTMLParser):
    """Read the explicit full-text location on an open-access repository page."""

    def __init__(self):
        super().__init__()
        self.base = None
        self.metadata = set()
        self.alternates = set()
        self.embedded = set()
        self.downloads = set()
        self.anchor = None
        self.in_head = True

    def handle_starttag(self, tag, attributes):
        attrs = dict(attributes)
        if tag == 'body':
            self.in_head = False
        if tag == 'a' and attrs.get('href'):
            self.anchor = (attrs['href'], attrs.get('aria-label') or attrs.get('title') or '', [])
        if tag == 'base' and self.in_head and not self.base:
            self.base = attrs.get('href')
        if tag == 'meta' and self.in_head and (attrs.get('name') or '').lower() == 'citation_pdf_url' and attrs.get('content'):
            self.metadata.add(attrs['content'])
        if tag == 'link' and self.in_head and 'alternate' in (attrs.get('rel') or '').lower().split() and (
                attrs.get('type') or '').lower() == 'application/pdf' and attrs.get('href'):
            self.alternates.add(attrs['href'])
        if tag in ('iframe', 'object', 'embed'):
            src = attrs.get('data' if tag == 'object' else 'src')
            if src and ((attrs.get('type') or '').lower() == 'application/pdf' or
                        urlsplit(src).path.lower().endswith('.pdf')):
                self.embedded.add(src)

    def handle_data(self, data):
        if self.anchor and len(self.anchor[2]) < 16:
            self.anchor[2].append(data[:256])

    def handle_endtag(self, tag):
        if tag == 'a' and self.anchor:
            href, label, parts = self.anchor
            self.anchor = None
            label = ' '.join((label or ''.join(parts)).split())
            if re.fullmatch(r'(?:(?:download|view|read|open) )?(?:(?:full[- ]text|article|chapter) )?pdf(?: \([^)]*\))?', label, re.I):
                self.downloads.add(href)
        if tag == 'head':
            self.in_head = False

    def target(self, url):
        for urls in (self.metadata, self.alternates, self.downloads | self.embedded):
            if len(urls) > 1:
                break
            if len(urls) == 1:
                return urljoin(urljoin(url, self.base or ''), next(iter(urls)))
        raise ValueError('Landing page did not identify a PDF')


def download(url, landing_page=False):
    for _ in range(6):
        parts = urlsplit(url)
        if parts.scheme not in ('http', 'https') or not parts.hostname or parts.username is not None or parts.password is not None:
            raise ValueError('Expected a public HTTP attachment URL')
        secure = parts.scheme == 'https'
        host = parts.hostname.encode('idna').decode()
        port = parts.port or (443 if secure else 80)
        addresses = [entry[4][0] for entry in socket.getaddrinfo(host, port, type=socket.SOCK_STREAM)]
        if not addresses or not all(public_address(ip) for ip in addresses):
            raise ValueError('Attachment address is not public')
        conn = (http.client.HTTPSConnection if secure else http.client.HTTPConnection)(host, port, timeout=15)
        # HTTP Host and TLS certificate verification use the publisher name. Connect only
        # to the address just checked, without a second hostname lookup.
        address = next((ip for ip in addresses if ':' not in ip), addresses[0])
        conn._create_connection = lambda _, timeout, source: socket.create_connection((address, port), timeout, source)
        try:
            path = quote(parts.path or '/', safe="/%:@!$&'()*+,;=-._~")
            if parts.query:
                path += '?' + quote(parts.query, safe="/%?:@!$&'()*+,;=-._~")
            accept = 'application/pdf, text/html;q=0.8' if landing_page else 'application/pdf'
            conn.request('GET', path, headers={'Accept': accept, 'User-Agent': 'ZotPub/1.0'})
            res = conn.getresponse()
            if res.status in (301, 302, 303, 307, 308) and res.getheader('Location'):
                url = urljoin(url, res.getheader('Location'))
                continue
            length = res.getheader('Content-Length')
            if res.status != 200 or (length is not None and int(length) > LIMIT):
                raise ValueError('Publisher did not return a downloadable file')
            if landing_page and (res.getheader('Content-Type') or '').split(';')[0].lower() in ('text/html', 'application/xhtml+xml'):
                html = res.read(2 * 1024 * 1024 + 1)
                if len(html) > 2 * 1024 * 1024:
                    raise ValueError('Landing page too large')
                page = PDFLocation()
                page.feed(html.decode('utf-8', errors='replace'))
                url = page.target(url)
                landing_page = False
                continue
            filename = response_filename(res.getheader('Content-Disposition'))
            # A bounded JSON line precedes the unmodified PDF bytes on stdout.
            sys.stdout.buffer.write(json.dumps({'filename': filename, 'url': url}).encode('ascii') + b'\n')
            size = 0
            while chunk := res.read(65536):
                size += len(chunk)
                if size > LIMIT or (size == len(chunk) and not chunk.lstrip().startswith(b'%PDF-')):
                    raise ValueError('Publisher did not return a supported PDF')
                sys.stdout.buffer.write(chunk)
            if length is not None and size != int(length):
                raise ValueError('Incomplete attachment')
            return
        finally:
            conn.close()
    raise ValueError('Too many redirects')


if __name__ == '__main__':
    try:
        download(sys.argv[1], '--landing-page' in sys.argv[2:])
    except (OSError, ValueError, http.client.HTTPException) as error:
        sys.exit(type(error).__name__)
