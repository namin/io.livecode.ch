import posixpath


def normalize_subdir(subdir):
    if not subdir:
        return ""
    cleaned = subdir.strip().strip("/")
    if not cleaned:
        return ""
    parts = [p for p in cleaned.split("/") if p]
    for p in parts:
        if p in (".", "..") or "\\" in p:
            raise ValueError("Invalid subdir path: %r" % (subdir,))
    return "/".join(parts)


def site_rel_path(subdir=None):
    norm = normalize_subdir(subdir)
    if norm:
        return ".io.livecode.ch/_site/%s/index.html" % norm
    return ".io.livecode.ch/_site/index.html"


def default_page_template(user, repo, subdir=None):
    norm = normalize_subdir(subdir)
    if norm:
        title = "%s / %s" % (repo, norm)
    else:
        title = "%s/%s" % (user, repo)
    return (
        '{% extends "base_livecode.html" %}\n\n'
        '{% block title %}' + title + '{% endblock %}\n\n'
        '{% block content %}\n'
        '<p>Describe your interactive tutorial here.</p>\n\n'
        '<div class="live" id="ex1">\n'
        '</div>\n\n'
        '{% endblock %}\n'
    )


def github_edit_url(user, repo, subdir=None, branch="master", is_new=False):
    norm = normalize_subdir(subdir)
    branch = branch or "master"
    if is_new:
        filename = posixpath.join(norm, "index.html") if norm else "index.html"
        return (
            "https://github.com/%s/%s/new/%s/.io.livecode.ch/_site?filename=%s"
            % (user, repo, branch, filename)
        )
    rel = site_rel_path(norm)
    return "https://github.com/%s/%s/edit/%s/%s" % (user, repo, branch, rel)


def github_blob_url(user, repo, subdir=None, branch="master"):
    rel = site_rel_path(subdir)
    branch = branch or "master"
    return "https://github.com/%s/%s/blob/%s/%s" % (user, repo, branch, rel)


def build_edit_config(
    user,
    repo,
    subdir,
    language,
    source,
    is_new=False,
    mode="github",
    default_branch="master",
    can_save_local=False,
    local_file_path=None,
):
    norm = normalize_subdir(subdir)
    learn_url = "/learn/%s/%s" % (user, repo)
    if norm:
        learn_url += "/%s" % norm
    local_save_url = None
    if can_save_local:
        local_save_url = "/api/local/save/%s/%s" % (user, repo)
        if norm:
            local_save_url += "/%s" % norm
    return {
        "user": user,
        "repo": repo,
        "subdir": norm,
        "language": language,
        "source": source,
        "is_new": bool(is_new),
        "mode": mode,
        "file_path": site_rel_path(norm),
        "default_branch": default_branch or "master",
        "github_edit_url": github_edit_url(
            user, repo, norm, branch=default_branch, is_new=is_new
        ),
        "github_blob_url": github_blob_url(
            user, repo, norm, branch=default_branch
        ),
        "learn_url": learn_url,
        "can_save_local": bool(can_save_local),
        "local_save_url": local_save_url,
        "local_file_path": local_file_path,
    }
