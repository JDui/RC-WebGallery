"""Serve the real UI with isolated deterministic data for browser motion review.

Run: python docker_app/checks/ui_motion_fixture.py --port 7861
No production storage or network services are read or written. All mutation
routes affect only the in-memory fixture. Request/error/frame evidence is saved
beneath temp/ui-memory-audit/ by default.
"""
from __future__ import annotations

import argparse
import json
import math
import mimetypes
import subprocess
import sys
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, unquote, urlsplit

from jinja2 import Environment, FileSystemLoader

ROOT = Path(__file__).resolve().parents[2]
APP = ROOT / 'docker_app' / 'app'
sys.path.insert(0, str(ROOT / 'docker_app'))
from app.db import DEFAULT_SETTINGS

OUT = ROOT / 'temp' / 'ui-memory-audit'
OUT.mkdir(parents=True, exist_ok=True)
STATE = {'scan_start': 0.0, 'generation': 1}
COUNTS = {'all': 96, 'favorites': 8, 'livephoto': 12, 'video': 8, 'duplicates': 57,
          'tasks': 2, 'subscriptions': 1, 'sites': 0, 'trash': 0, 'review': 0, 'logs': 0}
SETTINGS = {**DEFAULT_SETTINGS, 'app_title': 'RC-WebGallery 动画验收夹具', 'wide_single_cover': True,
            'auth': {'ok': False, 'message': '隔离验收数据'}, 'intranet_auto_redirect': False}
REQUESTS: list[dict] = []
ERRORS: list[dict] = []
FRAMES: list[dict] = []


def asset(number: int, pair: int = 1) -> dict:
    return {'id': number * 10 + pair, 'width': 600 if pair % 2 else 1000, 'height': 800 if pair % 2 else 600,
            'url': f'/media/{number}-{pair}.svg', 'small_thumb_url': f'/media/{number}-{pair}.svg',
            'cover_url': f'/media/{number}-{pair}.svg', 'pair_index': pair}


def folder(number: int, *, member: bool = False) -> dict:
    video = not member and number % 12 == 2
    tiles = [asset(number, 1)] if video else [asset(number, pair) for pair in (1, 2, 3)]
    return {'folder_name': f'sample-{number}', 'item_key': f'sample-{number}',
            'title': f'{number:03} · ' + ('视频上下切换' if video else '横竖图片与动态标题'),
            'text_prefix': '独立测试对象；用于冷暖加载、手势、分页与关闭恢复验证。',
            'subscription_name': '验收作者', 'creator_name': '验收作者', 'subscription_uid': '1',
            'source_kind': 'bilibili', 'pub_time': '2026-11-20T12:00:00+08:00', 'is_favorite': number % 12 == 0,
            'image_count': 0 if video else 3, 'video_count': int(video), 'asset_count': 1 if video else 3,
            'livephoto_count': int(not member and number % 8 == 1),
            'has_images': not video, 'has_livephoto': not member and number % 8 == 1,
            'preview_tiles': tiles, 'random_cover': tiles[0], 'duplicate_match_count': 3,
            'duplicate_ratio': 100, 'can_keep_only': True, 'feature_tags': []}


def group(number: int) -> dict:
    count = 130 if number == 0 else 2
    members = [folder(1000 + number * 200 + index, member=True) for index in range(min(count, 8))]
    return {'signature': f'group-{number}', 'group_key': f'group-{number}', 'post_count': count,
            'group_items_total': count, 'group_items_truncated': count > 8, 'group_items_limit': 8, 'group_items_offset': 0,
            'matched_image_count': count * 3, 'similarity': 99.2, 'cleanup_candidate_count': (count - 1) * 3,
            'recommended_folder': members[0]['folder_name'], 'items': members,
            'matches': [{'left_url': asset(1000 + number * 200)['url'], 'right_url': asset(1001 + number * 200)['url'],
                         'left_folder_name': members[0]['folder_name'], 'right_folder_name': members[1]['folder_name'], 'similarity': 99.2}]}


