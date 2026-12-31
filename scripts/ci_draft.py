"""
[INPUT]: 通过测试的本机候选凭据、两端任务编号、已知的非公开草稿编号及文件摘要。
[OUTPUT]: 先发 Mac 时复核空草稿和双架构差分。正式草稿同时指定版本标签和提交。核对后登记续传记录。向同版自有草稿预传安装包，签名清单留在本机。显式发版才变更目标并公开。
[POS]: 仅经 release.sh 调用。复用 release_transfer 的八件云端复制、公开验包和续传记录。
[PROTOCOL]: Update this header on change, then check AGENTS.md
"""
import hashlib
import json
from pathlib import Path

from ci_runner import BASE, OWNER_ID, write
from release_api import ROOT, github, require
import release_transfer as transfer

OUT = ROOT / ".nsh/release-out"


def preview_title(version):
    return "Sip · 细品 v" + version + " · CI 候选"


def path_for(version):
    return transfer.RECORDS / f"candidate-v{version}.json"


def upload_set(proof):
    # 显式排除调试文件、内部说明和两份更新清单。
    return {name: sig for name, sig in proof.items() if name not in transfer.MANIFESTS
            and not name.startswith("CHANGES") and name != "RELEASE_NOTES.md"
            and not name.endswith(".nshpkg.map")}


def require_private(plan):
    require(plan.get("prepared") is True and plan["source"] == plan["commit"], "不是主干预备草稿")
    row = transfer.prepared_row(plan)
    require(row["author"]["id"] == OWNER_ID, "作者已变化，保留原文件")
    return row


def existing(row, record):
    # 中断后仅接受本次预期或上一次已经验收过的文件。已完成的草稿不允许缺件。
    assets = {a["name"]: [a["size"], a["digest"]] for a in row["assets"] if a["state"] == "uploaded"}
    require(len(assets) == len(row["assets"]) and transfer.MANIFESTS.isdisjoint(assets),
            "草稿存在未完成文件、同名文件或提前出现的清单")
    allowed = record["expected"]
    if record.get("complete"):
        transfer.compare(row, allowed)
    else:
        prior = record["plan"].get("previous", {})
        require(all(k in allowed and v in (allowed[k], prior.get(k)) for k, v in assets.items()),
                "未完成草稿含未知文件，已停止")
    return assets


def assert_unique(tag, ours=None):
    require(not transfer.git("ls-remote", "--tags", "origin", f"refs/tags/{tag}"), "正式标签已存在")
    matches = [row for row in github("releases?per_page=100") if row["tag_name"] == tag]
    expected = [] if ours is None else [ours]
    require([row["id"] for row in matches] == expected, "发现其他同版草稿或发行记录，拒绝修改")


def details(data, proof):
    version, build = data["candidate"].split("+")
    expected = upload_set(proof["files"])
    require(transfer.copies(version) <= expected.keys(), "缺少平台安装包")
    require(proof["win"][0] == data["win"] and proof["linux"][0] == data["linux"], "候选任务编号不同")
    body = (OUT / "RELEASE_NOTES.md").read_text(encoding="utf-8")
    plan = dict(version=version, build=int(build), source=data["source"], commit=data["source"],
                prepared=True, runs={"win": proof["win"][:2], "linux": proof["linux"][:2]},
                notes_sha=hashlib.sha256(body.strip().encode()).hexdigest(),
                files={name: expected[name] for name in transfer.copies(version)})
    return plan, expected, body


