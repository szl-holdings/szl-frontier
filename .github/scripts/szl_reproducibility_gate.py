#!/usr/bin/env python3
"""Build a package twice in isolated, pinned environments and compare artifacts.

This is a release gate. It fails closed when the two clean builds differ.
The sdist is canonicalized using the same SOURCE_DATE_EPOCH policy used by
the publish gate before it is compared.
"""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import venv
from pathlib import Path

BUILD = "build==1.3.0"
SETUPTOOLS = "setuptools==80.9.0"
WHEEL = "wheel==0.45.1"


def run(command: list[str], env: dict[str, str]) -> None:
    print("+", " ".join(command), flush=True)
    subprocess.run(command, check=True, env=env)


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def normalize_sdist(path: Path, epoch: int) -> None:
    temporary = path.with_name(path.name + ".normalized")
    tar_bytes = io.BytesIO()
    with tarfile.open(fileobj=tar_bytes, mode="w", format=tarfile.PAX_FORMAT) as output:
        with tarfile.open(path, mode="r:gz") as source:
            for member in source.getmembers():
                member.mtime = epoch
                member.uid = 0
                member.gid = 0
                member.uname = ""
                member.gname = ""
                member.pax_headers = {}
                payload = source.extractfile(member) if member.isfile() else None
                output.addfile(member, payload)
                if payload is not None:
                    payload.close()
    with temporary.open("wb") as raw:
        with gzip.GzipFile(
            filename=path.name[:-3],
            mode="wb",
            fileobj=raw,
            mtime=epoch,
        ) as compressed:
            compressed.write(tar_bytes.getvalue())
    temporary.replace(path)


def build_once(source: Path, destination: Path, epoch: int, label: str) -> dict:
    environment_dir = Path(tempfile.mkdtemp(prefix=f"szl-repro-{label}-"))
    try:
        venv.EnvBuilder(with_pip=True, clear=True).create(environment_dir)
        python = environment_dir / ("Scripts" if os.name == "nt" else "bin") / "python"
        environment = os.environ.copy()
        environment.update(
            {
                "SOURCE_DATE_EPOCH": str(epoch),
                "PYTHONHASHSEED": "0",
                "PYTHONNOUSERSITE": "1",
                "TZ": "UTC",
                "LC_ALL": "C",
                "PIP_DISABLE_PIP_VERSION_CHECK": "1",
                "PIP_NO_INPUT": "1",
            }
        )
        run(
            [
                str(python),
                "-m",
                "pip",
                "install",
                "--disable-pip-version-check",
                "--no-input",
                BUILD,
                SETUPTOOLS,
                WHEEL,
            ],
            environment,
        )
        destination.mkdir(parents=True, exist_ok=True)
        run(
            [
                str(python),
                "-I",
                "-m",
                "build",
                "--no-isolation",
                "--outdir",
                str(destination),
                str(source),
            ],
            environment,
        )
        artifacts = sorted(destination.iterdir())
        wheels = [item for item in artifacts if item.suffix == ".whl"]
        sdists = [item for item in artifacts if item.name.endswith(".tar.gz")]
        if len(wheels) != 1 or len(sdists) != 1:
            raise SystemExit(
                f"{label}: expected one wheel and one sdist, got "
                f"{[item.name for item in artifacts]}"
            )
        normalize_sdist(sdists[0], epoch)
        return {
            "label": label,
            "python": subprocess.check_output(
                [str(python), "--version"], text=True, env=environment
            ).strip(),
            "toolchain": {
                "build": BUILD,
                "setuptools": SETUPTOOLS,
                "wheel": WHEEL,
            },
            "files": {
                item.name: {
                    "sha256": sha256(item),
                    "size": item.stat().st_size,
                }
                for item in sorted(destination.iterdir())
            },
        }
    finally:
        shutil.rmtree(environment_dir, ignore_errors=True)


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--source", default=".")
    parser.add_argument("--outdir", default="repro-dist")
    parser.add_argument("--receipt", default="reproducibility.json")
    parser.add_argument("--source-date-epoch", type=int, required=True)
    arguments = parser.parse_args()

    source = Path(arguments.source).resolve()
    outdir = Path(arguments.outdir).resolve()
    shutil.rmtree(outdir, ignore_errors=True)
    first = outdir / "build-a"
    second = outdir / "build-b"
    first_receipt = build_once(source, first, arguments.source_date_epoch, "a")
    second_receipt = build_once(source, second, arguments.source_date_epoch, "b")
    if first_receipt["files"] != second_receipt["files"]:
        raise SystemExit(
            "reproducibility gate failed: clean build artifacts differ\n"
            + json.dumps(
                {"build_a": first_receipt["files"], "build_b": second_receipt["files"]},
                indent=2,
            )
        )
    receipt = {
        "schema": "szl.reproducibility/v1",
        "source": str(source),
        "source_date_epoch": arguments.source_date_epoch,
        "build_a": first_receipt,
        "build_b": second_receipt,
        "comparison": "byte-identical-after-sdist-canonicalization",
    }
    Path(arguments.receipt).write_text(json.dumps(receipt, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(receipt, indent=2))
    print("reproducibility gate PASS", flush=True)


if __name__ == "__main__":
    main()