def scan() -> tuple[bool, bool]:
    start = STATE['scan_start']
    elapsed = time.monotonic() - start if start else 99
    if start and elapsed >= 8:
        STATE['scan_start'] = 0.0
        STATE['generation'] += 1
    return bool(start and 2 <= elapsed < 8), bool(start and elapsed < 2)


def status() -> dict:
    scanning, queued = scan()
    return {'running': scanning or queued, 'mode': 'duplicate-scan' if scanning or queued else 'idle',
            'message': '正在检测重复内容' if scanning else '等待检测' if queued else '空闲',
            'last_run': {'id': STATE['generation'], 'task_type': 'duplicate-scan', 'status': 'success'},
            'stats': {}, 'queue': [], 'progress': 50 if scanning else 0,
            'gallery_index': {'version': 4, 'ready': True, 'rebuilding': False}}


INSTRUMENT = r'''
window.addEventListener('error', event => fetch('/fixture/errors', {method:'POST',body:JSON.stringify({message:event.message,source:event.filename,line:event.lineno})}));
window.addEventListener('unhandledrejection', event => fetch('/fixture/errors', {method:'POST',body:JSON.stringify({message:String(event.reason?.stack || event.reason)})}));
let capturePending=false;
function recordMotion(event) {
  if(capturePending)return;capturePending=true;
  const start=performance.now(),frames=[];
  const target=event.target.closest?.('button')?.getAttribute('aria-label')||event.target.textContent?.slice(0,60)||event.type;
  function sample(now) {
    const layers=[...document.querySelectorAll('[data-layer-motion-active],.viewer-current-frame,.xhs-video-shell > video.is-current')].map(node=>{
      const box=node.getBoundingClientRect(),style=getComputedStyle(node);
      return {tag:node.tagName,key:node.dataset.videoKey||node.dataset.layerMotion||node.className,
        x:box.x,y:box.y,w:box.width,h:box.height,opacity:style.opacity,transform:style.transform};
    });
    frames.push({t:now-start,layers});
    if(now-start<900&&frames.length<120)requestAnimationFrame(sample);
    else {capturePending=false;fetch('/fixture/frames',{method:'POST',body:JSON.stringify({target,viewport:[innerWidth,innerHeight],dpr:devicePixelRatio,frames})});}
  }
  requestAnimationFrame(sample);
}
document.addEventListener('click',recordMotion,true);
document.addEventListener('pointerup',recordMotion,true);
document.addEventListener('keydown',recordMotion,true);
'''


