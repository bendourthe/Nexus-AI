"""Choose smoke only when CI proved the exact file tree of a merged PR."""

import http.client
import json
import os


def verified_merge(get, sha, branch, tree):
    for pr in get(f"commits/{sha}/pulls"):
        if not pr["merged_at"] or pr["merge_commit_sha"] != sha or pr["base"]["ref"] != branch:
            continue
        head = pr["head"]["sha"]
        runs = get(f"actions/workflows/ci.yml/runs?event=pull_request&head_sha={head}")["workflow_runs"]
        proof = f"Validated PR {pr['number']} tree {tree}"
        for run in runs:
            if run["head_sha"] != head or run["event"] != "pull_request" or run["conclusion"] != "success":
                continue
            for job in get(f"actions/runs/{run['id']}/jobs")["jobs"]:
                if job["name"] == "ci-required" and job["conclusion"] == "success":
                    if any(step["name"] == proof and step["conclusion"] == "success" for step in job["steps"]):
                        return True
        return False
    return False


def github(path):
    connection = http.client.HTTPSConnection("api.github.com", timeout=10)
    try:
        connection.request("GET", f"/repos/{os.environ['GITHUB_REPOSITORY']}/{path}", headers={
            "Authorization": f"Bearer {os.environ['GH_TOKEN']}",
            "User-Agent": "nexus-post-merge",
        })
        response = connection.getresponse()
        if response.status != 200:
            raise OSError(f"GitHub returned {response.status}")
        return json.load(response)
    finally:
        connection.close()


if __name__ == "__main__":
    try:
        verified = verified_merge(github, os.environ["GITHUB_SHA"], os.environ["GITHUB_REF_NAME"], os.environ["TREE"])
    except (OSError, http.client.HTTPException, ValueError, KeyError, TypeError):
        print("::warning::Could not verify pull request checks. Running full CI.")
        verified = False
    with open(os.environ["GITHUB_OUTPUT"], "a", encoding="utf-8") as output:
        print(f"verified={str(verified).lower()}", file=output)