def stage(data, proof):
    plan, expected, body = details(data, proof)
    version = plan["version"]
    tag = "v" + version
    transfer.ensure_main(tag, plan["source"])
    record_path = path_for(version)
    transfer.RECORDS.mkdir(parents=True, exist_ok=True)
    previous = {}
    payload = dict(tag_name=tag, name=preview_title(version), draft=True, body=body,
                   target_commitish=plan["source"])
    if record_path.exists():
        record = json.loads(record_path.read_bytes())
        old = record["plan"]
        require(old["version"] == version, "旧草稿版本不符")
        assert_unique(tag, old["id"])
        if record.get("job"):
            row = github(f"actions/runs/{record['job']}")
            require(row["status"] == "completed", "上一轮草稿复制仍未完成，稍后重试")
        previous = existing(require_private(old), record)
        require(previous.keys() <= expected.keys(), "旧草稿有额外附件，不能自动替换")
        if record.get("complete") and all(old.get(k) == v for k, v in plan.items()) and previous == expected:
            return old["id"]
        result = transfer.write_release(f"releases/{old['id']}", "PATCH", payload)
        require(result["id"] == old["id"], "修改的草稿编号不符")
    else:
        assert_unique(tag)
        result = transfer.write_release("releases", "POST", payload)
    require(result["draft"] is True, "预传只允许未公开的草稿")
    plan.update(id=result["id"], previous=previous)
    record = dict(plan=plan, expected=expected, complete=False)
    write(record_path, json.dumps(record).encode())
    transfer.compare(require_private(plan), previous)
    print(f"预传至未公开草稿 {plan['id']}，签名清单仍在本机", flush=True)
    # 先派发云端复验。两份镜像传完后，云端可据此生成稳定别名。
    job = transfer.dispatch(plan)
    record["job"] = job
    write(record_path, json.dumps(record).encode())
    local = expected.keys() - plan["files"].keys()
    first = [f"Sip-{version}-macos-{arch}.dmg" for arch in transfer.MAC]
    rest = sorted(local - set(first), key=lambda k: (-expected[k][0], k))
    transfer.fill_prepared(plan, [OUT / name for name in first + rest])
    transfer.wait_for_copy(plan, job)
    transfer.compare(require_private(plan), expected)
    transfer.ensure_main(tag, plan["source"])
    record["complete"] = True
    write(record_path, json.dumps(record).encode())
    return plan["id"]


def check(data, proof, draft_id):
    goal, expected, _ = details(data, proof)
    record = json.loads(path_for(goal["version"]).read_bytes())
    plan = record["plan"]
    require(record["complete"] is True and record["expected"] == expected and plan["id"] == draft_id
            and all(plan.get(k) == value for k, value in goal.items()), "草稿与本次验收记录不符")
    assert_unique("v" + plan["version"], plan["id"])
    transfer.compare(require_private(plan), expected)
    return plan


def promote(tag, build, source, commit, body, *paths):
    transfer.finish(*record_promotion(tag, build, source, commit, body, *paths))


def record_promotion(tag, build, source, commit, body, *paths):
    """复验同一份私有草稿。登记完成后，release.sh 才可提交签名清单。"""
    transfer.ensure_main(tag, commit)
    record = json.loads((BASE / "candidate.json").read_bytes())
    data = record["dispatch"]
    require(data["source"] == source and data["candidate"] == tag[1:] + "+" + build
            and Path(body) == OUT / "RELEASE_NOTES.md" and transfer.git("rev-parse", "HEAD^") == source
            and transfer.git("diff", "--name-only", source, "HEAD") == "nsh.json",
            "发布必须只在已验收的提交上修改版本")
    config = json.loads(transfer.git("show", "HEAD:nsh.json"))
    require((config["version"], str(config["build"])) == (tag[1:], build), "版本提交不符")
    files = {Path(p).name: Path(p) for p in paths}
    expected = {name: transfer.signature(p) for name, p in files.items()}
    proof = record["proof"]
    require(len(files) == len(paths) and files.keys() == upload_set(proof["files"]).keys() | transfer.MANIFESTS
            and all(sig == proof["files"][k] and files[k] == OUT / k for k, sig in expected.items()),
            "版本提交后本机文件改变")
    plan = check(data, proof, record["draft_id"])
    require(transfer.signature(Path(body)) == proof["files"]["RELEASE_NOTES.md"], "发布说明发生变化")
    # 写入正式续传记录前，预传草稿没有公开权限。只在显式发布时指向版本提交。
    updated = transfer.write_release(f"releases/{plan['id']}", "PATCH",
                                     dict(tag_name=tag, name="Sip · 细品 " + tag, draft=True, target_commitish=commit))
    require(updated["draft"] is True and updated["id"] == plan["id"], "正式草稿编号不符")
    final = dict(plan, commit=commit)
    del final["prepared"], final["previous"]
    transfer.compare(transfer.draft(final), upload_set(proof["files"]))
    path = transfer.RECORDS / f"{plan['id']}.json"
    with path.open("x", encoding="utf-8") as target:
        json.dump(dict(plan=final, expected=expected), target)
    return final, files, expected


