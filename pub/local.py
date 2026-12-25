from flask import Flask
from flask import request
from flask import render_template
from flask import render_template_string
from flask import jsonify
from flask import abort
import os
import re
import json
import subprocess

try:
    import requests as _requests
except ImportError:
    _requests = None
    from urllib import request as _urllib_request
    from urllib import parse as _urllib_parse
    from urllib import error as _urllib_error

import edit_support

APP_DIR = os.path.dirname(os.path.abspath(__file__))
LOCAL_TEMPLATES_DIR = os.path.join(APP_DIR, 'templates', 'local')
SIBLING_REPOS_DIR = os.path.abspath(os.path.join(APP_DIR, '..', '..'))

app = Flask(__name__)


def _remote_server():
    return os.environ.get('REMOTE_SERVER_NAME', 'io.livecode.ch')


def _http_post(url, data):
    if _requests is not None:
        try:
            r = _requests.post(url, data=data)
            return r.text, r.status_code
        except Exception as e:
            return 'Could not reach %s: %s' % (_remote_server(), e), 502
    encoded = _urllib_parse.urlencode(data).encode('utf-8')
    req = _urllib_request.Request(url, data=encoded, method='POST')
    try:
        with _urllib_request.urlopen(req) as resp:
            return resp.read().decode('utf-8', errors='replace'), resp.status
    except _urllib_error.HTTPError as e:
        return e.read().decode('utf-8', errors='replace'), e.code
    except Exception as e:
        return 'Could not reach %s: %s' % (_remote_server(), e), 502


def _http_get_json(url):
    if _requests is not None:
        r = _requests.get(url)
        return r.json()
    with _urllib_request.urlopen(url) as resp:
        return json.loads(resp.read().decode('utf-8'))


def proxy_github_post(action, user, repo):
    data = {}
    for k, v in request.values.items():
        data[k] = v
    qs = ('?' + request.query_string.decode('utf-8')) if request.query_string else ''
    url = 'https://%s/api/%s/%s/%s%s' % (_remote_server(), action, user, repo, qs)
    return _http_post(url, data)


def _repo_search_roots():
    roots = []
    env_dir = os.environ.get('LOCAL_REPOS_DIR')
    if env_dir:
        roots.append(os.path.abspath(env_dir))
    roots.append(LOCAL_TEMPLATES_DIR)
    roots.append(SIBLING_REPOS_DIR)
    seen = set()
    unique = []
    for r in roots:
        if r not in seen and os.path.isdir(r):
            seen.add(r)
            unique.append(r)
    return unique


def _validate_repo_name(repo):
    if not repo or '/' in repo or '\\' in repo or repo in ('.', '..'):
        abort(400, description='Invalid repository name')


def resolve_local_repo_dir(repo):
    _validate_repo_name(repo)
    for root in _repo_search_roots():
        candidate = os.path.abspath(os.path.join(root, repo))
        if os.path.commonpath([root, candidate]) != root:
            continue
        if os.path.isdir(os.path.join(candidate, '.io.livecode.ch')):
            return candidate
    abort(404, description='Local repository %s with .io.livecode.ch not found' % repo)


def _safe_site_file(repo_dir, subdir=None):
    try:
        norm = edit_support.normalize_subdir(subdir)
    except ValueError as e:
        abort(400, description=str(e))
    site_root = os.path.abspath(os.path.join(repo_dir, '.io.livecode.ch', '_site'))
    target = os.path.abspath(os.path.join(site_root, norm, 'index.html')) if norm else os.path.abspath(os.path.join(site_root, 'index.html'))
    if os.path.commonpath([site_root, target]) != site_root:
        abort(400, description='Invalid site path')
    return norm, target


def _git_info(repo_dir):
    branch = 'master'
    gh_user = None
    gh_repo = None
    try:
        out = subprocess.check_output(
            ['git', '-C', repo_dir, 'rev-parse', '--abbrev-ref', 'HEAD'],
            stderr=subprocess.DEVNULL,
        ).decode('utf-8').strip()
        if out and out != 'HEAD':
            branch = out
    except Exception:
        pass
    try:
        remote = subprocess.check_output(
            ['git', '-C', repo_dir, 'remote', 'get-url', 'origin'],
            stderr=subprocess.DEVNULL,
        ).decode('utf-8').strip()
        m = re.search(r'github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?$', remote)
        if m:
            gh_user, gh_repo = m.group(1), m.group(2)
    except Exception:
        pass
    return branch, gh_user, gh_repo


