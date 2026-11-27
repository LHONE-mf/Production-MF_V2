"""Retention policy for disposable Actions APK artifacts; never touches acceptance builds."""
import argparse
import collections
import json
import os
import subprocess

DISPOSABLE = {"production-mf-debug-ci", "production-mf-debug-review"}

def candidates(artifacts, run_for, repo, protected=()):
    groups = collections.defaultdict(list)
    for artifact in artifacts:
        if artifact.get("expired") or artifact["name"] not in DISPOSABLE:
            continue
        run = run_for(artifact)
        if not (run and run.get("status") == "completed" and run.get("head_sha")
                and run.get("head_branch")
                and (run.get("head_repository") or {}).get("full_name", "").lower() == repo.lower()):
            continue
        groups[run["head_branch"], artifact["name"]].append((artifact, run))
    result = []
    for group in groups.values():
        ordered = sorted(group, key=lambda pair: (pair[0]["created_at"], pair[0]["id"]), reverse=True)
        # Keep one newest successful APK, and do not remove newer failed runs until replaced.
        latest_good = next((index for index, (_, run) in enumerate(ordered)
                            if run.get("conclusion") == "success"), None)
        cutoff = latest_good if latest_good is not None else 0
        result.extend(a for a, _ in ordered[cutoff+1:] if a["id"] not in protected)
    return result

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()
    repo = os.environ["GITHUB_REPOSITORY"]
    root = f"repos/{repo}"
    protected = {int(value.strip()) for value in os.environ.get("PROTECTED_IDS", "").split(",") if value.strip()}
    def api(path, paged=False):
        command = ["gh", "api", path]
        if paged:
            command += ["--paginate", "--slurp"]
        return json.loads(subprocess.check_output(command, text=True))
    artifacts = [a for page in api(root+"/actions/artifacts?per_page=100", True) for a in page["artifacts"]]
    runs = {}
    def run_for(a):
        rid = (a.get("workflow_run") or {}).get("id")
        if not rid:
            return None
        if rid not in runs:
            runs[rid] = api(f"{root}/actions/runs/{rid}")
        return runs[rid]
    targets = candidates(artifacts, run_for, repo, protected)
    report = {"dry_run": args.dry_run, "active_count": sum(not a.get("expired") for a in artifacts),
              "candidate_ids": [a["id"] for a in targets],
              "candidate_bytes": sum(a["size_in_bytes"] for a in targets),
              "deleted_ids": [], "deleted_bytes": 0}
    try:
        if not args.dry_run:
            for a in targets:
                subprocess.run(["gh", "api", "-X", "DELETE", f"{root}/actions/artifacts/{a['id']}"], check=True)
                report["deleted_ids"].append(a["id"])
                report["deleted_bytes"] += a["size_in_bytes"]
    finally:
        print(json.dumps(report, indent=2))
        with open(os.environ["GITHUB_STEP_SUMMARY"], "a") as output:
            output.write("## Artifact maintenance\n\n```json\n"+json.dumps(report, indent=2)+"\n```\n")

if __name__ == "__main__":
    main()