def empty_candidate(number, version, build):
    # 保留已有预传。单独查附件列表，草稿详情会略过中断上传的占位文件。
    record = json.loads(path_for(version).read_bytes())
    plan = record["plan"]
    require((str(plan["id"]), plan["version"], str(plan["build"])) == (number, version, build)
            and record["complete"] is False and not (transfer.RECORDS / f"{number}.json").exists(),
            "只接手本机登记且未完成预传的同版草稿")
    assert_unique("v" + version, plan["id"])
    if record.get("job"):
        require(github(f"actions/runs/{record['job']}")["status"] == "completed", "上次复制仍在进行")
    require(not require_private(plan)["assets"] and not github(f"releases/{number}/assets?per_page=100"),
            "已有附件或未完成的上传，保留原草稿并停止")


def mac_first(action, number, version, build, source):
    import ci_candidate
    import ci_verify
    import ci_dispatch
    tag = "v" + version
    candidate = f"{version}+{build}"
    head = transfer.git("rev-parse", "HEAD")
    transfer.ensure_main(tag, head)
    ci_candidate.clean(ROOT, head)
    empty_candidate(number, version, build)
    proof = transfer.RECORDS / f"mac-first-{number}.json"
    if action == "verify":
        require(head == source and ci_dispatch.candidate(json.loads((ROOT / "nsh.json").read_bytes()))
                == candidate, "仅允许当前主干的下个补丁版本")
        notes = ci_candidate.release_notes(ROOT, version)
        require(notes, "缺少四语更新说明")
        files = ci_verify.inventory(OUT, candidate, notes, mac_only=True)
        for arch in ci_verify.CPUS:
            ci_verify.verify_mac(arch, candidate, files)
        ci_verify.signed_inputs(candidate)
        ci_verify.verify_deltas(version, mac_only=True)
        transfer.ensure_main(tag, source)
        write(proof, json.dumps(dict(source=source, files=files)).encode())
        return
    require(action == "publish" and transfer.git("rev-parse", "HEAD^") == source
            and transfer.git("diff", "--name-only", source, "HEAD") == "nsh.json", "版本提交不符")
    old = json.loads(transfer.git("show", source + ":nsh.json"))
    require((ROOT / "nsh.json").read_text() == ci_verify.desktop.versioned(old, version, build),
            "版本提交包含额外变化")
    saved = json.loads(proof.read_bytes())
    require(saved["source"] == source and saved["files"] ==
            {p.name: transfer.signature(p) for p in OUT.iterdir()}, "已验收的 Mac 文件发生变化")
    expected = upload_set(saved["files"])
    expected.update({k: saved["files"][k] for k in transfer.MANIFESTS})
    body = (OUT / "RELEASE_NOTES.md").read_text()
    plan = dict(id=int(number), version=version, build=int(build), source=source, commit=head,
                notes_sha=hashlib.sha256(body.strip().encode()).hexdigest())
    result = transfer.write_release(f"releases/{number}", "PATCH", dict(
        tag_name=tag, name="Sip · 细品 " + tag, draft=True, target_commitish=head, body=body))
    require(result["id"] == plan["id"] and result["draft"], "草稿编号或状态改变")
    transfer.compare(transfer.draft(plan), {})
    with (transfer.RECORDS / f"{number}.json").open("x") as target:
        json.dump(dict(plan=plan, expected=expected), target)
    transfer.resume(number, tag, build, OUT)


if __name__ == "__main__":
    import sys
    mac_first(*sys.argv[1:])