def _discover_local_repos():
    found = {}
    for root in _repo_search_roots():
        try:
            entries = sorted(os.listdir(root))
        except OSError:
            continue
        for name in entries:
            if name in found or name.startswith('.'):
                continue
            repo_dir = os.path.join(root, name)
            lc_dir = os.path.join(repo_dir, '.io.livecode.ch')
            defaults_path = os.path.join(lc_dir, 'defaults.json')
            if not (os.path.isdir(lc_dir) and os.path.isfile(defaults_path)):
                continue
            try:
                with open(defaults_path, encoding='utf-8') as f:
                    defaults = json.load(f)
            except Exception:
                defaults = {}
            branch, gh_user, gh_repo = _git_info(repo_dir)
            user = gh_user or 'local'
            repo = gh_repo or name
            site_dir = os.path.join(lc_dir, '_site')
            pages = []
            if os.path.isdir(site_dir):
                for dirpath, dirnames, filenames in os.walk(site_dir):
                    dirnames.sort()
                    if 'index.html' in filenames:
                        rel_dir = os.path.relpath(dirpath, site_dir)
                        subdir = '' if rel_dir == '.' else rel_dir.replace(os.sep, '/')
                        pages.append(subdir)
            pages.sort()
            found[name] = {
                'dir_name': name,
                'path': repo_dir,
                'user': user,
                'repo': repo,
                'branch': branch,
                'language': defaults.get('language', ''),
                'pages': pages,
            }
    return sorted(found.values(), key=lambda r: r['dir_name'].lower())


@app.route("/api/run", methods=['GET', 'POST'])
def proxy_github_run0():
    user = request.values['user']
    repo = request.values['repo']
    return proxy_github_post('run', user, repo)


@app.route("/api/run/<user>/<repo>", methods=['GET', 'POST'])
def proxy_github_run(user, repo):
    return proxy_github_post('run', user, repo)


@app.route("/api/save/<user>/<repo>", methods=['GET', 'POST'])
def proxy_github_save(user, repo):
    return proxy_github_post('save', user, repo)


@app.route("/api/load/<user>/<repo>/<id>")
def proxy_gist_load(user, repo, id):
    result = _http_get_json('https://%s/api/load/%s/%s/%s' % (_remote_server(), user, repo, id))
    return jsonify(result)


@app.route('/')
def local_index():
    repos = _discover_local_repos()
    return render_template("local/index.html", repos=repos)


def local_defaults(user, repo):
    repo_dir = resolve_local_repo_dir(repo)
    defaults_path = os.path.join(repo_dir, '.io.livecode.ch', 'defaults.json')
    if not os.path.isfile(defaults_path):
        abort(404, description='defaults.json not found in %s' % repo_dir)
    with open(defaults_path, encoding='utf-8') as f_defaults:
        return repo_dir, json.load(f_defaults)


@app.route('/learn/<user>/<repo>')
@app.route('/learn/<user>/<repo>/<path:subdir>')
def local_preview(user, repo, subdir=None):
    repo_dir, j_defaults = local_defaults(user, repo)
    _, target = _safe_site_file(repo_dir, subdir)
    if not os.path.isfile(target):
        abort(404, description='Page not found: %s' % target)
    with open(target, encoding='utf-8') as f:
        src = f.read()
    return render_template_string(src, user=user, repo=repo, language=j_defaults.get('language'))


@app.route('/edit/<user>/<repo>')
@app.route('/edit/<user>/<repo>/<path:subdir>')
def local_edit(user, repo, subdir=None):
    repo_dir, j_defaults = local_defaults(user, repo)
    norm_subdir, target = _safe_site_file(repo_dir, subdir)
    is_new = not os.path.isfile(target)
    if is_new:
        source = edit_support.default_page_template(user, repo, norm_subdir)
    else:
        with open(target, encoding='utf-8') as f:
            source = f.read()
    branch, _, _ = _git_info(repo_dir)
    language = j_defaults.get('language')
    edit_config = edit_support.build_edit_config(
        user=user,
        repo=repo,
        subdir=norm_subdir,
        language=language,
        source=source,
        is_new=is_new,
        mode='local',
        default_branch=branch,
        can_save_local=True,
        local_file_path=target,
    )
    return render_template('edit.html', user=user, repo=repo, language=language, edit_config=edit_config)


@app.route('/api/local/save/<user>/<repo>', methods=['POST'])
@app.route('/api/local/save/<user>/<repo>/<path:subdir>', methods=['POST'])
def local_save(user, repo, subdir=None):
    repo_dir, _ = local_defaults(user, repo)
    norm_subdir, target = _safe_site_file(repo_dir, subdir)
    if request.is_json:
        payload = request.get_json(silent=True) or {}
        content = payload.get('content')
    else:
        content = request.form.get('content')
    if content is None:
        return jsonify({'ok': False, 'error': 'Missing content'}), 400
    os.makedirs(os.path.dirname(target), exist_ok=True)
    with open(target, 'w', encoding='utf-8') as f:
        f.write(content)
    return jsonify({
        'ok': True,
        'path': target,
        'rel_path': edit_support.site_rel_path(norm_subdir),
        'bytes': len(content.encode('utf-8')),
    })


@app.route('/debug/<path:p>')
def debug_page(p):
    return render_template(p + '.html')


if __name__ == "__main__":
    host = os.environ.get('HOST', '127.0.0.1')
    port = int(os.environ.get('PORT', '5000'))
    app.run(host=host, port=port, debug=True)