def html() -> bytes:
    rendered = Environment(loader=FileSystemLoader(APP / 'templates')).get_template('index.html').render(
        app_version='fixture', app_title=SETTINGS['app_title'], theme_color='#eef2f6', theme_rev='fixture',
        initial_ui_settings=SETTINGS, intranet_access='local', network_config={'intranet_auto_redirect': False})
    return rendered.replace('<head>', '<head><script src="/fixture.js"></script>', 1).encode()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def send(self, body, mime='application/json', status_code=200):
        if not isinstance(body, bytes):
            body = json.dumps(body, ensure_ascii=False).encode()
        self.send_response(status_code)
        self.send_header('Content-Type', mime)
        self.send_header('Content-Length', str(len(body)))
        self.send_header('Cache-Control', 'public, max-age=60' if mime.startswith(('image/', 'video/')) else 'no-store')
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def do_GET(self):
        url = urlsplit(self.path)
        path, query = unquote(url.path), parse_qs(url.query)
        REQUESTS.append({'path': self.path, 'time': time.time()})
        del REQUESTS[:-500]
        if path == '/': return self.send(html(), 'text/html')
        if path == '/fixture.js': return self.send(INSTRUMENT.encode(), 'text/javascript')
        if path == '/fixture/evidence': return self.send({'requests': REQUESTS, 'errors': ERRORS, 'captures': FRAMES})
        if path.startswith('/media/'):
            if path.endswith('.mp4'):
                file = OUT / 'fixture-video.mp4'
                return self.send(file.read_bytes(), 'video/mp4') if file.exists() else self.send({}, status_code=404)
            parts = path.rsplit('/', 1)[-1].removesuffix('.svg').split('-')
            number = int(parts[0]) if parts[0].isdigit() else 0
            pair = int(parts[-1]) if parts[-1].isdigit() else 1
            data = asset(number, pair)
            color = ['#cb626c', '#54a39b', '#648fc9', '#a685bc'][(number + pair) % 4]
            image = f'<svg xmlns="http://www.w3.org/2000/svg" width="{data["width"]}" height="{data["height"]}"><rect width="100%" height="100%" fill="{color}"/><path d="M0 0L600 800M0 800L600 0" stroke="white" stroke-width="6" opacity=".35"/><text x="50%" y="50%" text-anchor="middle" fill="white" font-size="72" font-family="sans-serif">{number} / {pair}</text></svg>'
            return self.send(image.encode(), 'image/svg+xml')
        if path.startswith(('/static/', '/theme/')):
            local = APP / ('static/' + path.rsplit('/', 1)[-1] if path.startswith('/theme/') else path.lstrip('/'))
            if local.is_file() and local.resolve().is_relative_to(APP.resolve()):
                return self.send(local.read_bytes(), mimetypes.guess_type(local)[0] or 'application/octet-stream')
            return self.send({}, status_code=404)
        if path == '/api/gallery/items':
            size = max(1, min(100, int(query.get('page_size', [36])[0])))
            page = int(query.get('page', [1])[0]); items = [folder(index) for index in range(96)]
            category = query.get('category', ['all'])[0]
            if category == 'video': items = [item for item in items if item['video_count']]
            if category == 'livephoto': items = [item for item in items if item['livephoto_count']]
            if category == 'favorites': items = [item for item in items if item['is_favorite']]
            return self.send({'items': items[(page-1)*size:page*size], 'page': page, 'page_size': size,
                              'total': len(items), 'total_pages': math.ceil(len(items)/size), 'view_mode': 'folder'})
        if path.startswith('/api/gallery/folders/'):
            number = int(path.rsplit('-', 1)[-1]); item = folder(number)
            if item['video_count']:
                return self.send({'folder': item, 'pairs': [], 'videos': [{**asset(number), 'url': f'/media/{number}.mp4'}]})
            pairs = [{'pair_index': pair, 'image': asset(number, pair),
                      'livephoto': {'url': f'/media/{number}.mp4', 'reverse_url': f'/media/{number}.mp4', 'cover_url': asset(number, pair)['url']} if pair == 1 and item['livephoto_count'] else None} for pair in (1, 2, 3)]
            return self.send({'folder': item, 'pairs': pairs, 'videos': []})
        if path == '/api/health': return self.send({'ok': True, 'status': status(), 'site_status': {}, 'site_stats': {}, 'sidebar_counts': {'counts': COUNTS}, 'gallery_index': {'ready': True}})
        if path == '/api/sidebar-counts': return self.send({'counts': COUNTS, 'updated_at': {}})
        if path == '/api/gallery/meta': return self.send({'counts': COUNTS, 'months': ['2026-11'], 'subscriptions': [{'uid': '1', 'count': 96}]})
        if path == '/api/subscriptions': return self.send({'items': [{'uid': '1', 'uname': '验收作者', 'folder_count': 96, 'enabled': True}], 'latest_pull_at': '2026-11-20T12:00:00+08:00'})
        if path == '/api/gallery/recent-updates': return self.send({'groups': [{'task_id': 1, 'task_type': 'pull', 'finished_at': '2026-11-20T12:00:00+08:00', 'items': [folder(n) for n in range(12)]}], 'total_groups': 1, 'total_items': 12})
        if path == '/api/duplicates/items':
            if query.get('force') == ['true'] and not STATE['scan_start']: STATE['scan_start'] = time.monotonic()
            scanning, queued = scan(); offset = int(query.get('offset', [0])[0]); limit = int(query.get('limit', [50])[0])
            return self.send({'items': [group(index) for index in range(offset, min(57, offset + limit))], 'total': 57, 'active_total': 57,
                              'offset': offset, 'limit': limit, 'has_more': offset + limit < 57, 'has_cache': True, 'cache_stale': False,
                              'cache_generation': str(STATE['generation']), 'image_threshold': 2, 'scanning': scanning, 'scan_queued': queued})
        if path.startswith('/api/duplicates/groups/'):
            number = int(path.rsplit('-', 1)[-1]); total = 130 if number == 0 else 2
            offset = int(query.get('offset', [0])[0]); limit = max(1, min(64, int(query.get('limit', [8])[0])))
            return self.send({'signature': f'group-{number}', 'items': [folder(1000 + number*200 + index, member=True) for index in range(offset, min(total, offset+limit))],
                              'offset': offset, 'limit': limit, 'total': total, 'group_items_total': total,
                              'has_more': offset+limit < total, 'cache_generation': str(STATE['generation'])})
        if path == '/api/settings': return self.send(SETTINGS)
        if path == '/api/settings/storage-stats': return self.send({'stats': SETTINGS['storage_stats_cache']})
        if path == '/api/settings/theme': return self.send({'theme': SETTINGS['ui_theme'], 'defaults': SETTINGS['ui_theme'], 'bounds': {}})
        if path == '/api/settings/data-upgrade': return self.send({'required': False, 'running': False, 'ready': True})
        if path == '/api/tasks/runs': return self.send({'items': [{'id': 1, 'task_type': 'pull', 'status': 'success', 'message': '隔离任务已完成', 'details': {'added_items_total': 12}}], 'queue': [], 'current': status()})
        if path == '/api/tasks/1': return self.send({'item': {'id': 1, 'task_type': 'pull', 'status': 'success', 'message': '隔离任务已完成', 'details': {'added_items': [folder(n) for n in range(12)]}}})
        if path == '/api/xhs/status': return self.send({'worker': {'state': 'LOGIN_REQUIRED'}, 'items': []})
        return self.send({'items': [], 'groups': [], 'total': 0})

    def do_POST(self):
        length = min(2 * 1024 * 1024, int(self.headers.get('Content-Length', 0)))
        body = self.rfile.read(length)
        if self.path in ('/fixture/errors', '/fixture/frames'):
            target = ERRORS if self.path.endswith('errors') else FRAMES
            target.append(json.loads(body)); del target[:-20]
            (OUT / ('browser-errors.json' if target is ERRORS else 'browser-frames.json')).write_text(json.dumps(target, indent=2, ensure_ascii=False))
            return self.send({'ok': True})
        if self.path == '/api/sidebar-counts/refresh': return self.send({'counts': COUNTS})
        if self.path.startswith('/api/duplicates/'): return self.send({'ok': True, 'message': '隔离夹具已接收操作，不影响真实文件'})
        return self.send({'ok': True, 'message': '隔离夹具已接收操作'})

    def do_PUT(self):
        self.do_POST()


def main():
    parser = argparse.ArgumentParser(); parser.add_argument('--port', type=int, default=7861)
    args = parser.parse_args()
    video = OUT / 'fixture-video.mp4'
    if not video.exists():
        subprocess.run(['ffmpeg', '-hide_banner', '-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
                        'testsrc2=size=240x320:rate=24:duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
                        '-movflags', '+faststart', str(video)], check=True, timeout=30)
    server = ThreadingHTTPServer(('0.0.0.0', args.port), Handler)
    print(f'Fixture: http://127.0.0.1:{args.port}', flush=True)
    server.serve_forever()


if __name__ == '__main__':
    main()
